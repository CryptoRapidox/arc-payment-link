import { formatUnits, getAddress, isAddress, isHash, type Address, type Hash } from "viem";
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
