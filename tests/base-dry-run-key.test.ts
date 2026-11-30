import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { BaseExecutor } from "../src/execution/base.js";
import type { EnvConfig } from "../src/config.js";
import { loadAppConfig } from "../src/config.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PriceService } from "../src/utils/prices.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("Base dry-run does not decode the key", () => {
  it("builds with a key present and never turns that key into an address", () => {
    const prev = process.env.DRY_RUN;
    process.env.DRY_RUN = "true";
    try {
      const env = {
        fomoApiKey: "",
        dryRun: true,
        solanaRpcUrl: "http://127.0.0.1",
        solanaPrivateKey: "",
        jupiterApiKey: "",
        baseRpcUrl: "http://127.0.0.1",
        basePrivateKey: "not-a-key",
        zeroXApiKey: "",
        telegramBotToken: "",
        telegramChatId: "",
        telegramAllowedUserIds: [],
        configPath: "",
        dataDir: path.join(root, "data", "test-base-dry"),
        killSwitchPath: path.join(root, "data", "test-base-dry", "k"),
      } satisfies EnvConfig;
      const exec = new BaseExecutor(env, loadAppConfig(path.join(root, "config.example.yaml")), new PriceService(env));
      assert.equal(exec.address(), `0x${"11".repeat(20)}`);
    } finally {
      if (prev === undefined) delete process.env.DRY_RUN;
      else process.env.DRY_RUN = prev;
    }
  });
});
