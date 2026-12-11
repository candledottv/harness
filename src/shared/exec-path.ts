// Which file a program's name runs. A PATH entry that isn't absolute (`.`, `bin`) is looked up against the
// folder the child starts in, and an engine starts in its agent's research folder, which the agent can write:
// a file planted there under the engine's name would run in its place, outside every hold. So nothing the app
// starts is found through a relative entry: they're dropped from the PATH a child gets, and a bare name is
// resolved here, once, over the absolute entries only.
import { isAbsolute, posix, resolve } from "node:path"

/**
 * Standard absolute Unix user bin directories where Homebrew and install.sh place `candle`
 * and coding engines, excluded from macOS GUI / Finder / launchd minimal PATHs.
 */
export function standardUnixBins(home: string | undefined, platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "win32") return []
  const dirs = ["/opt/homebrew/bin", "/usr/local/bin"]
  if (home && posix.isAbsolute(home)) dirs.push(posix.join(home, ".local", "bin"))
  return dirs
}

/**
 * Appends standard Unix bin directories missing from `path`, preserving existing order and
 * never adding relative entries. Used at startup (`candle-harness core`) so Finder/Dock/launchd
 * launches find `candle` and engines without altering `resolveBin`'s strict PATH lookup.
 */
export function withStandardUnixBins(path: string | undefined, home: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  const extras = standardUnixBins(home, platform)
  if (extras.length === 0) return path
  const current = (path ?? "").split(":").filter((dir) => dir.length > 0)
  const norm = (dir: string) => (dir.length > 1 ? dir.replace(/\/+$/, "") : dir)
  const seen = new Set(current.map(norm))
  const missing = extras.filter((dir) => !seen.has(norm(dir)))
  if (missing.length === 0) return path
  return [...current, ...missing].join(":")
}

/** PATH's entries that aren't absolute, in order; empty ones aren't counted (nothing looks them up). */
export function relativeEntries(path: string | undefined): string[] {
  return (path ?? "").split(":").filter((dir) => dir.length > 0 && !isAbsolute(dir))
}

/** PATH with only its absolute entries. */
export function absolutePath(path: string | undefined): string {
  return (path ?? "")
    .split(":")
    .filter((dir) => isAbsolute(dir))
    .join(":")
}

/** `env` with its PATH held to absolute entries; the same object when there's nothing to drop. */
export function withAbsolutePath<T extends Record<string, string | undefined>>(env: T): T {
  if (env.PATH === undefined || relativeEntries(env.PATH).length === 0) return env
  return { ...env, PATH: absolutePath(env.PATH) }
}

/**
 * The file `cmd` names: a bare name found over PATH's absolute entries, a path with a slash made absolute
 * against this process's own folder (never the child's). A name that isn't found comes back as it was, for
 * the spawn to report as missing.
 */
export function resolveBin(cmd: string, path: string | undefined): string {
  if (cmd.includes("/")) return isAbsolute(cmd) ? cmd : resolve(cmd)
  return Bun.which(cmd, { PATH: absolutePath(path) }) ?? cmd
}

/**
 * A system tool the core starts by name (`ps`, `git`): found over the absolute entries of this process's own PATH,
 * so a relative entry can't pick a file in whatever folder the core was started from.
 */
export function systemTool(name: string): string {
  return resolveBin(name, process.env.PATH)
}
