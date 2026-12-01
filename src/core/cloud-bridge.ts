// Outbound Local Companion Bridge and single-leader bot lease enforcement.
//
// - BotLeaseBook enforces single-leader execution ownership (`executionOwner: "cloud" | "local"`)
//   for strategy bots and triggers so a cloud runner and a bridged local core never double-fill
//   the same signal. Attempting to start, resume, or fire a bot leased elsewhere refuses with
//   BOT_LEASED_ELSEWHERE.
// - CloudBridgeClient maintains an outbound-only TLS WSS connection from a local core to the
//   Candle WSS gateway (`wss://ws.candle.tv/v2/bridge`), mirroring local status, pending approval
//   cards, agent turns, operations, and bot status, while immediately relaying cloud `kill` and
//   remote WebAuthn approvals to the local core.
import { randomBytes } from "node:crypto"
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { createConnection, type Socket } from "node:net"
import type { Paths } from "../paths"
import { ensureStateDir, paths as resolvePaths } from "../paths"
import { Redactor } from "../shared/redact"
import { encodeLine, LineDecoder, PROTOCOL_VERSION, refused } from "../shared/rpc"
import { readViewToken } from "./tokens"

export const DEFAULT_BRIDGE_URL = "wss://ws.candle.tv/v2/bridge"
export const BRIDGE_MIRROR_TOPICS = ["status", "cards", "operations", "agent", "bots"] as const
const BRIDGE_ALLOWED_INBOUND = new Set(["kill", "resume", "cards.approve", "cards.reject", "cards.requote", "bots.lease", "leases.sync", "core.status", "cards.list", "bots.list"])

export type ExecutionOwner = "cloud" | "local"

export function isExecutionOwner(value: unknown): value is ExecutionOwner {
  return value === "cloud" || value === "local"
}

export type LeaseCheckResult =
  | { ok: true; owner: ExecutionOwner }
  | { ok: false; code: "BOT_LEASED_ELSEWHERE"; owner: ExecutionOwner; self: ExecutionOwner; message: string }

/**
 * Single-leader lease registry for bots and triggers.
 * Persisted to `state/bot-leases.json` (mode 0600) so leases survive core restarts.
 */
export class BotLeaseBook {
  private readonly leases = new Map<string, ExecutionOwner>()

  constructor(
    private readonly opts: {
      statePath?: string
      selfOwner: ExecutionOwner
      initial?: Record<string, ExecutionOwner>
      onChange?: () => void
    },
  ) {
    if (opts.statePath && existsSync(opts.statePath)) {
      try {
        const parsed = JSON.parse(readFileSync(opts.statePath, "utf8")) as { leases?: unknown }
        if (parsed && typeof parsed.leases === "object" && parsed.leases !== null && !Array.isArray(parsed.leases)) {
          for (const [name, owner] of Object.entries(parsed.leases as Record<string, unknown>)) {
            if (isExecutionOwner(owner)) this.leases.set(name, owner)
          }
        }
      } catch {}
    }
    if (opts.initial) {
      for (const [name, owner] of Object.entries(opts.initial)) {
        if (isExecutionOwner(owner)) this.leases.set(name, owner)
      }
      this.persist()
    }
  }

  self(): ExecutionOwner {
    return this.opts.selfOwner
  }

  /** Effective owner of `name`: explicit lease if set, otherwise this core's own owner. */
  ownerOf(name: string): ExecutionOwner {
    return this.leases.get(name) ?? this.opts.selfOwner
  }

  /** Explicit lease recorded for `name`, or undefined if unleased. */
  explicitLease(name: string): ExecutionOwner | undefined {
    return this.leases.get(name)
  }

  /** Checks whether this core holds the single-leader execution lease for `name`. */
  checkLeader(name: string): LeaseCheckResult {
    const leased = this.leases.get(name)
    if (leased !== undefined && leased !== this.opts.selfOwner) {
      return {
        ok: false,
        code: "BOT_LEASED_ELSEWHERE",
        owner: leased,
        self: this.opts.selfOwner,
        message: `"${name}" is leased to ${leased}; this ${this.opts.selfOwner} core refuses to run it.`,
      }
    }
    return { ok: true, owner: leased ?? this.opts.selfOwner }
  }

  /** Throws BOT_LEASED_ELSEWHERE if another owner holds the lease for `name`. */
  assertLeader(name: string): void {
    const verdict = this.checkLeader(name)
    if (!verdict.ok) throw refused(verdict.code, verdict.message, { executionOwner: verdict.owner, selfOwner: verdict.self })
  }

