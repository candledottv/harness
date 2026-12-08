// Moving money from a view while the candle CLI stays the only signer. The Move form picks a rail from where the
// money is and where it goes; the core runs that rail's one CLI command with the CLI's prompt channel
// (prompt-channel-contract.ts, vendored from CLI 0.13.74) and relays each step to the view that started it, and to no
// one else (`ceremony.*`, and the `ceremony` topic). The view draws every step in the CLI's own words and answers only
// what the person typed. `wallet.history` lists the transfers in and out of the account's wallets.
//
// The method names, the rails, and every type a view reads live here, so a view on another surface (Candle Desktop)
// copies this file with prompt-channel-contract.ts. Every method is a view's only: no agent, harness, bot or pane
// connection can start a ceremony, see its steps or answer one (server.ts's METHOD_ROLES).
import { chainOf, type ChainSlug, isAddressOn, sameAddress } from "./chains"
import type { PromptChannelStep } from "./prompt-channel-contract"
import { type HomeKind, type HomeWallet, hasPerpsAccount, type PerpsAccount, type WalletHome } from "./wallet-home"

/** Starts one rail's command for this view: a `MoveRequest` in, a `CeremonyStart` back. */
export const CEREMONY_START_METHOD = "ceremony.start"
/** Answers the one step the CLI is waiting on: `{ ceremonyId, step, text }`. Nothing of the text comes back. */
export const CEREMONY_ANSWER_METHOD = "ceremony.answer"
/** Stops the step the CLI is waiting on, as Ctrl-C does at a terminal: `{ ceremonyId }`. */
export const CEREMONY_CANCEL_METHOD = "ceremony.cancel"
/** The transfers in and out of the account's wallets, newest first: `{ fresh? }` in, a `WalletHistory` back. */
export const WALLET_HISTORY_METHOD = "wallet.history"
export const CEREMONY_METHODS = [CEREMONY_START_METHOD, CEREMONY_ANSWER_METHOD, CEREMONY_CANCEL_METHOD] as const
/** Where a ceremony's `CeremonyEvent`s come: to the view that started it alone. */
export const CEREMONY_TOPIC = "ceremony"

/** The first candle CLI that speaks the prompt channel. */
export const CHANNEL_CLI = "0.13.74"

/** Refusal codes a view acts on. */
export const CLI_NO_CHANNEL = "CLI_NO_CHANNEL"
export const NO_VAULT_HERE = "NO_VAULT_HERE"
export const USE_THE_CARD = "USE_THE_CARD"

export type RailId = "vault-fund" | "vault-transfer" | "tee-sweep" | "vault-demote" | "transfer" | "bridge" | "perps-deposit" | "perps-withdraw" | "perps-transfer"

export interface Rail {
  id: RailId
  /** The candle CLI command it runs, or for the bridge the card it proposes (`candle_bridge`). */
  runs: string
  label: string
  /** Who signs, in the form's words. */
  signs: string
  /** It runs on this machine's vault: absent where the CLI keeps none. */
  vault: boolean
  /** The CLI may ask the owner to confirm on the web: only Candle's own rail, for the embedded wallet. */
  web: boolean
}

export const RAILS: Readonly<Record<RailId, Rail>> = {
  "vault-fund": { id: "vault-fund", runs: "candle vault fund", label: "Your vault to an agent wallet", signs: "Signed on this machine by your vault.", vault: true, web: false },
  "vault-transfer": { id: "vault-transfer", runs: "candle vault transfer", label: "Your vault to anywhere", signs: "Signed on this machine by your vault.", vault: true, web: false },
  "tee-sweep": { id: "tee-sweep", runs: "candle tee sweep", label: "Agent wallet home", signs: "Signed on this machine by your vault.", vault: true, web: false },
  "vault-demote": { id: "vault-demote", runs: "candle vault demote", label: "Agent wallet home, stopped for good", signs: "Signed on this machine by your vault.", vault: true, web: false },
  transfer: { id: "transfer", runs: "candle transfer", label: "Embedded wallet out", signs: "Signed by Candle, once you confirm.", vault: false, web: true },
  bridge: { id: "bridge", runs: "candle_bridge", label: "Bridge", signs: "A card you approve, as every bridge is.", vault: false, web: false },
  "perps-deposit": { id: "perps-deposit", runs: "candle perps deposit", label: "Hyperliquid deposit", signs: "Signed by the wallet's own key.", vault: false, web: false },
  "perps-withdraw": { id: "perps-withdraw", runs: "candle perps withdraw", label: "Hyperliquid withdraw", signs: "Your withdrawal, signed by the wallet's key.", vault: false, web: false },
  "perps-transfer": { id: "perps-transfer", runs: "candle perps transfer", label: "Hyperliquid transfer", signs: "Signed by the wallet's own key.", vault: false, web: false },
}

