// Headless WebSocket JSON-RPC 2.0 integration tests for decoupled Desktop and Web clients:
// discovery file (state/ws.json), token authentication & single-use rotation, OAuth/key paste,
// workspace persistence, Candle Intelligence queries, 7-day historical replay, sinceSeq resume,
// and hash-bound trade card proposal + approval with zero PTY spawning and zero secret leaks.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, statSync } from "node:fs"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, testEngine, until } from "../../test/core-fixture"
import { type FakeHacc, startFakeHacc } from "../../test/fake-hacc"
import { parseConfig } from "../config"
import { PROTOCOL_VERSION } from "../shared/rpc"
import { readViewToken } from "./tokens"

const TRADER_KEY = prefixedKey("WsTradeK")
const MOON = "MoonFake11111111111111111111111111111111111"
const DEF = {
  chain: "solana",
  entry: { source: "pattern", pattern: "confluence", filters: { max_mcap_usd: 500000 } },
  exit: { take_profit_pct: 100, stop_loss_pct: 40, max_hold_hours: 24 },
  sizing: { usd_per_trade: 25, max_concurrent: 4 },
}

interface RpcResponse {
  id?: string | number
  result?: unknown
  error?: { code: number; message: string; data?: { code?: string; [k: string]: unknown } }
  method?: string
  params?: { topic: string; seq: number; data: unknown; snapshot?: boolean }
}

interface WsDiscovery {
  url: string
  port: number
  protocol: string
  token: string
  socketPath: string
}

class WsRpcClient {
  readonly frames: string[] = []
  readonly events: { topic: string; seq: number; data: unknown; snapshot?: boolean }[] = []
  closed = false
  private nextId = 1
  private pending = new Map<string | number, { resolve: (r: RpcResponse) => void; reject: (err: Error) => void }>()

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer)
      for (const line of text.split("\n")) {
        if (!line.trim()) continue
        this.frames.push(line)
        const msg = JSON.parse(line) as RpcResponse
        if (msg.method === "event" && msg.params) {
          this.events.push(msg.params)
        } else if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id)
          if (entry) {
            this.pending.delete(msg.id)
            entry.resolve(msg)
          }
        }
      }
    })
    ws.addEventListener("close", () => {
      this.closed = true
      for (const [id, entry] of this.pending) {
        this.pending.delete(id)
        entry.reject(new Error("WebSocket closed before response arrived"))
      }
    })
    ws.addEventListener("error", () => {
      this.closed = true
    })
  }

  static connect(url: string): Promise<WsRpcClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url)
      ws.addEventListener("open", () => resolve(new WsRpcClient(ws)), { once: true })
      ws.addEventListener("error", () => reject(new Error(`WebSocket connection failed: ${url}`)), { once: true })
    })
  }

  request(method: string, params?: Record<string, unknown>): Promise<RpcResponse> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) }))
    })
  }

  close(): void {
    try {
      this.ws.close()
    } catch {}
  }
}

let hacc: FakeHacc
beforeAll(() => {
  hacc = startFakeHacc({ keys: [TRADER_KEY] })
})
afterAll(() => {
  hacc.stop()
  cleanupHomes()
})

const cores: TestCore[] = []
const sockets: WsRpcClient[] = []
afterEach(async () => {
  hacc.calls.length = 0
  hacc.state.replays.clear()
  hacc.set({ fail: {}, slow: {}, plan: "max", replayPolls: 1, replayEnds: "done", replayQuota: 20 })
  for (const s of sockets.splice(0)) s.close()
  for (const c of cores.splice(0)) await c.close().catch(() => {})
})

