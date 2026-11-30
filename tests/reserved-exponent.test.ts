import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { formatReservedUsd, readReserved, stripReserved } from "../src/store/reservedNotes.js";
import { reconcilePendingSwaps } from "../src/store/reconcilePending.js";
import { Store } from "../src/store/db.js";
import type { OpenPosition } from "../src/types.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-reserved-exp");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

describe("reserved_usd exponent form", () => {
  it("reads 1e-7 as that number and writes a fixed decimal", () => {
    assert.equal(readReserved("reserved_raw=40 reserved_usd=1e-7").usd, 1e-7);
    assert.equal(formatReservedUsd(1e-7), "0.0000001");
    assert.equal(stripReserved("keep reserved_usd=1e-7 tail"), "keep tail");
  });

  it("restores an exponent reserved slice instead of treating it as 1 dollar", async () => {
    const dir = path.join(tmp, "restore");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    const pos: OpenPosition = {
      id: "p",
      traderUserId: "uid-1",
      traderHandle: "alpha",
      tradeId: null,
      chain: "solana",
      tokenAddress: MINT,
      tokenSymbol: "T",
      entryUsd: 2,
      sizeUsd: 2,
      remainingUsd: 1,
      quantityRaw: "60",
      entryPriceUsd: null,
      traderSizeAtEntryUsd: null,
      traderTokenAmountAtEntry: null,
      openedAt: new Date().toISOString(),
      sourceEventId: "p",
      status: "closing",
      isDryRun: false,
      realizedPnlUsd: 0,
    };
    store.insertPosition(pos);
    store.insertPendingSwap({
      id: "sell-exp",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sizeUsd: 1e-7,
      positionId: "p",
      notes: "reserved_raw=40 reserved_usd=1e-7",
    });
    store.updatePendingSwap("sell-exp", { status: "broadcast", txSignature: "sig-exp", blockhash: "dead" });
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
    await reconcilePendingSwaps({
      store,
      env,
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: null, err: { InstructionError: [0, "oops"] } }],
      isBlockhashValid: async () => false,
    });
    const after = store.getPosition("p")!;
    assert.equal(after.quantityRaw, "100");
    assert.ok(Math.abs(after.remainingUsd - (1 + 1e-7)) < 1e-12);
    store.close();
  });
});
