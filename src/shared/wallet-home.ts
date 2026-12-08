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
export const NO_VAULT_ON_WINDOWS = "The candle CLI, which keeps the vault, runs on macOS and Linux only, so there's no vault on this PC."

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
  /** Why its balance wasn't read. */
  unread?: string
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
}

export type VaultState =
  | {
      state: "present"
      waysIn: WayIn[]
      lastVerifiedBackupAt: number | null
      lastBackupAt: number | null
      /** Where the last backup went, in words: "iCloud", "a removable drive". */
      lastBackupWhere: string | null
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
  /** The portfolio read's failure, in words, when there's no read to show. */
  failed?: string
}

/** The worst case in words: the one line under the total. */
export function canSpendWords(can: AgentsCanSpend, money: (usd: number) => string): string {
  if (can.kind === "capped") return `agents can spend ${money(can.usd)} more today`
  if (can.kind === "no-cap") return `no cap set: ${can.agents.join(", ")} can spend without a limit`
  if (can.kind === "unread") return `agents' caps not read yet: ${can.agents.join(", ")}`
  return "no agent can spend"
}

/** Every wallet on the home, in its order: the embedded wallet's, the agents', the vault's. */
export const homeWallets = (home: WalletHome): HomeWallet[] => [...home.embedded.wallets, ...home.agents.wallets, ...home.vault.keys]
