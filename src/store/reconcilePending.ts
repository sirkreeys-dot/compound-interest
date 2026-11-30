/**
 * After a restart, every swap that was signed and recorded is resolved from
 * Solana RPC only (no Jupiter): confirmed, failed, expired, or unknown.
 * Wallet token balance wins over the quoted amount. Unknown rows are not retried.
 */
import { Connection } from "@solana/web3.js";
import type { EnvConfig } from "../config.js";
import type { TelegramNotifier } from "../notify/telegram.js";
import type { AppConfig } from "../types.js";
import { log } from "../utils/logger.js";
import { isLoopbackRpc, rpcConnection } from "../utils/http.js";
import { redactSecrets } from "../security/redact.js";
import type { PendingSwap, Store } from "./db.js";
import { readReserved, stripReserved } from "./reservedNotes.js";
import { randomUUID } from "node:crypto";

export type PendingOutcome = "confirmed" | "failed" | "expired" | "unknown";

/** Bounded reads of getSignatureStatuses. An unknown signature is never resent. */
export const UNKNOWN_STATUS_POLLS = 3;

export async function reconcilePendingSwaps(opts: {
  store: Store;
  env: EnvConfig;
  cfg: AppConfig;
  tg: TelegramNotifier;
  rpcUrl: string;
  /** Local validator. Default false so a loopback URL is not treated as mainnet. */
  allowLoopback?: boolean;
  connection?: Connection;
  getSignatureStatuses?: (
    sigs: string[],
  ) => Promise<Array<{ confirmationStatus?: string | null; err?: unknown } | null>>;
  /** On-chain token balance. Quote amounts are not used when this is absent. */
  getWalletTokenAmount?: (mint: string) => Promise<string | null>;
  /** A reconciled sell whose exit USD was unknown. Loss is negative. */
  onRealizedLoss?: (pos: { traderUserId: string | null; traderHandle: string | null; isDryRun: boolean }, lossUsd: number) => void;
  /** Lamports of SOL the wallet received on this confirmed signature. Read-only. */
  getConfirmedSolLamports?: (signature: string) => Promise<bigint | null>;
  /** SOL price used to value those lamports or the quoted out amount. */
  getSolUsd?: () => Promise<number | null>;
  /** True while the stored blockhash can still land. */
  isBlockhashValid?: (blockhash: string) => Promise<boolean>;
  getBlockHeight?: () => Promise<number>;
  /** Buys executeBuy is inside right now. Startup passes an empty set. */
  inProgressIds?: ReadonlySet<string>;
}): Promise<{ resolved: number; unresolved: number }> {
  const rows = opts.store.listUnresolvedPending();
  if (!rows.length) return { resolved: 0, unresolved: 0 };

  log.warn(`Reconciling ${rows.length} unresolved pending swap(s)…`);
  let resolved = 0;
  let unresolved = 0;

  const conn =
    opts.connection ??
    (opts.rpcUrl && (opts.allowLoopback || !isLoopbackRpc(opts.rpcUrl)) ? rpcConnection(opts.rpcUrl) : null);

  for (const row of rows) {
    try {
      const r = await reconcileOne(row, { ...opts, conn });
      if (r === "resolved") resolved++;
      else unresolved++;
    } catch (e) {
      unresolved++;
      log.warn(`Pending reconcile failed for ${row.id}`, e);
      opts.store.updatePendingSwap(row.id, {
        status: "unknown",
        error: e instanceof Error ? e.message : String(e),
      });
      await opts.tg.send(
        `<b>⚠️ Pending swap unknown</b>\nid=<code>${row.id}</code>\ntx=<code>${row.txSignature ?? "?"}</code>\n${redactSecrets(e instanceof Error ? e.message : String(e))}\nNot resending. Will check again.`,
      );
    }
  }
  return { resolved, unresolved };
}

async function blockhashStillValid(
  row: PendingSwap,
  opts: {
    conn: Connection | null;
    isBlockhashValid?: (blockhash: string) => Promise<boolean>;
    getBlockHeight?: () => Promise<number>;
  },
): Promise<boolean | null> {
  if (row.blockhash) {
    try {
      if (opts.isBlockhashValid) return await opts.isBlockhashValid(row.blockhash);
      if (opts.conn) {
        const res = await opts.conn.isBlockhashValid(row.blockhash, { commitment: "confirmed" });
        return res.value;
      }
    } catch {
      return null;
    }
  }
  if (row.lastValidBlockHeight != null) {
    try {
      const height = opts.getBlockHeight
        ? await opts.getBlockHeight()
        : opts.conn
          ? await opts.conn.getBlockHeight("confirmed")
          : null;
      if (height == null) return null;
      return height <= row.lastValidBlockHeight;
    } catch {
      return null;
    }
  }
  return null;
}

