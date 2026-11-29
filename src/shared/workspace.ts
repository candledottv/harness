// Pure workspace persistence types & JSON-RPC payloads shared between Core and decoupled UI clients.
import type { BuildFolder, FolderWrite } from "./build-prefs"

export interface Adjusted {
  base: string
  tree: unknown
}

export interface LayoutStore {
  /** Where layouts.toml is, to show. */
  path: string
  /** The file's text, or undefined when there's none. */
  read(): string | undefined
  write(text: string): void
  /** Each tab's last chosen layout, by the tab's name. */
  choices(): Record<string, string>
  saveChoices(choices: Record<string, string>): void
  /** The new tabs the view has told of: a file that lists tabs gets them unticked, said once. */
  told(): string[]
  saveTold(names: readonly string[]): void
  /** Each tab's adjustments to its layout, by the tab's name: the layout it started from and the tree as adjusted. */
  adjusted(): Record<string, Adjusted>
  saveAdjusted(adjusted: Record<string, Adjusted>): void
  /** A preset's new panes the person left out of a layout of theirs, by the layout's name: not offered again. */
  dismissedPanes(): Record<string, string[]>
  saveDismissedPanes(dismissed: Record<string, string[]>): void
  /** The tab the Candle Harness opens on, by its name; unset, the first. */
  opensOn(): string | undefined
  saveOpensOn(tab: string): void
}

export interface Chosen {
  name: string
  config?: string
}

export interface ThemeStore {
  /** Where themes of yours go, to show. */
  dir: string
  /** The themes of yours there, by name. */
  own(): string[]
  /** A theme of yours's text, or undefined when there's no such file. */
  read(name: string): string | undefined
  /** Writes a theme of yours whole (such as one the agent made); throws when it can't. */
  write?(name: string, text: string): void
  chosen(): Chosen | undefined
  saveChosen(chosen: Chosen): void
  /** Calls `onChange` when the choice is changed, by this view or another. Returns how to stop. */
  watch(onChange: () => void): () => void
}

export interface WorkspaceSnapshot {
  paths: { home: string; config: string; layouts: string; themesDir: string }
  layouts: {
    path: string
    text?: string
    choices: Record<string, string>
    told: string[]
    adjusted: Record<string, Adjusted>
    dismissedPanes: Record<string, string[]>
    opensOn?: string
  }
  theme: {
    dir: string
    own: string[]
    files: Record<string, string>
    chosen?: Chosen
    configName?: string
    configProblem?: string
  }
  aliases: {
    configText?: string
  }
  buildFolder?: BuildFolder
}

export interface WorkspaceSaveParams {
  layoutsText?: string
  choices?: Record<string, string>
  told?: string[]
  adjusted?: Record<string, Adjusted>
  dismissedPanes?: Record<string, string[]>
  opensOn?: string
  themeChosen?: Chosen
  writeTheme?: { name: string; source: string }
  writeBuildFolder?: string
}

export interface WorkspaceSaveResult {
  ok: true
  written?: FolderWrite
}

/** Parses TOML when running under Bun (Core/CLI), throwing a descriptive error if no TOML parser is loaded. */
export function parseTomlSafe(source: string): unknown {
  const bunToml = (globalThis as { Bun?: { TOML?: { parse(text: string): unknown } } }).Bun?.TOML
  if (bunToml) return bunToml.parse(source)
  if (source.trim() === "") return {}
  throw new Error("TOML parser is handled by Core workspace RPC in non-Bun runtimes")
}
