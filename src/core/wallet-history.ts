// The transfers in and out of the account's wallets (`wallet.history`), read from the chain over the person's own
// Solana RPC, the one the wallet home's balances use. No Candle read lists a wallet's transfers.
// - A transaction counts only when every instruction in it is a transfer (or the compute budget, or making the
//   receiving token account): a swap, a trade or a program's own move isn't a transfer, and is left out.
// - SOL from a system transfer; a token from the owner's own balance before and after, so its mint and owner are
//   Candle's chain's word, never guessed from a token account.
// - Hood wallets aren't read: no RPC answers an EVM wallet's transfers without an indexer, so each is said as not read.
// - Vault keys only once the person switched their balances on: reading them is the person's choice.
import { solanaRpcFault } from "../config"
import type { HistoryRow, WalletHistory } from "../shared/ceremony"
import { addressKey, type ChainSlug, chainOf, sameAddress } from "../shared/chains"
import { terminalText } from "../shared/terminal-text"
import type { HomeKind } from "../shared/wallet-home"

export const HISTORY_PER_WALLET = 25
const TIMEOUT_MS = 10_000
const SYSTEM = "11111111111111111111111111111111"
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111"
const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PQnx7a8B8EuZtUwUWo"])
const ATA = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"

/** One transfer as one wallet saw it. */
export interface ChainTransfer {
  signature: string
  at: number
  direction: "in" | "out"
  counterparty: string
  /** The mint, or `SOL`. */
  asset: string
  amount: number
}

export type HistoryRead = { transfers: ChainTransfer[]; readAt: number } | { error: string; readAt: number }

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

/** The transfers one parsed transaction (`getTransaction`, jsonParsed) made in or out of `address`. */
export function transfersOf(tx: unknown, address: string, signature: string): ChainTransfer[] {
  const t = rec(tx)
  const meta = rec(t?.meta)
  if (!t || !meta || meta.err !== null) return []
  const at = typeof t.blockTime === "number" ? t.blockTime * 1000 : 0
  const instructions = arr(rec(rec(t.transaction)?.message)?.instructions).map(rec)
  const allTransfers = instructions.every((ix) => {
    const program = ix?.programId
    if (program === COMPUTE_BUDGET || program === ATA) return true
    const type = rec(ix?.parsed)?.type
    if (program === SYSTEM) return type === "transfer"
    return typeof program === "string" && TOKEN_PROGRAMS.has(program) && (type === "transfer" || type === "transferChecked")
  })
  if (!allTransfers || instructions.length === 0) return []
  const out: ChainTransfer[] = []
  for (const ix of instructions) {
    if (ix?.programId !== SYSTEM) continue
    const info = rec(rec(ix.parsed)?.info)
    const lamports = info?.lamports
    if (typeof lamports !== "number" || typeof info?.source !== "string" || typeof info.destination !== "string") continue
    if (sameAddress(info.source, address)) out.push({ signature, at, direction: "out", counterparty: info.destination, asset: "SOL", amount: lamports / 1e9 })
    else if (sameAddress(info.destination, address)) out.push({ signature, at, direction: "in", counterparty: info.source, asset: "SOL", amount: lamports / 1e9 })
  }
  // A token: the owner's own balance before and after, by mint; the other side is the owner whose balance moved the other way.
  const balances = (field: "preTokenBalances" | "postTokenBalances") =>
    arr(meta[field]).flatMap((b) => {
      const r = rec(b)
      const amount = Number(rec(r?.uiTokenAmount)?.uiAmountString ?? 0)
      return typeof r?.owner === "string" && typeof r.mint === "string" && Number.isFinite(amount) ? [{ owner: r.owner, mint: r.mint, amount }] : []
    })
  const delta = new Map<string, number>()
  for (const b of balances("postTokenBalances")) delta.set(`${addressKey(b.owner)}|${b.mint}`, (delta.get(`${addressKey(b.owner)}|${b.mint}`) ?? 0) + b.amount)
  for (const b of balances("preTokenBalances")) delta.set(`${addressKey(b.owner)}|${b.mint}`, (delta.get(`${addressKey(b.owner)}|${b.mint}`) ?? 0) - b.amount)
  for (const [key, moved] of delta) {
    const [owner, mint] = key.split("|") as [string, string]
    if (owner !== addressKey(address) || moved === 0) continue
    const other = [...delta].find(([k, m]) => k.endsWith(`|${mint}`) && k !== key && Math.sign(m) === -Math.sign(moved))
    out.push({ signature, at, direction: moved > 0 ? "in" : "out", counterparty: other ? other[0].split("|")[0]! : "unknown", asset: mint, amount: Math.abs(moved) })
  }
  return out
}

