/**
 * Solana swaps via Jupiter Swap API v2: GET /order (+ optional POST /execute).
 * LIVE path: validate order → simulate balances → pending ledger → sign → execute.
 */
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { randomUUID } from "node:crypto";
import type { EnvConfig } from "../config.js";
import { validateJupiterOrder } from "../security/jupiterTx.js";
import {
  accountKeysFromLoadedMessage,
  inspectSwapInstructions,
} from "../security/programAllowlist.js";
import { assertLiveAllowed, liveTradingEnabled } from "../security/dryRunGuard.js";
import { mentionsPump } from "../security/pump.js";
import { jupiterFetch, type JupiterPriority } from "./jupiterLimit.js";
import { EXECUTE_TIMEOUT_MS, QUOTE_TIMEOUT_MS, fetchRetry, fetchTimeout, isLoopbackRpc, rpcConnection, withRpcFailover } from "../utils/http.js";
import { afterBlockhashCheck, outAmountDiverged, sameMessageBytes } from "../security/simGap.js";
import { enforcedOverheadCap, overheadRejection, sumOverheadLamports } from "../security/overhead.js";
import {
  ROUND_TRIP_ACCOUNT_CAPS,
  altAddressesFromSwapBodies,
  compileRoundTripForSim,
  instructionsFromSwapBody,
  nextSimAction,
  quoteFailureReason,
  roundTripSellAmount,
  sellSimLogLine,
  sellSimReasonFromRpc,
  sellSimVerdict,
  type SellSimReason,
  type SwapInstructionsBody,
} from "../security/sellSim.js";
import { evaluateFakeLiquidity, evaluateQuoteDepth, jupiterImpactBps, bestSolanaPair } from "../security/fakeLiquidity.js";
import { redactSecrets } from "../security/redact.js";
import { simulateAndValidateSwap } from "../security/simulateSwap.js";
import { roundTripWithFeeRejection } from "../security/roundTrip.js";
import {
  evaluateLiquidity,
  evaluateTopHolder,
  annotateHolderOwners,
  holderAmountsExcludingPools,
  knownPoolHolderAddresses,
  fetchLargestHolderAmount,
  inspectSolanaMint,
  mintInspectionUnavailable,
  isPublicSolanaRpc,
  type TokenSafetyMode,
} from "../security/tokenSafety.js";
import { closeEmptyTokenAccount } from "./closeAta.js";
import type { Store } from "../store/db.js";
import type { AppConfig } from "../types.js";
import { log } from "../utils/logger.js";
import { usdToTokenRaw } from "../utils/money.js";
import type { PriceService } from "../utils/prices.js";
import type { Executor, SwapRequest, SwapResult } from "./types.js";

const JUP_BASE = "https://api.jup.ag/swap/v2";
const JUP_IX = "https://api.jup.ag/swap/v1";

/** Start both promises before awaiting either. Safety never signs; /order never signs. */
/** Reject a buy unless Jupiter reported an input USD value inside the cap plus a small tolerance. */
export function jupiterInUsdAllowed(
  inUsd: number | null | undefined,
  maxUsdPerTrade: number,
  toleranceBps: number,
): boolean {
  if (inUsd == null || !(inUsd > 0) || !Number.isFinite(inUsd)) return false;
  const cap = maxUsdPerTrade * (1 + Math.max(0, toleranceBps) / 10_000);
  return inUsd <= cap;
}

export function parallelSafetyAndOrder<A, B>(
  safety: () => Promise<A>,
  order: () => Promise<B>,
): Promise<[A, B]> {
  return Promise.all([safety(), order()]);
}

export interface JupiterOrder {
  transaction?: string | null;
  requestId?: string;
  outAmount?: string;
  inAmount?: string;
  inputMint?: string;
  outputMint?: string;
  outUsdValue?: number;
  inUsdValue?: number;
  slippageBps?: number;
  taker?: string | null;
  otherAmountThreshold?: string;
  errorCode?: number;
  errorMessage?: string;
  router?: string;
  signatureFeeLamports?: number;
  prioritizationFeeLamports?: number;
  rentFeeLamports?: number;
}

export interface RouteProvider {
  order(opts: {
    inputMint: string;
    outputMint: string;
    amount: string;
    slippageBps: number;
    taker: string | null;
  }): Promise<{ ok: true; order: JupiterOrder } | { ok: false; error: string }>;
}

export class SolanaExecutor implements Executor {
  readonly chain = "solana" as const;
  private readonly keypair: Keypair | null;
  private readonly apiKey: string;
  private readonly cfg: AppConfig;
  private readonly prices: PriceService;
  private readonly rpcUrl: string;
  private readonly store: Store | null;
  /** Public taker for DRY_RUN sell simulation. Never a signing key. */
  private readonly dryRunPubkey: string;
  /** Out amount of the buy leg inside the last round-trip simulation quote. */
  private roundTripBuyOut: string | null = null;
  private readonly allowLoopback: boolean;
  private readonly secondaryRpc: string | undefined;
  private routeProvider: RouteProvider | null = null;

  constructor(env: EnvConfig, cfg: AppConfig, prices: PriceService, store: Store | null = null) {
    this.cfg = cfg;
    this.apiKey = env.jupiterApiKey;
    this.prices = prices;
    this.rpcUrl = env.solanaRpcUrl;
    this.secondaryRpc = env.solanaRpcUrlSecondary;
    this.allowLoopback = env.solanaAllowLoopback === true;
    this.store = store;
    this.dryRunPubkey = env.dryRunSolanaPubkey ?? "";
    if (liveTradingEnabled() && env.solanaPrivateKey) {
      try {
        this.keypair = Keypair.fromSecretKey(bs58.decode(env.solanaPrivateKey));
      } catch {
        try {
          const arr = JSON.parse(env.solanaPrivateKey) as number[];
          this.keypair = Keypair.fromSecretKey(Uint8Array.from(arr));
        } catch {
          log.error("Invalid SOLANA_PRIVATE_KEY (need base58 or JSON byte array)");
          this.keypair = null;
        }
      }
    } else {
      this.keypair = null;
    }
  }

  ready(): boolean {
    return this.keypair !== null;
  }

  publicKey(): string | null {
    return this.keypair?.publicKey.toBase58() ?? null;
  }

  async buyToken(req: SwapRequest): Promise<SwapResult> {
    const sellToken = this.cfg.quote.preferStableBuys
      ? this.cfg.quote.solanaStable
      : this.cfg.quote.solanaNative;
    return this.swap({ ...req, sellToken, buyToken: req.buyToken }, "buy");
  }

