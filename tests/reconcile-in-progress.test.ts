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
const tmp = path.join(root, "data", "test-in-progress");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

describe("in-progress buys use pending state", () => {
  it("leaves an old pre_broadcast buy alone and alerts a finished one with no signature once", async () => {
    const dir = path.join(tmp, "state");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    const sent: string[] = [];
    const tg = new TelegramNotifier("", "");
    tg.send = async (html: string) => {
      sent.push(html);
    };
    store.insertPendingSwap({
      id: "still",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
      notes: "pre_broadcast",
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    });
    store.insertPendingSwap({
      id: "done",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
      createdAt: new Date().toISOString(),
    });
    const env: EnvConfig = {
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
    const run = () =>
      reconcilePendingSwaps({ store, env, cfg, tg, rpcUrl: "http://127.0.0.1" });
    await run();
    await run();
    assert.equal(store.getPendingSwap("still")!.status, "pending_broadcast");
    assert.equal(store.getPendingSwap("done")!.status, "unresolved");
    assert.equal(sent.length, 1);
    store.close();
  });
});
