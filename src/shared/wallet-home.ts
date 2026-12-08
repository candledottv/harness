// The wallet home: every wallet by who can sign for it, the total, and the most the agents could still spend
// today, read from one core method that every view calls (`wallet.home`). The method names, the result's types
// and the group words live here alone, so a view on another surface copies this one file. Both methods are a
// view's only: no agent or harness connection can call them (server.ts's METHOD_ROLES).
//
// The vault's half is what `candle vault status --json` says with no unlock: whether there is one, the ways
// in, and the backups. Nothing here prompts, unlocks or holds a secret.
import { type ChainSlug, chainOf } from "./chains"

/** The one wallet home: groups, total, and the agents' worst case. */
export const WALLET_HOME_METHOD = "wallet.home"
/** The person's choice to read the vault keys' balances over their RPC: `{ on: boolean }`. Answers the home. */
export const VAULT_BALANCES_METHOD = "wallet.vaultBalances"
export const WALLET_METHODS = [WALLET_HOME_METHOD, VAULT_BALANCES_METHOD] as const

/** The embedded wallet's group: the account's own wallet, whose key Candle's wallet provider holds. */
export const EMBEDDED_WALLET_GROUP = "Embedded wallet"
export const CANDLE_SIGNS = "Candle signs"
export const AGENT_WALLETS_GROUP = "Agent wallets"
export const CAPPED_KEYS = "capped keys"
export const ONLY_YOU_SIGN = "only you sign"

export type Machine = "mac" | "linux" | "windows"

export function machineOf(platform: string): Machine {
  if (platform === "darwin") return "mac"
  if (platform === "win32") return "windows"
  return "linux"
}

const MACHINE_WORDS: Readonly<Record<Machine, string>> = { mac: "this Mac", linux: "this computer", windows: "this PC" }

/** The vault's group, always qualified, never the bare word: on Hyperliquid a vault is someone else's strategy. */
export const vaultGroupLabel = (machine: Machine): string => `Your vault · keys on ${MACHINE_WORDS[machine]}`

/** Why there's no vault on Windows: the candle CLI, the only process that holds a vault, isn't built for it. */
export const NO_VAULT_ON_WINDOWS = "Not on Windows yet. Your vault stays on your Mac or Linux machine, and every agent wallet can still come home to it from there."

/** How to deposit to a wallet: its address in full, its chain in words, and what may be sent to it. */
export interface Receive {
  address: string
  chain: ChainSlug
  /** The chain in words: "Solana", "Robinhood Chain". */
  chainWords: string
  /** What may be sent to it: "SOL and Solana tokens only". */
  accepts: string
}

export function receiveFor(address: string, chain: ChainSlug): Receive {
  const entry = chainOf(chain)
  const family = entry.family === "solana" ? `${entry.displayName} tokens` : `${entry.displayName} tokens (ERC-20)`
  return { address, chain, chainWords: entry.displayName, accepts: `${entry.native.symbol} and ${family} only` }
}

export type HomeKind = "embedded" | "agent" | "vault"

export interface HomeWallet {
  /** Who signs: the type is the risk. */
  kind: HomeKind
  address: string
  chain: ChainSlug
  /** What the person calls it: their name for it, its label, or its short address. */
  name: string
  /** The label the candle CLI knows it by, where it has one: what `--from` takes. */
  label?: string
  receive: Receive
  native: { symbol: string; amount: number | null }
  /** Tokens it holds besides the native asset; null when they weren't read. */
  tokens: number | null
  /** What it holds in dollars, priced holdings only; null when nothing of it was read or priced. */
  usd: number | null
  /** Holdings with no price, left out of `usd`. */
  unpriced?: number
  /** The agents whose keys can spend from it. */
  agents: string[]
  /** A TEE wallet whose key was stopped: it trades no more, and its funds go home with `candle tee sweep`. */
  stopped?: true
  /** An agent wallet's pinned vault key, where a sweep sends everything. */
  pinnedVault?: string
  /** Its Hyperliquid account, on an EVM wallet that isn't a vault key (hasPerpsAccount): where the Hyperliquid rails go. */
  perps?: PerpsAccount
  /** Why its balance wasn't read. */
  unread?: string
}