/** Classify a signature that was stored before broadcast. RPC errors stay unknown. */
export async function classifyPendingSignature(
  row: PendingSwap,
  opts: {
    conn: Connection | null;
    getSignatureStatuses?: (
      sigs: string[],
    ) => Promise<Array<{ confirmationStatus?: string | null; err?: unknown } | null>>;
    isBlockhashValid?: (blockhash: string) => Promise<boolean>;
    getBlockHeight?: () => Promise<number>;
  },
): Promise<PendingOutcome> {
  if (!row.txSignature) return "unknown";
  let status: { confirmationStatus?: string | null; err?: unknown } | null = null;
  let rpcFailed = false;
  try {
    if (opts.getSignatureStatuses) {
      const arr = await opts.getSignatureStatuses([row.txSignature]);
      status = arr[0] ?? null;
    } else if (opts.conn) {
      const res = await opts.conn.getSignatureStatuses([row.txSignature], {
        searchTransactionHistory: true,
      });
      status = res?.value?.[0] ?? null;
    } else {
      rpcFailed = true;
    }
  } catch {
    rpcFailed = true;
  }
  if (rpcFailed) return "unknown";
  if (status?.err) return "failed";
  if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") {
    return "confirmed";
  }
  let valid: boolean | null = null;
  try {
    valid = await blockhashStillValid(row, opts);
  } catch {
    return "unknown";
  }
  if (valid == null) return "unknown";
  if (!status && valid === false) return "expired";
  return "unknown";
}

/** Read the signature a few times. Stop early once it is confirmed, failed, or expired. */
export async function pollSignatureOutcome(
  row: PendingSwap,
  opts: {
    conn: Connection | null;
    getSignatureStatuses?: (
      sigs: string[],
    ) => Promise<Array<{ confirmationStatus?: string | null; err?: unknown } | null>>;
    isBlockhashValid?: (blockhash: string) => Promise<boolean>;
    getBlockHeight?: () => Promise<number>;
  },
): Promise<PendingOutcome> {
  let outcome: PendingOutcome = "unknown";
  for (let i = 0; i < UNKNOWN_STATUS_POLLS; i++) {
    outcome = await classifyPendingSignature(row, opts);
    if (outcome !== "unknown") return outcome;
  }
  return outcome;
}

