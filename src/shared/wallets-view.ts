import { addressKey, type ChainSlug, chainFromCandle, chainName, defaultEvmChain, enabledChains, maybeChain, sameAddress } from "./chains"
import { terminalText } from "./terminal-text"
import { groupLookup, groupNameProblem, type WalletGroup } from "./wallet-groups"
import { buildNames, fold, lookupWallet, markedWords, short, type WalletNameEntry, walletName } from "./wallet-names"

// --- Agent status & caps ---

/** One of Candle's per-asset caps on a key: the most one buy may spend of that asset, in raw units. */
export interface AssetCap {
  /** Candle's name, lowercase: sol, usdc, cndl, eth or usdg. */
  asset: string
  /** A whole number of raw units, as a string so the status stays JSON. */
  maxPerTxRaw: string
}

export interface AgentStatus {
  readAt: number
  wallets: { solana?: string; evm?: string }
  embeddedWallet: "allowed" | "denied"
  /** The account's plan, as Candle names it: "free", "pro" or "max". */
  tier?: string
  feeBps?: number
  /** Launches a UTC day, per account: every key shares it. */
  dailyLaunchCap?: number
  /** Candle's requests a minute for this key: 30, 300 or 600 on Free, Pro and Max. */
  rateLimitPerMin?: number
  /** Candle's own cap on this key: USD volume over a window (UTC day for `daily`). Unset is unlimited. */
  keyLimit?: { usd: number; reset: string }
  /** Candle's per-asset caps on this key, on each buy (sells and base-pair swaps skip them). Unset is none. */
  assetCaps?: AssetCap[]
  /** The reads that failed; what they'd have said is unknown, not false. */
  unreadable: string[]
  /** The key's limits weren't read and no earlier read had them: Candle's caps are unknown, never "none". */
  limitsUnread?: boolean
}

// --- Limits formatting & lines ---

export type Side = "buy" | "sell" | "swap"

export type LimitResult =
  | { ok: true; unvalued: boolean; line: string; near?: boolean }
  | { ok: false; code: "OVER_TRADE_LIMIT" | "OVER_DAY_LIMIT"; message: string; line: string }

export const usd = (n: number): string => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

export function overWords(parts: readonly number[], limit: number): { parts: string[]; total: string } {
  for (let places = 2; ; places++) {
    const unit = 10 ** places
    const shown = parts.map((p) => Math.round(p * unit))
    const sum = shown.reduce((a, b) => a + b, 0)
    if (sum > Math.round(limit * unit) || places === 6) {
      const say = (n: number) => `$${(n / unit).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: places })}`
      return { parts: shown.map(say), total: say(sum) }
    }
  }
}

export type Enforcer = "Harness" | "Candle"

export interface LimitLine {
  by: Enforcer
  what: "trade" | "day" | "wallet-trade" | "wallet-day" | "volume" | "asset" | "none" | "unread"
  words: string
  wallet?: string
}

export interface WalletFigures {
  wallet: string
  name: string
  perTradeUsd: number
  perDayUsd: number
  usedUsd: number
}

// --- Key budget ---

export type ReadKind = "prices" | "bridges" | "linked" | "pnl" | "pins" | "lists" | "empty"

export const READ_ORDER: readonly ReadKind[] = ["prices", "bridges", "linked", "pnl", "pins", "lists", "empty"]

const TOOL_REQUESTS: Readonly<Record<string, number>> = { candle_execution_status: 4, candle_get_portfolio: 2, candle_trade: 3 }
export const requestsOf = (tool: string): number => TOOL_REQUESTS[tool] ?? 1

export const MCP_START_REQUESTS = 2
export const MCP_LIST_REQUESTS = 1
export const CORE_TRADE_REQUESTS = requestsOf("candle_trade") + requestsOf("candle_get_portfolio")

