import { isTestName, shownBotName } from "./bot-name"
import { type ChainSlug, chainName, familyOfAddress } from "./chains"
import { type Definition, type Exit, type LiveMark } from "./definition"
import { terminalText } from "./terminal-text"
import type { TriggerClass } from "./trigger-grammar"

// --- Client event & operation states ---

export type CoreEventParams = { topic: string; seq: number; data: unknown; snapshot?: boolean }

export type CardState = "awaiting_approval" | "approved" | "rejected" | "withdrawn" | "expired"
export type OperationState = "submitting" | "pending" | "succeeded" | "failed" | "refused" | "unknown" | "abandoned"

// --- Feeds ---

export const BUCKETS = ["new", "graduated", "onfire", "finalstretch"] as const
export type Bucket = (typeof BUCKETS)[number]
export const isBucket = (value: unknown): value is Bucket => typeof value === "string" && (BUCKETS as readonly string[]).includes(value)

export const FEED_MS = 15_000
export const ONFIRE_MS = 60_000
export const OFF_RETRY_MS = 10 * 60_000
export const RETRY_SOON_MS = 5_000
export const FEED_LIMIT = 20

export const FEED_FIELDS: Readonly<Record<Bucket, string>> = {
  new: "name,priceUsd,marketCap,change1h,createdAt,firstSeenAt,launchpad,isCandle",
  graduated: "name,priceUsd,marketCap,change1h,graduatedAt,launchpad,isCandle",
  onfire: "name,marketCap,priceUsd,change1h,launchpad,isCandle",
  finalstretch: "name,priceUsd,marketCap,progress,lastTradeAt,launchpad,isCandle",
}

export interface FeedRow {
  mint: string
  chain?: ChainSlug
  symbol: string
  name?: string
  marketCap: number | null
  priceUsd: number | null
  change1h: number | null
  createdAt?: number
  graduatedAt?: number
  progress?: number
  lastTradeAt?: number
  where?: string
}

export function whereOf(t: Record<string, unknown>): string | undefined {
  const pad = typeof t.launchpad === "string" ? t.launchpad.toLowerCase().replace(/^https?:\/\//, "").replace(/^(www\.|lets)/, "").split(/[.\s/]/)[0]!.replace(/[^a-z0-9-]/, "").slice(0, 6) : ""
  if (t.chain === "hood") return "hood"
  if (t.isCandle === true) return "candle"
  if (pad) return pad
  const address = typeof t.address === "string" ? t.address : typeof t.mint === "string" ? t.mint : ""
  return address.endsWith("pump") ? "pump" : undefined
}

export interface FeedList {
  bucket: Bucket
  at: number | null
  rows: FeedRow[]
  matched?: number
  failed?: { at: number; words: string }
  state?: "off" | "behind"
  behindS?: number
}

export type FeedsView = Partial<Record<Bucket, FeedList>>

// --- Token Watch ---

export const SAMPLE_MS = 5_000
export const SAMPLE_SPAN_MS = 65 * 60_000
export const HISTORY_REUSE_MS = 60_000
export const HACC_CHECK_MS = 60_000
const MINUTE_MS = 60_000

export function historyRequest(chain: ChainSlug, mint: string, from: string): { route: string; query: Record<string, string | boolean> } {
  return { route: `/v1/market/token/${encodeURIComponent(mint)}/history`, query: { resolution: "1m", from, include_candles: true, ...(chain === "hood" ? { chain } : {}) } }
}

export interface TrendingRow {
  mint: string
  symbol?: string
  name?: string
  marketCap: number | null
  priceUsd?: number | null
  change1h?: number | null
  where?: string
}

export type HistoryAnswer = { kind: "ok"; body: unknown } | { kind: "refused"; words: string }

export interface Candle {
  at: number
  open: number
  high: number
  low: number
  close: number
}

export interface TokenView {
  followed: { mint: string; chain: ChainSlug; symbol?: string; since: number; by?: "you" | "agent" } | null
  market: { name?: string; symbol?: string; priceUsd: number | null; marketCap: number | null; liquidityUsd: number | null; at: number } | null
  check: { summary: string; flagged: string[]; unknown: string[]; at: number; note?: string } | null
  hacc?: { words: string; amber: boolean; at: number } | null
  samples: { at: number; usd: number }[]
  history: { at: number; usd: number }[]
  historyRead: { source: "hacc"; at: number } | { source: "samples"; at: number; words: string } | null
  candles?: Candle[]
  change1h: number | null
  trending: { bucket: string; at: number; rows: TrendingRow[] } | null
  pinned?: PinnedToken[]
}

export interface PinnedToken {
  mint: string
  chain: ChainSlug
  symbol?: string
  since: number
  market: TokenView["market"]
  check: TokenView["check"]
  samples: TokenView["samples"]
  history: TokenView["history"]
  historyRead: TokenView["historyRead"]
  candles?: Candle[]
  change1h: number | null
}

export function pinnedView(view: TokenView, mint: string): TokenView | undefined {
  const p = view.pinned?.find((t) => t.mint === mint)
  if (!p) return undefined
  return { ...view, followed: { mint: p.mint, chain: p.chain, ...(p.symbol ? { symbol: p.symbol } : {}), since: p.since }, market: p.market, check: p.check, samples: p.samples, history: p.history, historyRead: p.historyRead, candles: p.candles ?? [], change1h: p.change1h }
}

const rec = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
const numOnly = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null)

