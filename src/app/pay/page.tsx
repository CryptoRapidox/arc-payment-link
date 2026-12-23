"use client";

import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import type { Hash } from "viem";
import { Slip } from "@/components/Slip";
import { FAUCET_URL, mainnetEnabled, NETWORKS } from "@/lib/networks";
import { buildPayPath, formatAmount, linkKey, parsePaymentLink, type PaymentLink } from "@/lib/paymentLink";
import { loadPaidTx, savePaidTx } from "@/lib/storage";
import {
  AlreadyPaidError,
  findLinkPayment,
  friendlyError,
  LookupUnavailableError,
  payLink,
  verifyPayment,
  type PayStep,
} from "@/lib/wallet";

const STEP_TEXT: Record<PayStep, string> = {
  connecting: "Connect your wallet and switch to the right network.",
  checking: "Checking your balance.",
  confirming: "Confirm the payment in your wallet.",
  settling: "Payment sent. Waiting for the network to confirm it.",
};

type Status =
  | { kind: "idle" }
  | { kind: "looking-up" }
  | { kind: "step"; step: PayStep }
  | { kind: "verifying" }
  | { kind: "verified"; tx: Hash; nothingSent?: boolean }
  | { kind: "mismatch"; tx: Hash }
  | { kind: "not-found"; tx: Hash }
  | { kind: "error"; message: string; tx?: Hash };