export const WINDOW_MS = 60_000
export const FREE_LIMIT = 30
export const PLAN_LIMITS: Readonly<Record<string, number>> = { free: 30, pro: 300, max: 600 }
export const BACKGROUND_SHARE = 0.5
export const PLAN_FILL = 0.9
export const LOWERED_MS = 2 * 60_000
export const CARD_RESERVE = 5

export interface Pace {
  everyMs?: number
  why: "limit" | "rate-limited" | "busy"
}

export interface KeyUse {
  agent: string
  limit: number
  keyLimit: number
  lowered: boolean
  used: number
  background: number
  allowance: number
}

export function paceWords(pace: Pace | undefined): string | undefined {
  if (!pace) return undefined
  if (pace.everyMs === undefined) return pace.why === "rate-limited" ? "waiting (Candle rate-limited)" : "waiting (room kept for trades)"
  const s = Math.round(pace.everyMs / 1000)
  const every = s < 90 ? `every ${s} s` : `every ${Math.round(s / 60)} min`
  return `${every} (${pace.why === "rate-limited" ? "Candle rate-limited" : "Candle's limit"})`
}

// --- Portfolio views ---

export interface TokenRow {
  mint: string
  symbol?: string
  amount: number
  usd: number | null
  buyers: string[]
}

export interface WalletView {
  address: string
  chain: ChainSlug
  kind: "embedded" | "tee"
  label?: string
  name?: string
  marked?: string
  agents: string[]
  active?: boolean
  stopped?: true
  stoppedOutside?: true
  heldTokens?: number
  balanceError?: string
  nativeSymbol: string
  native: { amount: number; usd: number | null } | null
  needsNative?: true
  tokens: TokenRow[] | null
}

export const viewName = (w: Pick<WalletView, "address" | "kind" | "label" | "name">): string => w.name ?? walletName(undefined, w)

export const viewTitle = (w: Pick<WalletView, "address" | "kind" | "label" | "name">): string => {
  const name = viewName(w)
  return w.kind === "tee" ? `${name} · TEE` : name === "embedded" ? name : `${name} · embedded`
}

export interface PortfolioView {
  readAt: number | null
  wallets: WalletView[]
  chains?: ChainSlug[]
  readOnly: { agent: string; command: string }[]
  deposit?: string
  teeNote?: string
  failed?: string
}

export interface AgentWallet {
  name: string
  wallet?: string
  evmWallet?: string
  embeddedWallet?: "allowed" | "denied"
  prefix?: string
}

// --- Empty accounts preview ---

export const START_DELAY_MS = 20_000
export const EMPTY_REFRESH_MS = 30 * 60_000
export const SETTLE_DELAY_MS = 15_000
export const RETRY_MS = 60_000
export const PREVIEW_CALLS = 4

export const previewArgv = (address: string): string[] => ["wallets", "close-empty", "--wallet", address, "--json"]

export interface EmptyAccounts {
  count: number
  netSol: string
  totalSol: string
  feeSol: string
  transactions: number
  firstOnly?: number
  at: number
}

export interface EmptyUnread {
  failed: string
  code: string
  at: number
}

export type EmptyState = EmptyAccounts | EmptyUnread

export const isCounted = (s: EmptyState | undefined): s is EmptyAccounts => s !== undefined && "count" in s

// --- Wallets shown filter ---

export type WalletsShown = "active" | "all" | `group:${string}` | string[]

export interface ShownGroup {
  name: string
  members: readonly string[]
}

export const shownGroup = (shown: WalletsShown): string | undefined => (typeof shown === "string" && shown.startsWith("group:") ? shown.slice(6) : undefined)

const MAX_NAMED = 20

export interface ShownWallet {
  address: string
  kind: "embedded" | "tee"
  label?: string
  agents: readonly string[]
  active?: boolean
  stopped?: true
}