export function historyPoints(body: unknown, readAt: number): TokenView["history"] {
  const rows = rec(body)?.candles
  if (!Array.isArray(rows)) return []
  const candles = rows
    .map((row) => {
      const c = rec(row)
      const at = typeof c?.at === "string" ? Date.parse(c.at) : Number.NaN
      const close = numOnly(c?.close)
      return Number.isFinite(at) && close !== null && close > 0 && at <= readAt ? { at, open: numOnly(c?.open), close } : undefined
    })
    .filter((c) => c !== undefined)
    .sort((a, b) => a.at - b.at)
  const first = candles[0]
  if (!first) return []
  return [...(first.open !== null && first.open > 0 ? [{ at: first.at, usd: first.open }] : []), ...candles.map((c) => ({ at: Math.min(c.at + MINUTE_MS, readAt), usd: c.close }))]
}

export function historyCandles(body: unknown, readAt: number): Candle[] {
  const rows = rec(body)?.candles
  if (!Array.isArray(rows)) return []
  return rows
    .flatMap((row) => {
      const c = rec(row)
      const at = typeof c?.at === "string" ? Date.parse(c.at) : Number.NaN
      const close = numOnly(c?.close)
      if (!Number.isFinite(at) || close === null || close <= 0 || at > readAt) return []
      const price = (v: unknown) => (numOnly(v) ?? 0) > 0 ? numOnly(v)! : close
      const open = price(c?.open)
      return [{ at, open, high: Math.max(price(c?.high), open, close), low: Math.min(price(c?.low), open, close), close }]
    })
    .sort((a, b) => a.at - b.at)
}

// --- Signals & Candle Intelligence tools ---

export const PATTERNS = ["confluence", "deployer", "large_move", "dormancy", "intra_book", "new_ticker", "distribution", "kol_mention"] as const
export const ANSWER_BUDGET = 16 * 1024
export const BOOK_LEGS_PAGE = 25
export const REPLAY_PAGES = { list: "result.trades", size: 50 } as const

export type SignalRow = Record<string, unknown> & { id: number; created_at: string }

export interface GapRow {
  kind: "gap"
  id: string
  created_at: string
  from: string
  to: string
  words: string
}

export type StreamRow = SignalRow | GapRow
export const isGap = (row: StreamRow): row is GapRow => (row as GapRow).kind === "gap"

export type StreamState = "off" | "closed" | "opening" | "filling" | "open" | "reconnecting" | "full" | "no-key"
export type MineState = "closed" | "polling" | "needs-plan" | "failing" | "no-key"

export interface Cursor {
  at: string
  id: number
}

export interface Timing {
  backoffMs: number[]
  idleCloseMs: number
  holdMs: number
  silenceMs: number
  minePollMs: number
  minePlanHoldMs: number
  checkMs: number
  saveMs: number
  maxFillPages: number
}

export const TIMING: Timing = {
  backoffMs: [1_000, 2_000, 5_000, 15_000, 30_000],
  idleCloseMs: 5 * 60_000,
  holdMs: 30_000,
  silenceMs: 60_000,
  minePollMs: 30_000,
  minePlanHoldMs: 5 * 60_000,
  checkMs: 5_000,
  saveMs: 2_000,
  maxFillPages: 5,
}

export const REFILL_WITHIN_MS = 60 * 60_000
export const CACHE_ROWS = 500
export const READBACK_MS = 60_000
export const MINE_ROWS = 200
export const SNAPSHOT_ROWS = 100
const TEXT_MAX = 500

export const FULL_WORDS = (hacc: string) =>
  `Candle Intelligence's stream is full (${hacc}): it allows 8 open at once, and the web app and other apps count. The core tries again every 30 s; Candle Intelligence reads still answer.`

export interface SignalFilter {
  pattern?: string[]
  chain?: string[]
}

export function parseSignalFilter(raw: unknown): SignalFilter | { problem: string } {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { problem: "The signals filter is {pattern?, chain?}." }
  const out: SignalFilter = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k !== "pattern" && k !== "chain") return { problem: `The signals filter takes pattern and chain, not ${terminalText(k).slice(0, 40)}.` }
    const list = typeof v === "string" ? [v] : v
    if (!Array.isArray(list) || list.length === 0 || !list.every((x) => typeof x === "string" && /^[a-z0-9_]{1,40}$/.test(x)))
      return { problem: `The signals filter's ${k} is a name or a list of names.` }
    out[k] = list as string[]
  }
  return out
}

export const filterKey = (f: SignalFilter): string => JSON.stringify({ pattern: [...(f.pattern ?? [])].sort(), chain: [...(f.chain ?? [])].sort() })

export interface ReadBackView {
  at: string
  ok: boolean
  rows: number
  words?: string
}

export interface SignalsData {
  rows: StreamRow[]
  for?: string
  back?: ReadBackView
  since?: string
}

export function matchesFilter(row: StreamRow, filter: SignalFilter | undefined): boolean {
  if (!filter || isGap(row)) return true
  if (filter.pattern && !filter.pattern.includes(String(row.pattern))) return false
  if (filter.chain && !filter.chain.includes(String(row.asset_chain ?? row.wallet_chain))) return false
  return true
}

export function cleanRow(raw: unknown): SignalRow | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const row = raw as Record<string, unknown>
  if (typeof row.id !== "number" || typeof row.created_at !== "string" || Number.isNaN(Date.parse(row.created_at))) return undefined
  return clean(row) as SignalRow
}

function clean(v: unknown): unknown {
  if (typeof v === "string") return terminalText(v, { maxLength: TEXT_MAX })
  if (Array.isArray(v)) return v.map(clean)
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [terminalText(k, { maxLength: 80 }), clean(x)]))
  return v
}

const utf8Bytes = new TextEncoder()
const jsonBytes = (v: unknown) => utf8Bytes.encode(JSON.stringify(v)).length
type Json = Record<string, unknown>

