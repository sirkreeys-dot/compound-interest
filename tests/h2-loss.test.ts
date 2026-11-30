import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { CopyEngine } from "../src/engine/copy.js";
import { Watchlist } from "../src/engine/watchlist.js";
import type { ExecutionRouter } from "../src/execution/index.js";
import type { SwapResult } from "../src/execution/types.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { reconcilePendingSwaps } from "../src/store/reconcilePending.js";
import { lamportsReceivedByOwner } from "../src/ops/wallet.js";
import { Store } from "../src/store/db.js";
import type { NormalizedAlert, OpenPosition } from "../src/types.js";
import { KillSwitch } from "../src/utils/killswitch.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-h2");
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

function bag(id: string): OpenPosition {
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
    traderSizeAtEntryUsd: 1000,
    traderTokenAmountAtEntry: null,
    openedAt: new Date().toISOString(),
    sourceEventId: id,
    status: "dry_open",
    isDryRun: true,
    realizedPnlUsd: 0,
  };
}

describe("H2 realized losses", () => {
  it("books a write-off as a loss toward the streak and the cutoff", async () => {
    const dir = path.join(tmp, "writeoff");
    fs.rmSync(dir, { recursive: true, force: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [
      { handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] },
      { handle: "beta", userId: "uid-2", enabled: true, chains: ["solana"] },
    ];
    const store = new Store(dir);
    store.insertPosition(bag("w1"));
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    const engine = new CopyEngine(
      env(dir),
      cfg,
      store,
      { forChain: () => null } as unknown as ExecutionRouter,
      new KillSwitch(path.join(dir, "k")),
      new TelegramNotifier("", ""),
      watchlist,
    );
    await engine.writeOffToken(MINT);
    assert.equal(store.getPosition("w1")!.status, "dry_written_off");
    assert.equal(store.getPosition("w1")!.realizedPnlUsd, -2);
    assert.equal(store.getDaily().paperRealizedPnlUsd, -2);
    assert.equal(store.getMeta("consec_loss:uid-1"), "1");
    assert.equal(watchlist.listActive().some((t) => t.userId === "uid-1"), true);
    store.insertPosition(bag("w2"));
    store.insertPosition(bag("w3"));
    await engine.writeOffToken(MINT);
    assert.equal(watchlist.listActive().some((t) => t.userId === "uid-1"), false);
    assert.equal(watchlist.listActive().some((t) => t.userId === "uid-2"), true);
    watchlist.stop();
    store.close();
  });

  it("treats a missing sell USD as a loss", async () => {
    const dir = path.join(tmp, "unknown-exit");
    fs.rmSync(dir, { recursive: true, force: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    cfg.sizing.minTraderTradeUsd = 0;
    cfg.risk.cooldownSeconds = 0;
    const store = new Store(dir);
    store.insertPosition(bag("u1"));
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    const fake = {
      async sellToken(): Promise<SwapResult> {
        return { ok: true, dryRun: true };
      },
    };
    const engine = new CopyEngine(
      env(dir),
      cfg,
      store,
      {
        buy: async () => ({ ok: true, dryRun: true }),
        sell: async () => fake.sellToken(),
        forChain: () => fake,
      } as unknown as ExecutionRouter,
      new KillSwitch(path.join(dir, "k")),
      new TelegramNotifier("", ""),
      watchlist,
    );
    const sell: NormalizedAlert = {
      eventId: "s-unknown",
      alertType: "sell",
      source: "feed",
      userId: "uid-1",
      tradeId: "s-unknown",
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
    assert.equal(store.getDaily().paperRealizedPnlUsd, -2);
    assert.equal(store.getMeta("consec_loss:uid-1"), "1");
    watchlist.stop();
    store.close();
  });

  it("books a reconciled zero-balance sell as a loss", async () => {
    const dir = path.join(tmp, "recon-sell");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    store.insertPosition({ ...bag("r1"), status: "open", isDryRun: false });
    store.insertPendingSwap({
      id: "sell-zero",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 2,
      positionId: "r1",
    });
    store.updatePendingSwap("sell-zero", { status: "broadcast", txSignature: "sig-zero", blockhash: "bh" });
    const losses: number[] = [];
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "finalized", err: null }],
      isBlockhashValid: async () => false,
      getWalletTokenAmount: async () => "0",
      onRealizedLoss: (_pos, loss) => losses.push(loss),
    });
    assert.equal(store.getPosition("r1")!.realizedPnlUsd, -2);
    assert.equal(store.getDaily().realizedPnlUsd, -2);
    assert.deepEqual(losses, [-2]);
    store.close();
  });

  it("values a confirmed sell from the SOL received, then the quote", async () => {
    const owner = "owner";
    assert.equal(
      lamportsReceivedByOwner({
        owner,
        accountKeys: [owner],
        preBalances: [1_000_000_000],
        postBalances: [1_400_000_000],
        feeLamports: 5_000,
      }),
      400_005_000n,
    );
    const dir = path.join(tmp, "proceeds");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    store.insertPosition({ ...bag("r2"), status: "open", isDryRun: false });
    store.insertPendingSwap({
      id: "sell-sol",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 2,
      positionId: "r2",
      expectedOutRaw: "500000000",
    });
    store.updatePendingSwap("sell-sol", { status: "broadcast", txSignature: "sig-sol", blockhash: "bh" });
    const losses: number[] = [];
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "finalized", err: null }],
      getWalletTokenAmount: async () => "0",
      getConfirmedSolLamports: async () => 1_000_000_000n,
      getSolUsd: async () => 2,
      onRealizedLoss: (_pos, loss) => losses.push(loss),
    });
    assert.equal(store.getPosition("r2")!.realizedPnlUsd, 0);
    assert.equal(store.getDaily().realizedPnlUsd, 0);
    assert.deepEqual(losses, []);
    store.close();

    const dirQuote = path.join(tmp, "quote");
    fs.rmSync(dirQuote, { recursive: true, force: true });
    const quoted = new Store(dirQuote);
    quoted.insertPosition({ ...bag("r3"), status: "open", isDryRun: false });
    quoted.insertPendingSwap({
      id: "sell-quote",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 2,
      positionId: "r3",
      expectedOutRaw: "500000000",
    });
    quoted.updatePendingSwap("sell-quote", { status: "broadcast", txSignature: "sig-quote", blockhash: "bh" });
    const quoteLosses: number[] = [];
    await reconcilePendingSwaps({
      store: quoted,
      env: env(dirQuote),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "confirmed", err: null }],
      getWalletTokenAmount: async () => "0",
      getConfirmedSolLamports: async () => null,
      getSolUsd: async () => 2,
      onRealizedLoss: (_pos, loss) => quoteLosses.push(loss),
    });
    assert.equal(quoted.getPosition("r3")!.realizedPnlUsd, -1);
    assert.deepEqual(quoteLosses, [-1]);
    quoted.close();
  });

  it("books a reconciled partial sell in proportion to the tokens sold", async () => {
    const dir = path.join(tmp, "partial");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    store.insertPosition({ ...bag("p1"), status: "open", isDryRun: false, quantityRaw: "100", remainingUsd: 2 });
    store.insertPendingSwap({
      id: "sell-part",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 1,
      positionId: "p1",
    });
    store.updatePendingSwap("sell-part", { status: "broadcast", txSignature: "sig-part", blockhash: "bh" });
    const losses: number[] = [];
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "finalized", err: null }],
      getWalletTokenAmount: async () => "50",
      onRealizedLoss: (_pos, loss) => losses.push(loss),
    });
    const pos = store.getPosition("p1")!;
    assert.equal(pos.quantityRaw, "50");
    assert.equal(pos.remainingUsd, 1);
    assert.equal(pos.realizedPnlUsd, -1);
    assert.equal(store.getDaily().realizedPnlUsd, -1);
    assert.deepEqual(losses, [-1]);
    assert.equal(pos.status, "open");
    store.close();
  });

  it("books the reserved slice when a partial sell already reduced the position", async () => {
    const dir = path.join(tmp, "reserved-slice");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    store.insertPosition({
      ...bag("slice"),
      status: "open",
      isDryRun: false,
      quantityRaw: "60",
      remainingUsd: 1.2,
    });
    store.insertPendingSwap({
      id: "sell-slice",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 0.8,
      positionId: "slice",
      expectedOutRaw: "250000000",
      notes: "reserved_raw=40 reserved_usd=0.8",
    });
    store.updatePendingSwap("sell-slice", { status: "broadcast", txSignature: "sig-slice", blockhash: "bh" });
    const losses: number[] = [];
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "finalized", err: null }],
      getWalletTokenAmount: async () => "60",
      getConfirmedSolLamports: async () => null,
      getSolUsd: async () => 2,
      onRealizedLoss: (_pos, loss) => losses.push(loss),
    });
    const pos = store.getPosition("slice")!;
    assert.equal(pos.quantityRaw, "60");
    assert.ok(Math.abs(pos.remainingUsd - 1.2) < 1e-9);
    assert.ok(Math.abs((pos.realizedPnlUsd ?? 0) - -0.3) < 1e-9);
    assert.ok(Math.abs(store.getDaily().realizedPnlUsd - -0.3) < 1e-9);
    assert.equal(losses.length, 1);
    assert.ok(Math.abs(losses[0]! - -0.3) < 1e-9);
    assert.equal(store.getPendingSwap("sell-slice")!.status, "reconciled");
    store.close();
  });

  it("keeps the reserved slice when a sell is unknown, and restores it if the sell expires", async () => {
    const dir = path.join(tmp, "keep-notes");
    fs.rmSync(dir, { recursive: true, force: true });
    const store = new Store(dir);
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    store.insertPosition({
      ...bag("kept"),
      status: "open",
      isDryRun: false,
      quantityRaw: "60",
      remainingUsd: 1.2,
    });
    store.insertPendingSwap({
      id: "sell-kept",
      chain: "solana",
      side: "sell",
      tokenAddress: MINT,
      sellToken: MINT,
      sizeUsd: 0.8,
      positionId: "kept",
      notes: "reserved_raw=40 reserved_usd=0.8",
    });
    store.updatePendingSwap("sell-kept", {
      status: "broadcast",
      txSignature: "sig-kept",
      blockhash: "bh-kept",
    });
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [null],
      isBlockhashValid: async () => true,
      getWalletTokenAmount: async () => "60",
    });
    const notes = store.getPendingSwap("sell-kept")!.notes ?? "";
    assert.match(notes, /reserved_raw=40/);
    assert.match(notes, /reserved_usd=0\.8/);
    assert.match(notes, /do not retry/);
    assert.equal(store.getPosition("kept")!.quantityRaw, "60");
    await reconcilePendingSwaps({
      store,
      env: env(dir),
      cfg,
      tg: new TelegramNotifier("", ""),
      rpcUrl: "http://127.0.0.1",
      getSignatureStatuses: async () => [{ confirmationStatus: "confirmed", err: { InstructionError: [0, "Custom"] } }],
      isBlockhashValid: async () => false,
      getWalletTokenAmount: async () => "60",
    });
    const restored = store.getPosition("kept")!;
    assert.equal(restored.quantityRaw, "100");
    assert.ok(Math.abs(restored.remainingUsd - 2) < 1e-9);
    store.close();
  });
});
