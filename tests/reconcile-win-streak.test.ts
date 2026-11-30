import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { recordRealizedLoss } from "../src/engine/bookedLoss.js";
import { Watchlist } from "../src/engine/watchlist.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { reconcilePendingSwaps } from "../src/store/reconcilePending.js";
import { Store } from "../src/store/db.js";
import type { OpenPosition } from "../src/types.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-reconcile-win");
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

describe("reconciled wins reset the streak", () => {
  it("hands a profitable confirmed sell to the streak as a win", async () => {
    const dir = path.join(tmp, "win");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    const wl = new Watchlist(cfg, null, undefined, store);
    await wl.start();
    recordRealizedLoss(wl, false, { traderUserId: "uid-1", traderHandle: "alpha" }, -1);
    assert.equal(store.getMeta("consec_loss:uid-1"), "1");
    const pos: OpenPosition = {
      id: "win",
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
      sourceEventId: "win",
      status: "open",
      isDryRun: false,
      realizedPnlUsd: 0,
    };
    store.insertPosition(pos);
    store.insertPendingSwap({
      id: "sell-win",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 2,
      positionId: "win",
      expectedOutRaw: "1500000000",
    });
    store.updatePendingSwap("sell-win", { status: "broadcast", txSignature: "sig-win", blockhash: "bh" });
    const booked: number[] = [];
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "finalized", err: null }],
      getWalletTokenAmount: async () => "0",
      getConfirmedSolLamports: async () => null,
      getSolUsd: async () => 2,
      onRealizedLoss: (p, pnl) => {
        booked.push(pnl);
        recordRealizedLoss(wl, false, p, pnl);
      },
    });
    assert.ok(Math.abs(booked[0]! - 1) < 1e-9);
    assert.equal(store.getMeta("consec_loss:uid-1"), "0");
    assert.ok(Math.abs(store.getDaily().realizedPnlUsd - 1) < 1e-9);
    wl.stop();
    store.close();
  });
});
