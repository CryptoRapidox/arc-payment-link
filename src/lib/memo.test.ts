import { afterEach, describe, expect, it, vi } from "vitest";
import {
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  keccak256,
  type Address,
  type Hash,
  type Log,
} from "viem";
import { fetchMemoLogs } from "./explorer";
import { linkMemoId, MEMO_ADDRESS, memoAbi, transferCallData } from "./memo";
import { NETWORKS } from "./networks";
import { buildPayPath, cleanNote, newLinkId, parsePaymentLink, type PaymentLink } from "./paymentLink";
import { receiptPaysLink } from "./verify";

const TO = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045" as Address;
const PAYER = "0x71C7656EC7ab88b098defB751B7401B5f6d8976F" as Address;
const { USDC, EURC } = NETWORKS.testnet.tokens;
const VALUE = BigInt(25_500_000);
const TX = `0x${"22".repeat(32)}` as Hash;

const link: PaymentLink = {
  to: TO,
  amount: "25.50",
  token: "USDC",
  network: "testnet",
  note: "Invoice 014",
  id: "0123456789abcdef0123456789abcdef",
};
const memoId = linkMemoId(link)!;
const expected = { token: USDC, to: TO, value: VALUE, memoId };

const log = (address: Address, topics: unknown, data: Hash): Log =>
  ({ address, topics, data, transactionHash: TX }) as unknown as Log;

const transferLog = ({ token = USDC, from = PAYER, to = TO, value = VALUE } = {}) =>
  log(
    token,
    encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
    encodeAbiParameters([{ type: "uint256" }], [value]),
  );

const memoLog = ({
  contract = MEMO_ADDRESS,
  sender = PAYER,
  target = USDC,
  id = memoId,
  callData = transferCallData(TO, VALUE),
} = {}) =>
  log(
    contract,
    encodeEventTopics({ abi: memoAbi, eventName: "Memo", args: { sender, target, memoId: id } }),
    encodeAbiParameters(
      [{ type: "bytes32" }, { type: "bytes" }, { type: "uint256" }],
      [keccak256(callData), "0x", BigInt(7)],
    ),
  );

const pays = (...logs: Log[]) => receiptPaysLink({ status: "success", logs }, expected);

describe("link IDs", () => {
  const parse = (query: string) => parsePaymentLink(new URLSearchParams(query), { mainnetEnabled: false });

  it("are random and survive the trip through the URL", () => {
    const id = newLinkId();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect(newLinkId()).not.toBe(id);
    const parsed = parse(buildPayPath({ ...link, id }).split("?")[1]);
    expect(parsed).toMatchObject({ ok: true, link: { id } });
  });

  it("are refused when damaged, instead of being treated as an old link", () => {
    const query = buildPayPath(link).split("?")[1];
    expect(parse(query).ok).toBe(true);
    expect(parse(query.slice(0, -1)).ok).toBe(false);
    expect(parse(query.replace(link.id!, "")).ok).toBe(false);
  });

  it("are optional, so older links still open", () => {
    const parsed = parse(buildPayPath({ ...link, id: null }).split("?")[1]);
    expect(parsed).toMatchObject({ ok: true, link: { id: null } });
  });
});

describe("linkMemoId", () => {
  it("does not depend on how the amount is written", () => {
    expect(linkMemoId({ ...link, amount: "025.5" })).toBe(memoId);
  });

  it.each<[string, Partial<PaymentLink>]>([
    ["amount", { amount: "25.51" }],
    ["note", { note: "Invoice 015" }],
    ["recipient", { to: PAYER }],
    ["currency", { token: "EURC" }],
    ["network", { network: "mainnet" }],
    ["ID", { id: "f".repeat(32) }],
  ])("changes with the %s", (_name, change) => {
    expect(linkMemoId({ ...link, ...change })).not.toBe(memoId);
  });

  it("is missing for links without an ID", () => {
    expect(linkMemoId({ ...link, id: null })).toBeNull();
  });

  it("stays the same after a long note is cleaned again", () => {
    for (const note of [`${"x".repeat(139)} tail`, `${"x".repeat(139)}😀`, "\u202e a \u0000"]) {
      expect(cleanNote(cleanNote(note))).toBe(cleanNote(note));
    }
  });
});

