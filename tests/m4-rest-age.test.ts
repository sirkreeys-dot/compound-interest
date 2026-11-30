import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { restBuyIsStale } from "../src/engine/filters.js";
import type { NormalizedAlert } from "../src/types.js";

function buy(ts: number | null): NormalizedAlert {
  return {
    eventId: "e",
    alertType: "buy",
    source: "rest",
    userId: "u",
    tradeId: null,
    swapId: null,
    traderHandle: "alpha",
    tokenSymbol: "T",
    tokenAddress: "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP",
    chain: "solana",
    chainId: null,
    tradeUsd: 100,
    usdValue: null,
    positionValueUsd: null,
    text: null,
    ts,
    txHash: null,
    marketCapUsd: null,
    raw: {},
  };
}

describe("REST buy age", () => {
  it("drops a buy older than the poll interval and keeps a fresh one, a sell, and a missing timestamp", () => {
    const now = Date.now();
    const maxAgeSec = 90;
    assert.equal(restBuyIsStale(buy(now - 91_000), now, maxAgeSec), true);
    assert.equal(restBuyIsStale(buy(Math.floor((now - 91_000) / 1000)), now, maxAgeSec), true);
    assert.equal(restBuyIsStale(buy(now - 10_000), now, maxAgeSec), false);
    assert.equal(restBuyIsStale(buy(null), now, maxAgeSec), false);
    assert.equal(restBuyIsStale({ ...buy(now - 86_400_000), alertType: "sell" }, now, maxAgeSec), false);
  });
});
