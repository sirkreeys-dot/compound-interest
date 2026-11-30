/**
 * Resolves who to copy: leaderboard top-N (default) or a manual trader list.
 * Keys traders by FOMO userId. Alumni persisted in SQLite across restarts.
 */
import type { AppConfig, ChainName, TraderConfig } from "../types.js";
import type { Store } from "../store/db.js";
import { FomoRestClient } from "../fomo/client.js";
import { log } from "../utils/logger.js";

export interface WatchedTrader extends TraderConfig {
  userId: string;
  handle?: string;
  rank?: number;
  activeForEntries: boolean;
  source: "leaderboard" | "manual";
}

export interface WatchlistChange {
  added: WatchedTrader[];
  removed: WatchedTrader[];
  current: WatchedTrader[];
}

type LeaderboardRow = {
  rank?: number;
  handle?: string;
  userId?: string;
  displayName?: string;
  tradeCount?: number;
  trades?: number;
  numTrades?: number;
  totalTrades?: number;
  swapCount?: number;
  fills?: number;
};

const TRADE_COUNT_KEYS = [
  "tradeCount",
  "trades",
  "numTrades",
  "totalTrades",
  "swapCount",
  "fills",
] as const;

/** Trade count when the leaderboard row exposes one. Null if the API did not. */
export function leaderboardTradeCount(row: object): number | null {
  const rec = row as Record<string, unknown>;
  for (const key of TRADE_COUNT_KEYS) {
    const v = rec[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

type LeaderboardResponse = {
  window?: string;
  traders?: LeaderboardRow[];
  count?: number;
};

/** Monday 00:00 UTC after `now`. A trader dropped mid-week stays out until then. */
export function weekCooldownUntil(now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay();
  const daysUntilMonday = day === 0 ? 1 : day === 1 ? 7 : 8 - day;
  d.setUTCDate(d.getUTCDate() + daysUntilMonday);
  return d.toISOString();
}

export class Watchlist {
  private active: WatchedTrader[] = [];
  private ranked: WatchedTrader[] = [];
  private alumni: Map<string, WatchedTrader> = new Map();
  private timer: NodeJS.Timeout | null = null;
  private paperBook = false;
  private switchHooks: {
    notify?: (text: string) => void;
    pause?: (reason: string) => void;
  } = {};

  constructor(
    private readonly cfg: AppConfig,
    private readonly rest: FomoRestClient | null,
    private readonly onChange?: (change: WatchlistChange) => void | Promise<void>,
    private readonly store?: Store | null,
  ) {}

  /** Dry-run cutoff reads dry_closed only. Live cutoff reads closed only. */
  usePaperBook(on: boolean): void {
    this.paperBook = on;
  }

  /** Alerts and the pause used when a trader is switched. Copying limits are unchanged. */
  setSwitchHooks(hooks: { notify?: (text: string) => void; pause?: (reason: string) => void }): void {
    this.switchHooks = hooks;
  }

  listActive(): WatchedTrader[] {
    return [...this.active];
  }

  listAlumni(): WatchedTrader[] {
    return [...this.alumni.values()];
  }

  subscribeKeys(): string[] {
    return this.active.map((t) => t.handle || t.userId).filter(Boolean);
  }

  subscribeKeysWithOpen(openTraderKeys: string[]): string[] {
    const set = new Set(this.subscribeKeys());
    for (const k of openTraderKeys) {
      if (k) set.add(k);
    }
    for (const t of this.alumni.values()) {
      const key = t.handle || t.userId;
      if (
        key &&
        openTraderKeys.some(
          (o) =>
            o.toLowerCase() === key.toLowerCase() ||
            o === t.userId ||
            (t.handle && o.toLowerCase() === t.handle.toLowerCase()),
        )
      ) {
        set.add(key);
      }
    }
    return [...set];
  }

  findActive(alertUserId: string | null, handle: string | null): WatchedTrader | null {
    return this.active.find((t) => matches(t, alertUserId, handle)) ?? null;
  }

  findForClose(alertUserId: string | null, handle: string | null): WatchedTrader | null {
    const a = this.findActive(alertUserId, handle);
    if (a) return a;
    for (const t of this.alumni.values()) {
      if (matches(t, alertUserId, handle)) return t;
    }
    return null;
  }

  async start(): Promise<void> {
    this.loadAlumniFromStore();
    await this.refresh("startup");
    if (this.cfg.traderSource === "leaderboard") {
      const ms = this.cfg.leaderboard.refreshHours * 3600_000;
      this.timer = setInterval(() => {
        void this.refresh("interval");
      }, ms);
      log.info(
        `Leaderboard watchlist refresh every ${this.cfg.leaderboard.refreshHours}h (window=${this.cfg.leaderboard.window} topN=${this.cfg.leaderboard.topN})`,
      );
    }
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private loadAlumniFromStore(): void {
    if (!this.store) return;
    try {
      for (const row of this.store.loadAlumni()) {
        this.alumni.set(row.userId, {
          userId: row.userId,
          handle: row.handle,
          enabled: true,
          chains: row.chains as ChainName[],
          rank: row.rank,
          activeForEntries: false,
          source: row.source,
        });
      }
      if (this.alumni.size) {
        log.info(`Loaded ${this.alumni.size} alumni trader(s) from SQLite`);
      }
    } catch (e) {
      log.warn("Failed to load alumni from SQLite", e);
    }
  }

  private persistAlumni(): void {
    if (!this.store) return;
    try {
      this.store.replaceAlumni(
        [...this.alumni.values()].map((t) => ({
          userId: t.userId,
          handle: t.handle,
          chains: t.chains,
          source: t.source,
          rank: t.rank,
        })),
      );
    } catch (e) {
      log.warn("Failed to persist alumni", e);
    }
  }

  /** Same cutoff refresh() uses. A win does not reset the close count. */
  private pastCutoff(t: { userId: string; handle?: string | null }, paper: boolean): boolean {
    if (!this.cfg.leaderboard.autoDropNegativePnl || !this.store) return false;
    const stats = this.store.traderRealizedStats(t.userId, t.handle ?? null, {
      book: paper ? "paper" : "live",
    });
    return stats.closes >= this.cfg.leaderboard.autoDropMinCloses && stats.realizedPnlUsd < 0;
  }

  /** Recompute the cutoff immediately. Paper closes never mix into the live book. */
  dropNegativeNow(paper: boolean): string[] {
    const dropped: string[] = [];
    this.active = this.active.filter((t) => {
      if (!this.pastCutoff(t, paper)) return true;
      this.alumni.set(t.userId, { ...t, activeForEntries: false });
      dropped.push(t.userId);
      log.warn(`Auto-drop ${t.handle ?? t.userId} after close (${paper ? "paper" : "live"} book)`);
      return false;
    });
    if (dropped.length) this.persistAlumni();
    return dropped;
  }

  private onCooldown(userId: string, now = new Date()): boolean {
    if (!this.store) return false;
    const until = this.store.getMeta(`cooldown_until:${userId}`);
    if (!until) return false;
    const t = Date.parse(until);
    return Number.isFinite(t) && t > now.getTime();
  }

  private eligibleForEntries(t: WatchedTrader, now: Date): boolean {
    if (t.enabled === false) return false;
    if (this.onCooldown(t.userId, now)) return false;
    return !this.pastCutoff(t, this.paperBook);
  }

  private pickNext(excludeUserId: string, now: Date): WatchedTrader | null {
    for (const t of this.ranked) {
      if (t.userId === excludeUserId) continue;
      if (!this.eligibleForEntries(t, now)) continue;
      return t;
    }
    return null;
  }

  /**
   * Consecutive losing full closes. A win resets the count. The third loss
   * stops new copies of that trader until next Monday 00:00 UTC and copies
   * the next ranked trader. Open positions are left to the existing sell rules.
   */
  noteConsecutiveClose(opts: {
    userId: string;
    handle?: string | null;
    pnlUsd: number;
    now?: Date;
  }): { switched: boolean; paused: boolean; streak: number } {
    if (!this.store || !opts.userId) return { switched: false, paused: false, streak: 0 };
    const key = `consec_loss:${opts.userId}`;
    if (opts.pnlUsd >= 0) {
      this.store.setMeta(key, "0");
      return { switched: false, paused: false, streak: 0 };
    }
    const streak = Number(this.store.getMeta(key) ?? "0") + 1;
    this.store.setMeta(key, String(streak));
    if (streak < 3) return { switched: false, paused: false, streak };
    const now = opts.now ?? new Date();
    const until = weekCooldownUntil(now);
    this.store.setMeta(`cooldown_until:${opts.userId}`, until);
    this.store.setMeta(key, "0");
    const dropped = this.active.find((t) => t.userId === opts.userId);
    this.active = this.active.filter((t) => t.userId !== opts.userId);
    if (dropped) {
      this.alumni.set(opts.userId, { ...dropped, activeForEntries: false });
      this.persistAlumni();
    }
    const oldName = opts.handle ?? dropped?.handle ?? opts.userId;
    const reason = `3 consecutive losing copy-trades; cooldown until ${until}`;
    const next = this.pickNext(opts.userId, now);
    if (!next) {
      this.switchHooks.pause?.(`no_eligible_trader:${opts.userId}`);
      this.switchHooks.notify?.(
        `<b>Copying paused</b>\nStopped ${oldName}.\nNo eligible trader left.\nReason: ${reason}`,
      );
      return { switched: true, paused: true, streak: 3 };
    }
    if (!this.active.some((t) => t.userId === next.userId)) {
      this.active.push({ ...next, activeForEntries: true });
      this.alumni.delete(next.userId);
      this.persistAlumni();
    }
    this.switchHooks.notify?.(
      `<b>Switched trader</b>\nOld: ${oldName}\nNew: ${next.handle ?? next.userId}\nReason: ${reason}`,
    );
    return { switched: true, paused: false, streak: 3 };
  }

  async refresh(reason: string): Promise<WatchlistChange> {
    const prev = [...this.active];
    let next: WatchedTrader[];

    if (this.cfg.traderSource === "manual") {
      next = this.cfg.traders
        .filter((t) => t.enabled)
        .map((t, i) => {
          const userId = t.userId ?? `manual:${(t.handle ?? i).toString().toLowerCase()}`;
          return {
            ...t,
            userId,
            handle: t.handle,
            activeForEntries: true,
            source: "manual" as const,
            chains: t.chains?.length ? t.chains : (["solana", "base"] as ChainName[]),
          };
        });
      for (const t of next) {
        if (t.userId.startsWith("manual:")) {
          log.warn(
            `Manual trader ${t.handle} has no userId — prefer resolving via FOMO and setting userId`,
          );
        }
      }
    } else {
      next = await this.fetchLeaderboardTop();
      if (next.length === 0 && prev.length > 0) {
        log.warn(
          `Leaderboard refresh (${reason}) returned no traders; keeping ${prev.length} active`,
        );
        this.switchHooks.notify?.(
          `<b>Leaderboard empty</b>\nKept the previous ${prev.length} trader(s). Copying was not paused.`,
        );
        return { added: [], removed: [], current: prev };
      }
    }

    this.ranked = next.map((t) => ({ ...t }));
    const now = new Date();
    next = next.filter((t) => {
      if (this.pastCutoff(t, this.paperBook)) {
        log.warn(`Auto-drop ${t.handle ?? t.userId}: copied closes are net-negative`);
        return false;
      }
      return this.eligibleForEntries(t, now);
    });

    const prevIds = new Set(prev.map((t) => t.userId));
    const nextIds = new Set(next.map((t) => t.userId));
    const added = next.filter((t) => !prevIds.has(t.userId));
    const removed = prev.filter((t) => !nextIds.has(t.userId));

    for (const r of removed) {
      this.alumni.set(r.userId, { ...r, activeForEntries: false });
    }
    for (const a of added) {
      this.alumni.delete(a.userId);
    }
    // Drop alumni who somehow reappear as active (already handled) — also
    // drop alumni with no open positions? Keep all until manually cleared;
    // subscribeKeysWithOpen gates sockets.

    this.active = next;
    this.persistAlumni();

    const change: WatchlistChange = { added, removed, current: next };
    log.info(
      `Watchlist refresh (${reason}): ${next.length} active, ${this.alumni.size} alumni` +
        (added.length || removed.length
          ? ` (+${added.length} / -${removed.length})`
          : " (unchanged)"),
    );
    for (const t of next) {
      log.info(`  #${t.rank ?? "?"} ${t.handle ?? "?"} userId=${t.userId}`);
    }

    if (added.length || removed.length || reason === "startup") {
      if (added.length || removed.length) await this.onChange?.(change);
    }
    if (next.length === 0) {
      this.switchHooks.pause?.("no_eligible_trader");
      this.switchHooks.notify?.(
        `<b>Copying paused</b>\nNo eligible trader left on the leaderboard.`,
      );
    }
    return change;
  }

  private async fetchLeaderboardTop(): Promise<WatchedTrader[]> {
    if (!this.rest) {
      throw new Error("FOMO_API_KEY required for traderSource=leaderboard");
    }
    const window = this.cfg.leaderboard.window;
    const topN = this.cfg.leaderboard.topN;
    const body = (await this.rest.getJson(
      `/v2/leaderboard/${window}?limit=${topN}`,
    )) as LeaderboardResponse;

    const rows = Array.isArray(body.traders) ? body.traders : [];
    const out: WatchedTrader[] = [];
    const minTrades = this.cfg.leaderboard.minTrades ?? 0;
    let sawTradeCount = false;
    for (const row of rows.slice(0, topN)) {
      if (!row.userId) {
        log.warn(`Leaderboard row missing userId (handle=${row.handle}) — skipped`);
        continue;
      }
      const trades = leaderboardTradeCount(row);
      if (trades != null) sawTradeCount = true;
      if (minTrades > 0 && trades != null && trades < minTrades) {
        log.info(
          `Leaderboard skip ${row.handle ?? row.userId}: trades=${trades} < minTrades ${minTrades}`,
        );
        continue;
      }
      out.push({
        userId: row.userId,
        handle: row.handle,
        enabled: true,
        rank: row.rank,
        chains: this.cfg.filters.allowedChains.filter(
          (c) => c === "solana" || c === "base" || this.cfg.filters.allowedChains.includes(c),
        ) as ChainName[],
        activeForEntries: true,
        source: "leaderboard",
      });
    }
    if (minTrades > 0 && rows.length > 0 && !sawTradeCount) {
      log.warn(
        `Leaderboard ${window} rows did not include a trade count (tradeCount/trades/numTrades/totalTrades/swapCount/fills); minTrades=${minTrades} was not applied`,
      );
    }
    if (!out.length) {
      log.warn(`Leaderboard ${window} returned 0 traders with userId`);
    }
    return out;
  }
}

function matches(
  t: WatchedTrader,
  alertUserId: string | null,
  handle: string | null,
): boolean {
  if (alertUserId && t.userId === alertUserId) return true;
  if (t.handle && handle) {
    return t.handle.replace(/^@/, "").toLowerCase() === handle.replace(/^@/, "").toLowerCase();
  }
  return false;
}
