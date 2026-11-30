import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

describe("guard coverage includes Jupiter /execute", () => {
  it("calls assertLiveAllowed in the same function before the execute post", () => {
    const text = fs.readFileSync(path.join(root, "src/execution/solana.ts"), "utf8");
    const at = text.indexOf("`${JUP_BASE}/execute`");
    assert.ok(at > 0);
    const before = text.slice(0, at);
    const fnStart = Math.max(before.lastIndexOf("private async swap"), before.lastIndexOf("async swap"));
    const body = text.slice(fnStart, at);
    const guard = body.lastIndexOf("assertLiveAllowed(");
    assert.ok(guard > 0);
    assert.match(body.slice(guard), /assertLiveAllowed\(\);\s*const execRes = await jupiterFetch\(\s*$/);
  });
});
