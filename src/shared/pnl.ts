// Pure P&L window helpers and topic view types shared between core and UI views.
export const PNL_ON_SCREEN_MS = 60_000
export const PNL_BACKGROUND_MS = 5 * 60_000
export const GAP_MS = 12 * 60_000
export const TRADES_LIMIT = 50
const HOUR_MS = 3_600_000

export type PnlWindow = "24h" | "midnight" | "session" | `${number}:${number}`
export const DEFAULT_WINDOW: PnlWindow = "24h"

/** A window as config.toml, the state file and `pnl.window` name it, or why not. */
export function parseWindow(value: unknown): { ok: true; window: PnlWindow } | { ok: false; message: string } {
  if (value === "24h" || value === "midnight" || value === "session") return { ok: true, window: value }
  if (typeof value === "string") {
    const m = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
    if (m && Number(m[1]) < 24 && Number(m[2]) < 60) return { ok: true, window: `${m[1]!.padStart(2, "0")}:${m[2]}` as PnlWindow }
  }
  return { ok: false, message: 'use "24h", "midnight", "session" (since the Candle Harness was last closed) or a time of day, such as "18:00"' }
}

/** A window's name where a figure shows: "24h", "since midnight", "since 18:00", "since last session". */
export function windowLabel(window: PnlWindow): string {
  if (window === "24h") return "24h"
  if (window === "midnight") return "since midnight"
  if (window === "session") return "since last session"
  return `since ${window}`
}

/**
 * When a window starts, at `now`, in this machine's time. "session" starts when the main view was last
 * closed; with no such mark, it's null, and the figure runs from the first sample.
 */
export function windowStart(window: PnlWindow, now: number, sessionEnd: number | undefined): number | null {
  if (window === "24h") return now - 24 * HOUR_MS
  if (window === "session") return sessionEnd ?? null
  const d = new Date(now)
  if (window === "midnight") return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const [h, m] = window.split(":").map(Number) as [number, number]
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, m).getTime()
  return today <= now ? today : new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, h, m).getTime()
}

/**
 * A `since` the agent passes to harness_pnl: one of the windows, a span back ("48h", "7d"), or a date or time
 * (YYYY-MM-DD or YYYY-MM-DDTHH:MM, this machine's time unless it names a zone). Undefined if it isn't one.
 */
export function sinceStart(since: string, now: number, sessionEnd: number | undefined): { start: number | null; label: string; mark?: true } | undefined {
  const window = parseWindow(since)
  if (window.ok) return { start: windowStart(window.window, now, sessionEnd), label: windowLabel(window.window), ...(window.window === "session" ? { mark: true as const } : {}) }
  const span = /^(\d{1,4})([hd])$/.exec(since.trim())
  if (span) {
    const n = Number(span[1])
    if (n <= 0) return undefined
    return { start: now - n * (span[2] === "h" ? HOUR_MS : 24 * HOUR_MS), label: `${n}${span[2]}` }
  }
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(since.trim())
  if (date) {
    const t = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3])).getTime()
    return Number.isFinite(t) && t <= now ? { start: t, label: `since ${since.trim()}` } : undefined
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(since.trim())) {
    const t = Date.parse(since.trim())
    return Number.isFinite(t) && t <= now ? { start: t, label: `since ${since.trim()}` } : undefined
  }
  return undefined
}

export interface PnlTotals {
  realizedGrossUsd: number
  realizedNetUsd: number
  unrealizedUsd: number
  /** Candle's total: realised net plus unrealised, with perps when `perpsInTotal`. */
  totalUsd: number
  feesUsd: number
}

export interface PnlPosition {
  mint: string
  symbol?: string
  chain: string
  wallet: string
  quantity: number
  costBasisUsd: number
  /** Missing shows as missing, never zero: a position Candle couldn't mark. */
  markPriceUsd: number | null
  markedAt: number | null
  marketValueUsd: number | null
  unrealizedUsd: number | null
  openedTs: number | null
}

export interface PnlWalletRow {
  wallet: string
  /** "main" (the embedded wallet) or "linked" (a TEE wallet). */
  payerType: string
  label?: string
  realizedNetUsd: number
  unrealizedUsd: number
  totalUsd: number
  feesUsd: number
  openPositions: number
}