export function cutToBudget(envelope: (data: unknown, cut?: string) => Json, data: unknown, rowsOf: readonly string[] | undefined, budget = ANSWER_BUDGET, more?: (kept: number) => string): Json {
  const whole = envelope(data)
  if (jsonBytes(whole) <= budget) return whole
  const obj = data && typeof data === "object" && !Array.isArray(data) ? (data as Json) : undefined
  const lists = (names: readonly string[]) => names.filter((f) => Array.isArray(obj![f]) && (obj![f] as unknown[]).length > 0)
  const fields = obj ? (rowsOf && lists(rowsOf).length ? lists(rowsOf) : lists(Object.keys(obj))) : []
  if (obj && fields.length) {
    const sizes = Object.fromEntries(fields.map((f) => [f, (obj[f] as unknown[]).map((r) => jsonBytes(r) + 1)]))
    const kept = Object.fromEntries(fields.map((f) => [f, sizes[f]!.length]))
    const keptBytes = (f: string) => sizes[f]!.slice(0, kept[f]).reduce((a, b) => a + b, 0)
    const build = () => {
      const out = { ...obj }
      for (const f of fields) out[f] = (obj[f] as unknown[]).slice(0, kept[f])
      const words = fields
        .filter((f) => kept[f]! < sizes[f]!.length)
        .map((f) => `${f}: ${kept[f]} of ${sizes[f]!.length} rows`)
        .join("; ")
      const first = fields.find((f) => kept[f]! < sizes[f]!.length)
      return envelope(out, `Cut to fit ${budget / 1024} KB: ${words}.${first && more ? ` ${more(kept[first]!)}` : ""}`)
    }
    const empty = (() => {
      const out = { ...obj }
      for (const f of fields) out[f] = []
      return jsonBytes(envelope(out, "x".repeat(300)))
    })()
    let total = empty + fields.reduce((a, f) => a + keptBytes(f), 0)
    while (total > budget) {
      const f = fields.filter((x) => kept[x]! > 0).sort((a, b) => keptBytes(b) - keptBytes(a))[0]
      if (!f) break
      kept[f]!--
      total -= sizes[f]![kept[f]!]!
    }
    let out = build()
    while (jsonBytes(out) > budget) {
      const f = fields.filter((x) => kept[x]! > 0).sort((a, b) => keptBytes(b) - keptBytes(a))[0]
      if (!f) break
      kept[f]!--
      out = build()
    }
    if (jsonBytes(out) <= budget) return out
  }
  const text = JSON.stringify(data)
  const words = `Cut to fit ${budget / 1024} KB as text: the answer was ${Math.round(text.length / 1024)} KB. Ask for less.`
  let n = budget - jsonBytes(envelope("", words))
  while (n > 0 && jsonBytes(envelope(`${text.slice(0, n)}…`, words)) > budget) n -= 512
  return envelope(`${text.slice(0, Math.max(0, n))}…`, words)
}

// --- Trade log & activity ---

export interface ActivityEntry {
  seq: number
  at: string
  agent?: string
  text: string
  tone: "info" | "good" | "bad" | "warn"
  undo?: string
  undoes?: string
  hidden?: true
  mint?: string
  chain?: ChainSlug
  runNow?: string
  firing?: { name: string; said: string; bot?: true }
}

const DONE_WORDS: Record<string, string> = { trade: "filled", swap: "filled", bridge: "arrived", launch: "launched", upload: "uploaded", trigger: "saved" }
export const BRIDGE_NOT_FOLLOWED: ReadonlySet<string> = new Set(["BRIDGE_UNCERTAIN", "BRIDGE_PAST_TWO_HOURS", "BRIDGE_UNFOLLOWED", "BRIDGE_NO_ANSWER"])

export function candleJobFailed(result: unknown): boolean {
  const body = rec(result)
  return (rec(body?.job) ?? body)?.status === "failed"
}

export function notFollowedFurther(op: { kind?: string | undefined; error?: unknown; result?: unknown }): boolean {
  const error = rec(op.error)
  if (typeof error?.code !== "string" || typeof error.message !== "string" || error.message === "") return false
  if (op.kind === "bridge") return BRIDGE_NOT_FOLLOWED.has(error.code)
  return candleJobFailed(op.result)
}

export const doneWord = (kind: string | undefined): string => (kind === undefined ? "filled" : (DONE_WORDS[kind] ?? "done"))

export function tokenFigure(n: number): string {
  const abs = Math.abs(n)
  if (abs === 0) return "0"
  return n.toLocaleString("en-US", abs < 1 ? { maximumSignificantDigits: 3 } : abs < 1000 ? { maximumSignificantDigits: 4 } : { maximumFractionDigits: 0 })
}

export const triggerName = (name: unknown): string => `trigger "${String(name ?? "")}"`
export const botName = (name: unknown): string => (isTestName(String(name ?? "")) ? shownBotName(String(name)) : `the bot "${String(name ?? "")}"`)
const EXIT_WORDS: Record<string, string> = { take_profit: "at its take profit", stop_loss: "at its stop", max_hold: "at its max hold", trailing_stop: "at its trailing stop", flatten: "to flatten", bot: "" }
export const exitWords = (reason: unknown): string => EXIT_WORDS[String(reason)] ?? "as its exit"

// --- Journal query types & formatting ---

export const JOURNAL_KINDS = ["trades", "cards", "kill", "hacc", "memory", "agents", "bots", "view", "core"] as const
export type JournalKind = (typeof JOURNAL_KINDS)[number]
export const KIND_WORDS: Record<JournalKind, string> = { trades: "trades", cards: "cards", kill: "kill switch", hacc: "Candle Intelligence", memory: "memory", agents: "agents", bots: "bots", view: "view", core: "core" }
export const DEFAULT_KINDS: readonly JournalKind[] = JOURNAL_KINDS.filter((k) => k !== "core")

export interface JournalQuery {
  kinds?: JournalKind[]
  agent?: string
  mint?: string
  search?: string
  from?: number
  to?: number
  before?: string
  limit?: number
}

