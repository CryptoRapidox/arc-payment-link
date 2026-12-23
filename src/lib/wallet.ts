import {
  createPublicClient,
  createWalletClient,
  custom,
  erc20Abi,
  formatUnits,
  getAbiItem,
  http,
  isAddressEqual,
  numberToHex,
  parseAbiItem,
  parseUnits,
  type Address,
  type EIP1193Provider,
  type Hash,
  type Log,
} from "viem";
import { fetchExplorerHead, fetchMemoLogs, fetchPaymentPage, type IncomingPayment, type PaymentPage } from "./explorer";
import { linkMemoId, MEMO_ADDRESS, memoAbi, transferCallData } from "./memo";
import { NETWORKS, TOKEN_SYMBOLS, toChain, type Network, type TokenSymbol } from "./networks";
import type { PaymentLink } from "./paymentLink";
import { findPayingMemos, receiptPaysLink } from "./verify";

declare global {
  interface Window {
    ethereum?: EIP1193Provider;
  }
}

export class UserFacingError extends Error {}

export class AlreadyPaidError extends Error {
  constructor(readonly tx: Hash) {
    super("This link is already paid.");
  }
}

export class LookupUnavailableError extends Error {}

const NO_WALLET = "No browser wallet found. Install Rabby or MetaMask, then reload this page.";

function getProvider(): EIP1193Provider {
  if (typeof window === "undefined" || !window.ethereum) throw new UserFacingError(NO_WALLET);
  return window.ethereum;
}

// viem can nest a wallet's error several layers deep, so follow the whole chain of causes.
const errorCode = (error: unknown): number | undefined => {
  let current = error as { code?: number; cause?: unknown } | undefined;
  for (let depth = 0; current && depth < 10; depth += 1) {
    if (typeof current.code === "number") return current.code;
    current = current.cause as typeof current;
  }
  return undefined;
};

export function friendlyError(error: unknown): string {
  if (error instanceof UserFacingError) return error.message;
  if (errorCode(error) === 4001) return "You rejected the request in your wallet. Nothing was sent.";
  const message = (error as { shortMessage?: string })?.shortMessage;
  return message
    ? `The request failed: ${message}`
    : "The request failed. Check your connection and try again.";
}

const publicClient = (network: Network) =>
  createPublicClient({ chain: toChain(network), transport: http(network.rpcUrl) });

export async function connectWallet(): Promise<Address> {
  const [account] = await createWalletClient({ transport: custom(getProvider()) }).requestAddresses();
  if (!account) throw new UserFacingError("Your wallet did not share an address. Unlock it and try again.");
  return account;
}

async function switchToNetwork(network: Network) {
  const provider = getProvider();
  const chainId = numberToHex(network.chainId);
  try {
    await provider.request({ method: "wallet_switchEthereumChain", params: [{ chainId }] });
  } catch (error) {
    if (errorCode(error) !== 4902) throw error;
    await provider.request({
      method: "wallet_addEthereumChain",
      params: [
        {
          chainId,
          chainName: network.name,
          nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 },
          rpcUrls: [network.rpcUrl],
          blockExplorerUrls: [network.explorer],
        },
      ],
    });
  }
}

const WALLET_CHECK_TIMEOUT_MS = 10_000;
const WALLET_CHECK_RETRY_MS = 500;
// The wallet does not offer this request, which says nothing about its connection.
const UNSUPPORTED_REQUEST_CODES = [4100, 4200, -32601];

// Wallets use their own saved RPC address, which can be outdated even when this app's works.
// Asking for the nonce through the wallet finds that out before its signing window fails.
export async function checkWalletConnection(
  provider: Pick<EIP1193Provider, "request">,
  network: Network,
  account: Address,
) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, WALLET_CHECK_RETRY_MS));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        provider.request({ method: "eth_getTransactionCount", params: [account, "latest"] }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("Wallet timed out")), WALLET_CHECK_TIMEOUT_MS);
        }),
      ]);
      return;
    } catch (error) {
      if (UNSUPPORTED_REQUEST_CODES.includes(errorCode(error) ?? 0)) return;
    } finally {
      clearTimeout(timer);
    }
  }
  throw new UserFacingError(
    `Your wallet cannot reach ${network.name}, so nothing was sent. It may have an old network address saved. In your wallet's network settings, set the RPC URL for ${network.name} (chain ID ${network.chainId}) to ${network.rpcUrl} and try again.`,
  );
}