export function parseShown(value: unknown): { ok: true; shown: WalletsShown } | { ok: false; message: string } {
  if (value === "active" || value === "all") return { ok: true, shown: value }
  if (typeof value === "string" && value.startsWith("group:")) {
    const why = groupNameProblem(value.slice(6))
    return why ? { ok: false, message: `group:<name> names one of your groups, and ${why}` } : { ok: true, shown: value as `group:${string}` }
  }
  if (Array.isArray(value) && value.length > 0 && value.length <= MAX_NAMED && value.every((v) => typeof v === "string" && v.trim() !== "" && v.length <= 64)) {
    return { ok: true, shown: [...new Set(value.map((v: string) => v.trim()))] }
  }
  return { ok: false, message: `it's "active", "all", "group:<name>", or a list of 1 to ${MAX_NAMED} wallets by "embedded", label or address` }
}

const nameMatches = (w: ShownWallet, name: string) =>
  name === w.address || (w.kind === "embedded" && fold(name) === "embedded") || (w.label !== undefined && fold(name) === fold(w.label))

export const isActive = (w: ShownWallet) => w.agents.length > 0 && w.active !== false

export function shownWallets<W extends ShownWallet>(wallets: readonly W[], shown: WalletsShown, groups: readonly ShownGroup[] = []): { shown: W[]; hidden: number } {
  const groupName = shownGroup(shown)
  const members = groupName !== undefined ? new Set(groups.find((g) => fold(g.name) === fold(groupName))?.members ?? []) : undefined
  const keep = wallets.filter((w) => w.stopped === true || (members ? members.has(w.address) : shown === "all" ? true : shown === "active" ? isActive(w) : Array.isArray(shown) && shown.some((name) => nameMatches(w, name))))
  return { shown: keep, hidden: wallets.length - keep.length }
}

export function unknownNames(wallets: readonly ShownWallet[], shown: WalletsShown, groups: readonly ShownGroup[] = []): string[] {
  const groupName = shownGroup(shown)
  if (groupName !== undefined) return groups.some((g) => fold(g.name) === fold(groupName)) ? [] : [`the group ${groupName}`]
  return Array.isArray(shown) ? shown.filter((name) => !wallets.some((w) => nameMatches(w, name))) : []
}

// --- Autonomy per wallet ---

export type WalletSetting = { setting: "ask" } | { setting: "inside"; perTradeUsd: number; perDayUsd: number }

export const ASK: WalletSetting = { setting: "ask" }

export interface AutonomyEntry {
  wallet: string
  name?: string
  value: WalletSetting
  at: string
  by: string
}

const MAX_FIGURE_USD = 1_000_000

export function dollars(value: unknown): number | undefined {
  const n = typeof value === "number" ? value : typeof value === "string" && /^\s*\$?\s*\d+(\.\d+)?\s*$/.test(value) ? Number(value.replace(/[$\s]/g, "")) : NaN
  if (!Number.isFinite(n)) return undefined
  const cents = Math.round(n * 100) / 100
  return cents >= 0.01 && cents <= MAX_FIGURE_USD ? cents : undefined
}

export function parseSetting(params: { setting?: unknown; perTradeUsd?: unknown; perDayUsd?: unknown }): { ok: true; value: WalletSetting } | { ok: false; message: string } {
  if (params.setting === "ask") return { ok: true, value: ASK }
  if (params.setting !== "inside") return { ok: false, message: 'setting is "ask" (every trade is a card) or "inside" (trades inside its figures run without one).' }
  const perTradeUsd = dollars(params.perTradeUsd)
  const perDayUsd = dollars(params.perDayUsd)
  if (perTradeUsd === undefined || perDayUsd === undefined) return { ok: false, message: `perTradeUsd and perDayUsd are each a dollar amount from $0.01 to ${usd(MAX_FIGURE_USD)}.` }
  if (perDayUsd < perTradeUsd) return { ok: false, message: `The day figure, ${usd(perDayUsd)}, is under a trade's, ${usd(perTradeUsd)}: a day holds at least one trade.` }
  return { ok: true, value: { setting: "inside", perTradeUsd, perDayUsd } }
}

export const sameSetting = (a: WalletSetting, b: WalletSetting): boolean =>
  a.setting === b.setting && (a.setting === "ask" || (b.setting === "inside" && a.perTradeUsd === b.perTradeUsd && a.perDayUsd === b.perDayUsd))

