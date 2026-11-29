// Which wallets each agent's key may pay from, kept so proposing a card needs no
// network call for it. Three reads, joined:
//   embedded  candle_execution_status, as AgentStatusBook reads it: there only when the owner has
//             allowed this key on the account's embedded wallet;
//   TEE       candle_get_profile_wallets { keyPrefix } on the agent's own MCP child (as recorded: the TEE
//             wallet bound to the key, under walletScope "selected", spendCapable, and none for any
//             other key), corrected by
//   trading   candle_get_trading_wallets, where the agent's MCP server has it: the key's wallets as its trades
//             see them, each with Candle's `active`. A wallet made by `vault promote --to-key` signs and trades
//             while the profile read still says `spendCapable: false`, under another id than the one the portfolio
//             and `tee status` give it; the trading read's flag and id win. Then all of it is joined by address to
//   portfolio candle_get_portfolio's `tee` (Solana) and `hood.tee` arrays, which list every TEE wallet
//             on the account, whichever key holds it, with its label and active flag.
// Under walletScope "all" an empty list means every wallet (mcp/src/tools.ts:1639-1651), which says
// nothing about which TEE wallets are bound to this key, so each of the portfolio's Solana TEE wallets is
// asked of the CLI instead: `candle tee status <address> --json` under the agent's key answers the bound
// row or TEE_WALLET_NOT_ON_KEY (cli/src/commands/tee-status-wallet.ts:10-26). Never seen live: every
// key Candle makes reports "selected".
//
// Read at core start, every 5 minutes while a view is attached, and after anything that changes keys
// or wallets; never on approve. A failed read keeps the last answer, with when it was read. At run time
// the CLI's own resolution of `--wallet` is the authority (TEE_WALLET_REQUIRED); this is what lets a
// card be refused at proposal, naming the wallets the agent can pay from.
import { terminalText } from "../shared/terminal-text"
import {
  type AgentWalletsView,
  type DefaultLine,
  defaultLineOf,
  lineFields,
  type Payable,
  type PayableWallet,
  payableWallets,
  type PayerContext,
  payerContextFrom,
  type PayerResult,
  pinKey,
  resolvePayer,
  type TeeWallet,
  walletsNote,
  WALLETS_REFRESH_MS,
  type WalletsTopic,
} from "../shared/wallets-view"
import type { AgentStatus } from "./agent-status"
import type { ToolOutcome } from "./candle-mcp"
import type { WalletGroup } from "../shared/wallet-groups"
import type { WalletNameEntry } from "../shared/wallet-names"
import { addressKey, type ChainSlug, chainFromCandle, enabledChains, maybeChain, sameAddress } from "../shared/chains"

export {
  type AgentWalletsView,
  type DefaultLine,
  defaultLineOf,
  lineFields,
  type Payable,
  type PayableWallet,
  payableWallets,
  type PayerContext,
  payerContextFrom,
  type PayerResult,
  pinKey,
  resolvePayer,
  type TeeWallet,
  walletsNote,
  WALLETS_REFRESH_MS,
  type WalletsTopic,
}

export interface WalletDeps {
  /** `tools`, where the client has it, says whether the agent's MCP server lists a tool, so a missing one isn't called. */
  pool: { for(agent: string): { call(name: string, args: Record<string, unknown>): Promise<ToolOutcome>; tools?(): readonly { name: string }[] } }
  status: { get(agent: string): AgentStatus | undefined; refresh(agent: string): Promise<AgentStatus | undefined> }
  agents: () => string[]
  keyPrefix: (agent: string) => string | undefined
  /** The newest candle_get_portfolio result the core holds, or undefined before one. */
  portfolio: () => unknown
  /** Reads the portfolio now, for a scope-"all" read made before the first one. */
  readPortfolio?: () => Promise<void>
  /** `candle tee status <address> --json` under the agent's key, for walletScope "all". */
  teeStatus?: (agent: string, address: string) => Promise<"bound" | "not_on_key" | "unreadable">
  /**
   * The agent's default paying wallet on a chain, from config: the line that sets it, or the one wallet line as
   * a bare word (`agents.<agent>.wallet`, the default on its own wallet's chain).
   */
  defaultWallet: (agent: string, chain: ChainSlug) => DefaultLine | string | undefined
  /** Where each default was last found (default-pins.ts), so a rename never leaves it naming no wallet. */
  pins?: { get(agent: string, setting: string | undefined): string | undefined; set(agent: string, setting: string, address: string): void }
  now: () => number
  /** Called after each read, whether it worked or not. */
  onChange?: () => void
  /** Every wallet the Candle Harness knows and its name. */
  names?: () => WalletNameEntry[]
  /** The person's wallet groups: never a payer, so `from <group>` is refused by name. */
  groups?: () => WalletGroup[]
  /** Whether Candle's own wallets read names this address as an imported (not TEE) wallet; undefined when it doesn't say. */
  imported?: (address: string) => boolean | undefined
}

