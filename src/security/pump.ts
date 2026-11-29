/** Pump.fun bonding curve and PumpSwap AMM. Both are blocked, including as inner CPI. */
export const PUMP_FUN_PROGRAMS = [
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
] as const;

const PUMP = new Set<string>(PUMP_FUN_PROGRAMS);

export function isPumpProgram(id: string | null | undefined): boolean {
  return id != null && PUMP.has(id);
}

/** Route labels, AMM keys, and simulation logs (`Program <id> invoke`). */
export function mentionsPump(value: unknown): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (PUMP_FUN_PROGRAMS.some((id) => text.includes(id))) return true;
  return /pump\.fun|pumpswap/i.test(text);
}