export function widens(from: WalletSetting, to: WalletSetting): string[] {
  if (to.setting === "ask") return []
  if (from.setting === "ask") return ["it turns on trading without a card"]
  const out: string[] = []
  if (to.perTradeUsd > from.perTradeUsd) out.push(`it raises a trade from ${usd(from.perTradeUsd)} to ${usd(to.perTradeUsd)}`)
  if (to.perDayUsd > from.perDayUsd) out.push(`it raises a day from ${usd(from.perDayUsd)} to ${usd(to.perDayUsd)}`)
  return out
}

export function settingWords(value: WalletSetting): string {
  return value.setting === "ask" ? "asks every time" : `trades inside limits · ${usd(value.perTradeUsd)} a trade, ${usd(value.perDayUsd)} a day without a card`
}

export function narrowingTitle(name: string, to: WalletSetting): string {
  return to.setting === "ask"
    ? `LESS AUTONOMY · ${name}: ask every time`
    : `LESS AUTONOMY · ${name}: ${usd(to.perTradeUsd)} a trade, ${usd(to.perDayUsd)} a day without a card`
}

export interface PayWallet {
  address: string
  name: string
  kind: "embedded" | "tee"
  agents: string[]
  cantSign?: true
  chain?: ChainSlug
}

export const embeddedName = (chain: ChainSlug): string => (chain === "solana" ? "embedded" : `embedded on ${chainName(chain)}`)

export interface AutonomyWallet {
  wallet: string
  name: string
  kind?: "embedded" | "tee"
  chain?: ChainSlug
  setting: "ask" | "inside"
  perTradeUsd?: number
  perDayUsd?: number
  usedTodayUsd: number
  agents: string[]
  gone?: true
  cantSign?: true
  setAt?: string
  notes: { kind: "binds-first" | "uncapped"; agent: string; words: string }[]
}

export interface AutonomyTopic {
  read: boolean
  wallets: AutonomyWallet[]
}

export const embeddedWords = (name: string): string | undefined =>
  name === "embedded" ? "the embedded wallet" : name.startsWith("embedded on ") ? `the embedded wallet on ${name.slice("embedded on ".length)}` : undefined

// --- Payable wallets & payer resolution ---

export const WALLETS_REFRESH_MS = 5 * 60_000

export interface TeeWallet {
  id: string
  address: string
  label?: string
  chain: ChainSlug
  active: boolean
  cantSign?: true
}

export interface Payable {
  embedded?: { address: string; chain: "solana" }
  embeddedEvm?: string
  tee: TeeWallet[]
  readAt: number | undefined
  unreadable: string[]
  tier?: string
}

export type PayerResult =
  | { ok: true; kind: "embedded"; address: string; chain: ChainSlug; byDefault?: true }
  | { ok: true; kind: "tee"; address: string; id: string; label?: string; chain: ChainSlug; byDefault?: true }
  | { ok: false; code: string; message: string; canPayFrom: string[] }

export interface DefaultLine {
  word?: string
  setting: string
  perChain?: true
}

export function defaultLineOf(agent: { name: string; wallet?: string; walletOn?: Partial<Record<ChainSlug, string>> } | undefined, chain: ChainSlug): DefaultLine | undefined {
  if (!agent) return undefined
  if (agent.walletOn) {
    const word = agent.walletOn[chain]
    return { ...(word !== undefined ? { word } : {}), setting: `agents.${agent.name}.wallet.${chain}`, perChain: true }
  }
  return agent.wallet !== undefined ? { word: agent.wallet, setting: `agents.${agent.name}.wallet` } : undefined
}

export const pinKey = (agent: string, line: DefaultLine | undefined, chain: ChainSlug): string => (line?.perChain ? `${agent}.${chain}` : agent)

