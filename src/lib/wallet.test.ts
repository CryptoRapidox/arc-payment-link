import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address, EIP1193Provider } from "viem";
import { NETWORKS } from "./networks";
import type { PaymentLink } from "./paymentLink";
import { checkWalletConnection, payLink } from "./wallet";

const PAYER = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F" as Address;
const RECIPIENT = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" as Address;
const network = NETWORKS.testnet;

const wallet = (answer: (method: string) => unknown) => {
  const request = vi.fn(async ({ method }: { method: string }) => answer(method));
  return { request, provider: { request } as unknown as EIP1193Provider };
};
const fail = (code?: number) => {
  throw Object.assign(new Error("Failed to fetch"), { code });
};

describe("checkWalletConnection", () => {
  afterEach(() => vi.useRealTimers());

  it("passes when the wallet reaches the network", async () => {
    const { provider, request } = wallet(() => "0x0");
    await checkWalletConnection(provider, network, PAYER);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("recovers from a single failed request", async () => {
    let calls = 0;
    const { provider } = wallet(() => ((calls += 1) === 1 ? fail() : "0x0"));
    await expect(checkWalletConnection(provider, network, PAYER)).resolves.toBeUndefined();
  });

  it("names the correct RPC address when the wallet keeps failing", async () => {
    const { provider } = wallet(() => fail(-32603));
    await expect(checkWalletConnection(provider, network, PAYER)).rejects.toThrow(network.rpcUrl);
  });

  it("does not wait forever for a wallet that never answers", async () => {
    vi.useFakeTimers();
    const { provider } = wallet(() => new Promise(() => {}));
    const result = expect(checkWalletConnection(provider, network, PAYER)).rejects.toThrow(
      "cannot reach Arc Testnet",
    );
    await vi.advanceTimersByTimeAsync(21_000);
    await result;
  });

  it("does not blame the connection when the wallet lacks the request", async () => {
    const { provider } = wallet(() => fail(4200));
    await expect(checkWalletConnection(provider, network, PAYER)).resolves.toBeUndefined();
  });
});

describe("payLink", () => {
  afterEach(() => vi.unstubAllGlobals());
  const link: PaymentLink = { to: RECIPIENT, amount: "1", token: "USDC", network: "testnet", note: "", id: null };

  it("stops before touching the network when the payer is the recipient", async () => {
    const { provider, request } = wallet(() => [RECIPIENT.toLowerCase()]);
    vi.stubGlobal("window", { ethereum: provider });
    await expect(payLink(link, () => {}, () => {})).rejects.toThrow("is the one being paid");
    expect(request.mock.calls.map(([call]) => call.method)).toEqual(["eth_requestAccounts"]);
  });

  it("never asks for a signature when the wallet cannot reach the network", async () => {
    const { provider, request } = wallet((method) => {
      if (method === "eth_requestAccounts") return [PAYER];
      return method === "wallet_switchEthereumChain" ? null : fail();
    });
    vi.stubGlobal("window", { ethereum: provider });
    await expect(payLink(link, () => {}, () => {})).rejects.toThrow("cannot reach Arc Testnet");
    expect(request.mock.calls.map(([call]) => call.method)).not.toContain("eth_sendTransaction");
  });
});
