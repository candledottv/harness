// Agent access (shared/agent-access.ts holds the answer's shape): every key on the account from the owner's `candle keys
// list --json`, each with its level, caps and use, the wallets it may use and its state; and the words of each change,
// from a closed table. Whether a change runs at once is never decided here: core-main asks the CLI's own table
// (cli-table.ts) through resolveCall, and only a row it marks `less-access` runs without the CLI's own steps.
//
// Only these fields of a row are taken: nothing a read might carry reaches a view, and no row holds a key's secret.
import { type AccessKey, type AccessWallet, type KeyChangeId, type KeyChangeRequest, type KeyChangeWay, KEY_PREFIX, type KeyState, levelOf } from "../shared/agent-access"
import { apiKeyPrefix } from "../shared/api-key"
import { terminalText } from "../shared/terminal-text"
import { short } from "../shared/wallet-names"
import { type KeyCap, resetWords } from "../shared/wallet-home"
import { nextWindowStart } from "./limits"

/** One key as `keys list --json` lists it, cut to what the Wallet tab says. */
export interface KeyRow {
  prefix: string
  label?: string
  scopes: string[]
  revokedAt: number | null
  pausedAt: number | null
  expiresAt: number | null
  /** The old secret's last moment, after a rotation. */
  previousUntil: number | null
  txLimit?: { usd: number; reset: "never" | "daily" | "weekly" | "monthly" }
  /** What it spent in each window, in dollars; null where Candle didn't say. */
  usage: { day: number | null; week: number | null; month: number | null; life: number | null }
  walletScope: "all" | "selected"
  embeddedWallet: "allowed" | "denied"
}

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const time = (v: unknown): number | null => {
  const at = typeof v === "string" ? Date.parse(v) : Number.NaN
  return Number.isFinite(at) ? at : null
}
const micros = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v / 1_000_000 : null)
const RESETS = new Set(["never", "daily", "weekly", "monthly"])

/** `keys list --json` as rows; undefined when it isn't the list's shape. */
export function parseKeyRows(json: unknown): KeyRow[] | undefined {
  const keys = rec(json)?.keys
  if (!Array.isArray(keys)) return undefined
  return keys.flatMap((raw): KeyRow[] => {
    const k = rec(raw)
    if (!k || typeof k.keyPrefix !== "string" || !KEY_PREFIX.test(k.keyPrefix)) return []
    const tx = rec(k.txLimit)
    const usage = rec(k.usage)
    const usd = micros(tx?.usdMicros)
    return [
      {
        prefix: k.keyPrefix,
        ...(typeof k.label === "string" && k.label !== "" ? { label: terminalText(k.label, { maxLength: 40 }) } : {}),
        scopes: Array.isArray(k.scopes) ? k.scopes.filter((s): s is string => typeof s === "string" && /^[a-z_]+:[a-z_]+$/.test(s)) : [],
        revokedAt: time(k.revokedAt),
        pausedAt: time(k.pausedAt),
        expiresAt: time(k.expiresAt),
        previousUntil: time(k.previousKeyExpiresAt),
        ...(usd !== null && typeof tx?.reset === "string" && RESETS.has(tx.reset) ? { txLimit: { usd, reset: tx.reset as "never" | "daily" | "weekly" | "monthly" } } : {}),
        usage: { day: micros(usage?.todayUsdMicros), week: micros(usage?.weekUsdMicros), month: micros(usage?.monthUsdMicros), life: micros(usage?.lifetimeUsdMicros) },
        walletScope: k.walletScope === "selected" ? "selected" : "all",
        embeddedWallet: k.embeddedWallet === "denied" ? "denied" : "allowed",
      },
    ]
  })
}

/** A key's selected wallets, from `keys wallets <prefix> --json`, each with the id `keys wallets set` takes. */
export interface SelectedWallet extends AccessWallet {
  linkedWalletId: string
}

export function parseKeyWallets(json: unknown): SelectedWallet[] | undefined {
  const wallets = rec(json)?.wallets
  if (!Array.isArray(wallets)) return undefined
  return wallets.flatMap((raw): SelectedWallet[] => {
    const w = rec(raw)
    if (!w || typeof w.linkedWalletId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(w.linkedWalletId) || typeof w.address !== "string" || !/^[0-9A-Za-z]{20,64}$/.test(w.address)) return []
    const chain = typeof w.chain === "string" ? terminalText(w.chain, { maxLength: 16 }) : ""
    return [{ linkedWalletId: w.linkedWalletId, address: w.address, chain, name: typeof w.label === "string" && w.label !== "" ? terminalText(w.label, { maxLength: 40 }) : short(w.address) }]
  })
}