interface ProfileRow {
  id: string
  address: string
  label?: string
  chain: ChainSlug
  spendCapable: boolean
}

interface Read {
  rows: ProfileRow[]
  readAt: number | undefined
  unreadable: string[]
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
// Up to Candle's 64: a name is never cut where it's read.
const label = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? terminalText(value, { maxLength: 64 }) : undefined)

/** candle_get_profile_wallets' answer (cli/src/commands/keys-wallets.ts:48-62), or undefined for any other shape. */
export function parseProfileWallets(result: unknown): { scope: "all" | "selected"; rows: ProfileRow[] } | undefined {
  const body = record(result)
  if (!body || (body.walletScope !== "all" && body.walletScope !== "selected") || !Array.isArray(body.wallets)) return undefined
  const rows: ProfileRow[] = []
  for (const entry of body.wallets) {
    const w = record(entry)
    if (typeof w?.linkedWalletId !== "string" || typeof w.address !== "string") continue
    // Candle's marker for the chain: `evm` here is a family, taken to the EVM chain that's on. A row on no chain the
    // Candle Harness trades on is left out: nothing could pay from it. A row with none predates Hood, so it's Solana's.
    const chain = w.chain === undefined ? "solana" : chainFromCandle(w.chain, record(w))
    if (!chain) continue
    const l = label(w.label)
    rows.push({ id: w.linkedWalletId, address: w.address, ...(l ? { label: l } : {}), chain, spendCapable: w.spendCapable === true })
  }
  return { scope: body.walletScope, rows }
}

/** One of the key's wallets as `candle_get_trading_wallets` reports it: Candle's own id, and whether its trades may run. */
export interface TradingRow {
  id: string
  address: string
  label?: string
  chain: ChainSlug
  active: boolean
}

/**
 * One page of candle_get_trading_wallets' answer (`page` of the key's wallets, each with `id`, `address`, `chain`,
 * `label`, `active` and `walletKind`), or undefined for any other shape. Only TEE wallets: the embedded wallet is read
 * from the status. `complete` is false while Candle says more pages follow, with the `cursor` that reads the next.
 */
export function parseTradingWallets(result: unknown): { rows: TradingRow[]; complete: boolean; cursor?: string } | undefined {
  const body = record(result)
  if (!body || !Array.isArray(body.page)) return undefined
  const rows: TradingRow[] = []
  for (const entry of body.page) {
    const w = record(entry)
    if (typeof w?.id !== "string" || typeof w.address !== "string") continue
    if (w.walletKind !== undefined && w.walletKind !== "tee") continue
    const chain = w.chain === undefined ? "solana" : chainFromCandle(w.chain, w)
    if (!chain) continue
    const l = label(w.label)
    rows.push({ id: w.id, address: w.address, ...(l ? { label: l } : {}), chain, active: w.active === true })
  }
  const complete = body.isDone !== false
  return { rows, complete, ...(!complete && typeof body.continueCursor === "string" && body.continueCursor !== "" ? { cursor: body.continueCursor } : {}) }
}

/** Pages of the trading read followed before it's taken as cut short. */
export const TRADING_PAGES_MAX = 10

/**
 * The key's rows with the trading read laid over them: a wallet both name takes the trading read's id and `active` as its
 * `spendCapable`; one only the trading read names is bound to the key too. A complete read is the whole list of what may
 * trade, so a row it leaves out can't pay; one cut short says nothing of the rows it didn't reach. Without a trading
 * read, the rows as they are.
 */
