/** Pump.fun bonding curve and PumpSwap AMM. Both are blocked, including as inner CPI. */
export const PUMP_FUN_PROGRAMS = [
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA",
] as const;

const PUMP = new Set<string>(PUMP_FUN_PROGRAMS);

export function isPumpProgram(id: string | null | undefined): boolean {
  return id != null && PUMP.has(id);
}

const PUMP_LABEL = /pump\.fun|pumpswap/i;

/** Route labels only. A token name or symbol is not a route. */
function labelMentionsPump(value: unknown): boolean {
  if (typeof value === "string") return PUMP_LABEL.test(value);
  if (!value || typeof value !== "object") return false;
  if (Array.isArray(value)) {
    return value.some((item) => !!item && typeof item === "object" && labelMentionsPump(item));
  }
  for (const [key, child] of Object.entries(value)) {
    if (typeof child === "string") {
      if (/^(label|amm|ammName)$/i.test(key) && PUMP_LABEL.test(child)) return true;
    } else if (labelMentionsPump(child)) {
      return true;
    }
  }
  return false;
}

/** Program ids anywhere, plus route labels. Simulation logs carry the program id. */
export function mentionsPump(value: unknown): boolean {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  if (PUMP_FUN_PROGRAMS.some((id) => text.includes(id))) return true;
  return labelMentionsPump(value);
}
