import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  evaluateTopHolder,
  holderAmountsExcludingPools,
  inspectSolanaMint,
  knownPoolHolderAddresses,
} from "../src/security/tokenSafety.js";

const MINT = "6863YfxMrFZhKidtv7oCcfoL2s6hvnfp7cSnBoKMp1dP";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

function parsed(extensions: Array<{ extension: string; state?: unknown }>) {
  return async () => ({
    owner: TOKEN_2022,
    parsed: {
      parsed: {
        type: "mint",
        info: { mintAuthority: null, freezeAuthority: null, supply: "10000", extensions },
      },
    },
  });
}

describe("mint extensions and holder concentration", () => {
  it("fails closed when the mint account is not jsonParsed", async () => {
    const raw = await inspectSolanaMint("http://127.0.0.1", MINT, {
      mode: "block",
      getParsedAccountInfo: async () => ({ owner: TOKEN_2022, parsed: Buffer.alloc(82) }),
    });
    assert.equal(raw.blocked, true);
    assert.equal(raw.blockReason, "inspect_failed");
    assert.equal(raw.transferFeeBps, undefined);
  });

  it("blocks a pausable mint, an active fee authority, and a mint close authority", async () => {
    const paused = await inspectSolanaMint("http://127.0.0.1", MINT, {
      mode: "block",
      getParsedAccountInfo: parsed([{ extension: "pausableConfig" }]),
    });
    assert.equal(paused.blockReason, "pausable");
    const fee = await inspectSolanaMint("http://127.0.0.1", MINT, {
      mode: "block",
      maxTransferFeeBps: 10_000,
      getParsedAccountInfo: parsed([
        {
          extension: "transferFeeConfig",
          state: {
            transferFeeConfigAuthority: "FeeAuth11111111111111111111111111111111111",
            newerTransferFee: { transferFeeBasisPoints: 0 },
          },
        },
      ]),
    });
    assert.equal(fee.blockReason, "transfer_fee_authority");
    const close = await inspectSolanaMint("http://127.0.0.1", MINT, {
      mode: "block",
      getParsedAccountInfo: parsed([
        { extension: "mintCloseAuthority", state: { closeAuthority: "CloseAuth11111111111111111111111111111111" } },
      ]),
    });
    assert.equal(close.blockReason, "mint_close_authority");
  });

  it("ignores a pool account and blocks the top 10 wallets", () => {
    const exclude = knownPoolHolderAddresses(MINT);
    assert.ok(exclude.size >= 2);
    const pool = [...exclude][0]!;
    const picked = holderAmountsExcludingPools(
      [
        { address: pool, amount: "9000" },
        { address: "wallet-a", amount: "400" },
        { address: "wallet-b", amount: "300" },
      ],
      exclude,
    );
    assert.equal(picked?.top, 400n);
    const single = evaluateTopHolder({
      maxTopHolderBps: 9000,
      topAmount: picked!.top,
      supply: 10_000n,
      fetchFailed: false,
    });
    assert.equal(single.blocked, false);
    const crowd = evaluateTopHolder({
      maxTopHolderBps: 9000,
      maxTop10HolderBps: 9500,
      topAmount: picked!.top,
      top10Amount: 9600n,
      supply: 10_000n,
      fetchFailed: false,
    });
    assert.equal(crowd.blocked, true);
    assert.match(crowd.detail, /maxTop10HolderBps 9500/);
  });
});