export function withTrading(rows: readonly ProfileRow[], trading: { rows: TradingRow[]; complete: boolean } | undefined): ProfileRow[] {
  if (!trading) return [...rows]
  const out: ProfileRow[] = rows.map((row) => {
    const t = trading.rows.find((w) => sameAddress(w.address, row.address))
    if (!t) return trading.complete ? { ...row, spendCapable: false } : row
    return { ...row, id: t.id, spendCapable: t.active, ...(row.label === undefined && t.label ? { label: t.label } : {}) }
  })
  for (const t of trading.rows) {
    if (!out.some((row) => sameAddress(row.address, t.address))) out.push({ id: t.id, address: t.address, ...(t.label ? { label: t.label } : {}), chain: t.chain, spendCapable: t.active })
  }
  return out
}

/** Every TEE wallet the portfolio lists, Solana's then Hood's, as Candle reports them. */
export function portfolioTee(portfolio: unknown): TeeWallet[] {
  const body = record(portfolio)
  const out: TeeWallet[] = []
  for (const [chain, list] of [["solana", body?.tee], ["hood", record(body?.hood)?.tee]] as const) {
    for (const entry of asArray(list)) {
      const w = record(entry)
      if (typeof w?.id !== "string" || typeof w.address !== "string") continue
      const l = label(w.label)
      out.push({ id: w.id, address: w.address, ...(l ? { label: l } : {}), chain: chainFromCandle(w.chain, w) ?? chain, active: w.active !== false })
    }
  }
  return out
}

/**
 * The key's rows, joined to the portfolio. A row that isn't spendCapable stays listed, as not active:
 * what spendCapable says for a stopped wallet was never recorded, and dropping it would have the
 * wallet named as another key's. Once the portfolio is read, a row it doesn't list as a TEE wallet is
 * left out when it's an imported linked wallet, which the Candle Harness doesn't pay from. One Candle can't
 * sign for yet (a fresh TEE wallet whose signing policy Candle hasn't recorded) is missing from the
 * portfolio's TEE list too; it stays, marked, so it doesn't vanish from the panes and the approvals menu
 * after each portfolio read, and a refusal can say why.
 */
export function joinTee(rows: readonly ProfileRow[], portfolio: unknown, imported?: (address: string) => boolean | undefined): TeeWallet[] {
  // By address: the key's list can give a wallet another id than the portfolio does.
  const account = portfolio === undefined ? undefined : new Map(portfolioTee(portfolio).map((w) => [addressKey(w.address), w]))
  const out: TeeWallet[] = []
  for (const row of rows) {
    // A Solana row and an entry on an EVM chain are never one wallet, whatever their addresses read as.
    const entry = account?.get(addressKey(row.address))
    const known = entry && (entry.chain === "solana") === (row.chain === "solana") ? entry : undefined
    if (account && !known) {
      if (row.spendCapable || imported?.(row.address) === true) continue
      out.push({ id: row.id, address: row.address, ...(row.label ? { label: row.label } : {}), chain: row.chain, active: false, cantSign: true })
      continue
    }
    const l = known?.label ?? row.label
    const stopped = known?.active === false
    out.push({ id: known?.id ?? row.id, address: row.address, ...(l ? { label: l } : {}), chain: known?.chain ?? row.chain, active: !stopped && row.spendCapable, ...(!stopped && !row.spendCapable ? { cantSign: true as const } : {}) })
  }
  return out
}

/** A bare word is the one wallet line's. */
const lineOf = (agent: string, given: DefaultLine | string | undefined): DefaultLine | undefined =>
  typeof given === "string" ? { word: given, setting: `agents.${agent}.wallet` } : given

export class AgentWallets {
  private readonly reads = new Map<string, Read>()

  constructor(private readonly deps: WalletDeps) {}

