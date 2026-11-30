import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig } from "../src/config.js";
import { Watchlist } from "../src/engine/watchlist.js";
import type { FomoRestClient } from "../src/fomo/client.js";
import { Store } from "../src/store/db.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-m7");

describe("empty leaderboard", () => {
  it("keeps the previous traders when a later response is empty", async () => {
    const dir = path.join(tmp, "keep");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "leaderboard";
    let empty = false;
    const rest = {
      getJson: async () =>
        empty
          ? { traders: [] }
          : { traders: [{ userId: "uid-1", handle: "alpha", rank: 1 }] },
    } as unknown as FomoRestClient;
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
    assert.equal(wl.listActive().length, 1);
    assert.equal(paused, "");
    empty = true;
    const change = await wl.refresh("interval");
    assert.equal(change.removed.length, 0);
    assert.equal(wl.listActive().some((t) => t.userId === "uid-1"), true);
    assert.equal(paused, "");
    assert.match(notes.join("\n"), /Kept the previous/);
    wl.stop();
    store.close();
  });
});