export interface JournalEntry {
  id: string
  seq: number
  at: string
  last: string
  kind: JournalKind
  agent?: string
  mint?: string
  chain?: ChainSlug
  symbol?: string
  text: string
  tone: "info" | "good" | "bad" | "warn"
  matched?: string
  seqs: number[]
}

export interface JournalPage {
  entries: JournalEntry[]
  more?: string
  scanned: number
  oldest?: string
  superseded?: true
}

export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 100
export const PAGE_BYTES = 64 * 1024
export const SLICE_BYTES = 128 * 1024

export function tookWords(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return ""
  if (ms < 100) return "under 0.1 s"
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`
  const s = Math.round(ms / 1000)
  if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`
  return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`
}

// --- Research reads ---

export const RESEARCH_PARTS = ["check", "traders", "signals", "mentions"] as const
export type ResearchPart = (typeof RESEARCH_PARTS)[number]
export const isResearchPart = (value: unknown): value is ResearchPart => typeof value === "string" && (RESEARCH_PARTS as readonly string[]).includes(value)

export type HaccRead = "traders" | "signals" | "overview" | "profile"
export const READ_MS = 60_000
export const CHECK_MS = 5 * 60_000
export const SIGNALS_LIMIT = 30
export const AGAIN_MS = 2_000

export interface ResearchToken {
  mint: string
  chain: ChainSlug
  symbol?: string
}

export function researchRequest(read: HaccRead, chain: ChainSlug, mint: string): { route: string; query: Record<string, string | number>; cacheMs: number } {
  const m = encodeURIComponent(mint)
  const hood: Record<string, string> = chain === "hood" ? { chain } : {}
  switch (read) {
    case "traders":
      return { route: `/v1/market/token/${m}/top-traders`, query: hood, cacheMs: 30_000 }
    case "signals":
      return { route: "/v1/signals", query: { asset: mint, limit: SIGNALS_LIMIT, quality: "all" }, cacheMs: 30_000 }
    case "overview":
      return { route: `/v1/market/token/${m}/launch-overview`, query: {}, cacheMs: 60_000 }
    case "profile":
      return { route: `/v1/market/token/${m}/profile`, query: {}, cacheMs: 60_000 }
  }
}

export type ResearchAnswer = { kind: "ok"; body: unknown } | { kind: "refused"; words: string; again?: true; plan?: true }

const numAny = (value: unknown): number | undefined => {
  const n = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN
  return Number.isFinite(n) ? n : undefined
}
const textTrim = (value: unknown, max: number): string | undefined => {
  const t = typeof value === "string" ? terminalText(value, { maxLength: max }).trim() : ""
  return t.length > 0 ? t : undefined
}
const timeMs = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value
  const t = typeof value === "string" ? Date.parse(value) : Number.NaN
  return Number.isFinite(t) ? t : undefined
}
const addrAny = (value: unknown): string | undefined => (typeof value === "string" && familyOfAddress(value) !== undefined ? value : undefined)
const handleStr = (value: unknown): string | undefined => {
  const h = typeof value === "string" ? value.replace(/^@/, "") : ""
  return /^[A-Za-z0-9_-]{1,20}$/.test(h) ? h : undefined
}

export interface CheckFlag {
  name: string
  status: string
  value?: string
}

export interface CandleCheck {
  summary: string
  flags: CheckFlag[]
  mint?: { mintAuthority: string | null; freezeAuthority: string | null; program?: string; renounced?: boolean; extensions: string[]; risks: string[] }
  sellProbe?: { routable: boolean | null; usd?: number; impactBps?: number; roundTripBps?: number; reason?: string; at?: number }
  dev?: { address: string; priorLaunches?: number; graduated?: number; died?: number; verdict?: string }
  unchecked: string[]
  asOf?: number
}

export function candleCheck(result: unknown): CandleCheck | undefined {
  const forensics = rec(rec(result)?.forensics)
  const safety = rec(forensics?.safety)
  if (!safety || typeof safety.summary !== "string") return undefined
  const flags = Object.entries(rec(safety.flags) ?? {}).flatMap(([name, raw]): CheckFlag[] => {
    const f = rec(raw)
    const status = textTrim(f?.status, 20)
    if (!status) return []
    const v = typeof f?.value === "number" ? String(f.value) : typeof f?.value === "string" && f.value.length <= 16 && !addrAny(f.value) ? textTrim(f.value, 16) : undefined
    return [{ name: terminalText(name, { maxLength: 32 }), status, ...(v ? { value: v } : {}) }]
  })
  const mf = rec(safety.mintFacts)
  const strings = (v: unknown) => (Array.isArray(v) ? v.flatMap((x) => (textTrim(x, 32) ? [textTrim(x, 32)!] : [])) : [])
  const mint = mf
    ? {
        mintAuthority: addrAny(mf.mintAuthority) ?? null,
        freezeAuthority: addrAny(mf.freezeAuthority) ?? null,
        ...(textTrim(mf.tokenProgram, 16) ? { program: textTrim(mf.tokenProgram, 16)! } : {}),
        ...(typeof mf.renounced === "boolean" ? { renounced: mf.renounced } : {}),
        extensions: strings(mf.extensionNames),
        risks: strings(mf.extensionRisks),
      }
    : undefined
  const sp = rec(safety.sellProbe)
  const sellProbe = sp
    ? {
        routable: typeof sp.routable === "boolean" ? sp.routable : null,
        ...(numAny(sp.usdSize) !== undefined ? { usd: numAny(sp.usdSize)! } : {}),
        ...(numAny(sp.impactBps) !== undefined ? { impactBps: numAny(sp.impactBps)! } : {}),
        ...(numAny(sp.roundTripBps) !== undefined ? { roundTripBps: numAny(sp.roundTripBps)! } : {}),
        ...(textTrim(sp.reason, 80) ? { reason: textTrim(sp.reason, 80)! } : {}),
        ...(timeMs(sp.at) !== undefined ? { at: timeMs(sp.at)! } : {}),
      }
    : undefined
  const d = rec(forensics?.deployer)
  const devAddress = addrAny(d?.address)
  const deployRec = rec(d?.record)
  const dev = devAddress
    ? {
        address: devAddress,
        ...(numAny(d?.priorLaunches) !== undefined ? { priorLaunches: numAny(d?.priorLaunches)! } : {}),
        ...(numAny(d?.graduated) !== undefined ? { graduated: numAny(d?.graduated)! } : {}),
        ...(numAny(deployRec?.died) !== undefined ? { died: numAny(deployRec?.died)! } : {}),
        ...(textTrim(deployRec?.verdict, 24) ? { verdict: textTrim(deployRec?.verdict, 24)! } : {}),
      }
    : undefined
  const asOf = timeMs(safety.asOf)
  return {
    summary: terminalText(safety.summary, { maxLength: 20 }),
    flags,
    ...(mint ? { mint } : {}),
    ...(sellProbe ? { sellProbe } : {}),
    ...(dev ? { dev } : {}),
    unchecked: strings(rec(forensics?.coverage)?.unavailable),
    ...(asOf !== undefined ? { asOf } : {}),
  }
}

export interface HaccFacts {
  stage?: string
  launchpad?: string
  progress?: number
  holders?: number
  top10Pct?: number
  liquidityUsd?: number
  createdAt?: number
}

export function haccFacts(profile: unknown, overview: unknown): HaccFacts {
  const p = rec(profile)
  const m = rec(rec(overview)?.market)
  const stage = textTrim(p?.stage, 24)
  const known = stage !== undefined && stage !== "unknown" ? stage : undefined
  const counted = (n: number | undefined) => (n !== undefined && n > 0 ? n : undefined)
  const holders = counted(numAny(m?.holders)) ?? counted(numAny(p?.holder_count))
  const progress = known === "bonding_curve" ? numAny(p?.launchpad_progress) : undefined
  const created = timeMs(p?.created_at) ?? timeMs(rec(rec(overview)?.identity)?.launched_at) ?? timeMs(m?.first_tick_at)
  const liquidity = numAny(m?.liquidity_usd) ?? numAny(p?.total_liquidity_usd)
  return {
    ...(known ? { stage: known } : {}),
    ...(textTrim(p?.launchpad, 24) ? { launchpad: textTrim(p?.launchpad, 24)! } : {}),
    ...(progress !== undefined ? { progress: Math.max(0, Math.min(1, progress)) } : {}),
    ...(holders !== undefined ? { holders } : {}),
    ...(numAny(m?.top10_share_pct) !== undefined ? { top10Pct: numAny(m?.top10_share_pct)! } : {}),
    ...(liquidity !== undefined && liquidity > 0 ? { liquidityUsd: liquidity } : {}),
    ...(created !== undefined ? { createdAt: created } : {}),
  }
}

export interface TraderRow {
  address: string
  realizedUsd?: number
  unrealizedUsd?: number
  totalUsd?: number
  trades?: number
  volumeUsd?: number
  label?: string
  handle?: string
  tracked: boolean
}

export function refreshRefused(body: unknown): string | undefined {
  const words = rec(body)?.refresh_refused
  return typeof words === "string" && words.trim() ? terminalText(words.trim().replace(/\.\s*$/, ""), { maxLength: 200 }) : undefined
}

const renamed = (o: Record<string, number>, to: string): Record<string, number> => {
  const v = Object.values(o)[0]
  return v === undefined ? {} : { [to]: v }
}

export function traderRows(body: unknown): TraderRow[] | undefined {
  const traders = rec(body)?.traders
  if (!Array.isArray(traders)) return undefined
  return traders.flatMap((raw): TraderRow[] => {
    const t = rec(raw)
    const a = addrAny(t?.address)
    if (!a) return []
    const entity = t?.entity
    const label = textTrim(entity, 32) ?? textTrim(rec(entity)?.name, 32) ?? textTrim(rec(entity)?.label, 32) ?? textTrim(t?.display_label, 32) ?? textTrim(t?.label, 32)
    const h = handleStr(t?.x_handle)
    const pick = (k: string) => (numAny(t?.[k]) !== undefined ? { [k]: numAny(t?.[k])! } : {})
    return [
      {
        address: a,
        ...renamed(pick("realized_pnl_usd"), "realizedUsd"),
        ...renamed(pick("unrealized_pnl_usd"), "unrealizedUsd"),
        ...renamed(pick("total_pnl_usd"), "totalUsd"),
        ...pick("trades"),
        ...renamed(pick("volume_usd"), "volumeUsd"),
        ...(label ? { label } : {}),
        ...(h ? { handle: h } : {}),
        tracked: t?.tracked === true,
      },
    ]
  })
}

export function tokenSignalRows(body: unknown): SignalRow[] | undefined {
  const rows = rec(body)?.signals
  if (!Array.isArray(rows)) return undefined
  return rows
    .map(cleanRow)
    .filter((r): r is SignalRow => r !== undefined)
    .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id)
}

export interface MentionRow {
  handle: string
  at: number
  followers?: number
  text?: string
  repost: boolean
}

export interface Mentions {
  rows: MentionRow[]
  accounts?: number
  from?: number
}

export function mentionRows(overview: unknown): Mentions | undefined {
  const k = rec(rec(overview)?.kol_tweets)
  if (!k || !Array.isArray(k.tweets)) return undefined
  const rows = k.tweets
    .flatMap((raw): MentionRow[] => {
      const t = rec(raw)
      const h = handleStr(t?.handle)
      const at = timeMs(t?.posted_at)
      if (!h || at === undefined) return []
      const body = textTrim(t?.text, 280)
      return [{ handle: h, at, ...(numAny(t?.followers) !== undefined ? { followers: numAny(t?.followers)! } : {}), ...(body ? { text: body } : {}), repost: t?.rt === true }]
    })
    .sort((a, b) => b.at - a.at)
  const from = timeMs(rec(k.window)?.from)
  return { rows, ...(numAny(k.handles) !== undefined ? { accounts: numAny(k.handles)! } : {}), ...(from !== undefined ? { from } : {}) }
}

export interface Part<T> {
  at: number | null
  data: T | null
  failed?: { at: number; words: string }
  cant?: string
}

export interface ResearchView {
  token: ResearchToken | null
  check?: { candle: Part<CandleCheck>; hacc: Part<HaccFacts> }
  traders?: Part<TraderRow[]>
  signals?: Part<SignalRow[]>
  mentions?: Part<Mentions>
}

export interface ResearchFilter {
  parts: ResearchPart[]
}

export const researchTopicFilter = {
  parse(raw: unknown): ResearchFilter | { problem: string } {
    const parts = (raw as { parts?: unknown } | null)?.parts
    if (!Array.isArray(parts) || parts.length === 0) return { problem: `research takes {parts: [...]}, from ${RESEARCH_PARTS.join(", ")}.` }
    const bad = parts.find((p) => !isResearchPart(p))
    if (bad !== undefined) return { problem: `No Research pane called ${terminalText(String(bad), { maxLength: 40 })}: they're ${RESEARCH_PARTS.join(", ")}.` }
    return { parts: [...new Set(parts as ResearchPart[])] }
  },
  apply(data: unknown, filter: ResearchFilter): unknown | undefined {
    const view = (data ?? { token: null }) as ResearchView
    const cut: ResearchView = { token: view.token }
    for (const p of filter.parts) if (view[p]) (cut as unknown as Record<string, unknown>)[p] = view[p]
    return cut
  },
}

