// Disk-backed workspace persistence for Core JSON-RPC (workspace.get / workspace.save) and CLI doctor checks.
import { chmodSync, mkdirSync, readdirSync, readFileSync, renameSync, unwatchFile, watchFile, writeFileSync } from "node:fs"
import { readdir } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import { botsFolderPath } from "../build/folder"
import type { Paths } from "../paths"
import { type BuildFolder, type FolderWrite, folderProblem } from "../shared/build-prefs"
import { refused } from "../shared/rpc"
import type { Adjusted, Chosen, LayoutStore, ThemeStore, WorkspaceSaveParams, WorkspaceSnapshot } from "../shared/workspace"
import { BUILT_IN_NAMES } from "../view/theme"
import { configTheme, FILE_NAME } from "../view/themes"

const builtInTheme = (name: string): string | undefined => BUILT_IN_NAMES.find((n) => n.toLowerCase() === name.trim().toLowerCase())

function writeWhole(path: string, text: string): void {
  const temp = `${path}.${process.pid}.tmp`
  writeFileSync(temp, text, { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, path)
}

export function fileStore(p: Pick<Paths, "layoutsFile" | "layoutChoice">): LayoutStore {
  const state = (): Record<string, unknown> => {
    try {
      const raw = JSON.parse(readFileSync(p.layoutChoice, "utf8")) as unknown
      return raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
    } catch {
      return {}
    }
  }
  const saveState = (part: Record<string, unknown>) => writeWhole(p.layoutChoice, `${JSON.stringify({ ...state(), ...part }, null, 2)}\n`)
  return {
    path: p.layoutsFile,
    read() {
      try {
        return readFileSync(p.layoutsFile, "utf8")
      } catch {
        return undefined
      }
    },
    write(text) {
      try {
        Bun.TOML.parse(text)
      } catch (error) {
        throw new Error(`the change wouldn't read back (${(error as Error).message}), so layouts.toml is left as it was`)
      }
      writeWhole(p.layoutsFile, text)
    },
    choices() {
      const tabs = state().tabs
      const record = tabs && typeof tabs === "object" && !Array.isArray(tabs) ? (tabs as Record<string, unknown>) : {}
      return Object.fromEntries(Object.entries(record).filter((e): e is [string, string] => typeof e[1] === "string"))
    },
    saveChoices: (choices) => saveState({ tabs: choices }),
    told() {
      const told = state().toldNewTabs
      return Array.isArray(told) ? told.filter((t): t is string => typeof t === "string") : []
    },
    saveTold: (names) => saveState({ toldNewTabs: [...names] }),
    adjusted() {
      const raw = state().adjusted
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
      return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).flatMap(([tab, v]) => {
          const a = v as Partial<Adjusted> | null
          return a && typeof a === "object" && typeof a.base === "string" && Array.isArray(a.tree) ? [[tab, { base: a.base, tree: a.tree }]] : []
        }),
      )
    },
    saveAdjusted: (adjusted) => saveState({ adjusted }),
    dismissedPanes() {
      const raw = state().dismissedPanes
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
      return Object.fromEntries(Object.entries(raw as Record<string, unknown>).flatMap(([name, v]) => (Array.isArray(v) ? [[name, v.filter((x): x is string => typeof x === "string")]] : [])))
    },
    saveDismissedPanes: (dismissedPanes) => saveState({ dismissedPanes }),
    opensOn() {
      const tab = state().opensOn
      return typeof tab === "string" ? tab : undefined
    },
    saveOpensOn: (opensOn) => saveState({ opensOn }),
  }
}

