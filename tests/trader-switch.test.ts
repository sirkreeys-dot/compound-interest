import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../src/config.js";
import type { AppConfig, OpenPosition } from "../src/types.js";
import { Watchlist } from "../src/engine/watchlist.js";
import type { FomoRestClient } from "../src/fomo/client.js";
import { Store } from "../src/store/db.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-switch");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

function cfgWith(traders: AppConfig["traders"]): AppConfig {
  const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
  cfg.traderSource = "manual";
  cfg.traders = traders;
  return cfg;
}

function openBag(id: string): OpenPosition {
  return {
    id,
    traderUserId: "uid-1",
    traderHandle: "alpha",
    tradeId: null,
    chain: "solana",
    tokenAddress: MINT,
    tokenSymbol: "T",
    entryUsd: 2,
    sizeUsd: 2,
    remainingUsd: 2,
    quantityRaw: "100",
    entryPriceUsd: null,
    traderSizeAtEntryUsd: null,
    traderTokenAmountAtEntry: null,
    openedAt: new Date().toISOString(),
    sourceEventId: id,
    status: "open",
    isDryRun: true,
    realizedPnlUsd: 0,
  };
}

describe("consecutive trader switch", () => {
  it("3 losses trigger a switch", async () => {
    const dir = path.join(tmp, "switch");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    store.insertPosition(openBag("bag"));
    const wl = new Watchlist(
      cfgWith([
        { handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] },
        { handle: "beta", userId: "uid-2", enabled: true, chains: ["solana"] },
      ]),
      null,
      undefined,
      store,
    );
    const notes: string[] = [];
    wl.setSwitchHooks({ notify: (text) => notes.push(text) });
    await wl.start();
    assert.equal(wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -0.4 }).switched, false);
    assert.equal(wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -0.2 }).streak, 2);
    const switched = wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -0.1 });
    assert.equal(switched.switched, true);
    assert.equal(switched.paused, false);
    assert.equal(wl.listActive().some((t) => t.userId === "uid-1"), false);
    assert.equal(wl.listActive().some((t) => t.userId === "uid-2"), true);
    assert.match(notes[0] ?? "", /Old: alpha/);
    assert.match(notes[0] ?? "", /New: beta/);
    assert.match(notes[0] ?? "", /3 consecutive/);
    assert.equal(store.getPosition("bag")!.status, "open");
    wl.stop();
    store.close();
  });

  it("a win in between resets the count", async () => {
    const dir = path.join(tmp, "reset");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const wl = new Watchlist(
      cfgWith([
        { handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] },
        { handle: "beta", userId: "uid-2", enabled: true, chains: ["solana"] },
      ]),
      null,
      undefined,
      store,
    );
    await wl.start();
    wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    assert.equal(wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: 0.4 }).streak, 0);
    const again = wl.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    assert.equal(again.streak, 1);
    assert.equal(again.switched, false);
    assert.equal(wl.listActive().some((t) => t.userId === "uid-1"), true);
    wl.stop();
    store.close();
  });

  it("cooldown respected", async () => {
    const dir = path.join(tmp, "cool");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = cfgWith([
      { handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] },
      { handle: "beta", userId: "uid-2", enabled: true, chains: ["solana"] },
    ]);
    const first = new Watchlist(cfg, null, undefined, store);
    await first.start();
    first.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    first.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    first.noteConsecutiveClose({ userId: "uid-1", handle: "alpha", pnlUsd: -1 });
    first.stop();
    const restarted = new Watchlist(cfg, null, undefined, store);
    await restarted.start();
    assert.equal(restarted.listActive().some((t) => t.userId === "uid-1"), false);
    assert.equal(restarted.listActive().some((t) => t.userId === "uid-2"), true);
    restarted.stop();
    store.setMeta("cooldown_until:uid-1", new Date(Date.now() - 60_000).toISOString());
    const later = new Watchlist(cfg, null, undefined, store);
    await later.start();
    assert.equal(later.listActive().some((t) => t.userId === "uid-1"), true);
    later.stop();
    store.close();
  });

  it("empty leaderboard pauses the bot", async () => {
    const dir = path.join(tmp, "empty");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "leaderboard";
    const rest = { getJson: async () => ({ traders: [] }) } as unknown as FomoRestClient;
    const wl = new Watchlist(cfg, rest, undefined, store);
    let paused = "";
    const notes: string[] = [];
    wl.setSwitchHooks({
      pause: (reason) => {
        paused = reason;
      },
      notify: (text) => notes.push(text),
    });
    await wl.start();
    assert.equal(wl.listActive().length, 0);
    assert.equal(paused, "no_eligible_trader");
    assert.match(notes.join("\n"), /No eligible trader/);
    wl.stop();
    store.close();
  });
});