// --- Away summary ---

export const AWAY_MIN_GAP_MS = 10 * 60_000
export const LOOKBACK_MS = 15 * 60_000
export const MAX_ROWS = 20_000
export const DOWN_MIN_MS = 60_000
export const LISTED = 100
export const FILLS_LIMIT = 200
export const MINE_PAGES = 5
export const MINE_PAGE = 100
export const MINE_NEWEST = 6
export const HOLDINGS_WAIT_MS = 60_000
export const THEN_SLACK_MS = 2 * 60_000

type Tone = JournalEntry["tone"]

export interface AwayEntry {
  at: string
  last: string
  agent?: string
  text: string
  tone: Tone
  mint?: string
  symbol?: string
  seqs: number[]
}

export type TradeOutcome = "filled" | "failed" | "refused" | "unknown" | "sent" | "abandoned" | "rejected" | "withdrawn" | "expired" | "waiting" | "approved"

export interface AwayCard extends AwayEntry {
  outcome: TradeOutcome
  kind?: string
  side?: string
  usd?: number
  withoutCard?: true
  instant?: true
  trigger?: string
  runNow?: string
}

export interface AwayBot {
  name: string
  agent?: string
  bought: number
  sold: number
  exits: Record<string, number>
  skipped: number
  trades: AwayEntry[]
  held: AwayEntry[]
  realizedUsd?: number | null
  open?: { mint: string; symbol?: string }[]
  dayFigure?: { from: string; figure?: string; words: string }
}