  /** Close the empty ATA for `mint` and reclaim rent. Live Solana only. */
  async reclaimRent(mint: string): Promise<{ ok: boolean; rentLamports?: number; error?: string }> {
    assertLiveAllowed();
    if (!this.keypair) return { ok: false, error: "no keypair" };
    const result = await closeEmptyTokenAccount({
      rpcUrl: this.rpcUrl,
      owner: this.keypair,
      mint,
    });
    return {
      ok: result.ok,
      rentLamports: result.rentLamports,
      error: result.closed ? undefined : result.error,
    };
  }

  async sellToken(req: SwapRequest): Promise<SwapResult> {
    return this.swap(
      {
        ...req,
        sellToken: req.sellToken,
        buyToken: this.cfg.quote.solanaNative,
      },
      "sell",
    );
  }

  /** Test and local-validator harnesses inject a route. Production leaves this unset. */
  setRouteProvider(provider: RouteProvider | null): void {
    this.routeProvider = provider;
  }

  /** Signing pubkey, when a key is configured. The secret is not returned. */
  walletPubkey(): string | null {
    return this.keypair?.publicKey.toBase58() ?? null;
  }

  private rpcUnusable(): boolean {
    return isLoopbackRpc(this.rpcUrl) && !this.allowLoopback;
  }

  private rpcUrls(): string[] {
    return [this.rpcUrl, this.secondaryRpc].filter((url): url is string => !!url);
  }

  private async requestOrder(opts: {
    inputMint: string;
    outputMint: string;
    amount: string;
    slippageBps: number;
    taker: string | null;
    priority?: JupiterPriority;
  }): Promise<{ ok: true; order: JupiterOrder } | { ok: false; error: string }> {
    if (this.routeProvider) return this.routeProvider.order(opts);
    const params = new URLSearchParams({
      inputMint: opts.inputMint,
      outputMint: opts.outputMint,
      amount: opts.amount,
      slippageBps: String(opts.slippageBps),
    });
    if (opts.taker) params.set("taker", opts.taker);
    const priority = opts.priority ?? "buy";
    const orderRes = await jupiterFetch(`${JUP_BASE}/order?${params}`, { method: "GET" }, {
      apiKey: this.apiKey,
      priority,
      retry429: priority !== "sell",
    });
    if (!orderRes.ok) {
      const t = await orderRes.text();
      return {
        ok: false,
        error: redactSecrets(`Jupiter /order ${orderRes.status}: ${t.slice(0, 200)}`),
      };
    }
    const order = (await orderRes.json()) as JupiterOrder;
    // Buys and the buy-side round-trip quote stay blocked. A sell of a token we already hold may exit through pump.fun.
    if ((opts.priority ?? "buy") !== "sell" && mentionsPump(order)) {
      return { ok: false, error: "pump_fun: blocked (fail closed)" };
    }
    return { ok: true, order };
  }

  private reportedFees(order: JupiterOrder): number | null {
    if (order.signatureFeeLamports == null && order.prioritizationFeeLamports == null) return null;
    return (order.signatureFeeLamports ?? 0) + (order.prioritizationFeeLamports ?? 0);
  }

  /** Quoted rent + signature + priority fee, in integer lamports, under the hard cap. */
  private quotedOverheadError(order: JupiterOrder): string | null {
    const cap = enforcedOverheadCap(this.cfg.risk.simMaxOverheadLamports);
    const summed = sumOverheadLamports({
      rentFeeLamports: order.rentFeeLamports,
      signatureFeeLamports: order.signatureFeeLamports,
      prioritizationFeeLamports: order.prioritizationFeeLamports,
    });
    if (!summed.ok) return summed.error;
    return overheadRejection(summed.total, cap);
  }

  /** Log every sell-sim outcome. A skip is not a pass; live skips refuse the buy. */
  private finishSellSim(reason: SellSimReason, live: boolean, detail: string): string | null {
    const line = sellSimLogLine(reason, live, detail);
    const { outcome, refuseBuy } = sellSimVerdict(reason, live);
    if (outcome === "passed") log.info(line);
    else if (outcome === "skipped") log.warn(line);
    else log.error(line);
    return refuseBuy ? line : null;
  }

  /**
   * maxChaseBps is the max gap between USD spent and quote USD out
   * (impact + fees). Alerts do not carry a token price, so this is not
   * "price moved vs the signal".
   */
  private chaseError(sellUsd: number, outUsd: number | undefined): string | null {
    if (!(this.cfg.risk.maxChaseBps > 0) || !(sellUsd > 0) || outUsd == null || !(outUsd > 0)) {
      return null;
    }
    const lossBps = Math.round((1 - outUsd / sellUsd) * 10_000);
    if (lossBps > this.cfg.risk.maxChaseBps) {
      return `chase_limit: quote loss ${lossBps}bps > maxChaseBps ${this.cfg.risk.maxChaseBps}`;
    }
    return null;
  }

  /** Signing key in live mode, otherwise the configured DRY_RUN public address. */
  private simulationTaker(): string | null {
    if (this.keypair) return this.keypair.publicKey.toBase58();
    return this.dryRunPubkey || null;
  }

  /** TransferFeeConfig from the mint. A missing read refuses the buy. */
  private async transferFeeForRoundTrip(
    mint: string,
  ): Promise<{ ok: true; bps: number } | { ok: false; error: string }> {
    if (this.rpcUnusable()) {
      return { ok: false, error: "round_trip: mint inspection unavailable (fail closed)" };
    }
    const opts = {
      mode: "block" as const,
      blockFreezeAuthority: false,
      blockTransferHooks: false,
      blockMintAuthority: false,
      maxTransferFeeBps: 10_000,
      transferFeePolicy: "off" as const,
    };
    let finding = await inspectSolanaMint(this.rpcUrl, mint, opts);
    if (finding.transferFeeBps == null && this.secondaryRpc) {
      finding = await inspectSolanaMint(this.secondaryRpc, mint, opts);
    }
    if (
      finding.transferFeeBps == null ||
      finding.blockReason === "inspect_failed" ||
      finding.blockReason === "mint_not_found"
    ) {
      return {
        ok: false,
        error: `round_trip: transfer fee unreadable (${finding.blockReason ?? "missing"}) (fail closed)`,
      };
    }
    return { ok: true, bps: finding.transferFeeBps };
  }