const CAP_WINDOW = { daily: "day", weekly: "week", monthly: "month", never: "life" } as const

function stateOf(row: KeyRow, now: number): { state: KeyState; words: string } {
  if (row.revokedAt !== null) return { state: "revoked", words: "revoked: it does nothing now" }
  if (row.expiresAt !== null && row.expiresAt <= now) return { state: "expired", words: "expired" }
  if (row.pausedAt !== null) return { state: "stopped", words: "stopped: Candle refuses everything it asks until it's resumed" }
  if (row.previousUntil !== null && row.previousUntil > now) return { state: "rotating", words: `rotated: the old secret works until ${resetWords(row.previousUntil, now)}` }
  return { state: "active", words: row.expiresAt !== null ? `active, until ${resetWords(row.expiresAt, now)}` : "active" }
}

/** Candle's cap on a key, and what's used in its window. */
export function candleCap(row: KeyRow, now: number): KeyCap | undefined {
  if (!row.txLimit) return undefined
  const window = CAP_WINDOW[row.txLimit.reset]
  const used = window === "day" ? row.usage.day : window === "week" ? row.usage.week : window === "month" ? row.usage.month : row.usage.life
  return { by: "Candle", usd: row.txLimit.usd, usedUsd: used, window, resetsAt: nextWindowStart(row.txLimit.reset, now) }
}

export function accessKey(
  row: KeyRow,
  ctx: {
    now: number
    agent?: string
    /** The Candle Harness's own caps for its agent. */
    harnessCaps: KeyCap[]
    selected: SelectedWallet[] | null
    bound: AccessWallet[]
    way: (change: KeyChangeId) => KeyChangeWay
  },
): AccessKey {
  const candle = candleCap(row, ctx.now)
  const { state, words } = stateOf(row, ctx.now)
  const changes: AccessKey["changes"] = {}
  const offered: KeyChangeId[] =
    state === "revoked" ? [] : [state === "stopped" ? "resume" : "stop", "rotate", "revoke", "cap", "level", "embedded", ...(row.walletScope === "selected" ? (["wallets"] as const) : []), "scope", "approve-signer"]
  for (const change of offered) changes[change] = ctx.way(change)
  return {
    prefix: row.prefix,
    ...(row.label ? { label: row.label } : {}),
    ...(ctx.agent ? { agent: ctx.agent } : {}),
    level: levelOf(row.scopes),
    caps: [...(candle ? [candle] : []), ...ctx.harnessCaps],
    wallets: { scope: row.walletScope, embedded: row.embeddedWallet, selected: row.walletScope === "selected" ? (ctx.selected?.map(({ linkedWalletId: _id, ...w }) => w) ?? null) : null, bound: ctx.bound },
    state,
    stateWords: words,
    changes,
  }
}

export type ChangeWords = { ok: true; words: string[] } | { ok: false; code: string; message: string }

const DOLLARS = /^\d{1,9}(?:\.\d{1,2})?$/

/**
 * A change and its fields to the command's words, each checked. `held`: the Candle Harness holds this key, so a rotated
 * secret has somewhere to go. `selected`: the key's selected wallets, read just now.
 */