export interface PayerContext {
  agent: string
  payable: Payable
  embeddedWallet: "allowed" | "denied" | undefined
  evm?: string
  prefix?: string
  account: TeeWallet[]
  boundTo: (address: string) => string | undefined
  defaultWallet?: string
  defaultPin?: string
  defaultSetting?: string
  defaultPerChain?: boolean
  chain?: ChainSlug
  names?: readonly WalletNameEntry[]
  groups?: readonly WalletGroup[]
}

function namesOf(ctx: Pick<PayerContext, "agent" | "payable" | "account" | "evm">): WalletNameEntry[] {
  const tee = [...ctx.payable.tee, ...ctx.account.filter((t) => !ctx.payable.tee.some((p) => p.address === t.address))]
  return buildNames({
    embedded: [ctx.payable.embedded?.address, ctx.evm].filter((a): a is string => a !== undefined),
    tee: tee.map((t) => ({ address: t.address, ...(t.label ? { label: t.label } : {}) })),
    linked: [],
    vaultKeys: [],
    other: [],
    harness: {},
    agents: [ctx.agent],
  })
}

type Fail = { code: string; sentence: string; clause: string }

export interface PayableWallet {
  name: string
  word: string
  kind: "embedded" | "tee"
  address: string
}

export function payableWallets(payable: Payable, names?: readonly WalletNameEntry[], chain: ChainSlug = "solana"): PayableWallet[] {
  const tee = payable.tier === "free" ? [] : payable.tee.filter((t) => t.chain === chain && t.active)
  const embedded = maybeChain(chain)?.family === "evm" ? payable.embeddedEvm : payable.embedded?.address
  return [
    ...(embedded ? [{ name: "embedded", word: "embedded", kind: "embedded" as const, address: embedded }] : []),
    ...tee.map((t) => ({ name: walletName(names, { ...t, kind: "tee" as const }), word: t.address, kind: "tee" as const, address: t.address })),
  ]
}