async function expectedPayment(network: Network, link: PaymentLink) {
  const token = network.tokens[link.token];
  // Arc's docs say to ask the token for its decimals rather than hardcoding them.
  const decimals = await publicClient(network).readContract({
    address: token,
    abi: erc20Abi,
    functionName: "decimals",
  });
  return {
    token,
    decimals,
    to: link.to,
    value: parseUnits(link.amount, decimals),
    memoId: linkMemoId(link),
  };
}

const RECENT_BLOCKS = BigInt(5_000);

// The explorer has every payment but can lag, so the newest blocks are read from the network too.
async function fetchRecentMemoLogs(network: Network, memoId: Hash) {
  const client = publicClient(network);
  const head = await client.getBlockNumber();
  const fromBlock = head > RECENT_BLOCKS ? head - RECENT_BLOCKS : BigInt(0);
  const logs = await client.getLogs({
    address: MEMO_ADDRESS,
    event: getAbiItem({ abi: memoAbi, name: "Memo" }),
    args: { memoId },
    fromBlock,
    toBlock: "latest",
  });
  return { logs, fromBlock };
}

export type LinkLookup = { kind: "paid"; tx: Hash } | { kind: "unpaid" } | { kind: "unknown" };

// Looks for a payment of this link made by anyone. The lookup only suggests transactions; each is
// confirmed from its receipt. "unpaid" is reported only when every source answered in full and
// together they cover every block.
export async function findLinkPayment(link: PaymentLink): Promise<LinkLookup> {
  const network = NETWORKS[link.network];
  const memoId = linkMemoId(link);
  if (!memoId) return { kind: "unknown" };
  try {
    const expected = await expectedPayment(network, link);
    const [indexed, recent, explorerHead] = await Promise.allSettled([
      fetchMemoLogs(network, memoId),
      fetchRecentMemoLogs(network, memoId),
      fetchExplorerHead(network),
    ]);
    const logs: Log[] = [
      ...(indexed.status === "fulfilled" ? indexed.value : []),
      ...(recent.status === "fulfilled" ? recent.value.logs : []),
    ];
    const hashes = new Set(findPayingMemos(logs, expected).map((log) => log.transactionHash));
    for (const hash of hashes) {
      const receipt = await publicClient(network).getTransactionReceipt({ hash });
      if (receiptPaysLink(receipt, expected)) return { kind: "paid", tx: hash };
    }
    const complete =
      indexed.status === "fulfilled" &&
      recent.status === "fulfilled" &&
      explorerHead.status === "fulfilled" &&
      explorerHead.value >= recent.value.fromBlock;
    return { kind: complete ? "unpaid" : "unknown" };
  } catch {
    return { kind: "unknown" };
  }
}

// Marks an ordinary account that has delegated to contract code (EIP-7702).
const DELEGATED_ACCOUNT_PREFIX = "0xef0100";

export type PayStep = "connecting" | "checking" | "confirming" | "settling";

export async function payLink(
  link: PaymentLink,
  onStep: (step: PayStep) => void,
  onSubmitted: (hash: Hash) => void,
  // Set once the payer has seen that Slip cannot tell whether the link is already paid.
  acceptUnknown = false,
): Promise<Hash> {
  const network = NETWORKS[link.network];
  const chain = toChain(network);

  onStep("connecting");
  const account = await connectWallet();
  if (isAddressEqual(account, link.to)) {
    throw new UserFacingError(
      "This wallet is the one being paid, so nothing was sent. Switch to a different account in your wallet and try again.",
    );
  }
  await switchToNetwork(network);

  onStep("checking");
  await checkWalletConnection(getProvider(), network, account);
  const client = publicClient(network);
  const { token, decimals, value, memoId } = await expectedPayment(network, link);
  if (memoId) {
    const code = await client.getCode({ address: account });
    if (code && !code.startsWith(DELEGATED_ACCOUNT_PREFIX)) {
      throw new UserFacingError(
        "This is a smart contract wallet, which Arc's memo contract does not accept, so nothing was sent. Pay from a regular wallet account instead.",
      );
    }
  }
  const balance = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: [account],
  });
  if (balance < value) {
    throw new UserFacingError(
      `This wallet has ${formatUnits(balance, decimals)} ${link.token}, which is less than the ${link.amount} ${link.token} requested.`,
    );
  }
  const walletClient = createWalletClient({ account, chain, transport: custom(getProvider()) });
  let submit: () => Promise<Hash>;
  if (memoId) {
    // Last check before the wallet opens: someone may have paid since this page loaded.
    const existing = await findLinkPayment(link);
    if (existing.kind === "paid") throw new AlreadyPaidError(existing.tx);
    if (existing.kind === "unknown" && !acceptUnknown) throw new LookupUnavailableError();
    // The Memo contract makes the transfer as the payer and logs the link's reference with it.
    const { request } = await client.simulateContract({
      account,
      address: MEMO_ADDRESS,
      abi: memoAbi,
      functionName: "memo",
      args: [token, transferCallData(link.to, value), memoId, "0x"],
      chain,
    });
    submit = () => walletClient.writeContract(request);
  } else {
    const { request } = await client.simulateContract({
      account,
      address: token,
      abi: erc20Abi,
      functionName: "transfer",
      args: [link.to, value],
      chain,
    });
    submit = () => walletClient.writeContract(request);
  }

  onStep("confirming");
  const hash = await submit();
  onSubmitted(hash);

  onStep("settling");
  await client.waitForTransactionReceipt({ hash, timeout: 60_000 });
  return hash;
}