/** The rails that run on the vault: none of them opens a URL or waits on the web. */
export const VAULT_RAILS: readonly RailId[] = (Object.keys(RAILS) as RailId[]).filter((id) => RAILS[id].vault)

/** Where money is or goes, as the form offers it. `hyperliquid`: a wallet's Hyperliquid account, by the wallet's address. */
export interface MoveEnd {
  kind: HomeKind | "hyperliquid" | "saved" | "new"
  address: string
  chain: ChainSlug
  name: string
  /** The CLI's label for a vault key or agent wallet. */
  label?: string
  stopped?: true
  /** An agent wallet's pinned vault key: where a sweep sends everything. */
  pinnedVault?: string
  agents?: string[]
  /** A Hyperliquid account's: whose wallet it is. */
  of?: HomeKind
  /** A Hyperliquid account's figures, as the home read them. */
  perps?: PerpsAccount
}

export const endOf = (w: HomeWallet): MoveEnd => ({
  kind: w.kind,
  address: w.address,
  chain: w.chain,
  name: w.name,
  ...(w.label ? { label: w.label } : {}),
  ...(w.stopped ? { stopped: true as const } : {}),
  ...(w.pinnedVault ? { pinnedVault: w.pinnedVault } : {}),
  ...(w.agents.length ? { agents: w.agents } : {}),
})

const hyperliquidOf = (w: HomeWallet): MoveEnd => ({ kind: "hyperliquid", of: w.kind, address: w.address, chain: w.chain, name: `${w.name} on Hyperliquid`, ...(w.agents.length ? { agents: w.agents } : {}), ...(w.perps ? { perps: w.perps } : {}) })

/** Where money can leave from: every wallet on the home, and each Hyperliquid account. */
export function sourcesOf(home: WalletHome): MoveEnd[] {
  const wallets = [...home.embedded.wallets, ...home.agents.wallets, ...home.vault.keys]
  return [...wallets.map(endOf), ...wallets.filter(hasPerpsAccount).map(hyperliquidOf)]
}

/** The destination picker's groups: your wallets (and Hyperliquid accounts), then saved addresses. A new address is typed. */
export interface DestinationGroups {
  yours: MoveEnd[]
  saved: MoveEnd[]
}

export function destinationsFor(home: WalletHome, from: MoveEnd): DestinationGroups {
  const yours = sourcesOf(home).filter((d) => !(d.kind === from.kind && sameAddress(d.address, from.address)) && "rail" in railFor(from, d))
  const saved = (home.saved ?? []).map((s): MoveEnd => ({ kind: "saved", address: s.address, chain: s.chain, name: s.name })).filter((d) => "rail" in railFor(from, d))
  return { yours, saved }
}

/** A new address typed in the picker, on the chain its shape says, when it's one the rail can take. */
export function newEnd(address: string, from: MoveEnd): MoveEnd | undefined {
  const trimmed = address.trim()
  if (!isAddressOn(from.chain, trimmed)) return undefined
  return { kind: "new", address: trimmed, chain: from.chain, name: "new address" }
}

const otherChain = (a: MoveEnd, b: MoveEnd) => a.chain !== b.chain
const shareAgent = (a: MoveEnd, b: MoveEnd) => (a.agents ?? []).some((x) => (b.agents ?? []).includes(x))

/** The rail between two ends, or why there's none, in words. */
export function railFor(from: MoveEnd, to: MoveEnd): { rail: RailId } | { none: string } {
  if (from.kind === "hyperliquid") {
    if (to.kind === "hyperliquid") return sameAddress(from.address, to.address) ? { rail: "perps-transfer" } : { none: "Hyperliquid moves money only between one wallet's own balances." }
    if (from.of === "embedded" && to.kind === "embedded") return { rail: "perps-withdraw" }
    if (from.of === "agent" && to.kind === "agent" && shareAgent(from, to)) return { rail: "perps-withdraw" }
    return { none: "A Hyperliquid withdrawal lands in the same key's own wallet, on Solana or Hood." }
  }
  if (to.kind === "hyperliquid") {
    if (from.kind === "embedded" && to.of === "embedded") return { rail: "perps-deposit" }
    if (from.kind === "agent" && to.of === "agent" && shareAgent(from, to)) return { rail: "perps-deposit" }
    if (from.kind === "vault") return { none: "Your vault keys don't trade on Hyperliquid: fund an agent wallet, and deposit from it." }
    return { none: "A deposit goes to the same key's own Hyperliquid account." }
  }
  if (from.kind === "vault") {
    if (otherChain(from, to)) return { none: `A vault key sends on its own chain, ${chainOf(from.chain).name}: only the bridge crosses chains, between agent wallets.` }
    return to.kind === "agent" ? { rail: "vault-fund" } : { rail: "vault-transfer" }
  }
  if (from.kind === "agent") {
    if (from.stopped) return to.kind === "vault" && from.pinnedVault !== undefined && sameAddress(to.address, from.pinnedVault) ? { rail: "tee-sweep" } : { none: "A stopped agent wallet goes only home, to its pinned vault key, with a sweep." }
    if (otherChain(from, to)) return to.kind === "agent" && shareAgent(from, to) ? { rail: "bridge" } : { none: "Only the bridge crosses chains, and only to the same key's agent wallet on the other chain." }
    return from.label ? { rail: "vault-transfer" } : { none: "Its key isn't one this machine's vault lists: list the vault's keys (candle vault list), then pick it again." }
  }
  if (from.kind === "embedded") {
    if (otherChain(from, to)) return to.kind === "embedded" ? { rail: "bridge" } : { none: "Only the bridge crosses chains, to the embedded wallet on the other chain." }
    return { rail: "transfer" }
  }
  return { none: "Money leaves only from one of your wallets." }
}