export function resolvePayer(ctx: PayerContext, word?: string): PayerResult {
  const { agent, payable } = ctx
  const free = payable.tier === "free"
  const tradeChain = ctx.chain ?? "solana"
  const evmTrade = maybeChain(tradeChain)?.family === "evm"
  const teeHere = payable.tee.filter((t) => t.chain === tradeChain)
  const payableTee = free ? [] : teeHere.filter((t) => t.active)
  const names = ctx.names ?? namesOf(ctx)
  const wallets = payableWallets(payable, names, tradeChain)
  const canPayFrom = wallets.map((w) => w.name)
  const words = wallets.map((w) => {
    if (w.kind !== "embedded") return w.name
    const own = walletName(names, { address: w.address, kind: "embedded" })
    return own === "embedded" ? own : `${own} (embedded)`
  })
  const listed = words.length > 8 ? `${words.slice(0, 6).join(", ")} and ${words.length - 6} more (the Wallets pane lists them)` : words.join(", ")
  const list = canPayFrom.length ? ` It can pay from: ${listed}.` : " It has no wallet it can pay from."
  const no = (f: Fail): PayerResult => ({ ok: false, code: f.code, message: `${f.sentence}${list}`, canPayFrom })

  if (ctx.embeddedWallet === undefined && payable.readAt === undefined) {
    return { ok: false, code: "WALLETS_UNKNOWN", message: `Couldn't read ${agent}'s wallets from Candle yet, so no card was made. Try again in a moment.`, canPayFrom }
  }
  const allow = `candle keys update ${ctx.prefix ?? "<prefix>"} --embedded-wallet allow`
  const setting = ctx.defaultSetting ?? (tradeChain === "solana" ? `agents.${agent}.wallet` : `agents.${agent}.wallet.${tradeChain}`)
  const wrongChain = (name: string, chain: string): Fail => ({
    code: "WRONG_CHAIN",
    sentence: `${name} is a ${chainName(chain)} wallet, and this trade is on ${chainName(tradeChain)}: a trade pays from a wallet on its own chain.`,
    clause: `it's a ${chainName(chain)} wallet, and this trade is on ${chainName(tradeChain)}`,
  })
  const embedded = (): PayerResult | Fail => {
    if (ctx.embeddedWallet === "denied") {
      return {
        code: "EMBEDDED_WALLET_NOT_PERMITTED",
        sentence: `${agent}'s key isn't allowed to trade from the account's embedded wallet. The owner allows it by typing this in the Candle Harness, where it runs in the prompt pane as them: ${allow}.`,
        clause: `its key isn't allowed the embedded wallet (the owner allows it with ${allow})`,
      }
    }
    if (evmTrade) {
      if (ctx.evm) return { ok: true, kind: "embedded", address: ctx.evm, chain: tradeChain }
      return { code: "AGENT_WALLET_MISSING", sentence: `The account has no embedded ${chainName(tradeChain)} wallet for ${agent} to trade from.`, clause: `the account has no embedded ${chainName(tradeChain)} wallet` }
    }
    if (!payable.embedded) return { code: "AGENT_WALLET_MISSING", sentence: `The account has no embedded Solana wallet for ${agent} to trade from.`, clause: "the account has no embedded Solana wallet" }
    return { ok: true, kind: "embedded", address: payable.embedded.address, chain: "solana" }
  }
  const tee = (t: TeeWallet): PayerResult | Fail => {
    const name = walletName(names, { ...t, kind: "tee" })
    if (free) return { code: "TEE_TIER_REQUIRED", sentence: `${name} is a TEE wallet, and TEE wallets are a Pro or Max feature: this account is on Free.`, clause: "TEE wallets are a Pro or Max feature, and this account is on Free" }
    if (tradeChain !== t.chain) return wrongChain(name, t.chain)
    if (t.cantSign) return { code: "TEE_WALLET_CANT_SIGN", sentence: `Candle doesn't list ${name} as able to sign for ${agent}'s key yet, so nothing can trade from it. That's on Candle's side: no owner step here changes it, so it isn't a stopped wallet and needs no enable or rebind.`, clause: "Candle doesn't list it as able to sign yet (on Candle's side; no owner step changes it)" }
    if (!t.active) return { code: "TEE_WALLET_INACTIVE", sentence: `${name} is stopped on Candle's side (inactive), so nothing can trade from it.`, clause: "it's stopped on Candle's side (inactive)" }
    const called = names.find((e) => e.address === t.address)?.name ?? t.label
    return { ok: true, kind: "tee", address: t.address, id: t.id, ...(called ? { label: terminalText(called, { maxLength: 64 }) } : {}), chain: t.chain }
  }
  const named = (raw: string, asDefault = false): PayerResult | Fail => {
    const w = raw.trim()
    const shown = terminalText(w, { maxLength: 64 })
    if (w.toLowerCase() === "embedded") return embedded()
    const look = lookupWallet(names, w)
    if (look.kind === "marked") {
      const ambiguous = look.entries.length > 1
      return { code: ambiguous ? "WALLET_AMBIGUOUS" : "WALLET_NAME_MARKED", sentence: markedWords(w, look.entries), clause: ambiguous ? "more than one wallet has that name, so name it by address" : "that name breaks the Candle Harness's naming rules, so name it by address" }
    }
    const group = look.kind === "none" && ctx.groups ? groupLookup(ctx.groups, w) : undefined
    if (group) {
      const first = group.members[0]
      const such = first ? `, such as ${walletName(names, { address: first })}` : ""
      return { code: "WALLET_IS_GROUP", sentence: `${shown} is a group, and a group never pays: name one wallet in it${such}.`, clause: "it's a group, and a group never pays" }
    }
    const address = look.kind === "found" ? look.entry.address : w
    const solanaEmbedded = payable.embedded !== undefined && address === payable.embedded.address
    const evmEmbedded = sameAddress(address, ctx.evm)
    if (!asDefault && solanaEmbedded && evmTrade) return wrongChain(`${shown} (the embedded wallet)`, "solana")
    if (!asDefault && evmEmbedded && !evmTrade) return wrongChain(`${shown} (the embedded wallet)`, defaultEvmChain()?.slug ?? "evm")
    if (solanaEmbedded || evmEmbedded) return embedded()
    const byKey = payable.tee.find((t) => sameAddress(t.address, address) || t.id === w)
    if (byKey) return tee(byKey)
    const elsewhere = ctx.account.find((t) => sameAddress(t.address, address) || t.id === w)
    let clause = "it isn't one of its wallets"
    if (payable.readAt === undefined) clause = "couldn't read which TEE wallets its key holds, so try again in a moment"
    else if (elsewhere) {
      const other = ctx.boundTo(elsewhere.address)
      clause = `${other && other !== agent ? `it's bound to ${other}'s key` : "it's bound to another key"}, and a TEE wallet is bound to one key only`
    }
    return { code: "WALLET_NOT_PAYABLE", sentence: `${agent} can't pay from ${shown}${clause === "it isn't one of its wallets" ? "" : `: ${clause}`}.`, clause }
  }
  const done = (r: PayerResult | Fail): PayerResult => ("ok" in r ? r : no(r))

  if (word !== undefined && word.trim() !== "") return done(named(word))
  if (ctx.defaultWallet !== undefined) {
    const found = named(ctx.defaultPin ?? ctx.defaultWallet, true)
    if ("ok" in found) return found.ok ? { ...found, byDefault: true } : found
    const picked = found
    if (picked.code !== "WRONG_CHAIN" || ctx.defaultPerChain) {
      const line = `${setting} = "${terminalText(ctx.defaultWallet, { maxLength: 64 })}"`
      return {
        ok: false,
        code: "DEFAULT_WALLET_NOT_PAYABLE",
        message: `${agent}'s default wallet (${line}) can't pay: ${picked.clause}.${list} Change it in config.toml, or name a wallet.`,
        canPayFrom,
      }
    }
  }
  const embeddedHere = ctx.embeddedWallet !== "denied" && (evmTrade ? ctx.evm !== undefined : payable.embedded !== undefined)
  if (embeddedHere || (evmTrade && payableTee.length === 0)) return done(embedded())
  if (payableTee.length === 1) return done(tee(payableTee[0]!))
  if (payableTee.length > 1) {
    return no({ code: "WALLET_NOT_NAMED", sentence: `${agent} can pay from more than one ${evmTrade ? `${chainName(tradeChain)} ` : ""}TEE wallet and has no default: name one, or set ${setting} in config.toml.`, clause: "" })
  }
  if (free && teeHere.length > 0) return done(tee(teeHere[0]!))
  if (ctx.embeddedWallet === "denied" && teeHere.length === 0) return done(embedded())
  return no({ code: "NO_PAYABLE_WALLET", sentence: `${agent} has no wallet it can pay from.`, clause: "" })
}

