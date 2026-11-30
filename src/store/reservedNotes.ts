/** One pattern for reserved_raw and reserved_usd, including exponent form. */
const RESERVED_NOTE = String.raw`reserved_raw=(\d+)|reserved_usd=([0-9.]+(?:e[+-]?\d+)?)`;

function reservedNote(): RegExp {
  return new RegExp(RESERVED_NOTE, "gi");
}

/** Fixed decimal so a new note is never written as 1e-7. */
export function formatReservedUsd(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  return n.toFixed(12).replace(/0+$/, "").replace(/\.$/, "");
}

export function readReserved(notes: string | null | undefined): { raw: string | null; usd: number } {
  let raw: string | null = null;
  let usd = 0;
  for (const match of (notes ?? "").matchAll(reservedNote())) {
    if (match[1]) raw = match[1];
    if (match[2]) {
      const n = Number(match[2]);
      if (Number.isFinite(n)) usd = n;
    }
  }
  return { raw, usd };
}

export function stripReserved(notes: string | null | undefined): string {
  return (notes ?? "").replace(reservedNote(), "").replace(/[ \t]{2,}/g, " ").trim();
}
