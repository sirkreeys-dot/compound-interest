import type { Watchlist } from "./watchlist.js";

/**
 * A booked result feeds the consecutive streak. A loss also refreshes the
 * cumulative cutoff. A zero does not move the streak.
 */
export function recordRealizedLoss(
  watchlist: Watchlist,
  paper: boolean,
  pos: { traderUserId: string | null; traderHandle: string | null },
  pnlUsd: number,
): void {
  if (!Number.isFinite(pnlUsd) || pnlUsd === 0) return;
  if (pnlUsd < 0) watchlist.dropNegativeNow(paper);
  if (!pos.traderUserId) return;
  watchlist.noteConsecutiveClose({
    userId: pos.traderUserId,
    handle: pos.traderHandle,
    pnlUsd,
  });
}