export interface WalletsTopic {
  agents: Record<string, AgentWalletsView>
  account: TeeWallet[]
  boundTo: Record<string, string>
  names?: WalletNameEntry[]
  groups?: WalletGroup[]
  grouped?: { changeId: string; words: string; at: number; agent?: string }
  empty?: Record<string, EmptyState>
  hoodWallet?: Record<string, { label: string; line: string }>
}

export interface AgentWalletsView {
  payable: Payable
  embeddedWallet?: "allowed" | "denied"
  evm?: string
  prefix?: string
  defaults?: Partial<Record<ChainSlug, DefaultLine & { pin?: string }>>
}

export function lineFields(line: DefaultLine | undefined, pin: string | undefined): Pick<PayerContext, "defaultWallet" | "defaultPin" | "defaultSetting" | "defaultPerChain"> {
  if (!line) return {}
  return {
    ...(line.word !== undefined ? { defaultWallet: line.word } : {}),
    ...(line.word !== undefined && pin !== undefined ? { defaultPin: pin } : {}),
    defaultSetting: line.setting,
    ...(line.perChain ? { defaultPerChain: true } : {}),
  }
}

export function payerContextFrom(topic: WalletsTopic, agent: string, chain?: ChainSlug): PayerContext | undefined {
  const a = topic.agents[agent]
  if (!a) return undefined
  const line = a.defaults?.[chain ?? "solana"]
  return {
    agent,
    payable: a.payable,
    embeddedWallet: a.embeddedWallet,
    ...(a.evm ? { evm: a.evm } : {}),
    ...(a.prefix ? { prefix: a.prefix } : {}),
    account: topic.account,
    boundTo: (address) => topic.boundTo[address],
    ...lineFields(line, line?.pin),
    ...(chain ? { chain } : {}),
    ...(topic.names ? { names: topic.names } : {}),
    ...(topic.groups ? { groups: topic.groups } : {}),
  }
}

