import type { Watchlist } from "./watchlist.js";

/**
 * A booked loss feeds the cumulative cutoff and the consecutive streak.
 * A zero or a win does not. Full closes that should reset the streak call
 * noteConsecutiveClose directly.
 */
export function recordRealizedLoss(
  watchlist: Watchlist,
  paper: boolean,
  pos: { traderUserId: string | null; traderHandle: string | null },
  lossUsd: number,
): void {
  if (!(lossUsd < 0)) return;
  watchlist.dropNegativeNow(paper);
  if (!pos.traderUserId) return;
  watchlist.noteConsecutiveClose({
    userId: pos.traderUserId,
    handle: pos.traderHandle,
    pnlUsd: lossUsd,
  });
}
