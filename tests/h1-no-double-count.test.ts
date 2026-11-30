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
import { Store } from "../src/store/db.js";
import type { NormalizedAlert } from "../src/types.js";
import { KillSwitch } from "../src/utils/killswitch.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-h1-once");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";
const OTHER = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";

function env(dir: string): EnvConfig {
  return {
    fomoApiKey: "",
    dryRun: false,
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

function buy(eventId: string, token: string): NormalizedAlert {
  return {
    eventId,
    alertType: "buy",
    source: "feed",
    userId: "uid-1",
    tradeId: eventId,
    swapId: null,
    traderHandle: "alpha",
    tokenSymbol: "T",
    tokenAddress: token,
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
  };
}

describe("in-progress buy budget", () => {
  it("does not count one live buy as both reserved and pending", async () => {
    const dir = path.join(tmp, "overlap");
    fs.rmSync(dir, { recursive: true, force: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [{ handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] }];
    cfg.sizing.minTraderTradeUsd = 0;
    cfg.sizing.fixedUsd = 2;
    cfg.risk.cooldownSeconds = 0;
    cfg.risk.dailyBudgetUsd = 4;
    const store = new Store(dir);
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = {
      async buyToken(): Promise<SwapResult> {
        started++;
        if (started === 1) await gate;
        return { ok: true, dryRun: false, outAmountRaw: "10", outUsd: 2, inUsd: 2 };
      },
    };
    const engine = new CopyEngine(
      env(dir),
      cfg,
      store,
      {
        buy: () => fake.buyToken(),
        sell: async () => ({ ok: true, dryRun: true }),
        forChain: () => fake,
      } as unknown as ExecutionRouter,
      new KillSwitch(path.join(dir, "k")),
      new TelegramNotifier("", ""),
      watchlist,
    );
    const first = engine.handleAlert(buy("b1", MINT));
    const deadline = Date.now() + 2_000;
    while (started < 1) {
      if (Date.now() > deadline) throw new Error("first buy never reached the executor");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await engine.handleAlert(buy("b2", OTHER));
    release();
    await first;
    assert.equal(store.listSkips().some((row) => row.reason === "daily_budget"), false);
    watchlist.stop();
    store.close();
  });
});