export function changeWords(req: KeyChangeRequest, ctx: { row: KeyRow; held: boolean; selected: SelectedWallet[] | null }): ChangeWords {
  const no = (code: string, message: string): ChangeWords => ({ ok: false, code, message })
  const prefix = ctx.row.prefix
  switch (req.change) {
    case "stop":
      return { ok: true, words: ["keys", "stop", prefix] }
    case "resume":
      return { ok: true, words: ["keys", "resume", prefix] }
    case "rotate":
      if (!ctx.held) return no("NOT_HELD_HERE", `The Candle Harness keeps only its own agents' keys, so a new secret for ${prefix} would have nowhere to go here: rotate it in your terminal with candle keys rotate ${prefix}.`)
      return { ok: true, words: ["keys", "rotate", prefix] }
    case "revoke":
      return { ok: true, words: ["keys", "revoke", prefix] }
    case "cap": {
      if (req.capUsd === "clear") return { ok: true, words: ["keys", "limit", prefix, "--clear"] }
      if (typeof req.capUsd !== "number" || !(req.capUsd > 0) || !DOLLARS.test(String(req.capUsd))) return no("BAD_CAP", "The cap is a dollar figure above 0, with at most two decimals, or clear.")
      const reset = req.reset ?? "daily"
      if (!RESETS.has(reset)) return no("BAD_CAP", "It resets daily, weekly, monthly or never.")
      return { ok: true, words: ["keys", "limit", prefix, "--tx-limit", String(req.capUsd), "--reset", reset] }
    }
    case "level":
      if (req.level !== "read" && req.level !== "write") return no("BAD_LEVEL", "A key here is Read or Write: a key that can move funds out never lives beside an agent.")
      return { ok: true, words: ["keys", "access", prefix, "--access", req.level] }
    case "embedded":
      if (req.embedded !== "allow" && req.embedded !== "deny") return no("BAD_FIELD", "embedded is allow or deny.")
      return { ok: true, words: ["keys", "update", prefix, "--embedded-wallet", req.embedded] }
    case "wallets": {
      if (!Array.isArray(req.wallets) || !req.wallets.every((w) => typeof w === "string")) return no("BAD_FIELD", "wallets is the list of addresses it keeps.")
      if (ctx.selected === null) return no("WALLETS_UNREAD", "Its wallets weren't read just now: open the keys again in a moment.")
      const kept = ctx.selected.filter((w) => req.wallets!.includes(w.address))
      if (kept.length !== req.wallets.length) return no("WIDENS", "A key here only gives wallets up: add one in Candle's agent console, where widening is yours.")
      return { ok: true, words: ["keys", "wallets", "set", prefix, "--wallets", kept.map((w) => w.linkedWalletId).join(",")] }
    }
    case "scope":
      if (req.scope !== "all" && req.scope !== "selected") return no("BAD_FIELD", "scope is all or selected.")
      return { ok: true, words: ["keys", "wallets", "scope", prefix, "--scope", req.scope] }
    case "approve-signer":
      if (typeof req.code !== "string" || !/^[A-Za-z0-9-]{4,64}$/.test(req.code)) return no("BAD_FIELD", "Type the code the trading machine printed.")
      return { ok: true, words: ["keys", "signer", "approve", req.code, "--key", prefix] }
  }
  return no("NOT_A_CHANGE", "That isn't one of the changes to a key.")
}

/** Each change's name as the CLI's steps run it: "Done: rotate a key finished." */
export const KEY_CHANGE_LABELS: Readonly<Record<KeyChangeId, string>> = {
  stop: "Stop a key",
  resume: "Resume a key",
  rotate: "Rotate a key",
  revoke: "Revoke a key",
  cap: "Change a key's cap",
  level: "Change a key's level",
  embedded: "Change a key's embedded wallet",
  wallets: "Change a key's wallets",
  scope: "Change a key's wallet scope",
  "approve-signer": "Approve a signer",
}

/** What a change that ran at once did, in words, when the CLI said it was done. */
export const DONE_WORDS: Readonly<Record<KeyChangeId, (prefix: string) => string>> = {
  stop: (p) => `Stopped ${p}: Candle refuses everything it asks, sells included, until it's resumed.`,
  resume: (p) => `Resumed ${p}.`,
  rotate: (p) => `Rotated ${p}.`,
  revoke: (p) => `Revoked ${p}: it does nothing now, and no wallet it held trades until rebound.`,
  cap: (p) => `${p}'s cap is lower now.`,
  level: (p) => `${p} reads only now.`,
  embedded: (p) => `${p} can't pay from the embedded wallet now.`,
  wallets: (p) => `${p} uses fewer wallets now.`,
  scope: (p) => `${p} uses only its selected wallets now.`,
  "approve-signer": (p) => `The signer is approved for ${p}.`,
}

/** The new secret in a rotation's stdout: the one key there, or nothing. */
export function rotatedKey(stdout: string, old: string): string | undefined {
  const found = [...new Set(stdout.match(/cndl_(?:live|test)_[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g) ?? [])].filter((k) => k !== old && apiKeyPrefix(k) !== undefined)
  return found.length === 1 ? found[0] : undefined
}
