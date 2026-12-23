import { erc20Abi, isAddressEqual, keccak256, parseEventLogs, type Address, type Hash, type Log } from "viem";
import { MEMO_ADDRESS, memoAbi, transferCallData } from "./memo";

export type ReceiptLike = {
  status: "success" | "reverted";
  logs: Log[];
};

export type Expected = {
  token: Address;
  to: Address;
  value: bigint;
  // The link's on-chain reference, or null for links made before references existed.
  memoId: Hash | null;
};

// True when Arc's Memo contract itself logged that it made this exact transfer for this link.
// Anyone can attach any reference to any call, so the reference alone proves nothing.
export function findPayingMemos(logs: Log[], expected: Expected) {
  const callDataHash = keccak256(transferCallData(expected.to, expected.value));
  return parseEventLogs({ abi: memoAbi, eventName: "Memo", logs, strict: true }).filter(
    (log) =>
      isAddressEqual(log.address, MEMO_ADDRESS) &&
      isAddressEqual(log.args.target, expected.token) &&
      log.args.memoId === expected.memoId &&
      log.args.callDataHash === callDataHash,
  );
}

// A payment counts only if the token contract itself logged an exact transfer to the recipient,
// and, for links with a reference, that transfer was made for this link.
export function receiptPaysLink(receipt: ReceiptLike, expected: Expected): boolean {
  if (receipt.status !== "success") return false;

  const transfers = parseEventLogs({
    abi: erc20Abi,
    eventName: "Transfer",
    logs: receipt.logs,
    strict: true,
  }).filter(
    (log) =>
      isAddressEqual(log.address, expected.token) &&
      isAddressEqual(log.args.to, expected.to) &&
      log.args.value === expected.value,
  );
  if (!expected.memoId) return transfers.length > 0;

  return findPayingMemos(receipt.logs, expected).some((memo) =>
    transfers.some((transfer) => isAddressEqual(transfer.args.from, memo.args.sender)),
  );
}