  setLease(name: string, owner: ExecutionOwner): { name: string; executionOwner: ExecutionOwner } {
    const prev = this.leases.get(name)
    this.leases.set(name, owner)
    if (prev !== owner) {
      this.persist()
      this.opts.onChange?.()
    }
    return { name, executionOwner: owner }
  }

  syncLeases(leases: Record<string, ExecutionOwner>): Record<string, ExecutionOwner> {
    let changed = false
    for (const [name, owner] of Object.entries(leases)) {
      if (!isExecutionOwner(owner)) continue
      if (this.leases.get(name) !== owner) {
        this.leases.set(name, owner)
        changed = true
      }
    }
    if (changed) {
      this.persist()
      this.opts.onChange?.()
    }
    return this.all()
  }

  all(): Record<string, ExecutionOwner> {
    return Object.fromEntries(this.leases.entries())
  }

  private persist(): void {
    if (!this.opts.statePath) return
    const temp = `${this.opts.statePath}.tmp-${randomBytes(6).toString("base64url")}`
    writeFileSync(temp, `${JSON.stringify({ version: 1, selfOwner: this.opts.selfOwner, leases: this.all() }, null, 2)}\n`, { mode: 0o600 })
    chmodSync(temp, 0o600)
    renameSync(temp, this.opts.statePath)
  }
}

/** Validates bridge gateway URL: requires TLS `wss://` for any non-loopback host. */
export function validateBridgeUrl(raw: string): string {
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new Error(`Invalid bridge URL: "${raw}"`)
  }
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "::1" || parsed.hostname === "[::1]"
  if (parsed.protocol === "wss:") return parsed.toString()
  if (parsed.protocol === "ws:" && loopback) return parsed.toString()
  throw new Error("Bridge gateway URL must use wss:// (ws:// is only permitted on localhost for testing).")
}

export interface BridgeMirrorEvent {
  topic: string
  seq: number
  snapshot?: boolean
  data: unknown
}

export interface LocalCoreBridgeAdapter {
  identity(): { coreId: string; account: string }
  call(method: string, params: Record<string, unknown>): Promise<unknown>
  subscribe(topics: readonly string[], onEvent: (ev: BridgeMirrorEvent) => void): Promise<() => void>
  close?(): Promise<void>
}

export interface CloudBridgeOptions {
  gatewayUrl: string
  deviceToken: string
  localCore: LocalCoreBridgeAdapter
  redactor?: Redactor
  /** Base reconnect delay in ms (default 500ms, exponential backoff up to maxReconnectMs). */
  reconnectBaseMs?: number
  maxReconnectMs?: number
  onConnected?: () => void
  onDisconnected?: (reason: string) => void
  onKillRelayed?: (by: string, report: unknown) => void
  onError?: (error: Error) => void
}

/**
 * Outbound TLS WSS Local Companion Bridge client.
 * Mirrors local core state (status, pending cards, agent turns, operations, bots) to the cloud gateway
 * and relays cloud Kill Switch, WebAuthn card approvals, and single-leader bot leases to the local core.
 */
export class CloudBridgeClient {
  private readonly url: string
  private readonly redactor: Redactor
  private ws: WebSocket | undefined
  private unsubLocal: (() => void) | undefined
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined
  private stopped = false
  private connected = false
  private attempt = 0
  private nextId = 1

  constructor(private readonly opts: CloudBridgeOptions) {
    this.url = validateBridgeUrl(opts.gatewayUrl)
    if (!opts.deviceToken || opts.deviceToken.trim().length < 8) {
      throw new Error("Bridge requires a valid cndl_dvc_ device token.")
    }
    this.redactor = opts.redactor ?? new Redactor()
    this.redactor.add(opts.deviceToken)
  }

  isConnected(): boolean {
    return this.connected
  }

  async start(): Promise<void> {
    this.stopped = false
    await this.connectOnce()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.connected = false
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
    this.unsubLocal?.()
    this.unsubLocal = undefined
    if (this.ws) {
      try {
        this.ws.close()
      } catch {}
      this.ws = undefined
    }
    await this.opts.localCore.close?.().catch(() => {})
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped) return
    const ws = new WebSocket(this.url)
    this.ws = ws

    await new Promise<void>((resolve, reject) => {
      let settled = false
      const done = (err?: Error) => {
        if (settled) return
        settled = true
        if (err) reject(err)
        else resolve()
      }

      ws.addEventListener(
        "open",
        () => {
          this.attempt = 0
          const id = this.nextId++
          const { coreId, account } = this.opts.localCore.identity()
          // Device token is sent only in the first bridge.hello frame over TLS, never in the URL query string.
          ws.send(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "bridge.hello",
              params: {
                protocol: PROTOCOL_VERSION,
                deviceToken: this.opts.deviceToken,
                coreId,
                account,
                executionOwner: "local",
                clientName: "local-companion-bridge",
              },
            }),
          )
        },
        { once: true },
      )

