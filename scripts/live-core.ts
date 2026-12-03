// Starts a built candle-harness the way the desktop app starts its sidecar, and checks what the app relies on:
// `core --ws-port 0` with CANDLE_HARNESS_HOME, a private state folder, state/ws.json on loopback with a
// single-use view token, core.hello over the WebSocket, then `candle-harness stop` ending it cleanly with
// nothing of it left behind. No token is printed. Usage: bun scripts/live-core.ts <binary>
import { spawn, spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { createConnection } from "node:net"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { PROTOCOL_VERSION } from "../src/shared/rpc"
import { socketFileAt } from "../src/shared/socket-path"
import { windowsAcl } from "../src/shared/win-acl"

const binary = process.argv[2]
if (!binary || !existsSync(binary)) throw new Error("Usage: bun scripts/live-core.ts <candle-harness binary>")

const home = mkdtempSync(join(tmpdir(), "chrn-live-"))
const state = join(home, "state")
const env: Record<string, string | undefined> = { ...process.env, CANDLE_HARNESS_HOME: home }
let said = ""
const core = spawn(resolve(binary), ["core", "--ws-port", "0"], { env, stdio: ["ignore", "ignore", "pipe"] })
core.stderr.on("data", (chunk: Buffer) => (said += chunk.toString()))
const exited = new Promise<number | null>((done) => core.on("exit", (code) => done(code)))

function check(ok: unknown, what: string): void {
  if (!ok) throw new Error(`${what}\nThe core said:\n${said.slice(-4000)}`)
  console.log(`ok  ${what}`)
}

async function until<T>(what: string, ms: number, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const found = await probe()
    if (found !== undefined) return found
    if (Date.now() > end || core.exitCode !== null) throw new Error(`${what} within ${ms / 1000} s\nThe core said:\n${said.slice(-4000)}`)
    await Bun.sleep(100)
  }
}

const accepts = (port: number) =>
  new Promise<boolean>((done) => {
    const s = createConnection({ host: "127.0.0.1", port })
    s.once("connect", () => (s.destroy(), done(true)))
    s.once("error", () => done(false))
  })

interface Discovery {
  url: string
  port: number
  protocol: string
  token: string
}

const discovery = (): Discovery | undefined => {
  try {
    return JSON.parse(readFileSync(join(state, "ws.json"), "utf8")) as Discovery
  } catch {
    return undefined
  }
}

/** One WebSocket JSON-RPC call on a fresh connection: its answer, and whether the core closed the connection after. */
function call(url: string, messages: { method: string; params: Record<string, unknown> }[]): Promise<{ answers: { result?: unknown; error?: { data?: { code?: string } } }[]; closed: boolean }> {
  return new Promise((done, fail) => {
    const ws = new WebSocket(url)
    const answers: { id: number; result?: unknown; error?: { data?: { code?: string } } }[] = []
    let closed = false
    const timer = setTimeout(() => (ws.close(), fail(new Error(`no answer from ${url}`))), 15_000)
    const finish = () => (clearTimeout(timer), done({ answers: answers.sort((a, b) => a.id - b.id), closed }))
    ws.addEventListener("open", () => messages.forEach((m, i) => ws.send(JSON.stringify({ jsonrpc: "2.0", id: i + 1, ...m }))))
    ws.addEventListener("message", (event) => {
      for (const line of String(event.data).split("\n")) {
        const msg = line.trim() ? (JSON.parse(line) as { id?: number }) : {}
        if (typeof msg.id === "number") answers.push(msg as (typeof answers)[number])
      }
      if (answers.length === messages.length) setTimeout(finish, 200)
    })
    ws.addEventListener("close", () => {
      closed = true
      if (answers.length === messages.length) finish()
    })
    ws.addEventListener("error", () => fail(new Error(`couldn't connect to ${url}`)))
  })
}

function privateTo(path: string, folder: boolean): boolean {
  if (process.platform !== "win32") return (statSync(path).mode & 0o077) === 0
  const seen = windowsAcl.verdictOf(path, folder)
  return !seen.foreignOwner && !seen.othersAccess
}

