// Agent access on the Wallet tab: every key on the account, what it may do and spend, which wallets it may use, and its
// state; and each change to one. The harness never decides what widens: a change the candle CLI's own table marks as
// narrowing runs at once, and every other runs the CLI's own command step by step in the view that asked (the
// `ceremony` topic, as a move does), with whatever confirm the CLI asks for, the owner's browser confirm included.
//
// No answer here ever holds a key: a key is named by its prefix. A rotated key's new secret goes straight to where the
// core keeps keys, and is never shown, journalled or sent to a view. View only, as every wallet method is.
import type { KeyCap } from "./wallet-home"

/** Every key on the account, with what it may do: `{ fresh? }` in, an `AgentAccess` back. */
export const WALLET_KEYS_METHOD = "wallet.keys"
/** One change to one key: a `KeyChangeRequest` in, a `KeyChangeAnswer` back. */
export const KEY_CHANGE_METHOD = "wallet.keyChange"
export const AGENT_ACCESS_METHODS = [WALLET_KEYS_METHOD, KEY_CHANGE_METHOD] as const

/** What a key may do, in words: its preset, or what its scopes reach. */
export type KeyLevel = "Read" | "Write" | "Withdraw" | "Trade perps"

export function levelOf(scopes: readonly string[]): KeyLevel {
  if (scopes.includes("transfer:write")) return "Withdraw"
  if (scopes.some((s) => s.endsWith(":write") && s !== "perps:write")) return "Write"
  if (scopes.includes("perps:write")) return "Trade perps"
  return "Read"
}

export type KeyState = "active" | "stopped" | "revoked" | "expired" | "rotating"

export interface AccessWallet {
  address: string
  name: string
  chain: string
}

export interface AccessKey {
  prefix: string
  label?: string
  /** The Candle Harness's agent this key is, where it holds it. */
  agent?: string
  level: KeyLevel
  /** Each cap on it and what's used: Candle's on the key, and the Candle Harness's own for its agent. */
  caps: KeyCap[]
  wallets: {
    /** `all`: every wallet the account links. `selected`: only those named. */
    scope: "all" | "selected"
    /** The account's embedded wallet: allowed or not. */
    embedded: "allowed" | "denied"
    /** The wallets it's limited to, when its scope is `selected`; null when they weren't read. */
    selected: AccessWallet[] | null
    /** The agent wallets bound to it. */
    bound: AccessWallet[]
  }
  state: KeyState
  /** Its state in words: "stopped", "rotated: the old secret works until 14:05". */
  stateWords: string
  /** Each change, and how it runs: at once (the CLI's table says it only narrows), as the CLI's own steps, or not here, with why. */
  changes: Partial<Record<KeyChangeId, KeyChangeWay>>
}

export type KeyChangeWay = { way: "at-once" } | { way: "steps" } | { way: "not-here"; why: string }

export interface AgentAccess {
  readAt: number
  keys: AccessKey[]
  /** Why the keys weren't read, when they weren't. */
  failed?: string
}

export type KeyChangeId = "stop" | "resume" | "rotate" | "revoke" | "cap" | "level" | "embedded" | "wallets" | "scope" | "approve-signer"

export const KEY_CHANGE_WORDS: Readonly<Record<KeyChangeId, string>> = {
  stop: "stop",
  resume: "resume",
  rotate: "rotate",
  revoke: "revoke",
  cap: "change its cap",
  level: "change its level",
  embedded: "embedded wallet",
  wallets: "change its wallets",
  scope: "wallet scope",
  "approve-signer": "approve a signer",
}

export type CapReset = "daily" | "weekly" | "monthly" | "never"

/** What a view sends to `wallet.keyChange`: a change and its fields, never a command line. */
export interface KeyChangeRequest {
  change: KeyChangeId
  /** The key, by its prefix. */
  key: string
  /** `cap`: dollars, or `clear`. */
  capUsd?: number | "clear"
  reset?: CapReset
  /** `level`: what it may do. */
  level?: "read" | "write"
  /** `embedded`: allow or deny the embedded wallet. */
  embedded?: "allow" | "deny"
  /** `wallets`: the linked wallets it keeps, by address; any it held that aren't here are taken off it. */
  wallets?: string[]
  /** `scope`: every wallet, or only those selected. */
  scope?: "all" | "selected"
  /** `approve-signer`: the code the trading machine printed. */
  code?: string
}

export type KeyChangeAnswer =
  /** It ran at once: it only narrows. `ok`: the CLI said it was done. */
  | { state: "done"; ok: boolean; words: string; command: string }
  /** It runs as the CLI's own steps, on the `ceremony` topic. */
  | { state: "started"; ceremonyId: string; change: KeyChangeId; command: string; notes: string[] }

/** A key's prefix as the CLI prints it. */
export const KEY_PREFIX = /^[A-Za-z0-9]{4,16}$/
