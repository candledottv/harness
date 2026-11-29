// Pure engine, preset, tool-permission, and address-gate metadata/helpers shared between core and UI views.
import { addressKey as keyOf } from "./address-key"
import { EVM_ADDRESS_SOURCE, SOLANA_ADDRESS_SOURCE } from "./chains"

/** External CLI coding harnesses an agent can run on. */
export const CODING_ENGINE_IDS = ["claude-code", "codex", "grok", "opencode", "pi"] as const
export type CodingEngineId = (typeof CODING_ENGINE_IDS)[number]

/** All engine ids: built-in Quant plus external coding harnesses. */
export const ENGINE_IDS = ["quant", ...CODING_ENGINE_IDS] as const
export type EngineId = (typeof ENGINE_IDS)[number]

export const ENGINE_LABELS: Readonly<Record<EngineId, string>> = {
  quant: "Quant",
  "claude-code": "Claude Code",
  codex: "Codex",
  grok: "Grok",
  opencode: "OpenCode",
  pi: "Pi",
}

export function isCodingEngineId(value: unknown): value is CodingEngineId {
  return typeof value === "string" && (CODING_ENGINE_IDS as readonly string[]).includes(value)
}

export function isEngineId(value: unknown): value is EngineId {
  return typeof value === "string" && (ENGINE_IDS as readonly string[]).includes(value)
}

export type EngineCheck = { ok: true; version: string } | { ok: false; version?: string; message: string }

export interface EngineModel {
  /** What the harness's model flag takes. */
  id: string
  label: string
  /** The harness's own default, where it says. */
  isDefault?: boolean
}

export interface EngineCapabilities {
  webSearch: boolean
  webFetch: boolean
  /**
   * The engine's own file tools, held to the research folder: `own` reads and writes; `write` writes
   * only, and reads through the core's research tools (Codex with the shell off); `none` has no
   * file tools of its own on this platform.
   */
  files: "own" | "write" | "none"
  /** Whether a list of shell commands can be held; without it a list means off. */
  shellList: boolean
  /** Token deltas, rather than whole messages. */
  deltas: boolean
}

export type Preset = "quant" | "trader" | "bare"
export const PRESETS: readonly Preset[] = ["quant", "trader", "bare"]
export const DEFAULT_PRESET: Preset = "quant"
export const PRESET_LABELS: Record<Preset, string> = { quant: "Quant", trader: "Trader", bare: "Bare" }
export const PRESET_DESCRIPTIONS: Record<Preset, string> = {
  quant: "an analyst as well as a trader: reads Candle's data first and uses Candle's skills",
  trader: "the plain trading prompt, without the analyst's rules or Candle's skills",
  bare: "the essentials only: light, or for your own skills",
}
export const isPreset = (value: unknown): value is Preset => (PRESETS as readonly unknown[]).includes(value)

export type ShellSetting = "off" | "everything" | readonly string[]
export type RunSetting = "off" | readonly string[]

export interface ToolSettings {
  shell: ShellSetting
  /** research_run's programs: off unless a list is set. */
  run?: RunSetting
  /** When set, only these are offered. */
  allow?: readonly string[]
  deny: readonly string[]
}

/** The documented example, and what turning the runner on from the picker or the palette writes. */
export const RUN_EXAMPLE: readonly string[] = ["python3", "bun", "node"]

export const runOn = (s: RunSetting | undefined): s is readonly string[] => Array.isArray(s) && s.length > 0

/** The setting in words: "off", or "python3, bun, node". */
export const runWords = (s: RunSetting | undefined): string => (runOn(s) ? s.join(", ") : "off")

/** The shell a turn on an engine gets: a list where the engine can't hold one is off. */
export function shellFor(t: ToolSettings, caps: Pick<EngineCapabilities, "shellList">): ShellSetting {
  if (Array.isArray(t.shell) && !caps.shellList) return "off"
  return t.shell
}

/** What the picker and the doctor say when the shell is on. */
export const SHELL_ON_NOTE = "reads aren't held to the research folder, and cards and limits don't cover what the shell runs"

const PLATFORMS: Partial<Record<string, string>> = { darwin: "macOS", linux: "Linux" }

/**
 * What an engine can't do here, in a line. A shell list meaning off is said only to an agent that has one.
 */
export function gapsOf(id: EngineId, caps: EngineCapabilities, platform = "darwin", tools?: ToolSettings): string[] {
  if (id === "quant") return []
  const label = ENGINE_LABELS[id]
  return [
    !caps.webSearch && `no web search on ${label}`,
    !caps.webFetch && "no web fetch",
    caps.files === "none" && `no file tools on ${PLATFORMS[platform] ?? platform}`,
    !caps.shellList && Array.isArray(tools?.shell) && "a shell list means off",
    id === "grok" && caps.shellList && Array.isArray(tools?.shell) && "Grok also runs its own read-only commands (ls, cat, grep…), and can't list rm, chmod, kill or git push",
    id === "codex" && tools?.shell === "everything" && "Codex's shell writes only in the research folder, with no network",
    !caps.deltas && "replies arrive whole",
  ].filter((g): g is string => typeof g === "string")
}

const BASE58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz"
const BASE58_WORD = new RegExp(`^${SOLANA_ADDRESS_SOURCE}$`)
const WORD = /[0-9A-Za-z]+/g
const EVM = new RegExp(`(?<![0-9A-Za-z])${EVM_ADDRESS_SOURCE}(?![0-9A-Za-z])`, "g")

function base58Length(s: string): number {
  let zeros = 0
  while (s[zeros] === "1") zeros++
  let n = 0n
  for (const ch of s.slice(zeros)) n = n * 58n + BigInt(BASE58.indexOf(ch))
  let bytes = 0
  while (n > 0n) {
    n >>= 8n
    bytes++
  }
  return zeros + bytes
}

/**
 * Every address in `text`, Solana (base58 words that decode to exactly 32 bytes) and EVM, in order of
 * appearance, each spelling once: an EVM address written in two cases is there twice.
 */
export function addressSpellings(text: string): string[] {
  const found: { at: number; address: string }[] = []
  for (const m of text.matchAll(EVM)) found.push({ at: m.index, address: m[0] })
  for (const m of text.matchAll(WORD)) {
    const word = m[0]
    if (BASE58_WORD.test(word) && base58Length(word) === 32) found.push({ at: m.index, address: word })
  }
  found.sort((a, b) => a.at - b.at)
  return [...new Set(found.map((f) => f.address))]
}

/** Solana addresses and EVM addresses, deduplicated (an EVM address by any case), in order of appearance. */
export function extractAddresses(text: string): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const address of addressSpellings(text)) {
    const key = keyOf(address)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(address)
  }
  return out
}