  private async roundTripError(
    buyToken: string,
    outAmount: string | undefined,
    minOutAmount: string | null,
    buyAmountRaw: string,
    sellUsd: number,
    live: boolean,
  ): Promise<string | null> {
    const max = this.cfg.filters.roundTripMaxLossBps ?? 0;
    if (!(max > 0)) return null;
    const sellAmount = roundTripSellAmount(outAmount, minOutAmount);
    if (!sellAmount) {
      return this.finishSellSim("no_route", live, "missing buy out amount");
    }
    // No taker: /order refuses a sell transaction, and sometimes the quote, when the
    // wallet does not already hold the token. The USD check does not need a taker.
    const quoted = await this.requestOrder({
      inputMint: buyToken,
      outputMint: this.cfg.quote.solanaNative,
      amount: sellAmount,
      slippageBps: this.cfg.risk.maxSlippageBps,
      taker: null,
    });
    if (!quoted.ok) return this.finishSellSim(quoteFailureReason(quoted.error), live, quoted.error);
    let outUsd =
      quoted.order.outUsdValue != null && quoted.order.outUsdValue > 0
        ? quoted.order.outUsdValue
        : null;
    if (outUsd == null && quoted.order.outAmount) {
      const valued = await this.prices.rawOutToUsd({
        chain: "solana",
        buyToken: this.cfg.quote.solanaNative,
        outAmountRaw: quoted.order.outAmount,
        quoteOutUsdValue: quoted.order.outUsdValue,
      });
      outUsd = valued?.usd ?? null;
    }
    const fee = await this.transferFeeForRoundTrip(buyToken);
    if (!fee.ok) return this.finishSellSim("high_tax", live, fee.error);
    const quoteErr = roundTripWithFeeRejection(sellUsd, outUsd, fee.bps, max);
    if (quoteErr) return this.finishSellSim("high_tax", live, quoteErr);
    const depth = await this.quoteDepthError(
      buyToken,
      jupiterImpactBps((quoted.order as { priceImpactPct?: number | string }).priceImpactPct),
    );
    if (depth) return this.finishSellSim("high_tax", live, depth);
    const taker = this.simulationTaker();
    if (!taker) {
      return this.finishSellSim(
        "no_public_key",
        live,
        "set DRY_RUN_SOLANA_PUBKEY to a public address; the quote is not a pass",
      );
    }
    const built = await this.buildInstructionRoundTrip({
      buyMint: buyToken,
      buyAmountRaw,
      sellAmountRaw: sellAmount,
      taker,
    });
    if (!built.ok) {
      const reason: SellSimReason =
        quoteFailureReason(built.error) === "rate_limited"
          ? "rate_limited"
          : built.code === "no_sell_quote" || built.code === "no_buy_quote"
            ? "no_route"
            : "sim_error";
      return this.finishSellSim(reason, live, `${built.code}: ${built.error}`);
    }
    let sim = await this.simulateCompiledRoundTrip(built.tx, taker, [buyToken, this.cfg.quote.solanaNative]);
    if (nextSimAction(sim.reason, 0) === "requote") {
      log.warn(`sell_sim re-quote once reason=sim_inconclusive detail=${sim.detail}`);
      const again = await this.buildInstructionRoundTrip({
        buyMint: buyToken,
        buyAmountRaw,
        sellAmountRaw: sellAmount,
        taker,
      });
      if (!again.ok) {
        const reason: SellSimReason =
          quoteFailureReason(again.error) === "rate_limited" ? "rate_limited" : "sim_error";
        return this.finishSellSim(reason, live, `${again.code}: ${again.error}`);
      }
      sim = await this.simulateCompiledRoundTrip(again.tx, taker, [buyToken, this.cfg.quote.solanaNative]);
    }
    return this.finishSellSim(sim.reason, live, sim.detail);
  }

  private async quoteDepthError(mint: string, sellImpactBps: number | null): Promise<string | null> {
    const minLiq = this.cfg.filters.minLiquidityUsd ?? 0;
    const maxImpact = this.cfg.filters.fakeLiquidityImpactBps ?? 0;
    if (!(minLiq > 0) || !(maxImpact > 0)) return null;
    let liquidityUsd: number | null = null;
    try {
      const res = await fetchRetry(
        `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`,
        {},
        { timeoutMs: QUOTE_TIMEOUT_MS, retries: 2 },
      );
      if (res.ok) {
        const body = (await res.json()) as unknown;
        liquidityUsd = bestSolanaPair(body)?.liquidityUsd ?? null;
      }
    } catch {
      liquidityUsd = null;
    }
    const judged = evaluateQuoteDepth({
      minLiquidityUsd: minLiq,
      liquidityUsd,
      maxImpactBps: maxImpact,
      sellImpactBps,
    });
    return judged.blocked ? judged.detail : null;
  }

  /**
   * Buy and sell instructions from Jupiter /swap/v1/swap-instructions.
   * That endpoint builds instructions for a public key without checking that the
   * wallet already holds the input token. /order will not return a sell transaction
   * in that case. The sell amount is the buy's minimum out. Nothing is signed.
   */
  private async buildInstructionRoundTrip(opts: {
    buyMint: string;
    buyAmountRaw: string;
    sellAmountRaw: string;
    taker: string;
  }): Promise<{ ok: true; tx: VersionedTransaction } | { ok: false; code: string; error: string }> {
    const native = this.cfg.quote.solanaNative;
    let lastError = "round trip was not built";
    for (const maxAccounts of ROUND_TRIP_ACCOUNT_CAPS) {
      const buyQuote = await this.swapQuoteV1(native, opts.buyMint, opts.buyAmountRaw, maxAccounts);
      if (!buyQuote.ok) return { ok: false, code: "no_buy_quote", error: buyQuote.error };
      const buyOut = (buyQuote.quote as { outAmount?: string }).outAmount;
      this.roundTripBuyOut = buyOut && /^\d+$/.test(buyOut) ? buyOut : null;
      const sellQuote = await this.swapQuoteV1(opts.buyMint, native, opts.sellAmountRaw, maxAccounts);
      if (!sellQuote.ok) return { ok: false, code: "no_sell_quote", error: sellQuote.error };
      const buyIxs = await this.swapInstructions(buyQuote.quote, opts.taker);
      if (!buyIxs.ok) return { ok: false, code: "no_sell_instructions", error: buyIxs.error };
      const sellIxs = await this.swapInstructions(sellQuote.quote, opts.taker);
      if (!sellIxs.ok) return { ok: false, code: "no_sell_instructions", error: sellIxs.error };
      const tables = await this.loadAltAddresses(altAddressesFromSwapBodies([buyIxs.body, sellIxs.body]));
      if (!tables.ok) return { ok: false, code: "bundle_unavailable", error: tables.error };
      try {
        const { tx } = compileRoundTripForSim({
          buyIxs: instructionsFromSwapBody(buyIxs.body),
          sellIxs: instructionsFromSwapBody(sellIxs.body),
          payer: new PublicKey(opts.taker),
          lookupTables: tables.tables,
          recentBlockhash: new PublicKey(opts.taker).toBase58(),
          outputMint: new PublicKey(opts.buyMint),
        });
        return { ok: true, tx };
      } catch (e) {
        lastError = e instanceof Error ? e.message : String(e);
      }
    }
    return { ok: false, code: "bundle_unavailable", error: lastError };
  }