      ws.addEventListener("message", (event) => {
        const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)
        for (const line of text.split("\n")) {
          if (!line.trim()) continue
          let parsed: Record<string, unknown>
          try {
            parsed = JSON.parse(line) as Record<string, unknown>
          } catch {
            continue
          }
          // Handle bridge.hello response.
          if (!this.connected && parsed.id !== undefined && ("result" in parsed || "error" in parsed)) {
            if ("error" in parsed && parsed.error) {
              const msg = String((parsed.error as { message?: unknown }).message ?? "Bridge authentication failed")
              done(new Error(this.redactor.text(msg)))
              try {
                ws.close()
              } catch {}
              return
            }
            this.connected = true
            this.opts.onConnected?.()
            void this.startLocalMirror(ws)
              .then(() => done())
              .catch((err: unknown) => done(err instanceof Error ? err : new Error(String(err))))
            continue
          }
          // Handle inbound JSON-RPC requests from the cloud gateway (kill, cards.approve, leases.sync, etc.).
          if (typeof parsed.method === "string") {
            void this.handleInbound(ws, parsed)
          }
        }
      })

      ws.addEventListener("close", (ev) => {
        const wasConnected = this.connected
        this.connected = false
        this.unsubLocal?.()
        this.unsubLocal = undefined
        if (!settled) done(new Error(`Bridge closed before hello completed (${ev.code})`))
        if (wasConnected) this.opts.onDisconnected?.(ev.reason || `closed:${ev.code}`)
        if (!this.stopped) this.scheduleReconnect()
      })

      ws.addEventListener("error", () => {
        const err = new Error("Bridge WebSocket error")
        this.opts.onError?.(err)
        if (!settled) done(err)
      })
    })
  }

  private async startLocalMirror(ws: WebSocket): Promise<void> {
    this.unsubLocal?.()
    this.unsubLocal = await this.opts.localCore.subscribe(BRIDGE_MIRROR_TOPICS, (ev) => {
      if (this.stopped || ws.readyState !== WebSocket.OPEN) return
      const safe = this.redactor.value({
        jsonrpc: "2.0",
        method: "bridge.mirror",
        params: {
          topic: ev.topic,
          seq: ev.seq,
          ...(ev.snapshot ? { snapshot: true } : {}),
          data: ev.data,
        },
      })
      try {
        ws.send(JSON.stringify(safe))
      } catch {}
    })
  }

  private async handleInbound(ws: WebSocket, msg: Record<string, unknown>): Promise<void> {
    const id = msg.id
    const method = String(msg.method)
    const params = msg.params !== null && typeof msg.params === "object" && !Array.isArray(msg.params) ? (msg.params as Record<string, unknown>) : {}

    const reply = (body: Record<string, unknown>) => {
      if (id === undefined || ws.readyState !== WebSocket.OPEN) return
      try {
        ws.send(JSON.stringify(this.redactor.value({ jsonrpc: "2.0", id, ...body })))
      } catch {}
    }

    if (!BRIDGE_ALLOWED_INBOUND.has(method)) {
      reply({ error: { code: -32001, message: `Bridge does not permit inbound method ${method}.`, data: { code: "BRIDGE_METHOD_FORBIDDEN" } } })
      return
    }

    try {
      if (method === "leases.sync") {
        const raw = params.leases
        if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
          reply({ error: { code: -32602, message: "leases must be an object mapping bot name to cloud or local.", data: { code: "INVALID_PARAMS" } } })
          return
        }
        const results: Record<string, ExecutionOwner> = {}
        for (const [name, owner] of Object.entries(raw as Record<string, unknown>)) {
          if (!isExecutionOwner(owner)) continue
          await this.opts.localCore.call("bots.lease", { name, executionOwner: owner })
          results[name] = owner
        }
        reply({ result: { ok: true, leases: results } })
        return
      }

      const result = await this.opts.localCore.call(method, params)
      if (method === "kill") {
        const by = typeof params.by === "string" ? params.by : "cloud-bridge"
        this.opts.onKillRelayed?.(by, result)
      }
      reply({ result })
    } catch (error) {
      const err = error as { rpcCode?: number; code?: string; message?: string; details?: Record<string, unknown> }
      const code = typeof err?.code === "string" ? err.code : "BRIDGE_RELAY_FAILED"
      const message = this.redactor.text(err?.message ?? String(error))
      reply({ error: { code: typeof err?.rpcCode === "number" ? err.rpcCode : -32000, message, data: { code, ...(err?.details ?? {}) } } })
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return
    const base = this.opts.reconnectBaseMs ?? 500
    const max = this.opts.maxReconnectMs ?? 15_000
    const exp = Math.min(max, base * 2 ** Math.min(this.attempt, 6))
    const jitter = Math.floor(Math.random() * Math.min(250, exp * 0.25))
    this.attempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined
      void this.connectOnce().catch((err: unknown) => {
        this.opts.onError?.(err instanceof Error ? err : new Error(String(err)))
        if (!this.stopped) this.scheduleReconnect()
      })
    }, exp + jitter)
    this.reconnectTimer.unref?.()
  }
}