  payable(agent: string): Payable {
    const status = this.deps.status.get(agent)
    const read = this.reads.get(agent) ?? { rows: [], readAt: undefined, unreadable: [] }
    const allowed = status?.embeddedWallet === "allowed"
    return {
      ...(allowed && status.wallets.solana ? { embedded: { address: status.wallets.solana, chain: "solana" as const } } : {}),
      ...(allowed && status.wallets.evm ? { embeddedEvm: status.wallets.evm } : {}),
      tee: joinTee(read.rows, this.deps.portfolio(), this.deps.imported),
      readAt: read.readAt,
      unreadable: [...read.unreadable],
      ...(status?.tier ? { tier: status.tier } : {}),
    }
  }

  /** The wallet `word` names for this agent (a label, address, id or `embedded`), or the default's pick. */
  payer(agent: string, word?: string, opts: { chain?: ChainSlug } = {}): PayerResult {
    const status = this.deps.status.get(agent)
    const chain = opts.chain ?? "solana"
    const line = this.defaultLine(agent, chain)
    const key = pinKey(agent, line, chain)
    const defaultPin = this.deps.pins?.get(key, line?.word)
    const prefix = this.deps.keyPrefix(agent)
    const picked = resolvePayer(
      {
        agent,
        payable: this.payable(agent),
        embeddedWallet: status?.embeddedWallet,
        ...(status?.wallets.evm ? { evm: status.wallets.evm } : {}),
        ...(prefix ? { prefix } : {}),
        account: portfolioTee(this.deps.portfolio()),
        boundTo: (address) => this.boundTo(address),
        ...lineFields(line, defaultPin),
        ...(opts.chain ? { chain: opts.chain } : {}),
        ...(this.deps.names ? { names: this.deps.names() } : {}),
        ...(this.deps.groups ? { groups: this.deps.groups() } : {}),
      },
      word,
    )
    // The default found by its line for the first time (or after an edit): kept by address from now on.
    const unnamed = word === undefined || word.trim() === ""
    if (unnamed && picked.ok && picked.byDefault && line?.word !== undefined && defaultPin === undefined) this.deps.pins?.set(key, line.word, picked.address)
    return picked
  }

  /** The agent's default line on a chain, from config. */
  private defaultLine(agent: string, chain: ChainSlug): DefaultLine | undefined {
    return lineOf(agent, this.deps.defaultWallet(agent, chain))
  }

  /** Each agent's defaults found and kept by address now, on each chain: before a rename, so the rename can't lose one. */
  pinDefaults(): void {
    for (const agent of this.deps.agents()) this.pinDefaultsOf(agent)
  }

  private pinDefaultsOf(agent: string): void {
    for (const chain of enabledChains()) if (this.defaultLine(agent, chain.slug)?.word !== undefined) this.payer(agent, undefined, { chain: chain.slug })
  }

  /** The `wallets` topic's data. */
  view(): WalletsTopic {
    const agents: Record<string, AgentWalletsView> = {}
    for (const agent of this.deps.agents()) {
      const status = this.deps.status.get(agent)
      const prefix = this.deps.keyPrefix(agent)
      const defaults: NonNullable<AgentWalletsView["defaults"]> = {}
      for (const { slug } of enabledChains()) {
        const line = this.defaultLine(agent, slug)
        if (!line) continue
        const pin = this.deps.pins?.get(pinKey(agent, line, slug), line.word)
        defaults[slug] = { ...line, ...(pin !== undefined ? { pin } : {}) }
      }
      agents[agent] = {
        payable: this.payable(agent),
        ...(status ? { embeddedWallet: status.embeddedWallet } : {}),
        ...(status?.wallets.evm ? { evm: status.wallets.evm } : {}),
        ...(prefix ? { prefix } : {}),
        ...(Object.keys(defaults).length ? { defaults } : {}),
      }
    }
    const boundTo: Record<string, string> = {}
    for (const [agent, read] of this.reads) for (const r of read.rows) boundTo[r.address] ??= agent
    return { agents, account: portfolioTee(this.deps.portfolio()), boundTo, ...(this.deps.names ? { names: this.deps.names() } : {}), ...(this.deps.groups ? { groups: this.deps.groups() } : {}) }
  }

  /** The agent whose key a TEE wallet is bound to, for the panes; undefined when it's no agent's. */
  boundTo(address: string): string | undefined {
    for (const [agent, read] of this.reads) if (read.rows.some((r) => sameAddress(r.address, address))) return agent
    return undefined
  }