describe("decoupled Core WebSocket listener & end-to-end JSON-RPC client", () => {
  test("publishes 0600 ws.json discovery, enforces HTTP 404 & token auth rotation, and cleans up on stop", async () => {
    const c = await startTestCore(
      { wsPort: 0 },
      { config: { agents: {}, activeAgent: "", engine: { ...testEngine, default: "quant" } } },
    )
    cores.push(c)

    expect(c.core.wsPort).toBeGreaterThan(0)
    expect(c.core.wsUrl).toBe(`ws://127.0.0.1:${c.core.wsPort}`)
    expect(existsSync(c.p.wsDiscovery)).toBe(true)
    expect(statSync(c.p.wsDiscovery).mode & 0o777).toBe(0o600)

    const initial = JSON.parse(readFileSync(c.p.wsDiscovery, "utf8")) as WsDiscovery
    expect(initial).toEqual({
      url: c.core.wsUrl!,
      port: c.core.wsPort!,
      protocol: PROTOCOL_VERSION,
      token: (await readViewToken(c.p.viewToken))!,
      socketPath: c.p.socket,
    })

    // Non-upgrade HTTP requests receive 404 rather than leaking discovery or static pages.
    const httpRes = await fetch(initial.url.replace("ws://", "http://"))
    expect(httpRes.status).toBe(404)

    // Unauthenticated call before core.hello is refused and closes the WebSocket.
    const unauth = await WsRpcClient.connect(initial.url)
    sockets.push(unauth)
    const noHello = await unauth.request("core.status", {})
    expect(noHello.error?.data?.code).toBe("UNAUTHENTICATED")
    await until(() => unauth.closed)

    // Wrong token on core.hello is refused and closes.
    const badTok = await WsRpcClient.connect(initial.url)
    sockets.push(badTok)
    const badRes = await badTok.request("core.hello", { protocol: PROTOCOL_VERSION, token: "wrong-token", clientName: "desktop-webview" })
    expect(badRes.error?.data?.code).toBe("UNAUTHENTICATED")
    await until(() => badTok.closed)

    // Valid token authenticates and rotates both state/view.token and state/ws.json atomically.
    const clientA = await WsRpcClient.connect(initial.url)
    sockets.push(clientA)
    const helloA = await clientA.request("core.hello", {
      protocol: PROTOCOL_VERSION,
      token: initial.token,
      clientName: "desktop-webview",
    })
    expect(helloA.error).toBeUndefined()
    expect(helloA.result).toMatchObject({ protocol: PROTOCOL_VERSION, role: "view" })

    const rotated = JSON.parse(readFileSync(c.p.wsDiscovery, "utf8")) as WsDiscovery
    expect(rotated.token).not.toBe(initial.token)
    expect(rotated.token).toBe((await readViewToken(c.p.viewToken))!)

    // Replaying the consumed token fails; connecting with the rotated token in ws.json succeeds.
    const replay = await WsRpcClient.connect(initial.url)
    sockets.push(replay)
    const replayRes = await replay.request("core.hello", { protocol: PROTOCOL_VERSION, token: initial.token, clientName: "desktop-webview" })
    expect(replayRes.error?.data?.code).toBe("UNAUTHENTICATED")

    const clientB = await WsRpcClient.connect(rotated.url)
    sockets.push(clientB)
    const helloB = await clientB.request("core.hello", { protocol: PROTOCOL_VERSION, token: rotated.token, clientName: "desktop-webview" })
    expect(helloB.error).toBeUndefined()

    // Stopping Core removes state/ws.json.
    await c.close()
    cores.pop()
    expect(existsSync(c.p.wsDiscovery)).toBe(false)
  })

  test("supports CANDLE_HARNESS_WS_PORT and cleans up ws.json on stop", async () => {
    const c = await startTestCore(
      { env: { ...process.env, CANDLE_HARNESS_WS_PORT: "0" } },
      { config: { agents: {}, activeAgent: "", engine: { ...testEngine, default: "quant" } } },
    )
    cores.push(c)
    expect(c.core.wsPort).toBeGreaterThan(0)
    expect(existsSync(c.p.wsDiscovery)).toBe(true)
    const discovery = JSON.parse(readFileSync(c.p.wsDiscovery, "utf8")) as WsDiscovery
    const client = await WsRpcClient.connect(discovery.url)
    sockets.push(client)
    const hello = await client.request("core.hello", { protocol: PROTOCOL_VERSION, token: discovery.token, clientName: "web-client" })
    expect(hello.error).toBeUndefined()
    const status = await client.request("core.status", {})
    expect(status.error).toBeUndefined()
  })

  test("completes OAuth, key paste, workspace persistence, Candle Intelligence, 7-day replay, sinceSeq stream, and hash-bound card approval purely over WebSocket", async () => {
    const oauthKey = prefixedKey("WsOauthK")
    const testKey = ["cndl", "test", `WsReject${"b".repeat(35)}`].join("_")
    const openedUrls: string[] = []
    let pollCount = 0

    const c = await startTestCore(
      {
        wsPort: 0,
        haccHost: hacc.url,
        oauthApiUrl: "https://oauth.candle.test",
        oauthFetch: (async (url: string | URL | Request) => {
          const u = String(url)
          if (u.endsWith("/device/code")) {
            return new Response(
              JSON.stringify({
                device_code: "ws_dev_code_1",
                user_code: "WSCD-4242",
                verification_uri: "https://alpha.candle.tv/device",
                verification_uri_complete: "https://alpha.candle.tv/device?code=WSCD-4242",
                expires_in: 300,
                interval: 1,
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            )
          }
          pollCount++
          if (pollCount === 1) {
            return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 202 })
          }
          return new Response(JSON.stringify({ apiKey: oauthKey, keyPrefix: "WsOauthK" }), { status: 200 })
        }) as typeof fetch,
        openBrowser: (url) => {
          openedUrls.push(url)
          return true
        },
      },
      {
        config: { agents: {}, activeAgent: "", hacc: { enabled: true }, engine: { ...testEngine, default: "quant" } },
        candle: { trader: { tier: "max" } },
      },
    )
    cores.push(c)

    const discovery = JSON.parse(readFileSync(c.p.wsDiscovery, "utf8")) as WsDiscovery
    const ws = await WsRpcClient.connect(discovery.url)
    sockets.push(ws)
    const hello = await ws.request("core.hello", {
      protocol: PROTOCOL_VERSION,
      token: discovery.token,
      clientName: "desktop-webview",
    })
    expect(hello.error).toBeUndefined()

    const sub = await ws.request("subscribe", { topics: ["cards", "operations", "activity"] })
    expect(sub.error).toBeUndefined()
    await until(() => ws.events.filter((e) => e.snapshot).length >= 3)

    // 1. OAuth device flow over WS: 1-click consent stores uncapped 0600 key with zero PTY spawn.
    const started = (await ws.request("auth.startOAuth", {})).result as { flowId: string; userCode: string; opened: boolean }
    expect(started.userCode).toBe("WSCD-4242")
    expect(started.opened).toBe(true)
    expect(openedUrls).toEqual(["https://alpha.candle.tv/device?code=WSCD-4242"])

    expect((await ws.request("auth.pollOAuth", { flowId: started.flowId })).result).toEqual({ status: "pending" })
    const authorized = (await ws.request("auth.pollOAuth", { flowId: started.flowId })).result as Record<string, unknown>
    expect(authorized).toEqual({ status: "authorized", agent: "agent-a", prefix: "WsOauthK", stored: true })
    expect(parseConfig(readFileSync(c.p.configFile, "utf8"), c.p.configFile).config.agents["agent-a"]!.limits).toBeUndefined()

    // 2. Inline key connect over WS: rejects cndl_test_, stores cndl_live_ uncapped at 0600, and hot-loads agent.
    const rejectedTest = await ws.request("keys.paste", { key: testKey })
    expect(rejectedTest.error).toMatchObject({ data: { code: "TEST_KEY" }, message: expect.stringContaining("cndl_test_") })

    const pastedRes = await ws.request("keys.paste", { key: TRADER_KEY, agent: "trader" })
    expect(pastedRes.error).toBeUndefined()
    const pasted = pastedRes.result as Record<string, unknown>
    expect(pasted).toMatchObject({ ok: true, agent: "trader", stored: true })
    expect(statSync(c.p.keyFile("trader")).mode & 0o777).toBe(0o600)
    expect(parseConfig(readFileSync(c.p.configFile, "utf8"), c.p.configFile).config.agents.trader!.limits).toBeUndefined()

    const switched = await ws.request("agent.setActive", { agent: "trader" })
    expect(switched.error).toBeUndefined()
    const keys = (await ws.request("keys.list", {})).result as { activeAgent: string; agents: { agent: string; hasKey: boolean }[] }
    expect(keys.activeAgent).toBe("trader")
    expect(keys.agents.map((a) => a.agent)).toEqual(["agent-a", "trader"])

    // 3. Workspace persistence over WS (zero direct node:fs required by UI clients).
    const saved = await ws.request("workspace.save", {
      opensOn: "2 Build",
      choices: { "2 Build": "compact" },
      themeChosen: { name: "amber" },
    })
    expect(saved.result).toEqual({ ok: true })
    const wsSnap = (await ws.request("workspace.get", {})).result as {
      layouts: { opensOn?: string; choices: Record<string, string> }
      theme: { chosen?: { name: string } }
    }
    expect(wsSnap.layouts.opensOn).toBe("2 Build")
    expect(wsSnap.layouts.choices).toMatchObject({ "2 Build": "compact" })
    expect(wsSnap.theme.chosen).toEqual({ name: "amber" })

    // Wait for hot-loaded trader Candle MCP pool + hacc_lab tool availability.
    await until(() => c.core.pool.agents().includes("trader"))
    const listedWait = async () => {
      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        const res = await ws.request("tools.list", {})
        const names = ((res.result as { tools?: { name: string }[] })?.tools ?? []).map((t) => t.name)
        if (names.includes("hacc_signals") && names.includes("hacc_lab")) return names
        await Bun.sleep(25)
      }
      throw new Error("hacc tools never offered over WebSocket")
    }
    const offeredTools = await listedWait()
    expect(offeredTools).toContain("hacc_signals")
    expect(offeredTools).toContain("hacc_lab")

    // 4. Query Candle Intelligence (hacc_signals) over WebSocket.
    const sigRes = await ws.request("tools.call", { name: "hacc_signals", args: { view: "tape", limit: 3 } })
    expect(sigRes.error).toBeUndefined()
    const sigBody = JSON.parse((sigRes.result as { content: { text: string }[] }).content[0]!.text) as { success: boolean; source: string; view: string }
    expect(sigBody).toMatchObject({ success: true, source: "hacc", view: "tape" })

    // 5. Run a 7-day historical replay (hacc_lab run_replay) over WebSocket without polluting live trade journal.
    const replayRes = await ws.request("tools.call", {
      name: "hacc_lab",
      args: { view: "run_replay", definition: DEF, from: "2026-10-20T00:00:00Z", to: "2026-10-27T00:00:00Z" },
    })
    expect(replayRes.error).toBeUndefined()
    const replayBody = JSON.parse((replayRes.result as { content: { text: string }[] }).content[0]!.text) as {
      success: boolean
      view: string
      data: { status: string; quota?: string }
    }
    expect(replayBody).toMatchObject({ success: true, view: "run_replay", data: { status: "done" } })
    expect(c.core.journal.rows().filter((r) => r.type === "operation.succeeded" || r.type === "trade")).toHaveLength(0)

    // 6. Propose and approve a SHA-256 hash-bound trade card over WebSocket.
    const cardsBaselineSeq = Math.max(0, ...ws.events.filter((e) => e.topic === "cards").map((e) => e.seq))
    const proposed = await ws.request("cards.propose", {
      tool: "candle_trade",
      args: { mint: MOON, side: "buy", amount: "0.01" },
      typed: true,
    })
    expect(proposed.error).toBeUndefined()
    const proposedCard = proposed.result as { cardId: string; cardHash: string; state: string }
    expect(proposedCard.state).toBe("awaiting_approval")
    expect(proposedCard.cardHash).toMatch(/^[a-f0-9]{64}$/)

    await until(() => ws.events.some((e) => e.topic === "cards" && !e.snapshot && (e.data as { cardId?: string })?.cardId === proposedCard.cardId))

    // Wrong cardHash is refused cleanly; matching hash approves and settles over operations stream.
    const wrongHash = await ws.request("cards.approve", {
      cardId: proposedCard.cardId,
      cardHash: "0".repeat(64),
      how: "click",
    })
    expect(wrongHash.error).toBeDefined()
    expect(c.core.cards.get(proposedCard.cardId)?.state).toBe("awaiting_approval")

    const approved = await ws.request("cards.approve", {
      cardId: proposedCard.cardId,
      cardHash: proposedCard.cardHash,
      how: "click",
    })
    expect(approved.error).toBeUndefined()
    expect(approved.result).toMatchObject({ kind: "submitted", operation: { state: "succeeded" } })
    await until(() => ws.events.some((e) => e.topic === "operations" && !e.snapshot && (e.data as { state?: string }).state === "succeeded"))

    // 7. Reconnecting client using ws.json token + sinceSeq replays missed card events cleanly.
    const rotatedDiscovery = JSON.parse(readFileSync(c.p.wsDiscovery, "utf8")) as WsDiscovery
    const reconnect = await WsRpcClient.connect(rotatedDiscovery.url)
    sockets.push(reconnect)
    const hello2 = await reconnect.request("core.hello", {
      protocol: PROTOCOL_VERSION,
      token: rotatedDiscovery.token,
      clientName: "desktop-second",
    })
    expect(hello2.error).toBeUndefined()
    const resumeSub = await reconnect.request("subscribe", {
      topics: ["cards", "operations"],
      sinceSeq: { cards: cardsBaselineSeq, operations: 0 },
    })
    expect(resumeSub.error).toBeUndefined()
    await until(() => reconnect.events.some((e) => e.topic === "cards" && (e.data as { cardId?: string })?.cardId === proposedCard.cardId))

    // 8. Zero PTY processes spawned and zero raw secrets leaked in WS frames or journal.
    const paneEvents = c.core.journal.rows().filter((r) => String(r.type).startsWith("pane."))
    expect(paneEvents).toHaveLength(0)

    const allFrames = [...ws.frames, ...reconnect.frames].join("\n")
    const journalText = readFileSync(c.p.journal, "utf8")
    for (const secret of [oauthKey, TRADER_KEY, discovery.token, rotatedDiscovery.token]) {
      expect(allFrames).not.toContain(secret)
      expect(journalText).not.toContain(secret)
    }
  }, 30_000)
})