try {
  const found = await until("the core published state/ws.json with a port that accepts", 30_000, async () => {
    const d = discovery()
    return d && d.port > 0 && (await accepts(d.port)) ? d : undefined
  })
  check(found.url === `ws://127.0.0.1:${found.port}` && found.protocol === PROTOCOL_VERSION && /^chv_[A-Za-z0-9_-]{43}$/.test(found.token), "ws.json names a loopback WebSocket, the protocol and a view token")
  check((JSON.parse(readFileSync(join(state, "core.lock"), "utf8")) as { pid?: unknown }).pid === core.pid, "state/core.lock holds the core's pid")
  check(privateTo(state, true) && privateTo(join(state, "ws.json"), false) && privateTo(join(state, "view.token"), false), "the state folder, ws.json and view.token are private to this account")

  const refused = await call(found.url, [{ method: "core.hello", params: { protocol: PROTOCOL_VERSION, token: `chv_${"x".repeat(43)}`, clientName: "live-core" } }])
  check(refused.answers[0]?.error?.data?.code === "UNAUTHENTICATED" && refused.closed, "a wrong view token is refused, and the connection closed")

  const hello = await call(found.url, [
    { method: "core.hello", params: { protocol: PROTOCOL_VERSION, token: found.token, clientName: "live-core" } },
    { method: "core.status", params: {} },
  ])
  check((hello.answers[0]?.result as { role?: string } | undefined)?.role === "view", "core.hello with ws.json's token answers as a view")
  check(hello.answers[1]?.result !== undefined, "core.status answers the attached view")
  const rotated = await until("ws.json's token rotated after the hello", 5_000, () => (discovery()?.token !== found.token ? discovery() : undefined))
  check(rotated.port === found.port && rotated.token !== found.token, "the view token is single-use: ws.json holds a new one")
  const replay = await call(found.url, [{ method: "core.hello", params: { protocol: PROTOCOL_VERSION, token: found.token, clientName: "live-core" } }])
  check(replay.answers[0]?.error?.data?.code === "UNAUTHENTICATED", "the used token is refused")

  const { HOME: _home, ...withoutHome } = env
  const version = spawnSync(resolve(binary), ["--version"], { env, encoding: "utf8" }).stdout.match(/^candle-harness (\d+\.\d+\.\d+) /)?.[1]
  const asked = spawnSync(resolve(binary), ["version", "--core"], { env: withoutHome, encoding: "utf8", timeout: 30_000 })
  check(version && asked.status === 0 && asked.stdout === `core ${version}\n`, `version --core, with no HOME, names the running core (${asked.stdout.trim()})`)

  const stop = spawnSync(resolve(binary), ["stop"], { env, encoding: "utf8", timeout: 30_000 })
  check(stop.status === 0 && stop.stdout.includes("Stopped the Candle Harness core"), `candle-harness stop asks the core to stop (exit ${stop.status}: ${(stop.stdout + stop.stderr).trim().slice(0, 300)})`)
  const code = await Promise.race([exited, Bun.sleep(20_000).then(() => "running" as const)])
  check(code === 0 && said.includes("candle-harness core stopped (candle-harness stop)"), `the core exits 0 once stopped (${code})`)
  check(["ws.json", "view.token", "core.lock"].every((name) => !existsSync(join(state, name))) && !socketFileAt(join(state, "core.sock")), "nothing of it is left: ws.json, view.token, core.sock and core.lock are gone")

  if (process.platform === "win32") spawnSync("icacls", [state, "/grant", "*S-1-1-0:(OI)(CI)M"], { stdio: "ignore" })
  else chmodSync(state, 0o777)
  const started = Date.now()
  const refusal = spawnSync(resolve(binary), ["core", "--ws-port", "0"], { env, encoding: "utf8", timeout: 15_000 })
  const reason = refusal.stderr.trim().split("\n").at(-1) ?? ""
  check(refusal.status !== 0 && reason.includes(`${state} is writable by others`), `a state folder others can write is refused at start, in ${Date.now() - started} ms: ${reason}`)
} finally {
  if (core.exitCode === null) core.kill()
  rmSync(home, { recursive: true, force: true })
}
