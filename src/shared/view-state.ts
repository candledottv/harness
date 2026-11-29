// Pure view-state parameters, pin helpers, and shared ViewsTopic types shared between core and UI views.
import { type ChainSlug, familyOfAddress, maybeChain } from "./chains"
import { isTokenPane, type PaneId, type TokenPane } from "./panes"
import { terminalText } from "./terminal-text"

export const MAX_PINS = 3
const MAX_PLACE = 40

export type Chain = ChainSlug

export interface Pin {
  /** Where the pinned token pane is: a tab's name. */
  at: string
  /** Which of the place's token panes: absent, the first. */
  pane?: Exclude<TokenPane, "token">
  mint: string
  chain: Chain
  symbol?: string
}

/** A Signals pane's choice, by where it is: the person's own rules' signals or Candle Intelligence's tape, and its filters. Absent, the whole tape. */
export interface SignalsChoice {
  at: string
  mine?: true
  pattern?: string
  chain?: Chain
}

export interface ViewsTopic {
  link: { mint: string; chain: Chain; symbol?: string; since: number; by?: "you" | "agent" } | null
  pins: Pin[]
  /** Each place's Signals choice, where it isn't the whole tape. */
  signals: SignalsChoice[]
  /** The panes popped out into views of their own, which the tiled views leave out. */
  popped: PaneId[]
  /** The chain every pane shows, or null for all of them. */
  chain?: Chain | null
}

/** The person's pick, as the agent is told it. */
export interface Picked {
  mint: string
  chain: Chain
  symbol?: string
  name?: string
  at: number
}

const MINT = { test: (word: string) => familyOfAddress(word) !== undefined }

/** A mint as a view may send it, or undefined. */
export const mintParam = (value: unknown): string | undefined => (typeof value === "string" && MINT.test(value) ? value : undefined)
export const chainParam = (value: unknown): Chain | undefined => (value === undefined ? "solana" : maybeChain(value)?.slug)
/** Which token pane a pin is on. */
export const pinPane = (pin: Pick<Pin, "pane">): TokenPane => pin.pane ?? "token"
/** A token pane as a view may send it: absent, the first. */
export const tokenPaneParam = (value: unknown): TokenPane | undefined => (value === undefined ? "token" : isTokenPane(value) ? value : undefined)

/** A place's name as a view may send it: printable, at most 40 characters. */
export const placeParam = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" && value.length <= MAX_PLACE && terminalText(value, { maxLength: MAX_PLACE }) === value ? value : undefined

/** A pattern's name (`large_move`), as a view may send it. */
export const patternParam = (value: unknown): string | undefined => (typeof value === "string" && /^[a-z0-9_]{1,40}$/.test(value) ? value : undefined)

/** A choice as a view may send it, or a problem; one that's the whole tape is `{at}` alone. */
export function signalsChoiceParam(params: Record<string, unknown>): SignalsChoice | { problem: string } {
  const at = placeParam(params.at)
  if (!at) return { problem: "at names the tab the Signals pane is on." }
  if (params.mine !== undefined && typeof params.mine !== "boolean") return { problem: "mine is true for your own rules' signals, false for Candle Intelligence's tape." }
  const pattern = params.pattern === undefined || params.pattern === null ? undefined : patternParam(params.pattern)
  if ((params.pattern ?? null) !== null && !pattern) return { problem: "pattern is one of Candle Intelligence's pattern names, such as large_move, or null for every pattern." }
  const chain = params.chain === undefined || params.chain === null ? undefined : params.chain === "solana" || params.chain === "hood" ? params.chain : null
  if (chain === null) return { problem: 'chain is "solana", "hood", or null for both.' }
  return { at, ...(params.mine === true ? { mine: true as const } : {}), ...(pattern ? { pattern } : {}), ...(chain ? { chain } : {}) }
}

/** A chain filter as a view may send it: a chain that's on, or null for all of them. */
export function chainFilterParam(value: unknown): { chain: Chain | null } | { problem: string } {
  if (value === null) return { chain: null }
  const chain = maybeChain(value)?.slug
  return chain ? { chain } : { problem: "chain is a chain that's on, such as \"solana\" or \"hood\", or null for all of them." }
}

/** Where a pin is, in words: "Live", or "Live's token:2" for another of its token panes. */
export const placeWords = (p: Pick<Pin, "at" | "pane">): string => (p.pane ? `${p.at}'s ${p.pane}` : p.at)
