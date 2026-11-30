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
const tmp = path.join(root, "data", "test-h1-presign");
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

describe("pre-signature buy alerts", () => {
  it("skips a buy that is still inside its broadcast and alerts an abandoned one once", async () => {
    const dir = path.join(tmp, "once");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    const sent: string[] = [];
    const tg = new TelegramNotifier("", "");
    tg.send = async (html: string) => {
      sent.push(html);
    };
    store.insertPendingSwap({
      id: "live",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
      notes: "pre_broadcast",
    });
    store.insertPendingSwap({
      id: "abandoned",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
      createdAt: new Date(Date.now() - 120_000).toISOString(),
    });
    const run = () =>
      reconcilePendingSwaps({
        store,
        env: env(dir),
        cfg,
        tg,
        rpcUrl: "http://127.0.0.1",
      });
    await run();
    await run();
    assert.equal(store.getPendingSwap("live")!.status, "pending_broadcast");
    assert.equal(store.getPendingSwap("abandoned")!.status, "unresolved");
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /not proven safe/);
    store.close();
  });
});
