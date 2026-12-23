import { afterEach, describe, expect, it, vi } from "vitest";
import type { Address } from "viem";
import { fetchPaymentPage, parseTransferPage } from "./explorer";
import { NETWORKS } from "./networks";

const TO = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" as Address;
const FROM = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F" as Address;
const network = NETWORKS.testnet;
const HASH = `0x${"ab".repeat(32)}`;

const transfer = (overrides: Record<string, unknown> = {}) => ({
  transaction_hash: HASH,
  log_index: 2,
  block_number: 78773335,
  timestamp: "2026-12-23T03:01:00.000000Z",
  from: { hash: FROM },
  to: { hash: TO },
  token: { address_hash: network.tokens.USDC, symbol: "USDC" },
  total: { value: "2988861", decimals: "6" },
  ...overrides,
});
const parse = (...items: unknown[]) =>
  parseTransferPage({ items, next_page_params: null }, network, TO).payments;

describe("parseTransferPage", () => {
  it("reads a payment", () => {
    expect(parse(transfer())).toEqual([
      {
        hash: HASH,
        logIndex: 2,
        from: FROM,
        amount: "2.988861",
        token: "USDC",
        blockNumber: 78773335,
        timestamp: Date.UTC(2026, 11, 23, 3, 1),
      },
    ]);
  });

  it("ignores a look-alike token that calls itself USDC", () => {
    expect(parse(transfer({ token: { address_hash: FROM, symbol: "USDC" } }))).toEqual([]);
  });

  it.each([
    ["another recipient", { to: { hash: FROM } }],
    ["a zero amount", { total: { value: "0", decimals: "6" } }],
    ["a malformed amount", { total: { value: "1e5", decimals: "6" } }],
    ["missing decimals", { total: { value: "1", decimals: null } }],
    ["a malformed hash", { transaction_hash: "0x12" }],
    ["a malformed sender", { from: { hash: "javascript:alert(1)" } }],
  ])("skips a transfer with %s", (_name, overrides) => {
    expect(parse(transfer(overrides), transfer())).toHaveLength(1);
  });

  it("keeps a payment that has no usable time", () => {
    expect(parse(transfer({ timestamp: null }))[0].timestamp).toBeNull();
  });

  it("turns the next page into query values", () => {
    const next = { index: 0, block_number: 5, token: null };
    expect(parseTransferPage({ items: [], next_page_params: next }, network, TO).cursor).toEqual({
      index: "0",
      block_number: "5",
    });
  });

  it("rejects a response without a list", () => {
    expect(() => parseTransferPage({ message: "error" }, network, TO)).toThrow();
    expect(() => parseTransferPage(null, network, TO)).toThrow();
  });
});

describe("fetchPaymentPage", () => {
  afterEach(() => vi.unstubAllGlobals());
  const stub = (...responses: Response[]) => {
    const fetchMock = vi.fn<(url: string) => Promise<Response>>();
    responses.forEach((response) => fetchMock.mockResolvedValueOnce(response));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  };
  const page = (items: unknown[], block?: number) =>
    Response.json({ items, next_page_params: block ? { block_number: block } : null });

  it("continues past a page of unrelated tokens", async () => {
    const spam = transfer({ token: { address_hash: FROM } });
    const fetchMock = stub(page([spam], 9), page([transfer()], 8));
    const result = await fetchPaymentPage(network, TO, null);
    expect(result.payments).toHaveLength(1);
    expect(result.cursor).toEqual({ block_number: "8" });
    expect(fetchMock.mock.calls[1][0]).toContain("block_number=9");
  });

  it("stops after a few empty pages but keeps its place", async () => {
    const fetchMock = stub(page([], 9), page([], 8), page([], 7), page([], 6));
    const result = await fetchPaymentPage(network, TO, null);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result).toEqual({ payments: [], cursor: { block_number: "7" } });
  });

  it("reports an explorer error instead of showing an empty history", async () => {
    stub(new Response(null, { status: 429 }));
    await expect(fetchPaymentPage(network, TO, null)).rejects.toThrow("429");
  });
});