export interface AwayBotBook {
  name: string
  agent: string
  realizedUsd: number | null
  open: { mint: string; symbol?: string }[]
}

export interface OutsideFill {
  at: number
  agent: string
  mint: string
  symbol?: string
  side: string
  usd: number | null
  wallet?: string
  signature?: string
}

export interface AgentFills {
  agent: string
  state: "reading" | "read" | "failed"
  words?: string
  fills: OutsideFill[]
  maybe: OutsideFill[]
  claimed: number
  reachesBack?: number
}

export interface HoldingChange {
  wallet: string
  name: string
  asset: string
  symbol?: string
  native?: true
  then: number
  now: number
  outside?: true
}

export interface HoldingsSnapshot {
  at: number
  readAt: number | null
  wallets: { address: string; name: string; sol: number | null; native?: string; tokens: { mint: string; symbol?: string; amount: number }[] | null }[]
}

export type ReadState = "reading" | "read" | "failed"

export interface AwaySummary {
  id: string
  from: number
  to: number
  madeAt: number
  forView?: string
  coreDown: { from: number; to: number }[]
  coreGoneThroughout: boolean
  turns: AwayEntry[]
  trades: AwayCard[]
  cards: AwayCard[]
  changes: AwayEntry[]
  stopped: AwayEntry[]
  triggers?: AwayEntry[]
  bots?: AwayBot[]
  waitingNow: number
  cut?: { from: string }
  pnl: { state: ReadState; label: string; usd: number | null; from: number | null; short: boolean; agents: Record<string, { usd: number | null; from: number | null }>; words?: string }
  outside: { state: ReadState; agents: AgentFills[] }
  signals: { state: ReadState | "off" | "needs-plan" | "no-key"; count: number; newest: SignalRow[]; more?: true; words?: string }
  holdings: { state: "reading" | "read" | "unknown" | "failed"; then?: number; changes: HoldingChange[]; words?: string }
  counts: { turns: number; trades: number; withoutCard: number; cards: number; expired: number; changes: number; stopped: number; outside: number; maybe: number; signals: number; holdings: number; triggers?: number; fired?: number; botTrades?: number; botHeld?: number }
  happened: boolean
}

export interface AwayView {
  summary: AwaySummary | null
  firstRun?: true
}

export function gapLength(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `${h}h ${String(m % 60).padStart(2, "0")}m`
  return `${Math.floor(h / 24)}d ${h % 24}h`
}