export type VerifyResult = "verified" | "mismatch" | "not-found";

export async function verifyPayment(link: PaymentLink, hash: Hash): Promise<VerifyResult> {
  const network = NETWORKS[link.network];
  const expected = await expectedPayment(network, link);
  let receipt;
  try {
    receipt = await publicClient(network).getTransactionReceipt({ hash });
  } catch (error) {
    if ((error as Error).name === "TransactionReceiptNotFoundError") return "not-found";
    throw error;
  }
  return receiptPaysLink(receipt, expected) ? "verified" : "mismatch";
}

const SCAN_BATCH_BLOCKS = BigInt(5_000);
const SCAN_BATCHES = 4;
// The RPC is load-balanced, and a server may not have the very latest blocks yet.
const SCAN_HEAD_MARGIN = BigInt(4);

// Reads recent transfers straight from the chain. Requests run one at a time to stay under the
// RPC's rate limit, and the range is short: about the last three hours.
async function scanRecentPayments(network: Network, to: Address): Promise<IncomingPayment[]> {
  const client = publicClient(network);
  const decimals = {} as Record<TokenSymbol, number>;
  for (const token of TOKEN_SYMBOLS) {
    decimals[token] = await client.readContract({
      address: network.tokens[token],
      abi: erc20Abi,
      functionName: "decimals",
    });
  }
  const event = parseAbiItem(
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  );
  const zero = BigInt(0);

  const head = await client.getBlockNumber();
  let toBlock = head > SCAN_HEAD_MARGIN ? head - SCAN_HEAD_MARGIN : head;
  const payments: IncomingPayment[] = [];
  for (let batch = 0; batch < SCAN_BATCHES; batch += 1) {
    const span = SCAN_BATCH_BLOCKS - BigInt(1);
    const fromBlock = toBlock > span ? toBlock - span : zero;
    const logs = await client.getLogs({
      address: TOKEN_SYMBOLS.map((token) => network.tokens[token]),
      event,
      args: { to },
      strict: true,
      fromBlock,
      toBlock,
    });
    for (const log of [...logs].reverse()) {
      const token = TOKEN_SYMBOLS.find((symbol) => isAddressEqual(network.tokens[symbol], log.address));
      if (!token || log.args.value === zero) continue;
      payments.push({
        hash: log.transactionHash,
        logIndex: log.logIndex,
        from: log.args.from,
        amount: formatUnits(log.args.value, decimals[token]),
        token,
        blockNumber: Number(log.blockNumber),
        timestamp: log.blockTimestamp ? Number(log.blockTimestamp) * 1000 : null,
      });
    }
    if (fromBlock === zero) break;
    toBlock = fromBlock - BigInt(1);
  }
  return payments;
}

export type IncomingPayments = PaymentPage & { source: "explorer" | "network" };

// The explorer has the full history. If it is down, fall back to the recent blocks on the network.
export async function loadIncomingPayments(network: Network, to: Address): Promise<IncomingPayments> {
  try {
    return { ...(await fetchPaymentPage(network, to, null)), source: "explorer" };
  } catch {
    return { payments: await scanRecentPayments(network, to), cursor: null, source: "network" };
  }
}
