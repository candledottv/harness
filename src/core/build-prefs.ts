// The Build pane's choices: the bots folder and the coding harness it opens. The person picks both on the pane's first
// open; they're kept in state/build.json, and config.toml's [build] is only where a fresh install starts. Nothing
// here is a key or a secret: a folder and a harness's id or command.
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import {
  type BuildPrefs,
  commandArgv,
  DEFAULT_FOLDER,
  folderProblem,
  HARNESS_MAX,
  harnessProblem,
  isEngineHarness,
} from "../shared/build-prefs"

export { type BuildPrefs, commandArgv, DEFAULT_FOLDER, folderProblem, HARNESS_MAX, harnessProblem, isEngineHarness }

interface Saved {
  folder?: string
  harness?: string
  opened?: boolean
}

function readSaved(path: string): Saved {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Saved
    const out: Saved = {}
    if (typeof raw.folder === "string" && folderProblem(raw.folder) === undefined) out.folder = raw.folder
    if (typeof raw.harness === "string" && harnessProblem(raw.harness) === undefined) out.harness = raw.harness
    if (raw.opened === true) out.opened = true
    return out
  } catch {
    return {}
  }
}

export function readBuildPrefs(path: string, config: { folder?: string; harness?: string } | undefined): BuildPrefs {
  const saved = readSaved(path)
  const folder = saved.folder ?? config?.folder ?? DEFAULT_FOLDER
  const harness = saved.harness ?? config?.harness
  return {
    folder,
    ...(harness !== undefined ? { harness } : {}),
    from: { folder: saved.folder ? "saved" : config?.folder ? "config" : "default", ...(harness !== undefined ? { harness: saved.harness ? ("saved" as const) : ("config" as const) } : {}) },
    opened: saved.opened === true,
  }
}

export function saveBuildPrefs(path: string, change: { folder?: string; harness?: string; opened?: true }): void {
  const next = { ...readSaved(path), ...change }
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, path)
}


