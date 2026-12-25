import { describe, it, expect } from "vitest";
import { decideClaim, type ChainObservation } from "../../supabase/functions/claim-web3-reward/verify";

const base: ChainObservation = {
  receipt: null,
  txKnown: false,
  headBlock: 1000,
  finalizedNonce: null,
  claimNonce: 7,
  secondsSinceSubmit: 30,
  requiredConfirmations: 15,
};

describe("Web3 claim verification", () => {
  it("confirms only a successful, matching transfer with enough confirmations", () => {
    const d = decideClaim({ ...base, receipt: { status: 1, blockNumber: 986, transferMatches: true } });
    expect(d).toEqual({ action: "confirm", blockNumber: 986, confirmations: 15 });
  });

  it("keeps waiting while a mined transfer has too few confirmations", () => {
    const d = decideClaim({ ...base, receipt: { status: 1, blockNumber: 995, transferMatches: true } });
    expect(d).toEqual({ action: "wait", confirmations: 6 });
  });

  it("refunds a transaction that reverted on chain, once it is final", () => {
    expect(decideClaim({ ...base, receipt: { status: 0, blockNumber: 900, transferMatches: false } }))
      .toEqual({ action: "refund", reason: "reverted_on_chain" });
    expect(decideClaim({ ...base, receipt: { status: 0, blockNumber: 999, transferMatches: false } }).action)
      .toBe("wait");
  });

  it("never confirms or refunds a mined transaction whose transfer does not match", () => {
    const d = decideClaim({ ...base, receipt: { status: 1, blockNumber: 900, transferMatches: false } });
    expect(d.action).toBe("review");
  });

  it("does not refund a transaction that is missing or still pending", () => {
    expect(decideClaim(base).action).toBe("wait");
    expect(decideClaim({ ...base, txKnown: true, finalizedNonce: 9, secondsSinceSubmit: 9999 }).action).toBe("wait");
    expect(decideClaim({ ...base, finalizedNonce: 7, secondsSinceSubmit: 9999 }).action).toBe("wait");
    expect(decideClaim({ ...base, finalizedNonce: 8, secondsSinceSubmit: 599 }).action).toBe("wait");
  });

  it("refunds a dropped transaction only after its nonce was used by another one", () => {
    expect(decideClaim({ ...base, finalizedNonce: 8, secondsSinceSubmit: 600 }))
      .toEqual({ action: "refund", reason: "dropped_nonce_consumed" });
  });
});
