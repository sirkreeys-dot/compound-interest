import { PublicKey } from "@solana/web3.js";
import { rpcConnection, withRpcFailover } from "../utils/http.js";

type TokenAccountPage = {
  value: Array<{ account: { data: Buffer } }>;
};

/** Sum of raw token units for `mint` held by `owner`. Read-only. Null if the account cannot be read. */
export async function tokenBalanceRaw(opts: {
  rpcUrl: string;
  owner: string;
  mint: string;
  getTokenAccountsByOwner?: (
    owner: PublicKey,
    filter: { mint: PublicKey },
  ) => Promise<TokenAccountPage>;
}): Promise<string | null> {
  if (!opts.owner || !opts.mint) return null;
  let ownerPk: PublicKey;
  let mintPk: PublicKey;
  try {
    ownerPk = new PublicKey(opts.owner);
    mintPk = new PublicKey(opts.mint);
  } catch {
    return null;
  }
  try {
    const page = opts.getTokenAccountsByOwner
      ? await opts.getTokenAccountsByOwner(ownerPk, { mint: mintPk })
      : await rpcConnection(opts.rpcUrl).getTokenAccountsByOwner(ownerPk, { mint: mintPk });
    let total = 0n;
    for (const row of page.value) {
      const data = row.account.data;
      if (!data || data.length < 72) return null;
      total += data.readBigUInt64LE(64);
    }
    return total.toString();
  } catch {
    return null;
  }
}

/** True when the balance is strictly above the ceiling. Equality is allowed. */
export function walletExceedsCeiling(lamports: number, maxSol: number): boolean {
  return lamports / 1_000_000_000 > maxSol;
}

/** Refuse live mode when the hot wallet holds more than the configured ceiling. */
export async function assertHotWalletCeiling(opts: {
  rpcUrl: string;
  secondaryUrl?: string;
  owner: string;
  maxSol: number;
}): Promise<void> {
  let lamports: number;
  try {
    lamports = await withRpcFailover([opts.rpcUrl, opts.secondaryUrl], async (url) => {
      const balance = await rpcConnection(url).getBalance(new PublicKey(opts.owner), "confirmed");
      if (!Number.isFinite(balance)) throw new Error("balance was not a number");
      return balance;
    });
  } catch {
    throw new Error("LIVE refused: could not read wallet balance (fail closed)");
  }
  const sol = lamports / 1_000_000_000;
  if (walletExceedsCeiling(lamports, opts.maxSol)) {
    throw new Error(`LIVE refused: wallet holds ${sol} SOL which is above maxWalletSol ${opts.maxSol}`);
  }
}