export function walletsNote(topic: WalletsTopic, agent: string, otherChains: readonly ChainSlug[] = []): string | undefined {
  const ctx = payerContextFrom(topic, agent)
  if (!ctx) return undefined
  const picked = resolvePayer(ctx)
  if (ctx.payable.readAt === undefined || (!picked.ok && picked.code === "WALLETS_UNKNOWN")) return undefined
  const own = (w: PayableWallet) => topic.names?.find((e) => e.address === w.address && e.marked === undefined)?.name
  const onChain = (chain: ChainSlug, picked: PayerResult, defaulted: boolean) => {
    const all = payableWallets(ctx.payable, topic.names, chain)
    const where = chain === "solana" ? "" : ` on ${chainName(chain)}`
    const named = (w: PayableWallet) =>
      w.kind === "embedded" ? `the embedded wallet${where}${own(w) ? ` (named ${terminalText(own(w)!, { maxLength: 64 })})` : ""}` : `${w.name}, a TEE wallet${where} (${short(w.address)}) bound to your key alone`
    const paying = picked.ok ? all.find((w) => sameAddress(w.address, picked.address)) : undefined
    const head = paying
      ? `A trade or swap that names no wallet pays from ${named(paying)}${defaulted ? ", the user's default for you" : ""}.`
      : picked.ok
        ? ""
        : `A trade or swap that names no wallet is refused: ${picked.message}`
    const others = all.filter((w) => w !== paying).map(named)
    const also = others.length ? ` You can also pay from ${others.join(" and ")}, by passing wallet.` : ""
    return { all, text: `${head}${also}` }
  }
  const solana = onChain("solana", picked, ctx.defaultWallet !== undefined)
  const others = otherChains.flatMap((chain) => {
    if (chain === "solana") return []
    const c = payerContextFrom(topic, agent, chain)
    if (!c) return []
    const r = resolvePayer(c)
    const said = onChain(chain, r, r.ok && r.byDefault === true)
    return [{ ...said, text: ` On ${chainName(chain)}: ${said.text.charAt(0).toLowerCase()}${said.text.slice(1)}` }]
  })
  const lead = others.length && solana.text ? `On Solana: ${solana.text.charAt(0).toLowerCase()}${solana.text.slice(1)}` : solana.text
  const tee = [solana, ...others].some((s) => s.all.some((w) => w.kind === "tee"))
    ? " candle_execution_status lists only the embedded wallet, but your TEE wallets pay all the same. Leave wallet out unless the user names one."
    : ""
  return `Your wallets (${agent}): ${lead}${others.map((o) => o.text).join("")}${tee}`.trim()
}

// --- Skill folders ---

export const KNOWN_SKILL_FOLDERS: readonly { shown: string; label: string }[] = [
  { shown: "~/.claude/skills", label: "Claude Code's skills" },
  { shown: "~/.codex/skills", label: "Codex's skills" },
  { shown: "~/.agents/skills", label: "shared agent skills" },
  { shown: "~/.config/opencode/skills", label: "OpenCode's skills" },
  { shown: "~/.pi/agent/skills", label: "Pi's skills" },
]

export interface SkillFolder {
  shown: string
  label: string
  on: boolean
  exists: boolean
  count: number
  skipped: number
}

export interface SkillsTopic {
  folders: SkillFolder[]
}
