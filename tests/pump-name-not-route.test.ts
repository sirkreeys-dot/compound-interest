import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mentionsPump } from "../src/security/pump.js";

describe("pump text match", () => {
  it("does not treat a token name as a pump route", () => {
    assert.equal(
      mentionsPump({
        tokenSymbol: "pump.fun cat",
        routePlan: [{ swapInfo: { label: "Whirlpool" } }],
      }),
      false,
    );
    assert.equal(mentionsPump({ routePlan: [{ swapInfo: { label: "Pump.fun" } }] }), true);
  });
});