/**
 * Connects a LocalCoreBridgeAdapter to a running local core over its Unix domain socket (`state/core.sock`),
 * authenticating with `state/view.token` as `local-companion-bridge`.
 */
export async function connectLocalSocketAdapter(opts: { socketPath: string; viewTokenPath: string }): Promise<LocalCoreBridgeAdapter> {
  const token = await readViewToken(opts.viewTokenPath)
  if (!token) throw new Error(`No view token found at ${opts.viewTokenPath}. Start the local core first.`)

  const socket: Socket = await new Promise((resolve, reject) => {
    const s = createConnection(opts.socketPath)
    s.once("connect", () => resolve(s))
    s.once("error", reject)
  })

  let nextId = 1
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
  const eventListeners = new Set<(ev: BridgeMirrorEvent) => void>()
  const decoder = new LineDecoder()

  socket.on("data", (chunk: Buffer) => {
    const { lines } = decoder.push(chunk)
    for (const line of lines) {
      let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string; data?: { code?: string } }; method?: string; params?: BridgeMirrorEvent }
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      if (msg.method === "event" && msg.params) {
        for (const fn of eventListeners) fn(msg.params)
      } else if (typeof msg.id === "number") {
        const p = pending.get(msg.id)
        if (!p) continue
        pending.delete(msg.id)
        if (msg.error) {
          const e = new Error(msg.error.message ?? "RPC error") as Error & { code?: string; rpcCode?: number }
          e.code = msg.error.data?.code ?? "RPC_ERROR"
          e.rpcCode = msg.error.code
          p.reject(e)
        } else {
          p.resolve(msg.result)
        }
      }
    }
  })

  socket.on("close", () => {
    for (const [id, p] of pending) {
      pending.delete(id)
      p.reject(new Error("Local core socket closed"))
    }
  })

  const rpc = (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const id = nextId++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      socket.write(encodeLine({ jsonrpc: "2.0", id, method, params }))
    })
  }

  const hello = (await rpc("core.hello", { protocol: PROTOCOL_VERSION, token, clientName: "local-companion-bridge" })) as { coreId: string; account: string }

  return {
    identity: () => ({ coreId: hello.coreId, account: hello.account }),
    call: (method, params) => rpc(method, params),
    subscribe: async (topics, onEvent) => {
      eventListeners.add(onEvent)
      await rpc("subscribe", { topics: [...topics] })
      return () => {
        eventListeners.delete(onEvent)
        void rpc("unsubscribe", { topics: [...topics] }).catch(() => {})
      }
    },
    close: async () => {
      socket.destroy()
    },
  }
}

export interface BridgeConfigState {
  enabled: boolean
  url: string
  deviceToken?: string
  updatedAt: string
}

