import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../src/config.js";
import { recordRealizedLoss } from "../src/engine/bookedLoss.js";
import { Watchlist } from "../src/engine/watchlist.js";
import { Store } from "../src/store/db.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-booked-loss");

describe("one loss recorder", () => {
  it("counts a loss and ignores a zero", async () => {
    const dir = path.join(tmp, "one");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    const wl = new Watchlist(cfg, null, undefined, store);
    await wl.start();
    const pos = { traderUserId: "uid-1", traderHandle: "alpha" };
    recordRealizedLoss(wl, false, pos, 0);
    assert.equal(store.getMeta("consec_loss:uid-1"), null);
    recordRealizedLoss(wl, false, pos, -1);
    assert.equal(store.getMeta("consec_loss:uid-1"), "1");
    wl.stop();
    store.close();
  });
});