// --- Bots & Backtests & Code Bots ---

export const CANDLE_SLIPPAGE_BPS = 100
export const CLI_SLIPPAGE_BPS = 50
export const BOTS_PLAN_WORDS = "Bots need a Pro or Max plan"

export const BOT_STATES = ["on", "paused", "stopped"] as const
export type BotRunState = (typeof BOT_STATES)[number]

export interface BotBy {
  how: "view" | "agent" | "card" | "candle"
  clientId?: string
  agent?: string
  at: string
}

export interface BotVersion {
  n: number
  hash: string
  definition: Definition
  run: { agent: string; wallet: string; maxSlippageBps?: number }
  at: string
  cardId?: string
}

export interface BotState {
  approved: string
  run: BotRunState
  by: BotBy
  savedAt: string
  onSince: string
  versions: BotVersion[]
  lastSignal?: { id: number; at: string }
}

export type BotsGate = { state: "ok" } | { state: "free" | "unknown"; words: string }

export interface BotHeld {
  code: "NOT_APPROVED" | "CHANGED_OUTSIDE" | "AGENT_GONE" | "PLAN_FREE" | "PLAN_UNKNOWN" | "BOT_LEASED_ELSEWHERE"
  words: string
  exits: boolean
}

export interface Backtest {
  what: string
  verdict?: string
  trades?: number
  pnlUsd?: number
  drawdownPct?: number
  from?: string
  to?: string
}

export interface BotPositionView {
  id: string
  mint: string
  token: string
  since: string
  costUsd?: number
  entryUsd?: number
  entryIsMark?: true
  nowUsd?: number
  noPriceSince?: string
  peakUsd?: number
  unrealizedUsd?: number
  stopUsd?: number
  targetUsd?: number
  trail?: { armUsd: number; dropPct: number; armed: boolean; sellsUnderUsd?: number }
  holdUntil?: string
}

export interface BotFillView {
  at: string
  act: "in" | "out"
  token: string
  usd?: number
  reason?: string
  realizedUsd?: number
}

export interface BotBookView {
  open: BotPositionView[]
  closed: number
  realizedUsd: number
  todayUsd: number
  unrealizedUsd?: number
  valued: boolean
  exitsBy: { reason: string; count: number }[]
  skips?: { total: number; by: { why: string; count: number }[] }
  recent: BotFillView[]
  backtest?: Backtest
  lab: boolean
}

export type BotHealth = "ok" | "warn" | "error"
export const BOT_EVENT_KINDS = ["considered", "entered", "skipped", "exited", "alert", "note"] as const
export type BotEventKind = (typeof BOT_EVENT_KINDS)[number]

export interface BotReportEvent {
  id: string
  at: string
  kind: BotEventKind
  text: string
  mint?: string
}

export const CONTROL_FIGURES = ["perTradeUsd", "perDayUsd", "maxOpen", "maxSlippageBps"] as const
export type ControlFigure = (typeof CONTROL_FIGURES)[number]

export type BotControl = { id: string; label: string; pause: true } | { id: string; label: string; set: Partial<Record<ControlFigure, number>> }

export interface BotReport {
  at: string
  status?: string
  health?: BotHealth
  alerts: { code?: string; text: string }[]
  rules: string[]
  counts: { name: string; value: number }[]
  events: BotReportEvent[]
  controls: BotControl[]
}

export const REPORT_LIMITS = { status: 120, text: 160, alerts: 8, rules: 8, counts: 12, countName: 32, eventsPerReport: 50, eventsKept: 100, eventsShown: 20, controls: 4, label: 40 } as const

export interface BotProcessView {
  runs: "harness" | "outside"
  state: "running" | "starting" | "restarting" | "gave_up" | "down" | "ended" | "waits" | "outside"
  words: string
  pid?: number
  since?: string
  crashes?: number
  restartAt?: string
  memoryMb?: number
  cpuPct?: number
  warning?: string
  lastExit?: string
  log?: string
}

export interface CodeBotHeld {
  code: "NOT_APPROVED" | "CHANGED_OUTSIDE" | "AGENT_GONE" | "PLAN_FREE" | "PLAN_UNKNOWN" | "BOT_LEASED_ELSEWHERE"
  words: string
  sells: boolean
}

export interface CodeBotView {
  kind: "code"
  name: string
  agent: string
  wallet: string
  paysFrom?: string
  state: BotRunState
  buys: boolean
  sells: boolean
  held?: { code: CodeBotHeld["code"]; words: string }
  stateWords?: string
  byCandle?: true
  folder: string
  folderShown: string
  command: string[]
  commandShown: string
  perTradeUsd: number
  perDayUsd: number
  maxOpen: number
  figures: string
  maxSlippageBps?: number
  slippageLooser?: true
  words: string
  version?: number
  versions?: number
  savedAt?: string
  onSince?: string
  usedTodayUsd?: number
  token?: { issuedAt: string }
  connected: boolean
  says?: BotReport
  controls?: { id: string; label: string; how: "at once" | "card" | "same"; words: string }[]
  heldExits?: CodeHeldExitView[]
  process?: BotProcessView
}

export interface CodeHeldExitView {
  position: string
  mint: string
  symbol?: string
  words: string
  by: "buy" | "bot" | "person"
  selling?: true
  waits?: string
}

export const TEST_MS = 30 * 60_000
export const TEST_FIGURES = { perTradeUsd: 5, perDayUsd: 25, maxOpen: 3 } as const

export interface CodeTestView {
  name: string
  agent: string
  folder: string
  folderShown: string
  commandShown: string
  figures: string
  startedAt: string
  endsAt: string
  connected: boolean
  says?: BotReport
  afterEnd: string
}

export interface CodeTestEnded {
  name: string
  agent: string
  said: string
  at: string
  open?: number
}

