import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { lamportsReceivedByOwner } from "../src/ops/wallet.js";

describe("SOL received rent is only our accounts", () => {
  it("does not subtract a stranger account that closes in the same transaction", () => {
    const owner = "owner";
    const stranger = "stranger";
    const rent = 2_039_280;
    const received = lamportsReceivedByOwner({
      owner,
      accountKeys: [owner, stranger],
      preBalances: [1_000_000_000, rent],
      postBalances: [1_000_000_000 + 400_000_000 - 5_000, 0],
      feeLamports: 5_000,
      ownedAccountKeys: [owner],
    });
    assert.equal(received, 400_000_000n);
  });

  it("still removes rent from a token account we owned", () => {
    const owner = "owner";
    const ata = "ata";
    const rent = 2_039_280;
    const received = lamportsReceivedByOwner({
      owner,
      accountKeys: [owner, ata],
      preBalances: [1_000_000_000, rent],
      postBalances: [1_000_000_000 + 400_000_000 - 5_000 + rent, 0],
      feeLamports: 5_000,
      ownedAccountKeys: [owner, ata],
    });
    assert.equal(received, 400_000_000n);
  });
});