/** A Solana wallet's last transfers over the RPC: its signatures, then each transaction. Errors name the host, never the URL. */
export async function readSolanaTransfers(input: { url: string; address: string; now: number; limit?: number; fetch?: Fetch }): Promise<HistoryRead> {
  const fault = solanaRpcFault(input.url)
  if (fault) return { error: terminalText(`the RPC ${fault}`, { maxLength: 240 }), readAt: input.now }
  const call = async (method: string, params: unknown[]): Promise<unknown> => {
    const res = await (input.fetch ?? (fetch as unknown as Fetch))(input.url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = (await res.json()) as { result?: unknown; error?: { message?: unknown } }
    if (body.error) throw new Error(typeof body.error.message === "string" ? body.error.message.slice(0, 200) : "the RPC refused it")
    return body.result
  }
  try {
    const sigs = arr(await call("getSignaturesForAddress", [input.address, { limit: input.limit ?? HISTORY_PER_WALLET }]))
    const transfers: ChainTransfer[] = []
    for (const s of sigs) {
      const r = rec(s)
      if (typeof r?.signature !== "string" || r.err !== null) continue
      const tx = await call("getTransaction", [r.signature, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0 }])
      transfers.push(...transfersOf(tx, input.address, r.signature))
    }
    return { transfers, readAt: input.now }
  } catch (error) {
    return { error: terminalText(`${new URL(input.url).host}: ${error instanceof Error ? (error.name === "TimeoutError" ? "no answer in 10 s" : error.message) : String(error)}`, { maxLength: 240 }), readAt: input.now }
  }
}

export interface HistoryWallet {
  address: string
  name: string
  kind: HomeKind
  chain: ChainSlug
}

/** The account's history: every wallet's transfers, one row each, newest first; the wallets not read, and why. */
export function walletHistory(input: {
  now: number
  wallets: readonly HistoryWallet[]
  read: (w: HistoryWallet) => HistoryRead | undefined
  symbolOf: (chain: ChainSlug, mint: string) => string
}): WalletHistory {
  const rows: HistoryRow[] = []
  const unread: WalletHistory["unread"] = []
  const nameOf = (address: string) => input.wallets.find((w) => sameAddress(w.address, address))?.name
  for (const w of input.wallets) {
    if (chainOf(w.chain).family !== "solana") {
      unread.push({ address: w.address, name: w.name, why: `${chainOf(w.chain).name} transfers aren't read here yet` })
      continue
    }
    const read = input.read(w)
    if (!read) {
      unread.push({ address: w.address, name: w.name, why: "not read yet" })
      continue
    }
    if ("error" in read) {
      unread.push({ address: w.address, name: w.name, why: read.error })
      continue
    }
    for (const t of read.transfers) {
      const name = nameOf(t.counterparty)
      rows.push({
        at: t.at,
        direction: t.direction,
        wallet: { address: w.address, name: w.name, kind: w.kind },
        chain: w.chain,
        counterparty: { address: t.counterparty, ...(name ? { name } : {}) },
        asset: t.asset === "SOL" ? "SOL" : input.symbolOf(w.chain, t.asset),
        amount: t.amount,
        signature: t.signature,
      })
    }
  }
  rows.sort((a, b) => b.at - a.at || a.signature.localeCompare(b.signature))
  return { readAt: input.now, rows, unread }
}