export function fileThemes(p: Pick<Paths, "themesDir" | "themeChoice">): ThemeStore {
  return {
    dir: p.themesDir,
    own() {
      try {
        return readdirSync(p.themesDir)
          .filter((f) => f.endsWith(".toml"))
          .map((f) => f.slice(0, -".toml".length))
          .filter((n) => FILE_NAME.test(n) && !builtInTheme(n))
          .sort((a, b) => a.localeCompare(b))
      } catch {
        return []
      }
    },
    read(name) {
      try {
        return readFileSync(join(p.themesDir, `${name}.toml`), "utf8")
      } catch {
        return undefined
      }
    },
    write(name, text) {
      mkdirSync(p.themesDir, { recursive: true, mode: 0o700 })
      writeWhole(join(p.themesDir, `${name}.toml`), text)
    },
    chosen() {
      try {
        const raw = JSON.parse(readFileSync(p.themeChoice, "utf8")) as Record<string, unknown>
        if (typeof raw.name !== "string") return undefined
        return { name: raw.name, ...(typeof raw.config === "string" ? { config: raw.config } : {}) }
      } catch {
        return undefined
      }
    },
    saveChosen: (chosen) => writeWhole(p.themeChoice, `${JSON.stringify(chosen, null, 2)}\n`),
    watch(onChange) {
      const listener = (now: { mtimeMs: number }, was: { mtimeMs: number }) => {
        if (now.mtimeMs !== was.mtimeMs) onChange()
      }
      watchFile(p.themeChoice, { interval: 1000, persistent: false }, listener)
      return () => unwatchFile(p.themeChoice, listener)
    },
  }
}

const tilde = (path: string, home = process.env.HOME || homedir()) => (path === home ? "~" : path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path)

export async function readBuildFolder(folder: string): Promise<BuildFolder | undefined> {
  const path = botsFolderPath(folder)
  try {
    const entries = await readdir(path, { withFileTypes: true })
    const subs = entries.filter((e) => e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules").map((e) => e.name).sort()
    return { path, shown: tilde(path), subs }
  } catch {
    return undefined
  }
}

function readConfigText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8")
  } catch {
    return undefined
  }
}

export async function readWorkspaceSnapshot(
  p: Pick<Paths, "configFile" | "layoutsFile" | "layoutChoice" | "themesDir" | "themeChoice">,
  buildFolder?: string,
): Promise<WorkspaceSnapshot> {
  const layouts = fileStore(p)
  const themes = fileThemes(p)
  const own = themes.own()
  const files: Record<string, string> = {}
  for (const name of own) {
    const src = themes.read(name)
    if (src !== undefined) files[name] = src
  }
  const configText = readConfigText(p.configFile)
  const cfgTheme = configTheme(configText)
  const chosen = themes.chosen()
  const opensOn = layouts.opensOn()
  const home = process.env.HOME || homedir()
  const folderView = typeof buildFolder === "string" && folderProblem(buildFolder) === undefined ? await readBuildFolder(buildFolder) : undefined
  return {
    paths: {
      home,
      config: tilde(p.configFile, home),
      layouts: tilde(p.layoutsFile, home),
      themesDir: tilde(p.themesDir, home),
    },
    layouts: {
      path: p.layoutsFile,
      ...(layouts.read() !== undefined ? { text: layouts.read() } : {}),
      choices: layouts.choices(),
      told: layouts.told(),
      adjusted: layouts.adjusted(),
      dismissedPanes: layouts.dismissedPanes(),
      ...(opensOn !== undefined ? { opensOn } : {}),
    },
    theme: {
      dir: p.themesDir,
      own,
      files,
      ...(chosen ? { chosen } : {}),
      ...(configText !== undefined ? { configText } : {}),
      ...(cfgTheme.name !== undefined ? { configName: cfgTheme.name } : {}),
      ...(cfgTheme.problem !== undefined ? { configProblem: cfgTheme.problem } : {}),
    },
    aliases: {
      ...(configText !== undefined ? { configText } : {}),
    },
    ...(folderView ? { buildFolder: folderView } : {}),
  }
}

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)

