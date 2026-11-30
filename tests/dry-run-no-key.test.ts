import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair } from "@solana/web3.js";
import { loadAppConfig, type EnvConfig } from "../src/config.js";
import { SolanaExecutor } from "../src/execution/solana.js";
import { PriceService } from "../src/utils/prices.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUB = "So11111111111111111111111111111111111111112";

function env(secret: string): EnvConfig {
  return {
    fomoApiKey: "",
    dryRun: true,
    solanaRpcUrl: "http://127.0.0.1:1",
    solanaPrivateKey: secret,
    jupiterApiKey: "",
    baseRpcUrl: "",
    basePrivateKey: "",
    zeroXApiKey: "",
    telegramBotToken: "",
    telegramChatId: "",
    telegramAllowedUserIds: [],
    configPath: "",
    dataDir: path.join(root, "data", "test-no-key"),
    killSwitchPath: path.join(root, "data", "test-no-key", "k"),
    dryRunSolanaPubkey: PUB,
  };
}

describe("dry-run does not decode SOLANA_PRIVATE_KEY", () => {
  it("ignores a configured secret unless live trading is enabled", () => {
    const prev = process.env.DRY_RUN;
    const owner = Keypair.generate();
    const secret = JSON.stringify(Array.from(owner.secretKey));
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    fs.mkdirSync(path.join(root, "data", "test-no-key"), { recursive: true });
    try {
      process.env.DRY_RUN = "true";
      const dry = new SolanaExecutor(env(secret), cfg, new PriceService({}));
      assert.equal(dry.ready(), false);
      assert.equal(dry.publicKey(), null);
      assert.notEqual(dry.walletPubkey(), owner.publicKey.toBase58());

      process.env.DRY_RUN = "false";
      const live = new SolanaExecutor({ ...env(secret), dryRun: false }, cfg, new PriceService({}));
      assert.equal(live.ready(), true);
      assert.equal(live.publicKey(), owner.publicKey.toBase58());
    } finally {
      if (prev === undefined) delete process.env.DRY_RUN;
      else process.env.DRY_RUN = prev;
    }
  });
});
