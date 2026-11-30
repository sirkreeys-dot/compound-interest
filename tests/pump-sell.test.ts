import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { SolanaExecutor } from "../src/execution/solana.js";
import { clearJupiterCacheForTests } from "../src/execution/jupiterLimit.js";
import { PriceService } from "../src/utils/prices.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";
const WSOL = "So11111111111111111111111111111111111111112";

function env(): EnvConfig {
  return {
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
    dataDir: path.join(root, "data", "test-pump-sell"),
    killSwitchPath: path.join(root, "data", "test-pump-sell", "k"),
    dryRunSolanaPubkey: "So11111111111111111111111111111111111111112",
  };
}

function order(label: string) {
  return {
    router: "metis",
    inAmount: "1000",
    outAmount: "1000",
    outUsdValue: 2,
    inUsdValue: 2,
    signatureFeeLamports: 5000,
    prioritizationFeeLamports: 0,
    rentFeeLamports: 0,
    routePlan: [{ swapInfo: { label } }],
  };
}

describe("pump.fun sells of a held token", () => {
  it("blocks a pump buy and a pump round-trip, and still sells", async () => {
    clearJupiterCacheForTests();
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    cfg.filters.tokenSafety = "off";
    const exec = new SolanaExecutor(env(), cfg, new PriceService({}));
    const original = globalThis.fetch;
    const calls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL) => {
      const u = String(url);
      calls.push(u);
      const label = u.includes("inputMint=" + MINT) ? "Pump.fun" : "Whirlpool";
      return new Response(JSON.stringify(order(label)), { status: 200 });
    }) as typeof fetch;
    try {
      const sell = await exec.sellToken({
        chain: "solana",
        sellToken: MINT,
        buyToken: WSOL,
        sellUsd: 2,
        sellAmountRaw: "1000",
        slippageBps: 100,
        dryRun: true,
      });
      assert.equal(sell.ok, true);

      calls.length = 0;
      const buy = await exec.buyToken({
        chain: "solana",
        sellToken: WSOL,
        buyToken: MINT,
        sellUsd: 2,
        sellAmountRaw: "1000",
        slippageBps: 100,
        dryRun: true,
      });
      assert.equal(buy.ok, false);
      assert.match(buy.error ?? "", /pump_fun: blocked/);
    } finally {
      globalThis.fetch = original;
      clearJupiterCacheForTests();
    }
  });
});
