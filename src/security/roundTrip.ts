/** Loss in bps of a round trip: USD in vs USD received selling the tokens back. */
export function roundTripLossBps(usdIn: number, usdOut: number): number | null {
  if (!(usdIn > 0) || !(usdOut >= 0) || !Number.isFinite(usdIn) || !Number.isFinite(usdOut)) {
    return null;
  }
  return Math.round((1 - usdOut / usdIn) * 10_000);
}

/** Both legs of a transfer fee, as bps of the starting amount. 1500 bps in is about 2775 bps out. */
export function bothLegTransferFeeLossBps(feeBps: number): number {
  if (!(feeBps > 0) || !Number.isFinite(feeBps)) return 0;
  const keep = (1 - feeBps / 10_000) ** 2;
  return Math.round((1 - keep) * 10_000);
}

/** Quote loss plus the Token-2022 fee on both legs, still measured against the same threshold. */
export function roundTripWithFeeRejection(
  usdIn: number,
  usdOut: number | null,
  feeBps: number,
  maxLossBps: number,
): string | null {
  if (usdOut == null || !Number.isFinite(usdOut)) return roundTripRejection(usdIn, usdOut, maxLossBps);
  const quoteLoss = roundTripLossBps(usdIn, usdOut);
  if (quoteLoss == null) return roundTripRejection(usdIn, usdOut, maxLossBps);
  const feeLoss = bothLegTransferFeeLossBps(feeBps);
  const total = quoteLoss + feeLoss;
  if (!(maxLossBps > 0)) return null;
  if (total > maxLossBps) {
    return `round_trip: loss ${total}bps > roundTripMaxLossBps ${maxLossBps} (quote ${quoteLoss}bps + transfer fee ${feeLoss}bps)`;
  }
  return null;
}

export function roundTripRejection(usdIn: number, usdOut: number | null, maxLossBps: number): string | null {
  if (!(maxLossBps > 0)) return null;
  if (usdOut == null || !Number.isFinite(usdOut)) {
    return "round_trip: sell quote had no USD out (fail closed)";
  }
  const loss = roundTripLossBps(usdIn, usdOut);
  if (loss == null) return "round_trip: could not compute loss (fail closed)";
  if (loss > maxLossBps) {
    return `round_trip: loss ${loss}bps > roundTripMaxLossBps ${maxLossBps} (in=${usdIn} out=${usdOut})`;
  }
  return null;
}
