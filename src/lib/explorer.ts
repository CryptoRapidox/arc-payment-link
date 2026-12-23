import {
  formatUnits,
  getAddress,
  isAddress,
  isHash,
  isHex,
  type Address,
  type Hash,
  type Log,
} from "viem";
import { MEMO_ADDRESS } from "./memo";
import { TOKEN_SYMBOLS, type Network, type TokenSymbol } from "./networks";

export type IncomingPayment = {
  hash: Hash;
  logIndex: number;
  from: Address;
  amount: string;
  token: TokenSymbol;
  blockNumber: number;
  // Milliseconds since 1970, or null when the source does not say.
  timestamp: number | null;
};

// Opaque position in the explorer's list, sent back to get the next page.
export type PageCursor = Record<string, string>;

export type PaymentPage = { payments: IncomingPayment[]; cursor: PageCursor | null };

type RawTransfer = {
  transaction_hash?: unknown;
  log_index?: unknown;
  block_number?: unknown;
  timestamp?: unknown;
  from?: { hash?: unknown };
  to?: { hash?: unknown };
  token?: { address_hash?: unknown };
  total?: { value?: unknown; decimals?: unknown };
};

const REQUEST_TIMEOUT_MS = 10_000;
// Unrelated tokens can fill a whole page, so look a little further before showing nothing.
const MAX_PAGES_PER_LOAD = 3;

const sameAddress = (a: unknown, b: Address) =>
  typeof a === "string" && a.toLowerCase() === b.toLowerCase();

function parseTransfer(raw: RawTransfer, network: Network, to: Address): IncomingPayment | null {
  // Match on the contract address: anyone can create a token that calls itself USDC.
  const token = TOKEN_SYMBOLS.find((symbol) =>
    sameAddress(raw.token?.address_hash, network.tokens[symbol]),
  );
  const hash = raw.transaction_hash;
  const from = raw.from?.hash;
  const value = raw.total?.value;
  const decimals = Number(raw.total?.decimals ?? NaN);
  if (!token || !sameAddress(raw.to?.hash, to)) return null;
  if (typeof hash !== "string" || !isHash(hash)) return null;
  if (typeof from !== "string" || !isAddress(from, { strict: false })) return null;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null;
  // Zero-value transfers are a common trick to plant look-alike addresses in a history.
  if (BigInt(value) === BigInt(0)) return null;

  const time = typeof raw.timestamp === "string" ? Date.parse(raw.timestamp) : NaN;
  return {
    hash,
    logIndex: Number(raw.log_index),
    from: getAddress(from),
    amount: formatUnits(BigInt(value), decimals),
    token,
    blockNumber: Number(raw.block_number),
    timestamp: Number.isNaN(time) ? null : time,
  };
}

export function parseTransferPage(body: unknown, network: Network, to: Address): PaymentPage {
  const { items, next_page_params: next } = (body ?? {}) as {
    items?: unknown;
    next_page_params?: Record<string, unknown> | null;
  };
  if (!Array.isArray(items)) throw new Error("Unexpected explorer response");
  return {
    payments: items
      .map((item) => parseTransfer((item ?? {}) as RawTransfer, network, to))
      .filter((payment) => payment !== null),
    cursor: next
      ? Object.fromEntries(
          Object.entries(next)
            .filter(([, value]) => value !== null && value !== undefined)
            .map(([key, value]) => [key, String(value)]),
        )
      : null,
  };
}

export async function fetchPaymentPage(
  network: Network,
  to: Address,
  cursor: PageCursor | null,
): Promise<PaymentPage> {
  let page: PaymentPage = { payments: [], cursor };
  for (let request = 0; request < MAX_PAGES_PER_LOAD; request += 1) {
    const query = new URLSearchParams({ ...page.cursor, type: "ERC-20", filter: "to" });
    const response = await fetch(
      `${network.explorer}/api/v2/addresses/${to}/token-transfers?${query}`,
      { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
    );
    if (!response.ok) throw new Error(`Explorer responded with ${response.status}`);
    page = parseTransferPage(await response.json(), network, to);
    if (page.payments.length > 0 || !page.cursor) break;
  }
  return page;
}

type RawLog = {
  address?: { hash?: unknown };
  topics?: unknown;
  data?: unknown;
  transaction_hash?: unknown;
};

function parseLog(raw: RawLog): Log | null {
  const { topics, data, transaction_hash: hash } = raw;
  const address = raw.address?.hash;
  if (typeof address !== "string" || !isAddress(address, { strict: false })) return null;
  if (typeof hash !== "string" || !isHash(hash) || !isHex(data)) return null;
  // The explorer pads the topic list with nulls.
  const present = Array.isArray(topics) ? topics.filter((topic) => topic !== null) : [];
  if (!present.every((topic) => isHex(topic))) return null;
  return {
    address,
    topics: present.map((topic) => topic.toLowerCase()),
    data: data.toLowerCase(),
    transactionHash: hash,
  } as unknown as Log;
}

// The newest block the explorer has processed. Anything after it is missing from its answers.
export async function fetchExplorerHead(network: Network): Promise<bigint> {
  const response = await fetch(`${network.explorer}/api/v2/blocks?type=block`, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Explorer responded with ${response.status}`);
  const body = (await response.json()) as { items?: { height?: unknown }[] } | null;
  const height = body?.items?.[0]?.height;
  if (typeof height !== "number") throw new Error("Unexpected explorer response");
  return BigInt(height);
}

const MAX_MEMO_PAGES = 3;

// Every log of the Memo contract that carries this reference. Throws if the list is too long to
// read in full, so that a flood of fake references cannot make a paid link look unpaid.
export async function fetchMemoLogs(network: Network, memoId: Hash): Promise<Log[]> {
  const logs: Log[] = [];
  let next: Record<string, unknown> | null | undefined = {};
  for (let request = 0; next; request += 1) {
    if (request === MAX_MEMO_PAGES) throw new Error("Too many logs for this reference");
    const query = new URLSearchParams(
      Object.entries({ ...next, topic: memoId }).map(([key, value]) => [key, String(value)]),
    );
    const response = await fetch(`${network.explorer}/api/v2/addresses/${MEMO_ADDRESS}/logs?${query}`, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Explorer responded with ${response.status}`);
    const body = (await response.json()) as {
      items?: unknown;
      next_page_params?: Record<string, unknown> | null;
    } | null;
    if (!Array.isArray(body?.items)) throw new Error("Unexpected explorer response");
    logs.push(...body.items.map((item) => parseLog((item ?? {}) as RawLog)).filter((log) => log !== null));
    next = body.next_page_params;
  }
  return logs;
}