  private async swapQuoteV1(
    inputMint: string,
    outputMint: string,
    amount: string,
    maxAccounts?: number,
  ): Promise<{ ok: true; quote: unknown } | { ok: false; error: string }> {
    const params = new URLSearchParams({
      inputMint,
      outputMint,
      amount,
      slippageBps: String(this.cfg.risk.maxSlippageBps),
    });
    if (maxAccounts != null) params.set("maxAccounts", String(maxAccounts));
    try {
      const res = await jupiterFetch(`${JUP_IX}/quote?${params}`, { method: "GET" }, {
        apiKey: this.apiKey,
        priority: "buy",
      });
      if (!res.ok) {
        const t = await res.text();
        return { ok: false, error: redactSecrets(`Jupiter quote ${res.status}: ${t.slice(0, 180)}`) };
      }
      const quote = await res.json();
      if (mentionsPump(quote)) return { ok: false, error: "pump_fun: blocked (fail closed)" };
      return { ok: true, quote };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async swapInstructions(
    quote: unknown,
    userPublicKey: string,
  ): Promise<{ ok: true; body: SwapInstructionsBody } | { ok: false; error: string }> {
    try {
      const res = await jupiterFetch(
        `${JUP_IX}/swap-instructions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            quoteResponse: quote,
            userPublicKey,
            wrapAndUnwrapSol: true,
            dynamicComputeUnitLimit: true,
          }),
        },
        { apiKey: this.apiKey, priority: "buy" },
      );
      if (!res.ok) {
        const t = await res.text();
        return { ok: false, error: redactSecrets(`Jupiter swap-instructions ${res.status}: ${t.slice(0, 180)}`) };
      }
      const parsed = (await res.json()) as SwapInstructionsBody;
      if (mentionsPump(parsed)) return { ok: false, error: "pump_fun: blocked (fail closed)" };
      return { ok: true, body: parsed };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async loadAltAddresses(
    addresses: string[],
  ): Promise<
    { ok: true; tables: import("@solana/web3.js").AddressLookupTableAccount[] } | { ok: false; error: string }
  > {
    const unique = [...new Set(addresses)];
    if (!unique.length) return { ok: true, tables: [] };
    if (this.rpcUnusable()) {
      return { ok: false, error: "cannot load address lookup tables" };
    }
    try {
      const conn = rpcConnection(this.rpcUrl);
      const tables = [];
      for (const addr of unique) {
        const got = await conn.getAddressLookupTable(new PublicKey(addr));
        if (!got.value) return { ok: false, error: `lookup table ${addr} missing` };
        tables.push(got.value);
      }
      return { ok: true, tables };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  /** Simulate the combined buy-then-sell. Never signs or broadcasts. */
  private async simulateCompiledRoundTrip(
    tx: VersionedTransaction,
    taker: string,
    mints: string[],
  ): Promise<{ reason: SellSimReason; detail: string }> {
    const payer = new PublicKey(taker);
    const guarded = await this.guardSwapTx(tx, payer, mints);
    if (!guarded.ok) return { reason: "allowlist", detail: guarded.error };
    if (this.rpcUnusable()) {
      return { reason: "no_rpc", detail: "loopback RPC cannot simulate the bundled sell" };
    }
    try {
      const conn = rpcConnection(this.rpcUrl);
      const sim = await conn.simulateTransaction(tx, {
        sigVerify: false,
        replaceRecentBlockhash: true,
      });
      if (mentionsPump(sim.value?.logs ?? [])) {
        return { reason: "allowlist", detail: "pump_fun: blocked (fail closed)" };
      }
      const reason = sellSimReasonFromRpc(sim.value);
      if (reason === "simulated") return { reason, detail: "buy-then-sell simulation succeeded" };
      if (reason === "no_balance") {
        return { reason, detail: "simulation could not fund the buy; not a pass" };
      }
      if (reason === "sim_error") return { reason, detail: "null simulation response" };
      if (reason === "sim_inconclusive") {
        return { reason, detail: `non-honeypot simulation error ${JSON.stringify(sim.value?.err)}` };
      }
      return { reason: "honeypot", detail: JSON.stringify(sim.value?.err) };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      const reason: SellSimReason = /abort|timeout/i.test(msg) ? "timeout" : "sim_error";
      return { reason, detail: msg };
    }
  }

  private feeFields(
    order: JupiterOrder,
    req: SwapRequest,
    side: "buy" | "sell",
  ): Pick<SwapResult, "inUsd" | "feeLamports" | "rentLamports" | "solInLamports" | "solOutLamports"> {
    const fees = this.reportedFees(order);
    const native = this.cfg.quote.solanaNative;
    const solIn =
      side === "buy" && req.sellToken === native ? (order.inAmount ?? undefined) : undefined;
    const solOut =
      side === "sell" && req.buyToken === native ? (order.outAmount ?? undefined) : undefined;
    return {
      inUsd: order.inUsdValue != null && order.inUsdValue > 0 ? order.inUsdValue : undefined,
      feeLamports: fees ?? undefined,
      rentLamports:
        order.rentFeeLamports != null && order.rentFeeLamports > 0
          ? order.rentFeeLamports
          : undefined,
      solInLamports: solIn,
      solOutLamports: solOut,
    };
  }

  private async checkTokenSafety(mint: string) {
    const mode = (this.cfg.filters.tokenSafety ?? "block") as TokenSafetyMode;
    if (mode === "off") return null;
    if (this.rpcUnusable()) {
      const detail = "mint inspection unavailable (fail closed)";
      log.warn(`token_safety outcome=failed reason=inspect_failed detail=${detail}`);
      return mintInspectionUnavailable(mint, detail);
    }
    let finding = await inspectSolanaMint(this.rpcUrl, mint, {
      mode,
      blockFreezeAuthority: this.cfg.filters.blockFreezeAuthority ?? true,
      blockTransferHooks: this.cfg.filters.blockTransferHooks ?? true,
      blockMintAuthority: this.cfg.filters.blockMintAuthority ?? true,
      maxTransferFeeBps: this.cfg.filters.maxTransferFeeBps ?? 100,
    });
    if (finding.blockReason === "inspect_failed" && this.secondaryRpc) {
      log.warn("primary mint inspect failed; trying the secondary RPC");
      finding = await inspectSolanaMint(this.secondaryRpc, mint, {
        mode,
        blockFreezeAuthority: this.cfg.filters.blockFreezeAuthority ?? true,
        blockTransferHooks: this.cfg.filters.blockTransferHooks ?? true,
        blockMintAuthority: this.cfg.filters.blockMintAuthority ?? true,
        maxTransferFeeBps: this.cfg.filters.maxTransferFeeBps ?? 100,
      });
    }
    if (finding.blocked) return finding;

    const maxBps = this.cfg.filters.maxTopHolderBps ?? 0;
    if (maxBps > 0) {
      let holderRpc = this.rpcUrl;
      let largest = await fetchLargestHolderAmount(this.rpcUrl, mint);
      if (largest.failed && this.secondaryRpc) {
        log.warn("primary top-holder lookup failed; trying the secondary RPC");
        holderRpc = this.secondaryRpc;
        largest = await fetchLargestHolderAmount(this.secondaryRpc, mint);
      }
      let supply: bigint | null = null;
      if (finding.supply && /^\d+$/.test(finding.supply)) supply = BigInt(finding.supply);
      const holders = largest.failed ? largest.holders : await annotateHolderOwners(holderRpc, largest.holders);
      const picked = holderAmountsExcludingPools(holders, knownPoolHolderAddresses(mint));
      const judged = evaluateTopHolder({
        maxTopHolderBps: maxBps,
        topAmount: largest.failed ? null : (picked?.top ?? largest.amount),
        top10Amount: largest.failed ? null : (picked?.top10 ?? null),
        maxTop10HolderBps: this.cfg.filters.maxTop10HolderBps ?? 0,
        supply,
        fetchFailed: largest.failed || picked == null,
      });
      if (judged.blocked) {
        const hint = isPublicSolanaRpc(this.rpcUrl)
          ? " Public mainnet RPC returns 429 for getTokenLargestAccounts; a paid RPC is required and this check is not disabled."
          : "";
        finding.warnings.push(judged.detail + hint);
        if (mode === "block") {
          finding.blocked = true;
          finding.blockReason = "top_holder";
          return finding;
        }
      }
    }

    const minLiq = this.cfg.filters.minLiquidityUsd ?? 0;
    if (minLiq > 0) {
      let body: unknown = null;
      let fetchFailed = false;
      try {
        const res = await fetchRetry(
          `https://api.dexscreener.com/latest/dex/tokens/${encodeURIComponent(mint)}`,
          {},
          { timeoutMs: QUOTE_TIMEOUT_MS, retries: 2 },
        );
        if (!res.ok) fetchFailed = true;
        else body = await res.json();
      } catch {
        fetchFailed = true;
      }
      const pair = body ? bestSolanaPair(body) : null;
      const judged = evaluateLiquidity({
        minLiquidityUsd: minLiq,
        liquidityUsd: pair?.liquidityUsd ?? null,
        fetchFailed: fetchFailed || pair == null,
      });
      if (judged.blocked) {
        finding.warnings.push(judged.detail);
        if (mode === "block") {
          finding.blocked = true;
          finding.blockReason = "low_liquidity";
        }
      } else {
        const fake = evaluateFakeLiquidity({
          minLiquidityUsd: minLiq,
          minPairAgeSec: this.cfg.filters.minPairAgeSec ?? 0,
          nowMs: Date.now(),
          pair,
          fetchFailed,
        });
        if (fake.blocked) {
          finding.warnings.push(fake.detail);
          if (mode === "block") {
            finding.blocked = true;
            finding.blockReason = "fake_liquidity";
          }
        }
      }
    }
    return finding;
  }

  private async swap(req: SwapRequest, side: "buy" | "sell"): Promise<SwapResult> {
    if (!req.dryRun) assertLiveAllowed();
    let pendingId = req.pendingId;
    let broadcastSig: string | null = null;
    try {
      if (!req.dryRun && !this.keypair) {
        return { ok: false, dryRun: false, error: "LIVE mode requires SOLANA_PRIVATE_KEY", pendingId };
      }
      if (side === "buy" && !req.dryRun && (this.cfg.filters.tokenSafety ?? "block") === "off") {
        return { ok: false, dryRun: false, error: "token_safety is off (fail closed)", pendingId };
      }
      const headers: Record<string, string> = {};
      if (this.apiKey) headers["x-api-key"] = this.apiKey;

      let amount = req.sellAmountRaw;
      if (!amount) {
        amount = (await this.usdToRaw(req.sellToken, req.sellUsd)) ?? undefined;
      }
      if (!amount || amount === "0") {
        return {
          ok: false,
          dryRun: req.dryRun,
          error:
            "Could not size sell amount — need fresh SOL/USDC price or sellAmountRaw (refused)",
          pendingId,
        };
      }

      const taker = !req.dryRun
        ? this.keypair?.publicKey.toBase58() ?? null
        : this.simulationTaker();
      const [safety, ordered] = await parallelSafetyAndOrder(
        () => (side === "buy" ? this.checkTokenSafety(req.buyToken) : Promise.resolve(null)),
        () =>
          this.requestOrder({
            inputMint: req.sellToken,
            outputMint: req.buyToken,
            priority: side,
            amount,
            slippageBps: req.slippageBps,
            taker,
          }),
      );
      if (safety?.blocked) {
        return {
          ok: false,
          dryRun: req.dryRun,
          error: `token_safety: ${safety.blockReason ?? "blocked"} (${safety.warnings.join("; ")})`,
          pendingId,
        };
      }
      if (safety && safety.warnings.length) {
        log.warn(`tokenSafety ${req.buyToken}: ${safety.warnings.join("; ")}`);
      }
      if (!ordered.ok) {
        return { ok: false, dryRun: req.dryRun, error: ordered.error, pendingId };
      }
      const order = ordered.order;

      const summary = `jupiter router=${order.router ?? "?"} in=${order.inAmount ?? amount} out=${order.outAmount ?? "?"}`;
      const outUsd =
        (order.outUsdValue != null && order.outUsdValue > 0
          ? order.outUsdValue
          : null) ??
        (
          await this.prices.rawOutToUsd({
            chain: "solana",
            buyToken: req.buyToken,
            outAmountRaw: order.outAmount ?? "",
            quoteOutUsdValue: order.outUsdValue,
          })
        )?.usd ??
        undefined;

      const overheadError = this.quotedOverheadError(order);
      if (overheadError) {
        return {
          ok: false,
          dryRun: req.dryRun,
          error: overheadError,
          quoteSummary: summary,
          outUsd,
          outAmountRaw: order.outAmount,
          inAmountRaw: order.inAmount ?? amount,
          pendingId,
          ...this.feeFields(order, req, side),
        };
      }

      if (side === "buy") {
        const roundTripError = await this.roundTripError(
          req.buyToken,
          order.outAmount,
          order.otherAmountThreshold ?? null,
          order.inAmount ?? amount,
          req.sellUsd,
          !req.dryRun,
        );
        if (roundTripError) {
          return {
            ok: false,
            dryRun: req.dryRun,
            error: roundTripError,
            quoteSummary: summary,
            outUsd,
            outAmountRaw: order.outAmount,
            inAmountRaw: order.inAmount ?? amount,
            pendingId,
            ...this.feeFields(order, req, side),
          };
        }
        if (
          this.roundTripBuyOut &&
          outAmountDiverged(order.outAmount ?? "", this.roundTripBuyOut, req.slippageBps)
        ) {
          return {
            ok: false,
            dryRun: req.dryRun,
            error: `sell_sim price moved: order out ${order.outAmount ?? "?"} vs round-trip buy ${this.roundTripBuyOut} beyond slippage ${req.slippageBps}bps`,
            quoteSummary: summary,
            outUsd,
            outAmountRaw: order.outAmount,
            inAmountRaw: order.inAmount ?? amount,
            pendingId,
            ...this.feeFields(order, req, side),
          };
        }
      }

      if (side === "buy") {
        const tolBps = this.cfg.risk.inUsdToleranceBps ?? 200;
        if (!jupiterInUsdAllowed(order.inUsdValue, this.cfg.sizing.maxUsdPerTrade, tolBps)) {
          return {
            ok: false,
            dryRun: req.dryRun,
            error: `in_usd: Jupiter inUsdValue ${order.inUsdValue ?? "missing"} exceeds maxUsdPerTrade ${this.cfg.sizing.maxUsdPerTrade} plus ${tolBps}bps`,
            quoteSummary: summary,
            outUsd,
            pendingId,
          };
        }
      }

      const chaseError = this.chaseError(req.sellUsd, outUsd);
      if (req.dryRun) {
        if (chaseError) {
          return {
            ok: false,
            dryRun: true,
            error: chaseError,
            quoteSummary: summary,
            outUsd,
            outAmountRaw: order.outAmount,
            inAmountRaw: order.inAmount ?? amount,
            pendingId,
            ...this.feeFields(order, req, side),
          };
        }
        return {
          ok: true,
          dryRun: true,
          outAmountRaw: order.outAmount,
          inAmountRaw: order.inAmount ?? amount,
          outUsd,
          quoteSummary: summary,
          pendingId,
          ...this.feeFields(order, req, side),
        };
      }

      let liveOrder = order;
      let tx: VersionedTransaction | null = null;
      let simulatedMessage: Uint8Array | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        if (
          side === "buy" &&
          this.roundTripBuyOut &&
          outAmountDiverged(liveOrder.outAmount ?? "", this.roundTripBuyOut, req.slippageBps)
        ) {
          return {
            ok: false,
            dryRun: false,
            error: `sell_sim price moved: order out ${liveOrder.outAmount ?? "?"} vs round-trip buy ${this.roundTripBuyOut} beyond slippage ${req.slippageBps}bps`,
            quoteSummary: summary,
            pendingId,
          };
        }
        const validated = validateJupiterOrder({
          order: liveOrder,
          expectedInputMint: req.sellToken,
          expectedOutputMint: req.buyToken,
          expectedInAmount: amount,
          maxSlippageBps: req.slippageBps,
          ourPubkey: this.keypair!.publicKey,
          sellUsd: req.sellUsd,
          outUsd,
          maxChaseBps: this.cfg.risk.maxChaseBps,
        });
        if (!validated.ok) {
          this.failPending(pendingId, validated.error);
          return {
            ok: false,
            dryRun: false,
            error: redactSecrets(validated.error),
            quoteSummary: summary,
            pendingId,
          };
        }

        const candidate = validated.tx;
        const guarded = await this.guardSwapTx(candidate, undefined, [req.sellToken, req.buyToken], {
          allowPumpExit: side === "sell",
        });
        if (!guarded.ok) {
          this.failPending(pendingId, guarded.error);
          return {
            ok: false,
            dryRun: false,
            error: redactSecrets(guarded.error),
            quoteSummary: summary,
            pendingId,
          };
        }

        if (this.cfg.risk.simulateBeforeSign === false) {
          this.failPending(pendingId, "simulateBeforeSign disabled");
          return {
            ok: false,
            dryRun: false,
            error: "simulateBeforeSign is off (fail closed, not signed)",
            quoteSummary: summary,
            pendingId,
          };
        }
        if (this.rpcUnusable()) {
          this.failPending(pendingId, "sim: refused — loopback RPC cannot simulate");
          return {
            ok: false,
            dryRun: false,
            error: "sim: refused — loopback RPC cannot simulate (fail closed)",
            quoteSummary: summary,
            pendingId,
          };
        }
        const messageBefore = new Uint8Array(candidate.message.serialize());
        const sim = await simulateAndValidateSwap({
          rpcUrl: this.rpcUrl,
          tx: candidate,
          ourPubkey: this.keypair!.publicKey,
          inputMint: req.sellToken,
          outputMint: req.buyToken,
          expectedInAmount: liveOrder.inAmount ?? amount,
          otherAmountThreshold: liveOrder.otherAmountThreshold ?? null,
          maxExtraLamports: this.cfg.risk.simMaxExtraLamports ?? 50_000,
          maxFeeLamports: this.cfg.risk.simMaxFeeLamports ?? 1_000_000,
          maxOverheadLamports: Number(enforcedOverheadCap(this.cfg.risk.simMaxOverheadLamports)),
          reportedFeeLamports: this.reportedFees(liveOrder),
          maxExtraTokenOutflow: BigInt(this.cfg.risk.simMaxExtraTokenOutflow ?? 0),
          extraAccountKeys: guarded.accountKeys,
        });
        if (!sim.ok) {
          this.failPending(pendingId, sim.error);
          return {
            ok: false,
            dryRun: false,
            error: redactSecrets(sim.error),
            quoteSummary: summary,
            pendingId,
          };
        }
        if (!sameMessageBytes(messageBefore, candidate.message.serialize())) {
          this.failPending(pendingId, "simulated message bytes changed");
          return {
            ok: false,
            dryRun: false,
            error: "simulated transaction message changed before sign (fail closed, not signed)",
            quoteSummary: summary,
            pendingId,
          };
        }
        const step = afterBlockhashCheck(attempt, await this.blockhashUsable(candidate.message.recentBlockhash));
        if (step === "abort") {
          this.failPending(pendingId, "blockhash expired after one re-quote");
          return {
            ok: false,
            dryRun: false,
            error: "blockhash expired after one re-quote (fail closed, not signed)",
            quoteSummary: summary,
            pendingId,
          };
        }
        if (step === "requote") {
          const again = await this.requestOrder({
            inputMint: req.sellToken,
            outputMint: req.buyToken,
            amount,
            slippageBps: req.slippageBps,
            taker: this.keypair!.publicKey.toBase58(),
            priority: side,
          });
          if (!again.ok) {
            this.failPending(pendingId, again.error);
            return { ok: false, dryRun: false, error: again.error, quoteSummary: summary, pendingId };
          }
          const overhead = this.quotedOverheadError(again.order);
          if (overhead) {
            return { ok: false, dryRun: false, error: overhead, quoteSummary: summary, pendingId };
          }
          if (side === "buy") {
            const tolBps = this.cfg.risk.inUsdToleranceBps ?? 200;
            if (!jupiterInUsdAllowed(again.order.inUsdValue, this.cfg.sizing.maxUsdPerTrade, tolBps)) {
              return {
                ok: false,
                dryRun: false,
                error: `in_usd: re-quote inUsdValue ${again.order.inUsdValue ?? "missing"} exceeds maxUsdPerTrade`,
                quoteSummary: summary,
                pendingId,
              };
            }
          }
          liveOrder = again.order;
          continue;
        }
        tx = candidate;
        simulatedMessage = messageBefore;
        break;
      }
      if (!tx || !simulatedMessage || !sameMessageBytes(simulatedMessage, tx.message.serialize())) {
        this.failPending(pendingId, "no simulated transaction to sign");
        return {
          ok: false,
          dryRun: false,
          error: "no simulated transaction to sign (fail closed)",
          quoteSummary: summary,
          pendingId,
        };
      }

      // Ensure pending row exists before broadcast (buys and sells).
      if (this.store && (side === "buy" || side === "sell")) {
        if (!pendingId) {
          pendingId = randomUUID();
          this.store.insertPendingSwap({
            id: pendingId,
            chain: "solana",
            side,
            sourceEventId: req.sourceEventId ?? null,
            traderUserId: req.traderUserId ?? null,
            traderHandle: req.traderHandle ?? null,
            tokenAddress: side === "sell" ? req.sellToken : req.buyToken,
            tokenSymbol: req.tokenSymbol ?? null,
            sizeUsd: req.sellUsd,
            sellToken: req.sellToken,
            buyToken: req.buyToken,
            inAmountRaw: liveOrder.inAmount ?? amount,
            expectedOutRaw: liveOrder.outAmount ?? null,
            notes: "created_by_executor",
            positionId: req.positionId ?? null,
          });
        } else {
          this.store.updatePendingSwap(pendingId, {
            inAmountRaw: liveOrder.inAmount ?? amount,
            expectedOutRaw: liveOrder.outAmount ?? null,
          });
        }
      }

      try {
        if (req.beforeSign) await req.beforeSign();
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.failPending(pendingId, msg);
        return { ok: false, dryRun: false, error: redactSecrets(msg), quoteSummary: summary, pendingId };
      }
      if (!sameMessageBytes(simulatedMessage, tx.message.serialize())) {
        this.failPending(pendingId, "message changed after simulation");
        return {
          ok: false,
          dryRun: false,
          error: "transaction message changed after simulation (fail closed, not signed)",
          quoteSummary: summary,
          pendingId,
        };
      }
      assertLiveAllowed();
      log.info(`sign message bytes match simulation bytes=${simulatedMessage.length}`);
      tx.sign([this.keypair!]);
      const signed = Buffer.from(tx.serialize()).toString("base64");
      const signature = bs58.encode(tx.signatures[0]!);
      broadcastSig = signature;
      let lastValidBlockHeight: number | null = null;
      if (!this.rpcUnusable()) {
        try {
          const latest = await rpcConnection(this.rpcUrl).getLatestBlockhash("confirmed");
          lastValidBlockHeight = latest.lastValidBlockHeight;
        } catch (e) {
          log.warn("Could not read lastValidBlockHeight before broadcast", e);
        }
      }
      if (pendingId && this.store) {
        this.store.updatePendingSwap(pendingId, {
          status: "broadcast",
          txSignature: signature,
          blockhash: tx.message.recentBlockhash,
          lastValidBlockHeight,
          positionId: req.positionId ?? null,
          notes: `signed_before_execute requestId=${liveOrder.requestId ?? ""}`,
        });
      }

      if (this.allowLoopback) {
        const local = await this.broadcastLocal(tx, signature);
        if (local.ok) {
          if (pendingId && this.store) {
            this.store.updatePendingSwap(pendingId, { status: "confirmed", txSignature: signature });
          }
          log.info(`local broadcast confirmed signature=${signature}`);
          return {
            ok: true,
            dryRun: false,
            txHash: signature,
            outAmountRaw: liveOrder.outAmount,
            inAmountRaw: liveOrder.inAmount ?? amount,
            outUsd,
            quoteSummary: summary,
            pendingId,
            ...this.feeFields(liveOrder, req, side),
          };
        }
        if (local.inFlight) {
          return {
            ok: false,
            dryRun: false,
            inFlight: true,
            txHash: signature,
            error: "in_flight: local signature not confirmed failed; not signing another transaction",
            quoteSummary: summary,
            pendingId,
          };
        }
        this.failPending(pendingId, local.error);
        return {
          ok: false,
          dryRun: false,
          error: redactSecrets(local.error),
          quoteSummary: summary,
          pendingId,
        };
      }

      assertLiveAllowed();
      const execRes = await jupiterFetch(
        `${JUP_BASE}/execute`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...headers },
          body: JSON.stringify({ signedTransaction: signed, requestId: liveOrder.requestId }),
        },
        {
          apiKey: this.apiKey,
          priority: side === "sell" ? "sell" : "buy",
          retry429: false,
          timeoutMs: EXECUTE_TIMEOUT_MS,
        },
      );
      if (!execRes.ok) {
        const t = await execRes.text();
        const landed = await this.signatureOutcome(signature);
        if (landed === "success") {
          if (pendingId && this.store) {
            this.store.updatePendingSwap(pendingId, { status: "confirmed", txSignature: signature });
          }
          return {
            ok: true,
            dryRun: false,
            txHash: signature,
            outAmountRaw: order.outAmount,
            inAmountRaw: order.inAmount ?? amount,
            outUsd,
            quoteSummary: summary,
            pendingId,
            ...this.feeFields(order, req, side),
          };
        }
        if (landed === "pending") {
          return {
            ok: false,
            dryRun: false,
            inFlight: true,
            txHash: signature,
            error: "sell_in_flight: signature not confirmed failed; not signing another transaction",
            quoteSummary: summary,
            pendingId,
          };
        }
        this.failPending(pendingId, `Jupiter /execute ${execRes.status}`);
        return {
          ok: false,
          dryRun: false,
          error: redactSecrets(`Jupiter /execute ${execRes.status}: ${t.slice(0, 200)}`),
          pendingId,
        };
      }
      const result = (await execRes.json()) as {
        status?: string;
        signature?: string;
        totalOutputAmount?: string;
        totalInputAmount?: string;
        error?: string;
      };