describe("receiptPaysLink for a link with an ID", () => {
  it("accepts the exact transfer made for this link", () => {
    expect(pays(transferLog(), memoLog())).toBe(true);
  });

  it("rejects the same payment made without the link's reference", () => {
    expect(pays(transferLog())).toBe(false);
  });

  it("rejects a reference without the transfer", () => {
    expect(pays(memoLog())).toBe(false);
  });

  it.each([
    ["another link's reference", memoLog({ id: TX })],
    ["a copy of the Memo contract", memoLog({ contract: PAYER })],
    ["another token", memoLog({ target: EURC })],
    ["a call for another amount", memoLog({ callData: transferCallData(TO, BigInt(1)) })],
    ["a call to another recipient", memoLog({ callData: transferCallData(PAYER, VALUE) })],
    ["a different payer", memoLog({ sender: TO })],
  ])("rejects an exact transfer next to %s", (_name, memo) => {
    expect(pays(transferLog(), memo)).toBe(false);
  });

  it.each([
    ["another amount", transferLog({ value: BigInt(1) })],
    ["another recipient", transferLog({ to: PAYER })],
    ["a look-alike token", transferLog({ token: EURC })],
  ])("rejects a valid reference next to a transfer with %s", (_name, transfer) => {
    expect(pays(transfer, memoLog())).toBe(false);
  });

  it("rejects a reverted transaction", () => {
    expect(receiptPaysLink({ status: "reverted", logs: [transferLog(), memoLog()] }, expected)).toBe(false);
  });
});

describe("fetchMemoLogs", () => {
  afterEach(() => vi.unstubAllGlobals());

  const item = (overrides: Record<string, unknown> = {}) => {
    const { topics, data } = memoLog();
    return { address: { hash: MEMO_ADDRESS }, topics: [...topics], data, transaction_hash: TX, ...overrides };
  };
  const stub = (...pages: unknown[]) => {
    const fetcher = vi.fn(async (_url: string) => ({
      ok: true,
      json: async () => pages[Math.min(fetcher.mock.calls.length, pages.length) - 1],
    }));
    vi.stubGlobal("fetch", fetcher);
    return fetcher;
  };

  it("asks the Memo contract's log for this reference and follows every page", async () => {
    const fetcher = stub(
      { items: [item()], next_page_params: { index: 4, block_number: 9, topic: memoId } },
      { items: [item({ transaction_hash: `0x${"33".repeat(32)}` })], next_page_params: null },
    );
    const logs = await fetchMemoLogs(NETWORKS.testnet, memoId);
    expect(logs.map((entry) => entry.transactionHash)).toEqual([TX, `0x${"33".repeat(32)}`]);
    expect(fetcher.mock.calls[0][0]).toContain(`/addresses/${MEMO_ADDRESS}/logs?topic=${memoId}`);
    expect(fetcher.mock.calls[1][0]).toContain("block_number=9");
  });

  it("skips malformed entries", async () => {
    stub({
      items: [null, item({ transaction_hash: "0x1" }), item({ data: 5 }), item({ topics: ["x"] }), item()],
      next_page_params: null,
    });
    expect(await fetchMemoLogs(NETWORKS.testnet, memoId)).toHaveLength(1);
  });

  it("fails instead of giving a partial list when there are too many pages", async () => {
    stub({ items: [item()], next_page_params: { index: 1 } });
    await expect(fetchMemoLogs(NETWORKS.testnet, memoId)).rejects.toThrow("Too many");
  });

  it("fails on a response without a list", async () => {
    stub({ message: "error" });
    await expect(fetchMemoLogs(NETWORKS.testnet, memoId)).rejects.toThrow();
  });
});