  /** The TEE wallets the key with this prefix holds, when it's one of the agents' keys. */
  teeOnKey(prefix: string): TeeWallet[] {
    const agent = this.deps.agents().find((a) => this.deps.keyPrefix(a) === prefix)
    return agent ? this.payable(agent).tee : []
  }

  /** `readSince`: an agent whose status was read at or after this time is left as read, so one step doesn't read a key twice. */
  async refreshAll(opts: { readSince?: number } = {}): Promise<void> {
    for (const agent of this.deps.agents()) {
      const readAt = this.deps.status.get(agent)?.readAt
      if (opts.readSince !== undefined && readAt !== undefined && readAt >= opts.readSince) continue
      await this.refresh(agent)
    }
  }

  async refresh(agent: string): Promise<Payable> {
    await this.deps.status.refresh(agent).catch(() => undefined)
    const rows = await this.readRows(agent).catch(() => undefined)
    const last = this.reads.get(agent)
    if (rows) this.reads.set(agent, { rows, readAt: this.deps.now(), unreadable: [] })
    else this.reads.set(agent, { rows: last?.rows ?? [], readAt: last?.readAt, unreadable: ["tee wallets"] })
    // Found by its line once the wallets are read, so it's kept by address before anything renames it.
    this.pinDefaultsOf(agent)
    this.deps.onChange?.()
    return this.payable(agent)
  }

  private async readRows(agent: string): Promise<ProfileRow[] | undefined> {
    const prefix = this.deps.keyPrefix(agent)
    if (!prefix) return undefined
    const outcome = await this.deps.pool.for(agent).call("candle_get_profile_wallets", { keyPrefix: prefix })
    if (outcome.kind !== "ok") return undefined
    const parsed = parseProfileWallets(outcome.result)
    if (!parsed) return undefined
    if (parsed.scope === "selected" || parsed.rows.length > 0) return withTrading(parsed.rows, await this.readTrading(agent))
    // walletScope "all" with an empty list: ask the CLI about each of the account's Solana TEE wallets. A Hood one
    // isn't asked: `tee status <0x>` answers from the CLI's EVM code, whose answer for another key's wallet isn't read yet.
    if (!this.deps.teeStatus) return undefined
    if (this.deps.portfolio() === undefined) await this.deps.readPortfolio?.()
    const portfolio = this.deps.portfolio()
    if (portfolio === undefined) return undefined
    const bound: ProfileRow[] = []
    for (const w of portfolioTee(portfolio).filter((t) => t.chain === "solana")) {
      const answer = await this.deps.teeStatus(agent, w.address)
      if (answer === "unreadable") return undefined
      if (answer === "bound") bound.push({ id: w.id, address: w.address, ...(w.label ? { label: w.label } : {}), chain: w.chain, spendCapable: true })
    }
    return bound
  }

  /**
   * The key's wallets as its trades see them, where the agent's MCP server lists `candle_get_trading_wallets` (CLI
   * 0.13.19 on); undefined where it doesn't, or the read fails, and the profile read stands alone.
   */
  private async readTrading(agent: string): Promise<{ rows: TradingRow[]; complete: boolean } | undefined> {
    const client = this.deps.pool.for(agent)
    const listed = client.tools?.()
    if (listed && listed.length > 0 && !listed.some((t) => t.name === "candle_get_trading_wallets")) return undefined
    // Every page, by its cursor: a page that fails or a cursor past the last allowed leaves the read cut short.
    const rows: TradingRow[] = []
    let cursor: string | undefined
    for (let page = 0; page < TRADING_PAGES_MAX; page++) {
      const outcome = await client.call("candle_get_trading_wallets", cursor === undefined ? {} : { cursor }).catch(() => undefined)
      const read = outcome?.kind === "ok" ? parseTradingWallets(outcome.result) : undefined
      if (!read) return page === 0 ? undefined : { rows, complete: false }
      rows.push(...read.rows)
      if (read.complete) return { rows, complete: true }
      if (read.cursor === undefined) return { rows, complete: false }
      cursor = read.cursor
    }
    return { rows, complete: false }
  }
}
