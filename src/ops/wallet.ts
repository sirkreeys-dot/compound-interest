import { PublicKey } from "@solana/web3.js";
import { rpcConnection, withRpcFailover } from "../utils/http.js";

type TokenAccountPage = {
  value: Array<{ account: { data: Buffer } }>;
};

/**
 * SOL that landed in `owner` for one confirmed transaction.
 * The fee payer's balance already had the fee removed, so the fee is added back.
 */
export function lamportsReceivedByOwner(opts: {
  owner: string;
  accountKeys: string[];
  preBalances: Array<number | bigint>;
  postBalances: Array<number | bigint>;
  feeLamports: number | bigint;
  /** When set, only these accounts' closed rent is removed. Omit to keep the older all-accounts behaviour. */
  ownedAccountKeys?: string[];
}): bigint | null {
  const i = opts.accountKeys.indexOf(opts.owner);
  if (i < 0) return null;
  const pre = BigInt(opts.preBalances[i] ?? 0);
  const post = BigInt(opts.postBalances[i] ?? 0);
  const fee = i === 0 ? BigInt(opts.feeLamports) : 0n;
  let received = post - pre + fee;
  const owned = opts.ownedAccountKeys ? new Set(opts.ownedAccountKeys) : null;
  for (let j = 0; j < opts.accountKeys.length; j++) {
    if (j === i) continue;
    const key = opts.accountKeys[j];
    if (owned && (key == null || !owned.has(key))) continue;
    const before = BigInt(opts.preBalances[j] ?? 0);
    const after = BigInt(opts.postBalances[j] ?? 0);
    if (before > 0n && after === 0n) received -= before;
  }
  return received > 0n ? received : null;
}

/** Read-only. Lamports of SOL this owner received on a confirmed signature. */
export async function readConfirmedSolLamports(
  rpcUrl: string,
  owner: string,
  signature: string,
): Promise<bigint | null> {
  if (!rpcUrl || !owner || !signature) return null;
  try {
    const tx = await rpcConnection(rpcUrl).getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    });
    if (!tx?.meta) return null;
    const message = tx.transaction.message as {
      staticAccountKeys?: { toBase58(): string }[];
      accountKeys?: { toBase58(): string }[];
    };
    const keys = (message.staticAccountKeys ?? message.accountKeys ?? []).map((k) => k.toBase58());
    const owned = new Set<string>([owner]);
    const pres = tx.meta.preTokenBalances ?? [];
    for (const bal of pres) {
      if (bal.owner === owner) {
        const key = keys[bal.accountIndex];
        if (key) owned.add(key);
      }
    }
    return lamportsReceivedByOwner({
      owner,
      accountKeys: keys,
      preBalances: tx.meta.preBalances,
      postBalances: tx.meta.postBalances,
      feeLamports: tx.meta.fee,
      ownedAccountKeys: [...owned],
    });
  } catch {
    return null;
  }
}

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