export async function saveWorkspace(
  p: Pick<Paths, "configDir" | "layoutsFile" | "layoutChoice" | "themesDir" | "themeChoice">,
  params: WorkspaceSaveParams,
  deps: { folderPlace?: (abs: string) => string | undefined; writeBotsFolder?: (abs: string) => Promise<FolderWrite> } = {},
): Promise<{ ok: true; written?: FolderWrite }> {
  mkdirSync(p.configDir, { recursive: true, mode: 0o700 })
  const layouts = fileStore(p)
  const themes = fileThemes(p)
  if (params.layoutsText !== undefined) {
    if (typeof params.layoutsText !== "string") throw refused("INVALID_PARAMS", "layoutsText must be TOML text.")
    try {
      layouts.write(params.layoutsText)
    } catch (error) {
      throw refused("INVALID_PARAMS", error instanceof Error ? error.message : String(error))
    }
  }
  if (params.choices !== undefined) {
    if (!isPlainRecord(params.choices) || !Object.values(params.choices).every((v) => typeof v === "string")) {
      throw refused("INVALID_PARAMS", "choices must be a map of tab name to layout name.")
    }
    layouts.saveChoices(params.choices as Record<string, string>)
  }
  if (params.told !== undefined) {
    if (!Array.isArray(params.told) || !params.told.every((v) => typeof v === "string")) {
      throw refused("INVALID_PARAMS", "told must be a list of tab names.")
    }
    layouts.saveTold(params.told)
  }
  if (params.adjusted !== undefined) {
    if (!isPlainRecord(params.adjusted)) throw refused("INVALID_PARAMS", "adjusted must be a map of tab adjustments.")
    for (const v of Object.values(params.adjusted)) {
      if (!isPlainRecord(v) || typeof v.base !== "string" || !Array.isArray(v.tree)) {
        throw refused("INVALID_PARAMS", "Each adjusted entry must have { base, tree }.")
      }
    }
    layouts.saveAdjusted(params.adjusted as Record<string, Adjusted>)
  }
  if (params.dismissedPanes !== undefined) {
    if (!isPlainRecord(params.dismissedPanes) || !Object.values(params.dismissedPanes).every((v) => Array.isArray(v) && v.every((x) => typeof x === "string"))) {
      throw refused("INVALID_PARAMS", "dismissedPanes must map layout names to pane lists.")
    }
    layouts.saveDismissedPanes(params.dismissedPanes as Record<string, string[]>)
  }
  if (params.opensOn !== undefined) {
    if (typeof params.opensOn !== "string" || !params.opensOn.trim()) {
      throw refused("INVALID_PARAMS", "opensOn must be a tab name.")
    }
    layouts.saveOpensOn(params.opensOn)
  }
  if (params.themeChosen !== undefined) {
    const c = params.themeChosen as Partial<Chosen>
    if (!isPlainRecord(c) || typeof c.name !== "string" || !c.name.trim() || (c.config !== undefined && typeof c.config !== "string")) {
      throw refused("INVALID_PARAMS", "themeChosen must be { name, config? }.")
    }
    themes.saveChosen({ name: c.name, ...(c.config !== undefined ? { config: c.config } : {}) })
  }
  if (params.writeTheme !== undefined) {
    const wt = params.writeTheme as Partial<{ name: string; source: string }>
    if (!isPlainRecord(wt) || typeof wt.name !== "string" || typeof wt.source !== "string") {
      throw refused("INVALID_PARAMS", "writeTheme must be { name, source }.")
    }
    if (!FILE_NAME.test(wt.name) || builtInTheme(wt.name)) {
      throw refused("INVALID_PARAMS", "Theme name must be 1 to 32 alphanumeric/space/dash/underscore characters and not a built-in name.")
    }
    try {
      Bun.TOML.parse(wt.source)
    } catch (error) {
      throw refused("INVALID_PARAMS", `Theme TOML is invalid: ${error instanceof Error ? error.message : String(error)}`)
    }
    themes.write?.(wt.name, wt.source)
  }
  if (params.writeBuildFolder !== undefined) {
    if (typeof params.writeBuildFolder !== "string") throw refused("INVALID_PARAMS", "writeBuildFolder must be a folder path.")
    const problem = folderProblem(params.writeBuildFolder)
    if (problem) throw refused("INVALID_PARAMS", problem)
    const abs = botsFolderPath(params.writeBuildFolder)
    const place = deps.folderPlace?.(abs)
    if (place) throw refused("INVALID_PARAMS", `The bots ${place}.`)
    if (!deps.writeBotsFolder) throw refused("UNAVAILABLE", "Bots folder writer unavailable.")
    const written = await deps.writeBotsFolder(abs)
    return { ok: true, written }
  }
  return { ok: true }
}