export function readBridgeConfig(p: Paths): BridgeConfigState | undefined {
  if (!existsSync(p.bridgeState)) return undefined
  try {
    const raw = JSON.parse(readFileSync(p.bridgeState, "utf8")) as Partial<BridgeConfigState>
    if (typeof raw.enabled !== "boolean" || typeof raw.url !== "string") return undefined
    return {
      enabled: raw.enabled,
      url: raw.url,
      ...(typeof raw.deviceToken === "string" && raw.deviceToken.length > 0 ? { deviceToken: raw.deviceToken } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    }
  } catch {
    return undefined
  }
}

export function writeBridgeConfig(p: Paths, state: BridgeConfigState): void {
  const temp = `${p.bridgeState}.tmp-${randomBytes(6).toString("base64url")}`
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
  chmodSync(temp, 0o600)
  renameSync(temp, p.bridgeState)
}

const BRIDGE_USAGE = `Usage: candle-harness bridge <enable|disable|status|run>

  bridge enable [--url <wss://...>] [--token <cndl_dvc_...>]   pair this local core with Candle Cloud
  bridge disable                                                disable the outbound bridge
  bridge status                                                 show bridge pairing status
  bridge run [--url <wss://...>]                                run the outbound bridge against the running local core
`

/** CLI handler for `candle-harness bridge`. */
export async function bridgeCommand(
  args: string[],
  io: { out(text: string): void; err(text: string): void; readStdin?: () => Promise<string | undefined> },
  deps: { env: Record<string, string | undefined> },
): Promise<number> {
  const [sub, ...rest] = args
  if (!sub || sub === "help" || sub === "--help" || sub === "-h") {
    io.out(BRIDGE_USAGE)
    return 0
  }
  const p = resolvePaths(deps.env)
  await ensureStateDir(p)

  if (sub === "status") {
    const cfg = readBridgeConfig(p)
    if (!cfg) {
      io.out("Bridge: disabled (not configured)\n")
      return 0
    }
    const tokenLabel = cfg.deviceToken ? `${cfg.deviceToken.slice(0, 14)}...` : "(none)"
    io.out(`Bridge: ${cfg.enabled ? "enabled" : "disabled"}\nGateway: ${cfg.url}\nDevice token: ${tokenLabel}\n`)
    return 0
  }

  if (sub === "disable") {
    const existing = readBridgeConfig(p)
    writeBridgeConfig(p, {
      enabled: false,
      url: existing?.url ?? DEFAULT_BRIDGE_URL,
      updatedAt: new Date().toISOString(),
    })
    io.out("Local Companion bridge disabled.\n")
    return 0
  }

  if (sub === "enable") {
    let url = DEFAULT_BRIDGE_URL
    let token = deps.env.CANDLE_BRIDGE_DEVICE_TOKEN?.trim()
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!
      if (a === "--url" && rest[i + 1]) {
        url = rest[++i]!
      } else if (a.startsWith("--url=")) {
        url = a.slice("--url=".length)
      } else if (a === "--token" && rest[i + 1]) {
        token = rest[++i]!
      } else if (a.startsWith("--token=")) {
        token = a.slice("--token=".length)
      } else {
        io.err(BRIDGE_USAGE)
        return 2
      }
    }
    if (!token && io.readStdin) {
      token = (await io.readStdin())?.trim()
    }
    if (!token || !token.startsWith("cndl_dvc_") || token.length < 16) {
      io.err("bridge enable requires a Track 1 cndl_dvc_ device token (via CANDLE_BRIDGE_DEVICE_TOKEN, stdin, or --token).\n")
      return 2
    }
    try {
      url = validateBridgeUrl(url)
    } catch (error) {
      io.err(`${error instanceof Error ? error.message : String(error)}\n`)
      return 2
    }
    writeBridgeConfig(p, { enabled: true, url, deviceToken: token, updatedAt: new Date().toISOString() })
    io.out(`Local Companion bridge enabled for ${url} (token ${token.slice(0, 14)}...).\n`)
    return 0
  }

  if (sub === "run") {
    let urlOverride: string | undefined
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!
      if (a === "--url" && rest[i + 1]) urlOverride = rest[++i]!
      else if (a.startsWith("--url=")) urlOverride = a.slice("--url=".length)
      else {
        io.err(BRIDGE_USAGE)
        return 2
      }
    }
    const cfg = readBridgeConfig(p)
    const url = urlOverride ?? cfg?.url ?? DEFAULT_BRIDGE_URL
    const token = deps.env.CANDLE_BRIDGE_DEVICE_TOKEN?.trim() || cfg?.deviceToken
    if (!cfg?.enabled && !deps.env.CANDLE_BRIDGE_DEVICE_TOKEN) {
      io.err("Bridge is disabled. Run `candle-harness bridge enable` first.\n")
      return 1
    }
    if (!token) {
      io.err("No bridge device token configured. Run `candle-harness bridge enable` first.\n")
      return 1
    }
    const localCore = await connectLocalSocketAdapter({ socketPath: p.socket, viewTokenPath: p.viewToken })
    const client = new CloudBridgeClient({
      gatewayUrl: url,
      deviceToken: token,
      localCore,
      onConnected: () => io.err(`candle-harness bridge connected to ${url}\n`),
      onDisconnected: (reason) => io.err(`candle-harness bridge disconnected (${reason})\n`),
      onKillRelayed: () => io.err("candle-harness bridge relayed cloud kill switch to local core\n"),
    })
    await client.start()
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        void client.stop().finally(resolve)
      }
      process.once("SIGINT", shutdown)
      process.once("SIGTERM", shutdown)
    })
    return 0
  }

  io.err(`candle-harness bridge: unknown action "${sub}"\n\n${BRIDGE_USAGE}`)
  return 2
}
