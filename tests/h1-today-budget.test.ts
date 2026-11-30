import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../src/config.js";
import { evaluateAlert } from "../src/engine/filters.js";
import { Watchlist } from "../src/engine/watchlist.js";
import { Store } from "../src/store/db.js";
import type { NormalizedAlert } from "../src/types.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-h1-today");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

function buy(eventId: string): NormalizedAlert {
  return {
    eventId,
    alertType: "buy",
    source: "feed",
    userId: "uid-1",
    tradeId: eventId,
    swapId: null,
    traderHandle: "alpha",
    tokenSymbol: "T",
    tokenAddress: MINT,
    chain: "solana",
    chainId: null,
    tradeUsd: 100,
    usdValue: 100,
    positionValueUsd: null,
    text: null,
    ts: Date.now(),
    txHash: null,
    marketCapUsd: null,
    raw: {},
  };
}

describe("today's unresolved buys", () => {
  it("does not charge yesterday's pending buy against today's budget", async () => {
    const dir = path.join(tmp, "old");
    fs.rmSync(dir, { recursive: true, force: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    cfg.sizing.minTraderTradeUsd = 0;
    cfg.risk.cooldownSeconds = 0;
    const store = new Store(dir);
    store.insertPendingSwap({
      id: "yesterday",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 39,
      createdAt: new Date(Date.now() - 2 * 24 * 3600_000).toISOString(),
    });
    assert.equal(store.unresolvedBuyUsd(), 0);
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    const result = evaluateAlert(buy("today"), { cfg, store, dryRun: false, paused: false, watchlist });
    assert.notEqual(result.reason, "daily_budget");
    assert.equal(result.ok, true);
    watchlist.stop();
    store.close();
  });
});