/** The assets a rail takes from this end, as the CLI names them. An empty list: it moves everything. */
export function railAssets(rail: RailId, from: MoveEnd): string[] {
  const evm = chainOf(from.chain).family === "evm"
  switch (rail) {
    case "vault-fund":
    case "vault-transfer":
    case "perps-deposit":
    case "bridge":
      return evm ? ["ETH", "USDG"] : ["SOL", "USDC"]
    case "transfer":
      return evm ? ["ETH", "USDG"] : ["SOL", "USDC", "CNDL"]
    case "perps-withdraw":
    case "perps-transfer":
      return ["USDC"]
    case "tee-sweep":
    case "vault-demote":
      return []
  }
}

/** What a bridge lands as: native for native, a stablecoin for a stablecoin. */
export const BRIDGE_PAIR: Readonly<Record<string, string>> = { SOL: "ETH", USDC: "USDG", ETH: "SOL", USDG: "USDC" }

/** A rail's limits, stated before Review: the one asset it takes, the minimum, the fee, where the money sits afterwards. */
export interface RailLimits {
  asset: string
  minimum: string
  fee: string
  after: string
  /** Said before Review where it holds: a permanent step, or the web confirm the CLI may ask for. */
  note?: string
}

const canLeave = (from: MoveEnd): { note?: string } =>
  from.perps?.read ? { note: `$${from.perps.withdrawableUsd.toLocaleString("en-US", { maximumFractionDigits: 2 })} can leave its Hyperliquid account now, by Hyperliquid's own count.` } : {}

export function railLimits(rail: RailId, from: MoveEnd, to: MoveEnd): RailLimits {
  const chain = chainOf(from.chain)
  const gas = chain.family === "evm" ? `${chain.name} gas, paid in ETH` : "the Solana network fee, about 0.000005 SOL"
  const assets = railAssets(rail, from)
  const either = assets.length > 1 ? `${assets.slice(0, -1).join(", ")} or ${assets.at(-1)}` : (assets[0] ?? "")
  switch (rail) {
    case "vault-fund":
      return { asset: `${either} on ${chain.name}`, minimum: "none set by the CLI", fee: gas, after: `in ${to.name}, where its agent's key can spend it within its caps` }
    case "vault-transfer":
      return { asset: `${either} on ${chain.name}; max sends all of it, less the fee`, minimum: "none set by the CLI", fee: gas, after: to.kind === "vault" ? `in ${to.name}, which only you sign for` : `at ${to.name}, outside your vault` }
    case "tee-sweep":
      return { asset: "everything it holds, its tokens first", minimum: "none", fee: `${gas}, for each send`, after: `in its pinned vault key, ${to.name}, which only you sign for` }
    case "vault-demote":
      return { asset: "everything it holds", minimum: "none", fee: `${gas}, for each send`, after: "in its pinned vault key", note: "It stops the wallet for good first: Candle never turns a stopped wallet back on." }
    case "transfer":
      return { asset: `${either} on ${chain.name}`, minimum: "none set by the CLI", fee: gas, after: `at ${to.name}`, note: "Candle signs from the embedded wallet. If it asks you to confirm in your browser, the CLI says so here." }
    case "bridge":
      return { asset: `${either}, landing as ${assets.map((a) => BRIDGE_PAIR[a]).join(" or ")}`, minimum: "Relay's, shown with its quote", fee: "Relay's cost, shown with its quote; Candle charges no fee", after: `in ${to.name} on ${chainOf(to.chain).name}` }
    case "perps-deposit":
      return { asset: `${either}, arriving as USDC`, minimum: "none set by the CLI; a new Hyperliquid account keeps 1 USDC to open", fee: "Relay's cost, shown with its quote; Candle charges no fee", after: `in ${to.name}, as USDC margin` }
    case "perps-withdraw":
      return { asset: "USDC only", minimum: "10 USDC", fee: "Relay's fees, at most 5%", after: `in ${to.name} on ${chainOf(to.chain).name}`, ...canLeave(from) }
    case "perps-transfer":
      return { asset: "USDC only", minimum: "none set by the CLI", fee: "none from Candle", after: "in the same Hyperliquid account, on the other dex", ...canLeave(from) }
  }
}

