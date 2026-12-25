// Pure decision logic for a claim that has been broadcast.
// No Deno or network imports here: it is unit-tested from src/test.

export interface ChainObservation {
  /** Receipt of the claim's transaction, or null when the chain has none. */
  receipt: null | {
    /** 1 = executed, 0 = reverted */
    status: 0 | 1;
    blockNumber: number;
    /** A Transfer log from the token contract with the exact sender, recipient and value. */
    transferMatches: boolean;
  };
  /** The node still knows the transaction (waiting in the mempool). */
  txKnown: boolean;
  headBlock: number;
  /** Treasury nonce at (head - requiredConfirmations); null when it could not be read. */
  finalizedNonce: number | null;
  /** Nonce the claim's transaction was signed with. */
  claimNonce: number | null;
  /** Seconds since the transaction was signed. */
  secondsSinceSubmit: number;
  requiredConfirmations: number;
}

export type ClaimDecision =
  | { action: "confirm"; blockNumber: number; confirmations: number }
  | { action: "refund"; reason: string }
  | { action: "review"; reason: string }
  | { action: "wait"; confirmations: number };

/** A dropped transaction is only refunded after this long, so a lagging node cannot trigger it. */
export const MIN_SECONDS_BEFORE_DROP_REFUND = 600;

export function decideClaim(o: ChainObservation): ClaimDecision {
  if (o.receipt) {
    const confirmations = Math.max(0, o.headBlock - o.receipt.blockNumber + 1);
    if (confirmations < o.requiredConfirmations) {
      return { action: "wait", confirmations };
    }
    if (o.receipt.status === 0) {
      return { action: "refund", reason: "reverted_on_chain" };
    }
    if (!o.receipt.transferMatches) {
      // Mined and successful, but not the transfer we expect: never auto-refund, never confirm.
      return { action: "review", reason: "transfer_log_mismatch" };
    }
    return { action: "confirm", blockNumber: o.receipt.blockNumber, confirmations };
  }

  if (o.txKnown) return { action: "wait", confirmations: 0 };

  // No receipt and the node does not know the transaction. It can only be declared dead when
  // another transaction has used its nonce deep enough in the chain: then it can never be mined.
  if (
    o.claimNonce !== null &&
    o.finalizedNonce !== null &&
    o.finalizedNonce > o.claimNonce &&
    o.secondsSinceSubmit >= MIN_SECONDS_BEFORE_DROP_REFUND
  ) {
    return { action: "refund", reason: "dropped_nonce_consumed" };
  }

  return { action: "wait", confirmations: 0 };
}