export const testLeftWords = (open: number, agent: string): string =>
  `${open === 1 ? "Its position stays" : `Its ${open} positions stay`} recorded under ${agent}: not counted as any saved bot's.`

export const TEST_AFTER_END = (): string =>
  "Dry test checks signals, order sizing and limits without executing trades or opening live positions."

export interface BotView {
  kind: "rules"
  name: string
  agent: string
  wallet: string
  paysFrom?: string
  state: BotRunState
  entries: boolean
  exits: boolean
  held?: { code: BotHeld["code"]; words: string }
  stateWords?: string
  byCandle?: true
  open?: number
  words: string
  definition: Definition
  maxSlippageBps?: number
  slippageLooser?: true
  refused?: LiveMark[]
  version?: number
  versions?: number
  savedAt?: string
  onSince?: string
  lastSignal?: { id: number; at: string }
  sharedWith?: string[]
  ownWallet?: { label: string; line: string }[]
  sellsHeld?: { mint: string; why: "failed_sells" | "unread" | "decimals" | "pace" | "route" | "unpriced"; words: string }[]
}

export interface BotsTopic {
  gate?: { plan: "free" | "unknown"; words: string; fix?: string }
  bots: BotView[]
  code?: CodeBotView[]
  tests?: CodeTestView[]
  testsEnded?: CodeTestEnded[]
  codeCards?: { name: string; folder: string; cardId: string; change: boolean }[]
  problems: string[]
  books?: Record<string, BotBookView>
}

export const payChain = (d: Definition): ChainSlug | undefined => (d.chain === "any" ? undefined : d.chain)
export const sellsNowWords = (n: number) => `its new exits would sell ${n === 1 ? "its open position" : `${n} of its open positions`} now`
export const routeSlippageBps = (wallet: string) => (wallet === "embedded" ? CANDLE_SLIPPAGE_BPS : CLI_SLIPPAGE_BPS)

export function slippageOnCard(bps: number, wallet: string): { words: string; looser: boolean } {
  const route = routeSlippageBps(wallet)
  const pct = (n: number) => `${Number((n / 100).toFixed(2))}%`
  const off = bps > route ? `, looser than the route's ${pct(route)}` : bps < route ? `, under the route's ${pct(route)}: its sells may not fill` : ""
  return { words: `its own slippage bound: ${pct(bps)}${off}`, looser: bps !== route }
}

// --- Triggers ---

export type Gate = { state: "ok" } | { state: "free" | "unknown"; words: string }

export interface Runs {
  runs: "own" | "asks" | "notifies" | "wakes" | "unknown"
  words: string
  amber?: string
  suggestion?: string
}

export interface TriggerView {
  name: string
  agent: string
  line: string
  expansion: string
  words: string
  class: TriggerClass
  on: boolean
  live: boolean
  held?: { code: string; words: string }
  again: boolean
  cooldownMs?: number
  armed: boolean
  lastFired?: string
  nextRun?: string
  readsNow?: string
  watching?: string
  paceMs?: number
  runs?: Runs
  paysFrom?: string
  expired?: { cardId: string; at: string }
  fills?: { label: string; line: string }[]
}

export interface TriggersTopic {
  gate?: { plan: "free" | "unknown"; words: string; fix?: string }
  triggers: TriggerView[]
  problems: string[]
}

// --- Memory ---

export interface MemoryFile {
  path: string
  bytes: number
  link?: true
}

export interface MemoryRead {
  index?: string
  chars: number
  cut?: true
  unread?: string
  entries: string[]
  pinned: string[]
  files: MemoryFile[]
}

export interface MemoryView {
  dir: string
  entries: { id: string; text: string; pinned?: true; heading?: true }[]
  files: MemoryFile[]
  chars: number
  long: boolean
  unread?: string
}

// --- Kill Switch Report ---

export interface WalletStanding {
  wallet: string
  kind?: "embedded" | "tee"
  label?: string
  name?: string
  chain?: ChainSlug
  nativeSymbol?: string
  agents: string[]
  solUsd: number | null
  tokensUsd: number | null
  unpriced: number
}

export interface BotHeldByKill {
  name: string
  kind?: "code"
  agent: string
  open: string[]
  words: string
}

export interface KillPnl {
  usd: number | null
  label: string
  from: number | null
  short: boolean
  unpriced?: number
}

export interface KillReport {
  at: string
  by: string
  stopped: { turns: { agent: string; turnId: string }[]; cards: { cardId: string; title: string; agent: string }[] }
  stillOpen: { cardId: string; cardHash: string; title: string; agent: string; kind?: string; side?: string }[]
  inFlight: { opId: string; cardId: string; agent: string; title: string; state: OperationState; held?: boolean }[]
  standing: {
    portfolioAgeMs: number | null
    wallets: WalletStanding[]
    pnl: KillPnl | null
    spentToday: { agent: string; usd: number; perDayUsd: number | null }[]
  }
  notStopped: {
    wording: string
    steps: { agent: string; takeOffWallet: string; revoke: string; disableTee?: { wallet: string; command: string }[] }[]
    candleStopped: { agent: string; code: string }[]
  }
  insideLimits?: { wallet: string; name: string; words: string }[]
  triggersHeld?: { name: string; agent: string; words: string }[]
  botsHeld?: BotHeldByKill[]
  unsaved?: string
  resume: string
}

export const KILL_WORDING =
  "Stops the agent and everything that trades through the Candle Harness, and holds its bots' buys (their sells and exits still go). Other apps, and bots outside the Candle Harness, using your keys aren't stopped. To stop those too, take the key off the wallet (you can allow it again) or revoke it (permanent)."

export const UNSAVED_WORDS = "The pause couldn't be saved (the disk or the state folder can't be written), so it won't survive a restart of the Candle Harness. Press the kill switch again once it can."
