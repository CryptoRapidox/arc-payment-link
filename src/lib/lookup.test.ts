import { afterEach, describe, expect, it, vi } from "vitest";
import type { PaymentLink } from "./paymentLink";
import { findLinkPayment } from "./wallet";

const link: PaymentLink = {
  to: "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
  amount: "1",
  token: "USDC",
  network: "testnet",
  note: "",
  id: "0123456789abcdef0123456789abcdef",
};
const HEAD = 1_000_000;

// Answers both the network and the explorer, with no payment anywhere.
const stub = ({ explorerHead = HEAD, explorerUp = true, rpcLogs = true } = {}) =>
  vi.stubGlobal("fetch", async (input: string | URL, init?: { body?: string }) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
    if (url.includes("explorer")) {
      if (!explorerUp) throw new TypeError("Failed to fetch");
      return url.includes("/blocks")
        ? json({ items: [{ height: explorerHead }] })
        : json({ items: [], next_page_params: null });
    }
    const { id, method } = JSON.parse(init!.body!);
    if (method === "eth_getLogs" && !rpcLogs) {
      return json({ jsonrpc: "2.0", id, error: { code: -32602, message: "range too large" } });
    }
    const results: Record<string, unknown> = {
      eth_call: `0x${"6".padStart(64, "0")}`,
      eth_blockNumber: `0x${HEAD.toString(16)}`,
      eth_getLogs: [],
    };
    return json({ jsonrpc: "2.0", id, result: results[method] });
  });

describe("findLinkPayment", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("says unpaid when every source answers in full", async () => {
    stub();
    expect(await findLinkPayment(link)).toEqual({ kind: "unpaid" });
  });

  it.each([
    ["the explorer is down", { explorerUp: false }],
    ["the explorer is too far behind to meet the recent blocks", { explorerHead: HEAD - 6_000 }],
    ["the network refuses the log request", { rpcLogs: false }],
  ])("does not say unpaid when %s", async (_name, options) => {
    stub(options);
    expect(await findLinkPayment(link)).toEqual({ kind: "unknown" });
  });
});
