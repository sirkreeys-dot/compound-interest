import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { reconcilePendingSwaps } from "../src/store/reconcilePending.js";
import { Store } from "../src/store/db.js";
import type { OpenPosition } from "../src/types.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-h2-mismatch");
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

describe("partial sell wallet mismatch", () => {
  it("books the sold slice when the wallet is not the exact remainder", async () => {
    const dir = path.join(tmp, "off");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    const pos: OpenPosition = {
      id: "off",
      traderUserId: "uid-1",
      traderHandle: "alpha",
      tradeId: null,
      chain: "solana",
      tokenAddress: MINT,
      tokenSymbol: "T",
      entryUsd: 2,
      sizeUsd: 2,
      remainingUsd: 1.2,
      quantityRaw: "60",
      entryPriceUsd: null,
      traderSizeAtEntryUsd: null,
      traderTokenAmountAtEntry: null,
      openedAt: new Date().toISOString(),
      sourceEventId: "off",
      status: "open",
      isDryRun: false,
      realizedPnlUsd: 0,
    };
    store.insertPosition(pos);
    store.insertPendingSwap({
      id: "sell-off",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 0.8,
      positionId: "off",
      expectedOutRaw: "250000000",
      notes: "reserved_raw=40 reserved_usd=0.8",
    });
    store.updatePendingSwap("sell-off", { status: "broadcast", txSignature: "sig-off", blockhash: "bh" });
    const losses: number[] = [];
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "finalized", err: null }],
      getWalletTokenAmount: async () => "50",
      getConfirmedSolLamports: async () => null,
      getSolUsd: async () => 2,
      onRealizedLoss: (_p, loss) => losses.push(loss),
    });
    const after = store.getPosition("off")!;
    assert.equal(after.quantityRaw, "50");
    assert.ok(Math.abs(after.remainingUsd - 1) < 1e-9);
    assert.ok(Math.abs((after.realizedPnlUsd ?? 0) - -0.5) < 1e-9);
    assert.ok(Math.abs(store.getDaily().realizedPnlUsd - -0.5) < 1e-9);
    assert.equal(losses.length, 1);
    store.close();
  });
});