/** What a view sends to `ceremony.start`: a rail and the form's fields, never a command line. */
export interface MoveRequest {
  rail: RailId
  /** The address it leaves from: a wallet on the home, or for a Hyperliquid rail the wallet whose account it is. */
  from: string
  /** Where it goes, by address. Left out of a sweep and a demote: the pinned vault. */
  to?: string
  asset?: string
  /** A decimal amount, or `max` where the rail takes it (`vault-transfer`). */
  amount?: string
  /** `perps-transfer`: the builder dex, and which way. */
  dex?: string
  toDex?: boolean
  /** The new address the person clicked through as new: the same address as `to`. */
  newAddress?: string
}

export type CeremonyStart =
  | { state: "started"; ceremonyId: string; rail: RailId; command: string; notes: string[]; warning?: string }
  /** `to` is an address the person hasn't sent to: shown in groups of four, and started only once they click it through. */
  | { state: "new-address"; address: string; grouped: string; notes: string[] }

export type CeremonyOutcomeKind = "finished" | "pending" | "cancelled" | "didnt_finish" | "no-channel" | "broken"

export interface CeremonyOutcome {
  kind: CeremonyOutcomeKind
  exitCode: number | null
  words: string
  /** No channel: today's command, which still runs as it always has, outside the CLI's prompt channel. */
  line?: string
}

/**
 * What the `ceremony` topic carries, in order, to the view that started the ceremony. `sensitive`: a step of a ceremony
 * that may show a secret (the recovery phrase, a new passphrase), which the CLI's own frame never marks: draw it
 * outside a webview, and never put it on the clipboard.
 *
 * What the view may keep of a ceremony with a `sensitive` step:
 * - On a `clear` step, drop the text of every step before it.
 * - On `ended`, with an outcome other than `finished` or `pending`, drop the text of every step.
 * - On `ended`, `finished` or `pending`, find the last step that is not a `show` (an ask of any kind, `factor`
 *   included, or a `clear`). Drop it and every step before it; if there is none, drop every step.
 * - So all that may stay is what the CLI said after its last ask or `clear`: only in the view that ran the ceremony,
 *   never journalled, logged or sent elsewhere.
 */
export type CeremonyEvent =
  | { ceremonyId: string; type: "hello"; cli: string }
  | { ceremonyId: string; type: "step"; step: PromptChannelStep; sensitive?: true }
  | { ceremonyId: string; type: "done"; id: number }
  | { ceremonyId: string; type: "ended"; outcome: CeremonyOutcome }

/** Why the CLI's steps can't be asked here, in words for every surface: the command it would have run comes beside it as `line`. */
export const updateTheCli = (found: string | undefined): string => `This needs candle ${CHANNEL_CLI} or later${found ? ` (this machine has ${found})` : ""}: run candle update.`

/** One transfer in or out of one of the account's wallets. */
export interface HistoryRow {
  /** Epoch ms. */
  at: number
  direction: "in" | "out"
  wallet: { address: string; name: string; kind: HomeKind }
  chain: ChainSlug
  /** The other side: its address, and its name where it's one of yours. */
  counterparty: { address: string; name?: string }
  asset: string
  amount: number
  signature: string
}

export interface WalletHistory {
  readAt: number
  rows: HistoryRow[]
  /** Wallets whose transfers weren't read, and why. */
  unread: { address: string; name: string; why: string }[]
}

const CSV_HEAD = ["time", "direction", "wallet", "wallet_address", "chain", "asset", "amount", "counterparty", "counterparty_address", "signature"]

const cell = (value: string): string => (/[",\n\r]/.test(value) || /^[=+\-@\t]/.test(value) ? `"${value.replace(/"/g, '""').replace(/^([=+\-@\t])/, "'$1")}"` : value)

/** The history as CSV, newest first, a cell that a spreadsheet would run as a formula quoted and marked. */
export function historyCsv(h: WalletHistory): string {
  const rows = h.rows.map((r) => [new Date(r.at).toISOString(), r.direction, r.wallet.name, r.wallet.address, r.chain, r.asset, String(r.amount), r.counterparty.name ?? "", r.counterparty.address, r.signature])
  return `${[CSV_HEAD, ...rows].map((row) => row.map(cell).join(",")).join("\n")}\n`
}