async function reconcileOne(
  row: PendingSwap,
  opts: {
    store: Store;
    cfg: AppConfig;
    tg: TelegramNotifier;
    conn: Connection | null;
    getSignatureStatuses?: (
      sigs: string[],
    ) => Promise<Array<{ confirmationStatus?: string | null; err?: unknown } | null>>;
    getWalletTokenAmount?: (mint: string) => Promise<string | null>;
    isBlockhashValid?: (blockhash: string) => Promise<boolean>;
    getBlockHeight?: () => Promise<number>;
    onRealizedLoss?: (pos: { traderUserId: string | null; traderHandle: string | null; isDryRun: boolean }, lossUsd: number) => void;
    getConfirmedSolLamports?: (signature: string) => Promise<bigint | null>;
    getSolUsd?: () => Promise<number | null>;
    /** Buys executeBuy is inside right now. Startup passes an empty set. */
    inProgressIds?: ReadonlySet<string>;
  },
): Promise<"resolved" | "unresolved"> {
  if (row.status === "failed" || row.status === "expired") return "resolved";

  if (!row.txSignature) {
    const notesNow = row.notes ?? "";
    if (opts.inProgressIds) {
      if (opts.inProgressIds.has(row.id)) return "unresolved";
    } else if (notesNow.includes("pre_broadcast")) {
      const ageMs = Date.now() - Date.parse(row.createdAt);
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 60_000) return "unresolved";
    }
    const base = notesNow.trim().length > 0 ? notesNow : "no signature or request id on disk";
    const already = base.includes("presign_alerted");
    const neverSent = opts.inProgressIds != null && row.side === "buy" && notesNow.includes("pre_broadcast");
    opts.store.updatePendingSwap(row.id, {
      status: neverSent ? "failed" : "unresolved",
      error: "startup: not proven safe — no signature to check",
      notes: already ? base : `${base} presign_alerted`.trim(),
    });
    if (!already) {
      await opts.tg.send(
        `<b>⚠️ Pending ${row.side} not proven safe</b>\nid=<code>${row.id}</code>\nNo signature was stored before broadcast. Check the wallet before trading again.`,
      );
    }
    return "unresolved";
  }

  const outcome = await pollSignatureOutcome(row, opts);
  if (outcome === "failed") {
    opts.store.updatePendingSwap(row.id, {
      status: "failed",
      error: "on-chain err",
    });
    releaseForRetry(opts.store, row);
    await opts.tg.send(
      `<b>Pending ${row.side} failed on-chain</b>\nid=<code>${row.id}</code>\ntx=<code>${row.txSignature}</code>\nSafe to retry.`,
    );
    return "resolved";
  }
  if (outcome === "expired") {
    opts.store.updatePendingSwap(row.id, {
      status: "expired",
      error: "blockhash expired and signature was not found",
    });
    releaseForRetry(opts.store, row);
    await opts.tg.send(
      `<b>Pending ${row.side} expired</b>\nid=<code>${row.id}</code>\ntx=<code>${row.txSignature}</code>\nBlockhash is dead. Safe to retry.`,
    );
    return "resolved";
  }
  if (outcome === "confirmed") {
    const applied = await applyConfirmed(row, opts);
    return applied ? "resolved" : "unresolved";
  }

  const already = row.status === "unknown";
  const kept = row.notes ?? "";
  const mark = "recheck later — do not retry";
  opts.store.updatePendingSwap(row.id, {
    status: "unknown",
    error: "signature not final and blockhash may still be valid",
    notes: kept.includes(mark) ? kept : `${kept} ${mark}`.trim(),
  });
  if (!already) {
    await opts.tg.send(
      `<b>⚠️ Pending ${row.side} unknown</b>\nid=<code>${row.id}</code>\ntx=<code>${row.txSignature}</code>\nNot resending. Will check again.`,
    );
  }
  return "unresolved";
}

function releaseForRetry(store: Store, row: PendingSwap): void {
  const reserved = readReserved(row.notes);
  if (row.positionId && reserved.raw) {
    store.restoreReservedRaw(row.positionId, reserved.raw, reserved.usd);
    store.updatePendingSwap(row.id, { notes: stripReserved(row.notes) });
  }
  if (row.side !== "sell" || !row.positionId) return;
  const stillInFlight = store.listUnresolvedPending().some(
    (p) => p.id !== row.id && p.positionId === row.positionId && p.txSignature,
  );
  if (stillInFlight) return;
  const pos = store.getPosition(row.positionId);
  if (pos && pos.status === "closing") store.revertClosingToOpen(row.positionId);
}

async function applyConfirmed(
  row: PendingSwap,
  opts: {
    store: Store;
    tg: TelegramNotifier;
    getWalletTokenAmount?: (mint: string) => Promise<string | null>;
    onRealizedLoss?: (pos: { traderUserId: string | null; traderHandle: string | null; isDryRun: boolean }, lossUsd: number) => void;
    getConfirmedSolLamports?: (signature: string) => Promise<bigint | null>;
    getSolUsd?: () => Promise<number | null>;
  },
): Promise<boolean> {
  const mint = row.side === "sell" ? row.sellToken ?? row.tokenAddress : row.tokenAddress;
  if (!mint) {
    opts.store.updatePendingSwap(row.id, {
      status: "unknown",
      error: "confirmed signature but mint is missing",
    });
    return false;
  }
  const walletAmt = opts.getWalletTokenAmount ? await opts.getWalletTokenAmount(mint) : null;
  if (walletAmt == null || !/^\d+$/.test(walletAmt)) {
    const balanceMsg = "confirmed signature but wallet balance was not read — quote amount was not trusted";
    const already = row.error === balanceMsg || (row.notes ?? "").includes("balance_alerted");
    opts.store.updatePendingSwap(row.id, {
      status: "unknown",
      error: balanceMsg,
      notes: already ? row.notes : `${row.notes ?? ""} balance_alerted`.trim(),
    });
    if (!already) {
      await opts.tg.send(
        `<b>⚠️ Confirmed ${row.side} needs a wallet balance</b>\nid=<code>${row.id}</code>\ntx=<code>${row.txSignature}</code>`,
      );
    }
    return false;
  }

  if (row.side === "sell") return await applyConfirmedSell(row, walletAmt, opts);
  return applyConfirmedBuy(row, walletAmt, opts);
}