/**
 * A wallet's Hyperliquid account on the main dex, from Hyperliquid's public `/info` (`clearinghouseState`), read with
 * no key. `withdrawableUsd` is Hyperliquid's own `withdrawable`: what can leave now.
 */
export type PerpsAccount =
  | { read: true; accountUsd: number; marginUsedUsd: number; withdrawableUsd: number; positions: number; readAt: number }
  | { read: false; why: string }

/** A wallet with a Hyperliquid account: an EVM agent wallet, or the embedded wallet on an EVM chain. */
export const hasPerpsAccount = (w: Pick<HomeWallet, "kind" | "chain">): boolean => w.kind !== "vault" && chainOf(w.chain).family === "evm"

/** A Hyperliquid account in words: "$1,200 · $900 can leave · $300 margin used · 2 positions". */
export function perpsWords(p: PerpsAccount, money: (usd: number) => string): string {
  if (!p.read) return `not read: ${p.why}`
  const positions = p.positions === 0 ? "no positions" : p.positions === 1 ? "1 position" : `${p.positions} positions`
  return `${money(p.accountUsd)} · ${money(p.withdrawableUsd)} can leave · ${money(p.marginUsedUsd)} margin used · ${positions}`
}

/** One cap on an agent's key, and who holds it: the Candle Harness for what the core runs, Candle for the key. */
export interface KeyCap {
  by: "Harness" | "Candle"
  usd: number
  /** What's used in its window; null when nobody says (Candle doesn't answer what a key has used). */
  usedUsd: number | null
  window: "day" | "week" | "month" | "life"
  /** When it starts again (epoch ms); null for a cap over the key's life. */
  resetsAt: number | null
}

export interface AgentKey {
  agent: string
  caps: KeyCap[]
  /**
   * What it may still spend today: the least left under any of its caps, a cap whose use isn't read counted
   * as unused. `no-cap`: nothing caps it. `unread`: Candle's caps on the key aren't read yet and nothing else
   * caps it. `held`: Candle refused it at its cap, or stopped it, and it spends nothing until that lifts.
   */
  state: "capped" | "no-cap" | "unread" | "held"
  canSpendUsd: number | null
  /** The cap that binds: the least left. */
  binding?: KeyCap
  held?: { until: number | null }
}

export type AgentsCanSpend =
  | { kind: "capped"; usd: number }
  | { kind: "no-cap"; agents: string[] }
  | { kind: "unread"; agents: string[] }
  | { kind: "none" }

/** A way into the vault, as `vault status` names it without an unlock. */
export interface WayIn {
  factor: "passphrase" | "security key" | "passkey" | "Touch ID" | "another factor"
  label: string
  available: boolean
  /** The CLI's id for it: what removing it takes. */
  id?: string
}

export type VaultState =
  | {
      state: "present"
      waysIn: WayIn[]
      lastVerifiedBackupAt: number | null
      lastBackupAt: number | null
      /** Where the last backup went, in words: "iCloud", "a removable drive". */
      lastBackupWhere: string | null
      /** When the vault last changed (a key, a name, a way in): a backup before it misses the change. */
      lastChangedAt?: number | null
      readAt: number
    }
  | { state: "missing"; readAt: number }
  | { state: "unsupported"; why: string }
  | { state: "unreadable"; why: string; readAt: number }

export interface VaultGroup {
  label: string
  signs: typeof ONLY_YOU_SIGN
  vault: VaultState
  /** The vault keys the person last listed (`candle vault list`, in the prompt pane); listing them needs an unlock. */
  keys: HomeWallet[]
  /** The person's choice: read the keys' balances over their RPC, and count them in the total. Off until they say. */
  balances: boolean
}

