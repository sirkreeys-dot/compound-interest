import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { clearRememberedUrlsForTests, redactSecrets, rememberSecretUrl } from "../src/security/redact.js";

describe("configured RPC URLs are redacted", () => {
  it("strips an exact RPC URL that does not match the provider-name pattern", () => {
    const url = "https://rpc.example.test/path-key";
    rememberSecretUrl(url);
    try {
      const out = redactSecrets(`lookup failed ${url}/extra`);
      assert.equal(out.includes(url), false);
      assert.match(out, /\[REDACTED_URL\]/);
      assert.match(redactSecrets("https://example.test/plain"), /example\.test\/plain/);
    } finally {
      clearRememberedUrlsForTests();
    }
  });
});
