import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { CopyEngine } from "../src/engine/copy.js";
import { Watchlist } from "../src/engine/watchlist.js";
import type { ExecutionRouter } from "../src/execution/index.js";
import type { SwapRequest, SwapResult } from "../src/execution/types.js";
import { TelegramNotifier } from "../src/notify/telegram.js";
import { Store } from "../src/store/db.js";
import type { NormalizedAlert } from "../src/types.js";
import { KillSwitch } from "../src/utils/killswitch.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = path.join(root, "data", "test-partial-streak");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";

function alert(over: Partial<NormalizedAlert>): NormalizedAlert {
  return {
    eventId: "ev",
    alertType: "buy",
    source: "feed",
    userId: "uid-1",
    tradeId: "t1",
    swapId: null,
    traderHandle: "alpha",
    tokenSymbol: "TOK",
    tokenAddress: MINT,
    chain: "solana",
    chainId: 1399811149,
    tradeUsd: 1000,
    usdValue: 1000,
    positionValueUsd: 1000,
    text: null,
    ts: Date.now(),
    txHash: null,
    marketCapUsd: null,
    raw: {},
    ...over,
  };
}

describe("partial sells feed the streak", () => {
  it("counts a losing partial and lets a winning partial reset it", async () => {
    const dir = path.join(tmp, "half");
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.traderSource = "manual";
    cfg.traders = [
      { handle: "alpha", userId: "uid-1", enabled: true, chains: ["solana"] },
      { handle: "beta", userId: "uid-2", enabled: true, chains: ["solana"] },
    ];
    cfg.sizing.minTraderTradeUsd = 0;
    cfg.risk.cooldownSeconds = 0;
    const env: EnvConfig = {
      fomoApiKey: "",
      dryRun: true,
      solanaRpcUrl: "http://127.0.0.1:1",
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
    let outUsd = 0;
    const fake = {
      async buyToken(req: SwapRequest): Promise<SwapResult> {
        return { ok: true, dryRun: req.dryRun, outAmountRaw: "1000000", outUsd: req.sellUsd, quoteSummary: "buy" };
      },
      async sellToken(req: SwapRequest): Promise<SwapResult> {
        return { ok: true, dryRun: req.dryRun, outAmountRaw: "1", outUsd, quoteSummary: "sell" };
      },
    };
    const store = new Store(dir);
    const watchlist = new Watchlist(cfg, null, undefined, store);
    await watchlist.start();
    const exec = {
      buy: (_c: string, r: Omit<SwapRequest, "chain">) => fake.buyToken({ ...r, chain: "solana" }),
      sell: (_c: string, r: Omit<SwapRequest, "chain">) => fake.sellToken({ ...r, chain: "solana" }),
    } as unknown as ExecutionRouter;
    const engine = new CopyEngine(env, cfg, store, exec, new KillSwitch(env.killSwitchPath), new TelegramNotifier("", ""), watchlist);
    await engine.handleAlert(alert({ eventId: "buy" }));
    await engine.handleAlert(alert({ eventId: "sell-loss", tradeId: "t2", alertType: "sell", tradeUsd: 100 }));
    const open = store.listOpen({ includeDryRun: true });
    assert.equal(open.length, 1);
    assert.equal(store.getMeta("consec_loss:uid-1"), "1");
    outUsd = 10;
    await engine.handleAlert(alert({ eventId: "sell-win", tradeId: "t3", alertType: "sell", tradeUsd: 100 }));
    assert.equal(store.getMeta("consec_loss:uid-1"), "0");
    store.close();
  });
});