      if (pendingId && this.store) {
        this.store.updatePendingSwap(pendingId, {
          status: "broadcast",
          txSignature: result.signature ?? null,
        });
      }

      if (result.status !== "Success") {
        const landed = await this.signatureOutcome(result.signature ?? signature);
        if (landed === "success") {
          if (pendingId && this.store) {
            this.store.updatePendingSwap(pendingId, { status: "confirmed", txSignature: result.signature ?? signature });
          }
          return {
            ok: true,
            dryRun: false,
            txHash: result.signature ?? signature,
            outAmountRaw: result.totalOutputAmount ?? order.outAmount,
            inAmountRaw: result.totalInputAmount ?? order.inAmount ?? amount,
            outUsd,
            quoteSummary: summary,
            pendingId,
            ...this.feeFields(order, req, side),
          };
        }
        if (landed === "pending") {
          return {
            ok: false,
            dryRun: false,
            inFlight: true,
            txHash: result.signature ?? signature,
            error: "in_flight: signature not confirmed failed; not signing another transaction",
            quoteSummary: summary,
            pendingId,
          };
        }
        this.failPending(pendingId, result.error ?? `status=${result.status}`);
        return {
          ok: false,
          dryRun: false,
          txHash: result.signature,
          error: redactSecrets(result.error ?? `status=${result.status}`),
          quoteSummary: summary,
          pendingId,
        };
      }

