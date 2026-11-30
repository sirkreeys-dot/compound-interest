import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { reconcilePendingSwaps } from "../src/store/reconcilePending.js";
import { Store } from "../src/store/db.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-crash-before-sign");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

function env(dir: string): EnvConfig {
  return {
    fomoApiKey: "",
    dryRun: true,
    solanaRpcUrl: "http://127.0.0.1",
    solanaPrivateKey: "",
    jupiterApiKey: "",
    baseRpcUrl: "",
    basePrivateKey: "",
    zeroXApiKey: "",
    telegramBotToken: "",
    telegramChatId: "",
    telegramAllowedUserIds: [],
    configPath: "",
    dataDir: dir,
    killSwitchPath: path.join(dir, "k"),
  };
}

describe("crash before sign", () => {
  it("abandons a pre_broadcast buy that the engine is not working on, once, and frees the budget", async () => {
    const dir = path.join(tmp, "crash");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    const sent: string[] = [];
    const tg = new TelegramNotifier("", "");
    tg.send = async (html: string) => {
      sent.push(html);
    };
    store.insertPendingSwap({
      id: "crashed",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
      notes: "pre_broadcast",
    });
    const run = () =>
      reconcilePendingSwaps({
        store,
        env: env(dir),
        cfg,
        tg,
        rpcUrl: "http://127.0.0.1",
        inProgressIds: new Set<string>(),
      });
    await run();
    await run();
    assert.equal(store.getPendingSwap("crashed")!.status, "failed");
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /not proven safe/);
    assert.equal(store.unresolvedBuyUsd(), 0);
    store.close();
  });

  it("keeps a buy the engine is inside, and a restart with an empty set abandons it once", async () => {
    const dir = path.join(tmp, "restart");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    const sent: string[] = [];
    const tg = new TelegramNotifier("", "");
    tg.send = async (html: string) => {
      sent.push(html);
    };
    store.insertPendingSwap({
      id: "working",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
      notes: "pre_broadcast",
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    });
    const base = {
      store,
      env: env(dir),
      cfg,
      tg,
      rpcUrl: "http://127.0.0.1",
    };
    await reconcilePendingSwaps({ ...base, inProgressIds: new Set(["working"]) });
    assert.equal(store.getPendingSwap("working")!.status, "pending_broadcast");
    assert.equal(sent.length, 0);
    assert.equal(store.unresolvedBuyUsd(), 2);
    await reconcilePendingSwaps({ ...base, inProgressIds: new Set<string>() });
    await reconcilePendingSwaps({ ...base, inProgressIds: new Set<string>() });
    assert.equal(store.getPendingSwap("working")!.status, "failed");
    assert.equal(sent.length, 1);
    assert.equal(store.unresolvedBuyUsd(), 0);
    store.close();
  });
});
