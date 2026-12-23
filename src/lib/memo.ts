import {
  encodeAbiParameters,
  encodeFunctionData,
  erc20Abi,
  keccak256,
  parseAbi,
  parseUnits,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { NETWORKS } from "./networks";
import { AMOUNT_DECIMALS, type PaymentLink } from "./paymentLink";

// Arc's predeployed Memo contract, at the same address on testnet and mainnet.
// https://docs.arc.io/arc/references/contract-addresses#transaction-extensions
export const MEMO_ADDRESS: Address = "0x5294E9927c3306DcBaDb03fe70b92e01cCede505";

export const memoAbi = parseAbi([
  "function memo(address target, bytes data, bytes32 memoId, bytes memoData)",
  "error MemoFailed(bytes returnData)",
  "event Memo(address indexed sender, address indexed target, bytes32 callDataHash, bytes32 indexed memoId, bytes memo, uint256 memoIndex)",
]);

// The on-chain reference for a link. It covers every term of the request, so a link whose note or
// amount was edited after payment no longer matches that payment. The random ID keeps the hash
// from revealing the note. Links made before IDs existed have no reference.
export function linkMemoId(link: PaymentLink): Hash | null {
  if (!link.id) return null;
  const network = NETWORKS[link.network];
  return keccak256(
    encodeAbiParameters(
      [
        { type: "string" },
        { type: "uint256" },
        { type: "address" },
        { type: "address" },
        { type: "uint256" },
        { type: "string" },
        { type: "bytes16" },
      ],
      [
        "slip.v1",
        BigInt(network.chainId),
        network.tokens[link.token],
        link.to,
        parseUnits(link.amount, AMOUNT_DECIMALS),
        link.note,
        `0x${link.id}`,
      ],
    ),
  );
}

export const transferCallData = (to: Address, value: bigint): Hex =>
  encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, value] });
