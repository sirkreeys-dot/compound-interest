import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { CopyEngine } from "../src/engine/copy.js";
import { evaluateAlert } from "../src/engine/filters.js";
import { Watchlist } from "../src/engine/watchlist.js";
import type { ExecutionRouter } from "../src/execution/index.js";
import type { SwapRequest, SwapResult } from "../src/execution/types.js";
import { tokenBalanceRaw } from "../src/ops/wallet.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { reconcilePendingSwaps } from "../src/store/reconcilePending.js";
import { Store } from "../src/store/db.js";
import type { NormalizedAlert, OpenPosition } from "../src/types.js";
import { KillSwitch } from "../src/utils/killswitch.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-h1");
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

function pos(id: string, qty: string): OpenPosition {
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
    quantityRaw: qty,
    entryPriceUsd: null,
    traderSizeAtEntryUsd: 1000,
    traderTokenAmountAtEntry: null,
    openedAt: new Date().toISOString(),
    sourceEventId: id,
    status: "open",
    isDryRun: true,
    realizedPnlUsd: 0,
  };
}

describe("H1 pending swaps", () => {
  it("counts an unresolved buy against the daily budget", async () => {
    const dir = path.join(tmp, "budget");
    fs.rmSync(dir, { recursive: true, force: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    cfg.sizing.minTraderTradeUsd = 0;
    cfg.risk.cooldownSeconds = 0;
    const store = new Store(dir);
    store.insertPendingSwap({
      id: "buy-inflight",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 39,
    });
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    const blocked = evaluateAlert(
      {
        eventId: "b2",
        alertType: "buy",
        source: "feed",
        userId: "uid-1",
        tradeId: "b2",
        swapId: null,
        traderHandle: "alpha",
        tokenSymbol: "T",
        tokenAddress: MINT,
        chain: "solana",
        chainId: null,
        tradeUsd: 100,
        usdValue: 100,
        positionValueUsd: null,
        text: null,
        ts: Date.now(),
        txHash: null,
        marketCapUsd: null,
        raw: {},
      },
      { cfg, store, dryRun: false, paused: false, watchlist },
    );
    assert.equal(blocked.reason, "daily_budget");
    watchlist.stop();
    store.close();
  });

  it("alerts once when a confirmed swap has no wallet balance", async () => {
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
      id: "buy-conf",
      chain: "solana",
      side: "buy",
      tokenAddress: MINT,
      sizeUsd: 2,
    });
    store.updatePendingSwap("buy-conf", { status: "broadcast", txSignature: "sig-conf", blockhash: "bh" });
    const run = () =>
      reconcilePendingSwaps({
        store,
        env: env(dir),
        cfg,
        tg,
        rpcUrl: "http://127.0.0.1",
        getSignatureStatuses: async () => [{ confirmationStatus: "confirmed", err: null }],
        isBlockhashValid: async () => true,
        getWalletTokenAmount: async () => null,
      });
    await run();
    await run();
    assert.equal(sent.length, 1);
    assert.match(sent[0]!, /needs a wallet balance/);
    assert.equal(store.getPendingSwap("buy-conf")!.status, "unknown");
    store.close();
  });

  it("marks a successful sell pending row reconciled", async () => {
    const dir = path.join(tmp, "sell-ok");
    fs.rmSync(dir, { recursive: true, force: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    cfg.sizing.minTraderTradeUsd = 0;
    cfg.risk.cooldownSeconds = 0;
    const store = new Store(dir);
    store.insertPosition(pos("bag", "100"));
    store.insertPendingSwap({
      id: "sell-pend",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sizeUsd: 2,
      positionId: "bag",
    });
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    const fake = {
      async buyToken(): Promise<SwapResult> {
        return { ok: true, dryRun: true, outAmountRaw: "100", outUsd: 2, inUsd: 2 };
      },
      async sellToken(): Promise<SwapResult> {
        return { ok: true, dryRun: true, outUsd: 2, pendingId: "sell-pend" };
      },
    };
    const exec = {
      buy: (_c: string, r: Omit<SwapRequest, "chain">) => fake.buyToken(),
      sell: (_c: string, r: Omit<SwapRequest, "chain">) => fake.sellToken(),
      forChain: () => fake,
    } as unknown as ExecutionRouter;
    const engine = new CopyEngine(env(dir), cfg, store, exec, new KillSwitch(path.join(dir, "k")), new TelegramNotifier("", ""), watchlist);
    const sell: NormalizedAlert = {
      eventId: "s1",
      alertType: "sell",
      source: "feed",
      userId: "uid-1",
      tradeId: "s1",
      swapId: null,
      traderHandle: "alpha",
      tokenSymbol: "T",
      tokenAddress: MINT,
      chain: "solana",
      chainId: null,
      tradeUsd: 1000,
      usdValue: 1000,
      positionValueUsd: null,
      text: null,
      ts: Date.now(),
      txHash: null,
      marketCapUsd: null,
      raw: {},
    };
    await engine.handleAlert(sell);
    assert.equal(store.getPendingSwap("sell-pend")!.status, "reconciled");
    watchlist.stop();
    store.close();
  });

  it("reopens the remainder of a closing position after a partial in-flight sell", () => {
    const dir = path.join(tmp, "partial");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const row = pos("part", "100");
    row.status = "closing";
    store.insertPosition(row);
    store.insertPendingSwap({
      id: "sell-part",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sizeUsd: 1,
      inAmountRaw: "40",
      positionId: "part",
    });
    store.updatePendingSwap("sell-part", { status: "broadcast", txSignature: "sig-part" });
    assert.equal(store.resetStuckClosing(), 1);
    const after = store.getPosition("part")!;
    assert.equal(after.status, "dry_open");
    assert.equal(after.quantityRaw, "60");
    assert.match(store.getPendingSwap("sell-part")!.notes ?? "", /reserved_raw=40/);
    store.close();
  });

  it("reads a wallet token balance with getTokenAccountsByOwner", async () => {
    const owner = Keypair.generate().publicKey;
    const mint = Keypair.generate().publicKey;
    const data = Buffer.alloc(165);
    data.writeBigUInt64LE(7n, 64);
    const raw = await tokenBalanceRaw({
      rpcUrl: "http://127.0.0.1",
      owner: owner.toBase58(),
      mint: mint.toBase58(),
      getTokenAccountsByOwner: async () => ({ value: [{ account: { data } }] }),
    });
    assert.equal(raw, "7");
    assert.equal(await tokenBalanceRaw({ rpcUrl: "http://127.0.0.1", owner: "", mint: mint.toBase58() }), null);
  });
});