function applyConfirmedBuy(
  row: PendingSwap,
  walletAmt: string,
  opts: { store: Store; tg: TelegramNotifier },
): boolean {
  const open = opts.store.findOpenByTraderToken(
    row.traderUserId ?? row.traderHandle ?? "",
    row.tokenAddress ?? "",
    row.chain,
  );
  if (open) {
    opts.store.syncPositionToWallet(open.id, walletAmt, open.remainingUsd);
    opts.store.markPendingReconciled(row.id, open.id);
    return true;
  }
  const posId = randomUUID();
  try {
    opts.store.insertPosition({
      id: posId,
      traderUserId: row.traderUserId,
      traderHandle: row.traderHandle,
      tradeId: null,
      chain: row.chain as "solana",
      tokenAddress: row.tokenAddress ?? "",
      tokenSymbol: row.tokenSymbol,
      entryUsd: row.sizeUsd ?? 0,
      sizeUsd: row.sizeUsd ?? 0,
      remainingUsd: row.sizeUsd ?? 0,
      quantityRaw: walletAmt,
      entryPriceUsd: null,
      traderSizeAtEntryUsd: null,
      traderTokenAmountAtEntry: null,
      openedAt: row.createdAt,
      sourceEventId: row.sourceEventId ?? `pending:${row.id}`,
      status: "open",
      isDryRun: false,
      txEntry: row.txSignature ?? undefined,
    });
    if (row.sizeUsd) opts.store.addSpend(row.sizeUsd);
    opts.store.markPendingReconciled(row.id, posId);
    void opts.tg.send(
      `<b>♻️ Reconciled pending buy</b>\nRecovered position <code>${posId}</code> from pending <code>${row.id}</code>\ntx=<code>${row.txSignature}</code>\ntoken=<code>${row.tokenAddress}</code>\nqty=<code>${walletAmt}</code>`,
    );
    return true;
  } catch (e) {
    opts.store.updatePendingSwap(row.id, {
      status: "unknown",
      error: `reconcile insert failed: ${e instanceof Error ? e.message : String(e)}`,
    });
    void opts.tg.send(
      `<b>⚠️ Pending buy needs manual review</b>\nid=<code>${row.id}</code>\ntx=<code>${row.txSignature}</code>`,
    );
    return false;
  }
}

/** SOL received on the confirmed signature, otherwise the quoted out amount. Null when neither can be valued. */
async function knownConfirmedExitUsd(
  row: PendingSwap,
  opts: {
    getConfirmedSolLamports?: (signature: string) => Promise<bigint | null>;
    getSolUsd?: () => Promise<number | null>;
  },
): Promise<number | null> {
  let lamports: bigint | null = null;
  if (row.txSignature && opts.getConfirmedSolLamports) {
    try {
      lamports = await opts.getConfirmedSolLamports(row.txSignature);
    } catch {
      lamports = null;
    }
  }
  if (!(lamports != null && lamports > 0n) && row.expectedOutRaw && /^\d+$/.test(row.expectedOutRaw)) {
    lamports = BigInt(row.expectedOutRaw);
  }
  if (!(lamports != null && lamports > 0n) || !opts.getSolUsd) return null;
  let solUsd: number | null = null;
  try {
    solUsd = await opts.getSolUsd();
  } catch {
    solUsd = null;
  }
  if (!(solUsd != null && solUsd > 0) || !Number.isFinite(solUsd)) return null;
  return (Number(lamports) / 1_000_000_000) * solUsd;
}

function bookRealized(
  opts: {
    store: Store;
    onRealizedLoss?: (pos: { traderUserId: string | null; traderHandle: string | null; isDryRun: boolean }, lossUsd: number) => void;
  },
  pos: { traderUserId: string | null; traderHandle: string | null; isDryRun: boolean },
  pnl: number,
): void {
  if (!Number.isFinite(pnl) || pnl === 0) return;
  if (pos.isDryRun) opts.store.addPaperRealizedPnl(pnl);
  else opts.store.addRealizedPnl(pnl);
  opts.onRealizedLoss?.(pos, pnl);
}

