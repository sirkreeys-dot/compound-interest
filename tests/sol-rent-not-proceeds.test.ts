import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lamportsReceivedByOwner } from "../src/ops/wallet.js";

describe("SOL received excludes closed-account rent", () => {
  it("does not treat an emptied token account as swap proceeds", () => {
    const owner = "owner";
    const ata = "ata";
    const rent = 2_039_280n;
    const received = lamportsReceivedByOwner({
      owner,
      accountKeys: [owner, ata],
      preBalances: [1_000_000_000, Number(rent)],
      postBalances: [1_000_000_000 + 400_000_000 - 5_000 + Number(rent), 0],
      feeLamports: 5_000,
    });
    assert.equal(received, 400_000_000n);
  });
});