/** A round Candle booked to this agent that another agent opened, labelled "opened by". */
export interface CrossedRound {
  mint: string
  symbol?: string
  /** The agent that opened it, or its key prefix when no agent here holds that key. */
  openedBy: string
  closedTs: number | null
  realizedNetUsd: number
}

export interface PnlBookView {
  totals: PnlTotals
  positions: PnlPosition[]
  wallets: PnlWalletRow[]
  closedRounds: number
  crossed: CrossedRound[]
  /** The oldest mark among the open positions: "marked 46m ago" where it matters. */
  oldestMarkAt: number | null
  unmarked: number
  /** Positions Candle couldn't value at all: like `unmarked`, left out of the total. */
  unvalued: number
  /** Candle looks back at most `lookback` trades; past that, the oldest drop out of the book. */
  truncated: boolean
  hyperliquid: { read: boolean; netUsd: number | null; unrealizedUsd: number | null; inTotal: boolean; why?: string }
}

export interface PnlTrade {
  agent: string
  at: number
  mint: string
  symbol?: string
  side: string
  status: string
  usd: number | null
  feeUsd: number | null
  wallet?: string
  signature?: string
  /** The id the trade was sent under: the core's opId for the Candle Harness's own. */
  clientTradeId?: string
  error?: string
}

export interface AgentFigure {
  /** The agent's change over the window, or null before any sample in it. */
  usd: number | null
  /** Where its change runs from: its first sample in the window, or the mark's own sample. */
  from: number | null
  /** Candle priced a different number of its positions at the two ends: the change partly reflects that, not trading. */
  partial?: true
}

export interface WindowFigure {
  window: PnlWindow | "since"
  label: string
  /** When the window starts; null for "since last session" before the main view has ever closed. */
  start: number | null
  /** The sum of each agent's own change (the Candle Harness's agents, not the whole account); null before any sample in the window. */
  usd: number | null
  /** The earliest agent's first sample in the window. */
  from: number | null
  /** The samples start later than the window: the figure says "since 09:14" rather than the window's name. */
  short: boolean
  /** Positions Candle has no price for now, where an agent's count differs from its start. */
  unpriced?: number
  agents: Record<string, AgentFigure>
}

export interface JournalSwap {
  at: number
  agent: string
  opId: string
  title: string
  /** The card's value when proposed, ≈. */
  usd: number | null
  wallet?: string
  /** It ran without a card, inside its wallet's limits. */
  withoutCard?: true
}

export interface AgentPnl {
  agent: string
  prefix: string
  /** When the book shown was read; null before any answer. */
  readAt: number | null
  book: PnlBookView | null
  failed?: { at: number; words: string }
}

export interface BotPnl {
  name: string
  /** A code bot: the person's own program, counted from its fills as a rules bot is. */
  kind?: "code"
  agent: string
  open: number
  closed: number
  realizedUsd: number
  /** Its open positions at the latest price; null where none could be valued. */
  unrealizedUsd: number | null
  /** Some closed positions couldn't be valued, so realized leaves them out. */
  unvalued?: true
  /** Open positions with no price to value them at. */
  unpriced?: number
}

export interface PnlView {
  window: PnlWindow
  figure: WindowFigure
  agents: AgentPnl[]
  /** The Candle Harness's agents' books summed: theirs, not the whole account's. Null before any book. */
  sum: PnlTotals | null
  wallets: (PnlWalletRow & { agents: string[] })[]
  /** Recent fills, newest first: read while a P&L pane is on screen. */
  trades: PnlTrade[]
  /** The journal's filled swaps in the window, which Candle's trades read leaves out. */
  swaps: JournalSwap[]
  /** Signatures of the live trades the core ran without a card, which Trades marks. */
  withoutCard?: string[]
  /** Each live fill's bot, by its signature, which Trades marks. */
  byBot?: Record<string, string>
  /** Each bot's figures, rules and code: the Candle Harness's count from its own fills, apart from Candle's books. */
  bots?: BotPnl[]
  /** The first sample the Candle Harness has, of any agent: where the chart can start. */
  samplesFrom: number | null
}
