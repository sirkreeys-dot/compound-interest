import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../src/config.js";
import { Watchlist } from "../src/engine/watchlist.js";
import { Store } from "../src/store/db.js";
import type { OpenPosition } from "../src/types.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-m6");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

function closed(id: string): OpenPosition {
  return {
    id,
    traderUserId: "uid-2",
    traderHandle: "beta",
    tradeId: null,
    chain: "solana",
    tokenAddress: MINT,
    tokenSymbol: "T",
    entryUsd: 2,
    sizeUsd: 2,
    remainingUsd: 0,
    quantityRaw: "0",
    entryPriceUsd: null,
    traderSizeAtEntryUsd: null,
    traderTokenAmountAtEntry: null,
    openedAt: new Date().toISOString(),
    sourceEventId: id,
    status: "closed",
    isDryRun: false,
    realizedPnlUsd: -1,
  };
}

describe("cutoff traders are not re-picked", () => {
  it("skips a net-negative trader when the 3-loss switch chooses the next one", async () => {
    const dir = path.join(tmp, "pick");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    store.insertPosition(closed("c1"));
    store.insertPosition(closed("c2"));
    store.insertPosition(closed("c3"));
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [
      { handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] },
      { handle: "beta", userId: "uid-2", enabled: true, chains: ["solana"] },
      { handle: "gamma", userId: "uid-3", enabled: true, chains: ["solana"] },
    ];
    const wl = new Watchlist(cfg, null, undefined, store);
    await wl.start();
    assert.equal(wl.listActive().some((t) => t.userId === "uid-2"), false);
    wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    const switched = wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    assert.equal(switched.switched, true);
    assert.equal(wl.listActive().some((t) => t.userId === "uid-2"), false);
    assert.equal(wl.listActive().some((t) => t.userId === "uid-3"), true);
    wl.stop();
    store.close();
  });
});