function PayForm({ link, initialTx }: { link: PaymentLink; initialTx: Hash | null }) {
  const network = NETWORKS[link.network];
  const key = linkKey(link);
  const [status, setStatus] = useState<Status>(
    initialTx ? { kind: "verifying" } : link.id ? { kind: "looking-up" } : { kind: "idle" },
  );
  const [previousTx, setPreviousTx] = useState<Hash | null>(null);
  const [lookup, setLookup] = useState<"unpaid" | "unknown" | null>(null);
  const submittedTx = useRef<Hash | null>(null);
  // Sent from this page but not confirmed yet. Until it is settled, the button must not pay again.
  const [pendingTx, setPendingTx] = useState<Hash | null>(null);

  useEffect(() => {
    setPreviousTx(loadPaidTx(key));
  }, [key]);

  const check = async (tx: Hash) => {
    setStatus({ kind: "verifying" });
    try {
      const result = await verifyPayment(link, tx);
      if (result !== "verified" && link.id) {
        // The transaction named in the URL is not the payment, but another one may be.
        const found = await findLinkPayment(link);
        if (found.kind === "paid") {
          setStatus({ kind: "verified", tx: found.tx });
          return found.tx;
        }
        setLookup(found.kind);
      }
      // The network has a final result without the payment, so paying again is safe.
      if (result === "mismatch") setPendingTx(null);
      setStatus(result === "verified" ? { kind: "verified", tx } : { kind: result, tx });
      return result === "verified" ? tx : null;
    } catch (error) {
      setStatus({ kind: "error", message: friendlyError(error), tx });
      return null;
    }
  };

  const lookUp = async () => {
    setStatus({ kind: "looking-up" });
    const found = await findLinkPayment(link);
    if (found.kind === "paid") {
      setStatus({ kind: "verified", tx: found.tx });
    } else {
      setLookup(found.kind);
      setStatus({ kind: "idle" });
    }
  };

  useEffect(() => {
    // Paying from this page puts the transaction in the URL; that payment is already being followed.
    if (initialTx && initialTx === submittedTx.current) return;
    if (initialTx) void check(initialTx);
    else if (link.id) void lookUp();
    // Runs once for the link, or for the transaction named in it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTx]);

  const pay = async () => {
    let submitted: Hash | undefined;
    try {
      if (pendingTx) {
        const settled = await check(pendingTx);
        if (settled) savePaidTx(key, settled);
        return;
      }
      const tx = await payLink(
        link,
        (step) => setStatus({ kind: "step", step }),
        (hash) => {
          submitted = hash;
          submittedTx.current = hash;
          setPendingTx(hash);
          // Keep the reference from the moment it exists, so a closed tab cannot lose it.
          window.history.replaceState(null, "", buildPayPath(link, hash));
        },
        lookup === "unknown",
      );
      const settled = await check(tx);
      if (settled) {
        savePaidTx(key, settled);
        setPreviousTx(settled);
      }
    } catch (error) {
      if (error instanceof AlreadyPaidError) {
        setStatus({ kind: "verified", tx: error.tx, nothingSent: true });
        return;
      }
      if (error instanceof LookupUnavailableError) {
        setLookup("unknown");
        setStatus({ kind: "idle" });
        return;
      }
      setStatus({
        kind: "error",
        message: submitted
          ? "Your payment was sent, but the network has not confirmed it yet. Do not pay again. Check it in a minute."
          : friendlyError(error),
        tx: submitted,
      });
    }
  };

  const verifiedStamp =
    status.kind === "verified" ? <p className="stamp">Paid</p> : null;
  const busy =
    status.kind === "step" || status.kind === "verifying" || status.kind === "looking-up";
  const txForLink =
    status.kind === "verified" || status.kind === "mismatch" || status.kind === "not-found"
      ? status.tx
      : status.kind === "error"
        ? status.tx
        : undefined;
  const label = `${formatAmount(link.amount)} ${link.token}`;

  return (
    <div className="pay-layout">
      <h1>{status.kind === "verified" ? "Payment confirmed" : "Payment request"}</h1>
      <Slip
        to={link.to}
        amount={link.amount}
        token={link.token}
        note={link.note}
        networkName={network.name}
        stamp={verifiedStamp}
      />

      <div className="pay-actions">
        {status.kind !== "verified" ? (
          <>
            <p className="caution">
              Crypto payments cannot be reversed. Before paying, check this address with the person
              who sent you the link, using a channel you trust.
            </p>
            {previousTx ? (
              <p className="caution">
                This browser already paid this link.{" "}
                <a href={`${network.explorer}/tx/${previousTx}`} target="_blank" rel="noreferrer">
                  See that payment
                </a>
                . Pay again only if a second payment is due.
              </p>
            ) : null}
            {lookup === "unknown" && !previousTx ? (
              <p className="caution">
                Slip could not check whether this link is already paid. Reload this page, or ask the
                person who sent it, before you pay.
              </p>
            ) : null}
            <button type="button" className="primary" onClick={pay} disabled={busy}>
              {pendingTx ? "Check payment again" : previousTx ? `Pay ${label} again` : `Pay ${label}`}
            </button>
            {link.network === "testnet" ? (
              <p className="hint">
                Need test tokens? Get them from the{" "}
                <a href={FAUCET_URL} target="_blank" rel="noreferrer">Circle faucet</a>.
              </p>
            ) : null}
          </>
        ) : (
          <>
            {status.nothingSent ? (
              <p className="caution">
                This link was paid before you confirmed, so nothing was sent from your wallet.
              </p>
            ) : null}
            <p>
              The network confirms {label} reached the address above. Save this page as your receipt.
            </p>
          </>
        )}

        <div aria-live="polite">
          {status.kind === "step" ? <p>{STEP_TEXT[status.step]}</p> : null}
          {status.kind === "looking-up" ? <p>Checking whether this link is already paid.</p> : null}
          {status.kind === "idle" && lookup === "unpaid" ? <p>No payment has been made through this link yet.</p> : null}
          {status.kind === "verifying" ? <p>Checking this payment on the network.</p> : null}
          {status.kind === "mismatch" ? (
            <p className="error">
              This transaction does not contain the requested payment.{" "}
              {lookup === "unknown"
                ? "Slip could not check for other payments of this link."
                : "Treat this link as unpaid."}
            </p>
          ) : null}
          {status.kind === "not-found" ? (
            <p className="error">
              The network has no record of this transaction yet. If you just paid, do not pay again.
              Reload this page in a minute.
            </p>
          ) : null}
          {status.kind === "error" ? <p className="error" role="alert">{status.message}</p> : null}
        </div>

        {txForLink ? (
          <a href={`${network.explorer}/tx/${txForLink}`} target="_blank" rel="noreferrer">
            View transaction on the Arc explorer
          </a>
        ) : null}
      </div>
    </div>
  );
}

function PayContent() {
  const params = useSearchParams();
  const parsed = useMemo(() => parsePaymentLink(params, { mainnetEnabled }), [params]);

  if (!parsed.ok) {
    return (
      <div className="pay-layout">
        <h1>This link cannot be paid</h1>
        <p className="error">{parsed.error}</p>
        <p>Ask the person who sent it for a new link. No payment was made.</p>
      </div>
    );
  }
  return <PayForm link={parsed.link} initialTx={parsed.tx} />;
}

export default function PayPage() {
  return (
    <Suspense fallback={<p className="pay-layout">Loading payment request.</p>}>
      <PayContent />
    </Suspense>
  );
}