async function applyConfirmedSell(
  row: PendingSwap,
  walletAmt: string,
  opts: {
    store: Store;
    tg: TelegramNotifier;
    onRealizedLoss?: (pos: { traderUserId: string | null; traderHandle: string | null; isDryRun: boolean }, lossUsd: number) => void;
    getConfirmedSolLamports?: (signature: string) => Promise<bigint | null>;
    getSolUsd?: () => Promise<number | null>;
  },
): Promise<boolean> {
  const pos = row.positionId
    ? opts.store.getPosition(row.positionId)
    : opts.store.findOpenByTraderToken(
        row.traderUserId ?? row.traderHandle ?? "",
        row.tokenAddress ?? row.sellToken ?? "",
        row.chain,
      );
  if (!pos) {
    opts.store.markPendingReconciled(row.id, row.positionId ?? row.id);
    return true;
  }
  if (pos.status === "closed" || pos.status === "dry_closed" || pos.status === "written_off") {
    opts.store.markPendingReconciled(row.id, pos.id);
    return true;
  }
  const exitUsd = await knownConfirmedExitUsd(row, opts);
  if (walletAmt === "0") {
    const basis = pos.remainingUsd > 0 ? pos.remainingUsd : 0;
    const pnl = exitUsd != null ? exitUsd - basis : -basis;
    opts.store.applyPartialClose(pos.id, {
      soldRaw: pos.quantityRaw ?? "0",
      remainingRaw: "0",
      remainingUsd: 0,
      realizedPnlUsd: pnl,
      fullyClosed: true,
      isDryRun: pos.isDryRun,
      exitReason: "reconcile_wallet",
      exitUsd: exitUsd ?? 0,
      txExit: row.txSignature ?? undefined,
    });
    bookRealized(opts, pos, pnl);
  } else {
    const prev = pos.quantityRaw && /^\d+$/.test(pos.quantityRaw) ? BigInt(pos.quantityRaw) : 0n;
    const next = BigInt(walletAmt);
    const reserved = readReserved(row.notes);
    if (prev > 0n && reserved.raw && reserved.usd > 0) {
      const originalRaw = prev + BigInt(reserved.raw);
      if (next <= originalRaw) {
        const originalUsd = pos.remainingUsd + reserved.usd;
        const sold = originalRaw - next;
        const costSold = (originalUsd * Number(sold)) / Number(originalRaw);
        const pnl = exitUsd != null ? exitUsd - costSold : -costSold;
        opts.store.applyPartialClose(pos.id, {
          soldRaw: sold.toString(),
          remainingRaw: walletAmt,
          remainingUsd: Math.max(0, originalUsd - costSold),
          realizedPnlUsd: pnl,
          fullyClosed: next === 0n,
          isDryRun: pos.isDryRun,
          exitReason: "reconcile_wallet",
          exitUsd: exitUsd ?? 0,
          txExit: row.txSignature ?? undefined,
        });
        bookRealized(opts, pos, pnl);
      } else {
        opts.store.syncPositionToWallet(pos.id, walletAmt, pos.remainingUsd);
      }
    } else if (prev > 0n && next < prev) {
      const costSold = (pos.remainingUsd * Number(prev - next)) / Number(prev);
      const pnl = exitUsd != null ? exitUsd - costSold : -costSold;
      opts.store.applyPartialClose(pos.id, {
        soldRaw: (prev - next).toString(),
        remainingRaw: walletAmt,
        remainingUsd: Math.max(0, pos.remainingUsd - costSold),
        realizedPnlUsd: pnl,
        fullyClosed: false,
        isDryRun: pos.isDryRun,
        exitReason: "reconcile_wallet",
        exitUsd: exitUsd ?? 0,
        txExit: row.txSignature ?? undefined,
      });
      bookRealized(opts, pos, pnl);
    } else {
      const remaining = prev > 0n ? (pos.remainingUsd * Number(next)) / Number(prev) : pos.remainingUsd;
      opts.store.syncPositionToWallet(pos.id, walletAmt, remaining);
    }
  }
  opts.store.markPendingReconciled(row.id, pos.id);
  void opts.tg.send(
    `<b>♻️ Reconciled pending sell</b>\nposition <code>${pos.id}</code>\nwallet qty=<code>${walletAmt}</code>\ntx=<code>${row.txSignature}</code>`,
  );
  return true;
}
