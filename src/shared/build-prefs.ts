// Pure Build-tab preferences validation, argv splitting, and env constants shared between core and UI views.
import { CODING_ENGINE_IDS, type CodingEngineId } from "./engines"

/** The bots folder a fresh install offers. */
export const DEFAULT_FOLDER = "~/candle-bots"
/** A harness: one of the engines by its id, or a command of the person's own, as a line. */
export const HARNESS_MAX = 200

export const BUILD_TOKEN_ENV = "CANDLE_HARNESS_BUILD_TOKEN"
export const BUILD_TOKEN_FILE_ENV = "CANDLE_HARNESS_BUILD_TOKEN_FILE"
export const BUILD_SOCKET_ENV = "CANDLE_HARNESS_SOCKET"

export interface BuildPrefs {
  folder: string
  harness?: string
  /** Where each came from: picked in the pane, config.toml, or the default. */
  from: { folder: "saved" | "config" | "default"; harness?: "saved" | "config" }
  /** Whether the pane's first open has run here: the folder was asked for and written once. */
  opened: boolean
}

/** What a write did, file by file. */
export interface FolderWrite {
  folder: string
  /** New here. */
  written: string[]
  /** Still exactly as the Candle Harness last wrote it, so brought up to date. */
  updated: string[]
  /** Already as it should be. */
  same: string[]
  /** Changed by the person, there before, or a link: left as it is. */
  kept: string[]
}

/** What a write did, in a few lines: the files listed by what they're for, and any kept. */
export function folderWriteWords(w: FolderWrite): string[] {
  const changed = w.written.length + w.updated.length
  const lines = [changed ? `${w.folder} is ready: ${changed} file${changed === 1 ? "" : "s"} written.` : `${w.folder} is ready: nothing needed writing.`]
  if (w.kept.length) lines.push(`Kept as they are (you changed them, or they were there before): ${w.kept.join(", ")}.`)
  return lines
}

/** The bots folder as the view read it: where it is, `~` for the home, and the folders in it. */
export interface BuildFolder {
  path: string
  shown: string
  /** Its folders, by name, sorted: each a bot's own. */
  subs: readonly string[]
}

/** Why a folder can't be the bots folder, or nothing: one from / or ~/, in plain text. */
export function folderProblem(folder: string): string | undefined {
  const f = folder.trim()
  if (!f) return "Type a folder for your bots, such as ~/candle-bots."
  if (f.length > 400 || /[\x00-\x1f\x7f]/.test(f)) return "A folder is a plain path, from / or ~/."
  if (!/^(\/|~\/|~$)/.test(f)) return "A folder starts with / or ~/, such as ~/candle-bots."
  return undefined
}

/** Why a harness can't be opened, or nothing: an engine's id, or a command line with no control characters. */
export function harnessProblem(harness: string): string | undefined {
  const h = harness.trim()
  if (!h) return "Pick a harness, or type a command."
  if (h.length > HARNESS_MAX || /[\x00-\x1f\x7f]/.test(h)) return "A command is one plain line."
  return undefined
}

export const isEngineHarness = (harness: string | undefined): harness is CodingEngineId => (CODING_ENGINE_IDS as readonly string[]).includes(harness ?? "")

/**
 * A command of the person's own as argv: words split on spaces, with "double" or 'single' quotes keeping spaces in one.
 * No shell runs it, so nothing is expanded.
 */
export function commandArgv(line: string): string[] {
  const out: string[] = []
  let word = ""
  let quote: string | undefined
  let started = false
  for (const ch of line.trim()) {
    if (quote) {
      if (ch === quote) quote = undefined
      else word += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (ch === " " || ch === "\t") {
      if (started) out.push(word)
      word = ""
      started = false
    } else {
      word += ch
      started = true
    }
  }
  if (started) out.push(word)
  return out
}
