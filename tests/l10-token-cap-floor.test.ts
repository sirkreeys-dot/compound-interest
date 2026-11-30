import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertLiveSafety, loadAppConfig } from "../src/config.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("live floor keeps the per-token cap on", () => {
  it("refuses maxUsdPerToken 0 and accepts the committed 5", () => {
    const cfg = loadAppConfig(path.join(root, "config.example.yaml"));
    assert.doesNotThrow(() => assertLiveSafety(cfg));
    cfg.sizing.maxUsdPerToken = 0;
    assert.throws(() => assertLiveSafety(cfg), /maxUsdPerToken/);
    cfg.sizing.maxUsdPerToken = 5;
    assert.doesNotThrow(() => assertLiveSafety(cfg));
  });
});
