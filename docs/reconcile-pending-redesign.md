# reconcilePending redesign

`src/store/reconcilePending.ts` is past the two-fix limit. Do not add another branch to it. Replace the note, booking, and in-progress paths with the three functions below, then delete the old branches in the same change.

## 1. One notes parser

`reserved_usd=([0-9.]+)` at `reconcilePending.ts` (the release path and the sell-booking path) stops at the first non-digit, so `1e-7` is read as `1`. The same shape is stripped with `reserved_usd=[0-9.]+`. Writers interpolate a JS number at `src/engine/copy.ts` and `src/store/db.ts`, which can emit exponent form.

One parser should read `reserved_raw` as an integer and `reserved_usd` as a full JS number, including an exponent. The same parser should strip those tokens. Writers should emit a fixed decimal so new rows do not depend on the exponent form. Booking and `releaseForRetry` both call this parser. No second regex.

## 2. One booking function for wins and losses

`bookRealized` only forwards `pnl < 0`. `onRealizedLoss` in `src/index.ts` also returns unless the number is negative. `noteConsecutiveClose` already resets the streak when `pnl >= 0`. A reconciled win therefore never clears the 3-loss streak.

One function should book the signed result (daily PnL, position PnL) and always hand that signed result to the cutoff and the streak. A win resets. A loss increments and can drop the trader. A zero does not reset. The wallet-remainder cases (full close, proportional, original bag = current + reserved) stay inside this function as one cost calculation, not three branches that each call a different hook.

## 3. A real in-progress check

The no-signature path treats `pre_broadcast` younger than 60 seconds as still in progress, then marks anything older unresolved and alerts once. A buy that is still inside `buyToken` after 60 seconds is alerted anyway. A buy that died with no signature is quiet for up to a minute.

Replace the timer with the in-progress set the copy engine already keeps for a buy that has entered `executeBuy` and has not returned. Reconcile skips a row that is in that set. A row that is not in the set and has no signature is unresolved immediately, and the existing `presign_alerted` note still sends Telegram once. No third copy of the alert text.
