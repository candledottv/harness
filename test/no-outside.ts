// Preloaded before every test file (bunfig.toml): no test opens the person's browser or a folder on their desktop, and
// none reaches Candle's own servers. An opener that would run, or a request or socket to a candle.tv host, is refused
// where it's asked for, and the test that asked fails, naming it. A stand-in in a temporary folder is never refused.
import { afterEach, mock } from "bun:test"
import * as childProcess from "node:child_process"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, isAbsolute, resolve, sep } from "node:path"

const OPENERS = new Set(["open", "xdg-open", "rundll32", "explorer"])
const CANDLE_HOST = /(^|\.)candle\.tv\.?$/i
export const STAND_IN_DIRS = [...new Set([resolve(tmpdir()), "/tmp", "/private/tmp"])]

const reached: string[] = []

/** What a test reached for since this was last asked, now forgotten: the guard's own test reads it. */
export function takeReached(): string[] {
  return reached.splice(0)
}

type Env = Record<string, string | undefined> | undefined

/** The program `command` would run, when it's an opener and would run at all from outside a temporary folder. */
export function wouldOpen(command: string, env: Env, standIns: readonly string[] = STAND_IN_DIRS): string | undefined {
  if (!OPENERS.has(basename(command).toLowerCase().replace(/\.exe$/, ""))) return undefined
  const found = isAbsolute(command) ? (existsSync(command) ? command : null) : Bun.which(command, { PATH: (env ?? process.env).PATH ?? (env ?? process.env).Path ?? "" })
  if (!found) return undefined
  return standIns.some((dir) => found.startsWith(dir + sep) || found.startsWith(`${dir}/`)) ? undefined : found
}

function refuseOpener(command: string | undefined, env: Env): void {
  const found = command === undefined ? undefined : wouldOpen(command, env)
  if (found === undefined) return
  reached.push(`the opener ${found}`)
  throw new Error(`Tests never open a browser or a folder: ${found} was refused. Give the code under test an opener of its own.`)
}

export function candleHost(target: unknown): string | undefined {
  try {
    const href = typeof target === "string" ? target : target instanceof URL ? target.href : target instanceof Request ? target.url : undefined
    const host = href === undefined ? undefined : new URL(href).hostname
    return host !== undefined && CANDLE_HOST.test(host) ? host : undefined
  } catch {
    return undefined
  }
}

function refuseHost(target: unknown, how: string): string | undefined {
  const host = candleHost(target)
  if (host === undefined) return undefined
  reached.push(`${how} ${host}`)
  return `Tests never reach Candle: ${how} ${host} was refused. Give the code under test a fake of that API.`
}

type SpawnOptions = { env?: Env } | undefined
const optionsOf = (args: unknown[]): SpawnOptions => (Array.isArray(args[0]) ? args[1] : args[0]) as SpawnOptions
const firstWord = (line: unknown) => (typeof line === "string" ? line.trim().split(/\s+/)[0] : undefined)

const real = { ...childProcess }
const guarded = {
  ...real,
  spawn: ((command: string, ...rest: unknown[]) => {
    refuseOpener(command, optionsOf(rest)?.env)
    return (real.spawn as (...a: unknown[]) => unknown)(command, ...rest)
  }) as typeof childProcess.spawn,
  spawnSync: ((command: string, ...rest: unknown[]) => {
    refuseOpener(command, optionsOf(rest)?.env)
    return (real.spawnSync as (...a: unknown[]) => unknown)(command, ...rest)
  }) as typeof childProcess.spawnSync,
  execFile: ((file: string, ...rest: unknown[]) => {
    refuseOpener(file, optionsOf(rest)?.env)
    return (real.execFile as (...a: unknown[]) => unknown)(file, ...rest)
  }) as typeof childProcess.execFile,
  execFileSync: ((file: string, ...rest: unknown[]) => {
    refuseOpener(file, optionsOf(rest)?.env)
    return (real.execFileSync as (...a: unknown[]) => unknown)(file, ...rest)
  }) as typeof childProcess.execFileSync,
  exec: ((command: string, ...rest: unknown[]) => {
    refuseOpener(firstWord(command), (rest[0] as SpawnOptions)?.env)
    return (real.exec as (...a: unknown[]) => unknown)(command, ...rest)
  }) as typeof childProcess.exec,
  execSync: ((command: string, ...rest: unknown[]) => {
    refuseOpener(firstWord(command), (rest[0] as SpawnOptions)?.env)
    return (real.execSync as (...a: unknown[]) => unknown)(command, ...rest)
  }) as typeof childProcess.execSync,
}
mock.module("node:child_process", () => ({ ...guarded, default: guarded }))

const commandOf = (args: unknown[]): string | undefined => {
  const first = args[0] as string[] | { cmd?: string[] }
  return Array.isArray(first) ? first[0] : first?.cmd?.[0]
}
const envOf = (args: unknown[]): Env => ((Array.isArray(args[0]) ? args[1] : args[0]) as { env?: Env } | undefined)?.env
const realSpawn = Bun.spawn
const realSpawnSync = Bun.spawnSync
Bun.spawn = ((...args: unknown[]) => {
  refuseOpener(commandOf(args), envOf(args))
  return (realSpawn as (...a: unknown[]) => unknown)(...args)
}) as typeof Bun.spawn
Bun.spawnSync = ((...args: unknown[]) => {
  refuseOpener(commandOf(args), envOf(args))
  return (realSpawnSync as (...a: unknown[]) => unknown)(...args)
}) as typeof Bun.spawnSync

const realFetch = globalThis.fetch
globalThis.fetch = Object.assign((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const refused = refuseHost(input, "a request to")
  return refused === undefined ? realFetch(input, init) : Promise.reject(new TypeError(refused))
}, realFetch) as typeof fetch

const RealWebSocket = globalThis.WebSocket
globalThis.WebSocket = class extends RealWebSocket {
  constructor(url: string | URL, protocols?: string | string[]) {
    const refused = refuseHost(url, "a socket to")
    if (refused !== undefined) throw new TypeError(refused)
    super(url, protocols)
  }
} as typeof WebSocket

afterEach(() => {
  const what = takeReached()
  if (what.length > 0) throw new Error(`This test reached outside the machine: ${what.join("; ")}. Each was refused; give it a stand-in.`)
})