export interface WalletHome {
  readAt: number
  embedded: { label: typeof EMBEDDED_WALLET_GROUP; signs: typeof CANDLE_SIGNS; wallets: HomeWallet[] }
  agents: { label: typeof AGENT_WALLETS_GROUP; signs: typeof CAPPED_KEYS; wallets: HomeWallet[]; keys: AgentKey[] }
  vault: VaultGroup
  total: {
    usd: number
    /** A wallet in it wasn't read or priced: the total is what was. */
    partial: boolean
    /** Whether it counts the vault keys: only once the person switched their balances on. */
    vault: boolean
  }
  agentsCanSpend: AgentsCanSpend
  /** Addresses the person saved on Candle as trusted linked wallets: the Move form's saved destinations. */
  saved?: SavedAddress[]
  /** The portfolio read's failure, in words, when there's no read to show. */
  failed?: string
}

export interface SavedAddress {
  address: string
  chain: ChainSlug
  name: string
}

/** The worst case in words: the one line under the total. */
export function canSpendWords(can: AgentsCanSpend, money: (usd: number) => string): string {
  if (can.kind === "capped") return `agents can spend ${money(can.usd)} more today`
  if (can.kind === "no-cap") return `no cap set: ${can.agents.join(", ")} can spend without a limit`
  if (can.kind === "unread") return `agents' caps not read yet: ${can.agents.join(", ")}`
  return "no agent can spend"
}

/** What each kind of wallet is called, the same on every surface. */
export const HOME_KIND_WORDS: Readonly<Record<HomeKind, string>> = { embedded: "embedded wallet", agent: "agent wallet", vault: "vault key" }

/** Who can spend from the embedded wallet and from a vault key, in one sentence each. */
export const EMBEDDED_SPENDS = "Candle signs: its key is with Candle's wallet provider, and your agents pay from it under their caps."
export const VAULT_SPENDS = "Only you, on this machine, after the vault asks for a way in."

const WINDOW_WORDS: Readonly<Record<KeyCap["window"], string>> = { day: "a day", week: "a week", month: "a month", life: "over the key's life" }

/** When a cap starts again or a hold lifts, in the machine's own time: "00:00" within a day, else the date. */
export function resetWords(at: number, now: number): string {
  const d = new Date(at)
  const clock = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`
  return at - now < 86_400_000 ? clock : `${d.toLocaleString("en-US", { month: "short" })} ${d.getDate()}`
}

/** One cap, and who holds it: "$50 a day, the Candle Harness's · $12 used · resets 00:00". */
export function capWords(cap: KeyCap, now: number, money: (usd: number) => string): string {
  const by = cap.by === "Harness" ? "the Candle Harness's" : "Candle's, on the key"
  const used = cap.usedUsd === null ? "use not read" : `${money(cap.usedUsd)} used`
  return `${money(cap.usd)} ${WINDOW_WORDS[cap.window]}, ${by} · ${used}${cap.resetsAt !== null ? ` · resets ${resetWords(cap.resetsAt, now)}` : ""}`
}

/** What a key may still spend, in words. */
export function keyWords(key: AgentKey, now: number, money: (usd: number) => string): string {
  if (key.state === "capped") return `can spend ${money(key.canSpendUsd ?? 0)} more today`
  if (key.state === "no-cap") return "no cap set: it can spend without a limit"
  if (key.state === "held") return `held by Candle${key.held?.until ? ` until ${resetWords(key.held.until, now)}` : ""}: it spends nothing`
  return "Candle's caps on its key not read yet"
}

/** Every wallet on the home, in its order: the embedded wallet's, the agents', the vault's. */
export const homeWallets = (home: WalletHome): HomeWallet[] => [...home.embedded.wallets, ...home.agents.wallets, ...home.vault.keys]
