import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JupiterLimiter, jupiterFetch } from "../src/execution/jupiterLimit.js";

describe("Jupiter /execute is not retried", () => {
  it("posts a signed execute once when the response is a 500", async () => {
    let calls = 0;
    const limiter = new JupiterLimiter(100);
    const res = await jupiterFetch(
      "https://api.jup.ag/swap/v2/execute",
      { method: "POST", body: "{\"signedTransaction\":\"abc\"}" },
      {
        priority: "sell",
        limiter,
        retry429: false,
        fetchImpl: (async () => {
          calls++;
          return new Response("no", { status: 500 });
        }) as typeof fetch,
      },
    );
    assert.equal(res.status, 500);
    assert.equal(calls, 1);
  });
});