      if (pendingId && this.store) {
        this.store.updatePendingSwap(pendingId, {
          status: "confirmed",
          txSignature: result.signature ?? null,
        });
      }

      const liveOut =
        (
          await this.prices.rawOutToUsd({
            chain: "solana",
            buyToken: req.buyToken,
            outAmountRaw: result.totalOutputAmount ?? order.outAmount ?? "",
            quoteOutUsdValue: order.outUsdValue,
          })
        )?.usd ?? outUsd;
      return {
        ok: true,
        dryRun: false,
        txHash: result.signature,
        outAmountRaw: result.totalOutputAmount,
        inAmountRaw: result.totalInputAmount,
        outUsd: liveOut,
        quoteSummary: summary,
        pendingId,
        ...this.feeFields(order, req, side),
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (broadcastSig) {
        return {
          ok: false,
          dryRun: false,
          inFlight: true,
          txHash: broadcastSig,
          error: redactSecrets(`broadcast_unconfirmed: ${msg}`),
          pendingId,
        };
      }
      this.failPending(pendingId, msg);
      return {
        ok: false,
        dryRun: req.dryRun,
        error: redactSecrets(msg),
        pendingId,
      };
    }
  }

  private async guardSwapTx(
    tx: VersionedTransaction,
    payer?: PublicKey,
    mints: string[] = [],
    opts?: { allowPumpExit?: boolean },
  ): Promise<{ ok: true; accountKeys: import("@solana/web3.js").PublicKey[] } | { ok: false; error: string }> {
    const our = payer ?? this.keypair?.publicKey;
    if (!our) return { ok: false, error: "tx: no wallet" };
    const lookups = tx.message.addressTableLookups ?? [];
    const tables = [];
    if (lookups.length) {
      if (this.rpcUnusable()) {
        return { ok: false, error: "tx: cannot resolve address lookup tables (fail closed)" };
      }
      const conn = rpcConnection(this.rpcUrl);
      for (const lookup of lookups) {
        const loaded = await conn.getAddressLookupTable(lookup.accountKey);
        if (!loaded.value) {
          return {
            ok: false,
            error: `tx: lookup table ${lookup.accountKey.toBase58()} missing (fail closed)`,
          };
        }
        tables.push(loaded.value);
      }
    }
    const accountKeys = accountKeysFromLoadedMessage(tx, tables);
    if (!accountKeys) return { ok: false, error: "tx: could not resolve account keys (fail closed)" };
    return inspectSwapInstructions({
      tx,
      accountKeys,
      ourPubkey: our,
      allowlist: this.cfg.risk.solanaProgramAllowlist ?? [],
      mints,
      allowPumpExit: opts?.allowPumpExit === true,
    });
  }

  /** Same transaction that was simulated. If the blockhash is dead or the RPC errors, do not sign. */
  private async broadcastLocal(
    tx: VersionedTransaction,
    signature: string,
  ): Promise<{ ok: true } | { ok: false; error: string; inFlight?: boolean }> {
    assertLiveAllowed();
    try {
      const sig = await rpcConnection(this.rpcUrl).sendRawTransaction(Buffer.from(tx.serialize()), {
        skipPreflight: false,
        maxRetries: 0,
      });
      const latest = await rpcConnection(this.rpcUrl).getLatestBlockhash("confirmed");
      const conf = await rpcConnection(this.rpcUrl).confirmTransaction(
        {
          signature: sig,
          blockhash: tx.message.recentBlockhash,
          lastValidBlockHeight: latest.lastValidBlockHeight,
        },
        "confirmed",
      );
      if (conf.value.err) return { ok: false, error: `local broadcast failed ${JSON.stringify(conf.value.err)}` };
      if (sig !== signature) return { ok: false, error: "local broadcast signature mismatch" };
      return { ok: true };
    } catch (e) {
      const outcome = await this.signatureOutcome(signature);
      if (outcome === "success") return { ok: true };
      if (outcome === "pending") {
        return { ok: false, error: "local signature still pending", inFlight: true };
      }
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  private async blockhashUsable(blockhash: string): Promise<boolean> {
    if (this.rpcUnusable()) return false;
    try {
      return await withRpcFailover(this.rpcUrls(), async (url) => {
        const res = await rpcConnection(url).isBlockhashValid(blockhash, { commitment: "confirmed" });
        if (res.value !== true) throw new Error("blockhash not valid");
        return true;
      });
    } catch {
      return false;
    }
  }

  private async signatureOutcome(sig: string): Promise<"success" | "failed" | "pending"> {
    if (this.rpcUnusable()) return "pending";
    try {
      return await withRpcFailover(this.rpcUrls(), async (url) => {
        const res = await rpcConnection(url).getSignatureStatuses([sig], { searchTransactionHistory: true });
        const st = res.value?.[0];
        if (!st) return "pending" as const;
        if (st.err) return "failed" as const;
        if (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized") return "success" as const;
        return "pending" as const;
      });
    } catch {
      return "pending";
    }
  }

  private failPending(pendingId: string | undefined, error: string): void {
    if (!pendingId || !this.store) return;
    this.store.updatePendingSwap(pendingId, {
      status: "failed",
      error: redactSecrets(error).slice(0, 500),
    });
  }

  private async usdToRaw(mint: string, usd: number): Promise<string | null> {
    if (mint === this.cfg.quote.solanaStable) {
      return usdToTokenRaw(usd, 6, 1);
    }
    if (mint === this.cfg.quote.solanaNative) {
      const price = await this.prices.getSolUsd();
      log.debug(`SOL USD price $${price.usd} via ${price.source}`);
      return usdToTokenRaw(usd, 9, price.usd);
    }
    return null;
  }
}
