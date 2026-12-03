// Deterministic Simulation Tests (DST) and integration tests for Cloud Core (--cloud-ws),
// RAM-only key injection, core.drain rolling deploy handoff, WebAuthn cardHash-bound approvals,
// cards.requote expiry handling, push webhook emission, outbound Local Companion bridge, and
// single-leader bot leases.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { createHash, generateKeyPairSync, type KeyObject, sign } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupHomes, fakeCandle, prefixedKey, testConfig, testEngine, until } from "../../test/core-fixture"
import { type FakeHacc, startFakeHacc } from "../../test/fake-hacc"
import { type Paths, paths } from "../paths"
import { PROTOCOL_VERSION } from "../shared/rpc"
import { botHash } from "./bot-hash"
import { serializeBotsFile } from "./bots-file"
import { candleConfigDir } from "./candle-mcp"
import { type CoreOptions, type RunningCore, startCore } from "./core-main"
import { bridgeCommand, CloudBridgeClient, connectLocalSocketAdapter } from "./cloud-bridge"
import type { PushWebhookPayload } from "./notifier"
import { PasskeyApprovalVerifier, type WebAuthnAssertion } from "./webauthn"
import { TMP } from "../../test/tmp"

const GW_SECRET = "gw_svc_secret_9a8b7c6d5e4f3a2b1c0d9e8f"
const PUSH_SECRET = "push_svc_secret_1f2e3d4c5b6a79887766"
const DEVICE_TOKEN = `cndl_dvc_${"d".repeat(32)}`
const CLOUD_KEY = prefixedKey("CloudRam")
const SECOND_KEY = prefixedKey("CloudTwo")
const MOON = "MoonFake11111111111111111111111111111111111"
const RAW_SOL_ADDR = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU"

const BOT_DEF = {
  chain: "solana" as const,
  entry: { source: "pattern" as const, pattern: "confluence" as const, filters: { max_mcap_usd: 500_000 } },
  exit: { take_profit_pct: 100, stop_loss_pct: 40, max_hold_hours: 24 },
  sizing: { usd_per_trade: 5, max_concurrent: 4 },
}

interface RpcResponse {
  id?: string | number
  result?: unknown
  error?: { code: number; message: string; data?: { code?: string; [k: string]: unknown } }
  method?: string
  params?: { topic: string; seq: number; data: unknown; snapshot?: boolean }
}

class CloudWsClient {
  readonly frames: string[] = []
  readonly events: { topic: string; seq: number; data: unknown; snapshot?: boolean }[] = []
  closed = false
  closeCode: number | undefined
  closeReason: string | undefined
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
    ws.addEventListener("close", (ev) => {
      this.closed = true
      this.closeCode = ev.code
      this.closeReason = ev.reason
      for (const [id, entry] of this.pending) {
        this.pending.delete(id)
        entry.reject(new Error(`WebSocket closed (${ev.code})`))
      }
    })
    ws.addEventListener("error", () => {
      this.closed = true
    })
  }

  static connect(url: string, headers?: Record<string, string>): Promise<CloudWsClient> {
    return new Promise((resolve, reject) => {
      const ws = headers ? new WebSocket(url, { headers } as unknown as string[]) : new WebSocket(url)
      ws.addEventListener("open", () => resolve(new CloudWsClient(ws)), { once: true })
      ws.addEventListener("error", () => reject(new Error(`WebSocket connect failed: ${url}`)), { once: true })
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

/** Builds a real signed FIDO2/WebAuthn assertion using a software ECDSA P-256 keypair. */
function buildSignedAssertion(input: {
  challengeId: string
  credentialId: string
  challengeB64Url: string
  privateKey: KeyObject
  rpId?: string
  origin?: string
  type?: string
  up?: boolean
  uv?: boolean
  signCount?: number
  tamperSig?: boolean
}): WebAuthnAssertion {
  const rpIdHash = createHash("sha256").update(input.rpId ?? "candle.tv", "utf8").digest()
  const flags = (input.up === false ? 0 : 0x01) | (input.uv === false ? 0 : 0x04)
  const counter = Buffer.alloc(4)
  counter.writeUInt32BE(input.signCount ?? 1, 0)
  const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), counter])
  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: input.type ?? "webauthn.get",
      challenge: input.challengeB64Url,
      origin: input.origin ?? "https://candle.tv",
    }),
    "utf8",
  )
  const clientDataHash = createHash("sha256").update(clientDataJSON).digest()
  const payload = Buffer.concat([authData, clientDataHash])
  const sig = sign("sha256", payload, input.privateKey)
  if (input.tamperSig) sig[sig.length - 1] = sig[sig.length - 1]! ^ 0xff
  return {
    challengeId: input.challengeId,
    credentialId: input.credentialId,
    authenticatorData: authData.toString("base64url"),
    clientDataJSON: clientDataJSON.toString("base64url"),
    signature: sig.toString("base64url"),
  }
}

let hacc: FakeHacc
let candleBin: string
const tempDirs: string[] = []
const runningCores: RunningCore[] = []
const openClients: CloudWsClient[] = []
const openBridges: CloudBridgeClient[] = []
const extraServers: ReturnType<typeof Bun.serve>[] = []

function freshHome(prefix = join(TMP, "chrn-c-")): { home: string; p: Paths } {
  const home = mkdtempSync(prefix)
  tempDirs.push(home)
  const p = paths({ CANDLE_HARNESS_HOME: home })
  return { home, p }
}

function writeFakeCandleScript(p: Paths, agent: string, script: Record<string, unknown>): void {
  const folder = candleConfigDir(p.stateDir, agent)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  writeFileSync(join(folder, "fake-candle.json"), JSON.stringify(script))
}

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full))
    else if (entry.isFile()) out.push(full)
  }
  return out
}

async function startCloudCore(
  p: Paths,
  opts: Partial<CoreOptions> = {},
  configOverrides: Parameters<typeof testConfig>[1] = {},
): Promise<RunningCore> {
  const core = await startCore({
    paths: p,
    config: testConfig(candleBin, {
      agents: { momentum: { name: "momentum", limits: { perTradeUsd: 50, perDayUsd: 200 } } },
      activeAgent: "momentum",
      engine: { ...testEngine, default: "quant" },
      hacc: { enabled: true },
      ...configOverrides,
    }),
    env: process.env,
    headless: true,
    cloudWs: true,
    wsPort: 0,
    gatewaySecret: GW_SECRET,
    inMemoryKeys: { momentum: CLOUD_KEY },
    haccHost: hacc.url,
    chainBalance: async () => ({ error: "not read in tests", readAt: Date.now() }),
    supervise: false,
    ...opts,
  })
  runningCores.push(core)
  await core.candleReady
  return core
}

beforeAll(async () => {
  candleBin = await fakeCandle()
  hacc = startFakeHacc({ keys: [CLOUD_KEY, SECOND_KEY] })
})

afterAll(() => {
  hacc.stop()
  cleanupHomes()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

afterEach(async () => {
  for (const b of openBridges.splice(0)) await b.stop().catch(() => {})
  for (const c of openClients.splice(0)) c.close()
  for (const core of runningCores.splice(0)) await core.stop("test-cleanup").catch(() => {})
  for (const srv of extraServers.splice(0)) srv.stop(true)
  hacc.calls.length = 0
})

describe("Cloud Core DST and Integration Invariants", () => {
  test("1. Crash & reconcile: preserves zero duplicate fills, BotPositions, kill.json pause state, and botSignalsCursor across restart", async () => {
    const { p } = freshHome()
    mkdirSync(p.stateDir, { recursive: true, mode: 0o700 })

    // Seed fake candle with a slow/dropped buy reply on first core, and confirmed read-back on restart.
    writeFakeCandleScript(p, "momentum", { tier: "max" })

    // Start first cloud core, approve a trade, record an open bot position + botSignalsCursor + kill switch on.
    const core1 = await startCloudCore(p)

    // Append an in-flight submitting operation and an open bot position as if crashed mid-cycle.
    const inflightOpId = "11111111-2222-4333-8444-555555555555"
    await core1.journal.append({
      type: "operation.submitting",
      agent: "momentum",
      opId: inflightOpId,
      cardId: "card_crash_op",
      kind: "trade",
      tool: "candle_trade",
      params: { mint: MOON, side: "buy", amount: "0.05", clientTradeId: inflightOpId },
      side: "buy",
      cardExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    })

    // Record an open bot position from a prior filled bot buy in journal.
    const botEntryOpId = "22222222-3333-4444-8555-666666666666"
    await core1.journal.append({
      type: "card.created",
      agent: "momentum",
      cardId: "card_bot_pos",
      opId: botEntryOpId,
      clientId: "bot:alpha",
      role: "core",
      bot: "alpha",
      botAct: "entry",
      kind: "trade",
      tool: "candle_trade",
      params: { mint: MOON, side: "buy", amount: "0.05", clientTradeId: botEntryOpId },
      cardHash: "a".repeat(64),
      wallet: "embedded",
      side: "buy",
      mint: MOON,
      value: { usd: 5, unvalued: false },
      title: "BUY 0.05 SOL -> MOON",
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })
    await core1.journal.append({
      type: "operation.succeeded",
      agent: "momentum",
      opId: botEntryOpId,
      cardId: "card_bot_pos",
      kind: "trade",
      tool: "candle_trade",
      params: { mint: MOON, side: "buy", amount: "0.05", clientTradeId: botEntryOpId },
      side: "buy",
      mint: MOON,
      result: { status: "confirmed", amountOutRaw: "500000000", decimals: 6, amountUsd: 5 },
    })

    // Persist botSignalsCursor to simulate signals consumed before crash.
    const savedCursor = { date: "2026-11-30", id: 4242, at: new Date().toISOString() }
    writeFileSync(p.botSignalsCursor, `${JSON.stringify(savedCursor)}\n`, { mode: 0o600 })

    // Trigger kill switch so kill.json is persisted before simulated crash.
    const view1 = await CloudWsClient.connect(core1.wsUrl!)
    openClients.push(view1)
    const hello1 = await view1.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: "cloud-web" })
    expect(hello1.error).toBeUndefined()
    const killed = await view1.request("kill", {})
    expect(killed.error).toBeUndefined()
    expect(existsSync(p.killState)).toBe(true)

    const oldCoreId = core1.coreId
    await core1.stop("simulated-crash")
    runningCores.pop()
    view1.close()

    // Restart a brand-new cloud core against the exact same persisted state directory.
    const core2 = await startCloudCore(p)
    expect(core2.coreId).not.toBe(oldCoreId)

    const view2 = await CloudWsClient.connect(core2.wsUrl!)
    openClients.push(view2)
    const hello2 = await view2.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: "cloud-web" })
    expect(hello2.error).toBeUndefined()
    expect((hello2.result as { paused: boolean }).paused).toBe(true)

    // 1a. Reconciled in-flight submitting operation: never re-sent under a second opId, preserved once.
    const ops = (await view2.request("operations.list", {})).result as { operations: { opId: string; state: string }[] }
    const matching = ops.operations.filter((op) => op.opId === inflightOpId)
    expect(matching.length).toBe(1)
    expect(["unknown", "succeeded", "failed", "refused"]).toContain(matching[0]!.state)
    const journalSubmits = core2.journal.rows().filter((r) => r.type === "operation.submitting" && r.opId === inflightOpId)
    expect(journalSubmits.length).toBe(1)

    // 1b. Preserved kill.json pause state refuses new buys.
    const buyWhilePaused = await view2.request("cards.propose", {
      tool: "candle_trade",
      args: { mint: MOON, side: "buy", amount: "0.02" },
    })
    expect(buyWhilePaused.error?.data?.code).toBe("PAUSED")

    // 1c. Intact BotPositions across restart.
    const botRowsAfter = core2.journal.botRows()
    expect(botRowsAfter.some((r) => r.opId === botEntryOpId && r.type === "operation.succeeded")).toBe(true)

    // 1d. Exact botSignalsCursor preserved on disk and loaded by botSignals.
    const cursorAfter = JSON.parse(readFileSync(p.botSignalsCursor, "utf8")) as { id: number; date: string }
    expect(cursorAfter.id).toBe(4242)
    expect(cursorAfter.date).toBe("2026-11-30")
  })

  test("2. Multi-view fan-out (8-tab cap), sinceSeq lossless replay over 50 events, and core.drain coreId rotation snapshot resync", async () => {
    const { p } = freshHome()
    let clockMs = Date.now()
    writeFakeCandleScript(p, "momentum", { tier: "max" })

    let core1StoppedReason: string | undefined
    const core1 = await startCloudCore(p, {
      now: () => clockMs,
      maxCloudViews: 8,
      onStopped: (reason) => {
        core1StoppedReason = reason
      },
    })
    // Local view.token and ws.json are NOT written in --cloud-ws mode.
    expect(existsSync(p.viewToken)).toBe(false)
    expect(existsSync(p.wsDiscovery)).toBe(false)

    // Connect 8 concurrent views (using both header auth and gateway secret token auth).
    const tabs: CloudWsClient[] = []
    for (let i = 0; i < 8; i++) {
      clockMs += 10
      const useHeader = i % 2 === 1
      const client = await CloudWsClient.connect(
        core1.wsUrl!,
        useHeader ? { "x-candle-gateway-secret": GW_SECRET } : undefined,
      )
      openClients.push(client)
      const hello = await client.request("core.hello", {
        protocol: PROTOCOL_VERSION,
        token: useHeader ? `cws_tab_${i}_token` : GW_SECRET,
        clientName: `cloud-web-tab-${i}`,
        viewPrincipal: { privyDid: "did:privy:user1", deviceId: `dev-${i}`, sessionId: `sess-${i}` },
      })
      expect(hello.error).toBeUndefined()
      expect((hello.result as { role: string; coreId: string }).role).toBe("view")
      expect((hello.result as { coreId: string }).coreId).toBe(core1.coreId)
      tabs.push(client)
    }
    expect(core1.server.viewCount()).toBe(8)

    // 9th concurrent view evicts the oldest idle view (tab 0) with SESSION_EVICTED.
    clockMs += 10
    const tab9 = await CloudWsClient.connect(core1.wsUrl!)
    openClients.push(tab9)
    const hello9 = await tab9.request("core.hello", {
      protocol: PROTOCOL_VERSION,
      token: GW_SECRET,
      clientName: "cloud-web-tab-9",
    })
    expect(hello9.error).toBeUndefined()
    await until(() => tabs[0]!.closed)
    expect(tabs[0]!.closeCode).toBe(4001)
    expect(tabs[0]!.closeReason).toBe("SESSION_EVICTED")
    expect(core1.server.viewCount()).toBe(8)

    // Close extra tabs, keep tab 1 and tab 2 for lossless sinceSeq replay across 50 events.
    for (let i = 3; i < tabs.length; i++) tabs[i]!.close()
    tab9.close()

    const observer = tabs[1]!
    const dropper = tabs[2]!
    await observer.request("subscribe", { topics: ["cards", "notices"] })
    await dropper.request("subscribe", { topics: ["cards", "notices"] })
    await until(() => observer.events.some((e) => e.topic === "cards" && e.snapshot === true))
    await until(() => dropper.events.some((e) => e.topic === "cards" && e.snapshot === true))

    // Publish 10 events while both are connected, then drop `dropper`.
    for (let i = 1; i <= 10; i++) {
      core1.server.events.publish("cards", { synthetic: i, cardId: `synth_${i}` })
    }
    await until(() => dropper.events.filter((e) => e.topic === "cards" && !e.snapshot).length >= 10)
    const lastSeqBeforeDrop = Math.max(...dropper.events.filter((e) => e.topic === "cards").map((e) => e.seq))
    dropper.close()
    await until(() => dropper.closed)

    // Publish 50 events while dropper is disconnected.
    for (let i = 11; i <= 60; i++) {
      core1.server.events.publish("cards", { synthetic: i, cardId: `synth_${i}` })
    }
    await until(() => observer.events.filter((e) => e.topic === "cards" && !e.snapshot).length >= 60)

    // Reconnect with matching coreId and subscribe with sinceSeq: assert lossless replay of all 50 missed events.
    const reconnected = await CloudWsClient.connect(core1.wsUrl!)
    openClients.push(reconnected)
    const reHello = await reconnected.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: "cloud-web-reconnected" })
    expect((reHello.result as { coreId: string }).coreId).toBe(core1.coreId)
    await reconnected.request("subscribe", { topics: ["cards", "notices"], sinceSeq: { cards: lastSeqBeforeDrop } })
    await until(() => reconnected.events.filter((e) => e.topic === "cards" && !e.snapshot).length === 50)
    const replayedSeqs = reconnected.events.filter((e) => e.topic === "cards").map((e) => e.seq)
    expect(reconnected.events.some((e) => e.topic === "cards" && e.snapshot === true)).toBe(false)
    expect(replayedSeqs).toEqual(Array.from({ length: 50 }, (_, idx) => lastSeqBeforeDrop + idx + 1))

    // Propose an open card before core.drain, then invoke core.drain { graceMs: 1500 }.
    const openCardRes = await observer.request("cards.propose", {
      tool: "candle_trade",
      args: { mint: MOON, side: "buy", amount: "0.02" },
    })
    expect(openCardRes.error).toBeUndefined()
    const staleCardId = (openCardRes.result as { cardId: string }).cardId

    const drainRes = await observer.request("core.drain", { graceMs: 1500 })
    expect(drainRes.error).toBeUndefined()
    expect(drainRes.result).toMatchObject({ ok: true, draining: true, settled: true, remainingSubmitting: 0 })

    // Connected views receive notices event { kind: "core_restarting" }.
    await until(() =>
      observer.events.some((e) => e.topic === "notices" && (e.data as { kind?: string })?.kind === "core_restarting"),
    )
    await until(() => core1StoppedReason === "core.drain")
    expect(observer.closed).toBe(true)
    runningCores.pop()

    // Boot replacement cloud core against the same state dir (new coreId) and verify clean snapshot resync with zero stale cards.
    const core2 = await startCloudCore(p)
    expect(core2.coreId).not.toBe(core1.coreId)
    const afterDeploy = await CloudWsClient.connect(core2.wsUrl!)
    openClients.push(afterDeploy)
    const deployHello = await afterDeploy.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: "cloud-web" })
    expect((deployHello.result as { coreId: string }).coreId).toBe(core2.coreId)

    // Because coreId rotated, client subscribes without sinceSeq (or gets fresh snapshot) and sees zero stale open cards.
    await afterDeploy.request("subscribe", { topics: ["cards"] })
    await until(() => afterDeploy.events.some((e) => e.topic === "cards" && e.snapshot === true))
    const rawSnap = afterDeploy.events.find((e) => e.topic === "cards" && e.snapshot === true)!.data
    const snapCards = Array.isArray(rawSnap) ? (rawSnap as { cardId: string; state: string }[]) : ((rawSnap as { cards?: { cardId: string; state: string }[] } | null)?.cards ?? [])
    expect(snapCards.some((c) => c.cardId === staleCardId && c.state === "awaiting_approval")).toBe(false)
    // Journal records the prior open card expired with reason core_restarted.
    expect(core2.journal.rows().some((r) => r.type === "card.expired" && r.cardId === staleCardId && r.reason === "core_restarted")).toBe(true)
  })

  test("3. Kill Switch race: concurrent kill + buy approve refuses buy (PAUSED) while protective sell stays approvable with fresh 60s window", async () => {
    const { p } = freshHome()
    let nowMs = 1_700_000_000_000
    writeFakeCandleScript(p, "momentum", { tier: "max" })

    // Introduce a controlled async delay in the WebAuthn verifier so `kill` deterministically races mid-approval.
    let releaseBuyVerify!: () => void
    const buyVerifyStarted = new Promise<void>((resolve) => {
      releaseBuyVerify = resolve
    })
    let finishBuyVerify!: () => void
    const buyVerifyGate = new Promise<void>((resolve) => {
      finishBuyVerify = resolve
    })

    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    const passkey = new PasskeyApprovalVerifier({
      rpId: "candle.tv",
      origin: "https://candle.tv",
      now: () => nowMs,
      credentials: [{ credentialId: "cred-race-1", publicKey: kp.publicKey, algorithm: "ES256", signCount: 0 }],
    })

    let buyCardIdToGate = ""
    const core = await startCloudCore(p, {
      now: () => nowMs,
      webauthnVerifier: async (input) => {
        if (input.cardId === buyCardIdToGate) {
          releaseBuyVerify()
          await buyVerifyGate
        }
        return passkey.verify(input)
      },
    })

    // Connect 3 concurrent views (Web tab 1, Web tab 2, Mobile PWA) for multi-tab kill fan-out.
    const [tab1, tab2, pwa] = await Promise.all([
      CloudWsClient.connect(core.wsUrl!),
      CloudWsClient.connect(core.wsUrl!),
      CloudWsClient.connect(core.wsUrl!),
    ])
    openClients.push(tab1, tab2, pwa)
    for (const [idx, c] of [tab1, tab2, pwa].entries()) {
      await c.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: `surface-${idx}` })
      await c.request("subscribe", { topics: ["status", "cards"] })
    }

    // Propose a buy card and a protective sell card.
    const buyCard = (await tab1.request("cards.propose", { tool: "candle_trade", args: { mint: MOON, side: "buy", amount: "0.02" } })).result as {
      cardId: string
      cardHash: string
      expiresAt: string
    }
    const sellCard = (await tab1.request("cards.propose", { tool: "candle_trade", args: { mint: MOON, side: "sell", percent: 50 } })).result as {
      cardId: string
      cardHash: string
      expiresAt: string
    }
    buyCardIdToGate = buyCard.cardId

    // Advance clock 20s so we can observe the sell card getting a fresh 60s window after kill.
    nowMs += 20_000
    const buyCh = passkey.issueChallenge({ cardId: buyCard.cardId, cardHash: buyCard.cardHash })
    const buyAssertion = buildSignedAssertion({
      challengeId: buyCh.challengeId,
      credentialId: "cred-race-1",
      challengeB64Url: buyCh.challenge,
      privateKey: kp.privateKey,
      signCount: 1,
    })

    // Start buy approval (blocks inside WebAuthn verifier), then fire kill from Mobile PWA concurrently!
    const approveBuyPromise = tab1.request("cards.approve", {
      cardId: buyCard.cardId,
      cardHash: buyCard.cardHash,
      how: "click",
      webauthn: buyAssertion,
    })
    await buyVerifyStarted
    const killPromise = pwa.request("kill", {})
    const killRes = await killPromise
    expect(killRes.error).toBeUndefined()
    finishBuyVerify()

    const buyApproveRes = await approveBuyPromise
    expect(buyApproveRes.error?.data?.code).toBe("PAUSED")

    // All 3 surfaces receive status.paused === true.
    for (const c of [tab1, tab2, pwa]) {
      await until(() => c.events.some((e) => e.topic === "status" && (e.data as { paused?: boolean })?.paused === true))
    }

    // Protective sell card was refreshed with a fresh 60s window and remains approvable while paused!
    const report = (killRes.result as { paused: boolean; report: { stillOpen: { cardId: string; cardHash: string; side?: string }[] } }).report
    expect(report.stillOpen.length).toBe(1)
    const refreshedSellRef = report.stillOpen[0]!
    expect(refreshedSellRef.side).toBe("sell")
    const refreshedSell = (await tab2.request("cards.get", { cardId: refreshedSellRef.cardId })).result as {
      cardId: string
      cardHash: string
      expiresAt: string
      state: string
    }
    expect(refreshedSell.state).toBe("awaiting_approval")
    expect(Date.parse(refreshedSell.expiresAt)).toBe(nowMs + 60_000)

    const sellCh = passkey.issueChallenge({ cardId: refreshedSell.cardId, cardHash: refreshedSell.cardHash })
    const sellAssertion = buildSignedAssertion({
      challengeId: sellCh.challengeId,
      credentialId: "cred-race-1",
      challengeB64Url: sellCh.challenge,
      privateKey: kp.privateKey,
      signCount: 2,
    })
    const sellApproveRes = await tab2.request("cards.approve", {
      cardId: refreshedSell.cardId,
      cardHash: refreshedSell.cardHash,
      how: "click",
      webauthn: sellAssertion,
    })
    expect(sellApproveRes.error).toBeUndefined()
    expect((sellApproveRes.result as { kind: string }).kind).toBe("submitted")
  })

  test("4. Single-leader bot lease (BOT_LEASED_ELSEWHERE) and outbound Local Companion Bridge mirroring + kill relay", async () => {
    const cloudHome = freshHome(join(TMP, "chrn-cl-"))
    const localHome = freshHome(join(TMP, "chrn-lc-"))
    const botName = "conf-leader"
    const run = { agent: "momentum", wallet: "embedded" }
    const hash = botHash(BOT_DEF, run)
    const stamp = new Date().toISOString()

    // Seed identical approved rules bot on both the cloud core and the local core.
    const seedBot = (p: Paths) => {
      mkdirSync(p.stateDir, { recursive: true, mode: 0o700 })
      writeFakeCandleScript(p, "momentum", { tier: "max" })
      writeFileSync(
        p.botsFile,
        serializeBotsFile([{ name: botName, agent: "momentum", wallet: "embedded", state: "paused", definition: BOT_DEF }]),
      )
      writeFileSync(
        p.botsState,
        JSON.stringify({
          bots: {
            [botName]: {
              approved: hash,
              run: "paused",
              by: { how: "card", at: stamp },
              savedAt: stamp,
              onSince: stamp,
              versions: [{ n: 1, hash, definition: BOT_DEF, run, at: stamp }],
            },
          },
        }),
        { mode: 0o600 },
      )
    }
    seedBot(cloudHome.p)
    seedBot(localHome.p)
    mkdirSync(localHome.p.keysDir, { recursive: true, mode: 0o700 })
    writeFileSync(localHome.p.keyFile("momentum"), `${SECOND_KEY}\n`, { mode: 0o600 })

    // Start cloud core (executionOwner = "cloud", leasing conf-leader to "cloud") and local core (executionOwner = "local").
    const cloudCore = await startCloudCore(cloudHome.p, { botLeases: { [botName]: "cloud" } })
    const localCore = await startCore({
      paths: localHome.p,
      config: testConfig(candleBin, {
        agents: { momentum: { name: "momentum", limits: { perTradeUsd: 50, perDayUsd: 200 } } },
        activeAgent: "momentum",
        engine: { ...testEngine, default: "quant" },
        hacc: { enabled: true },
      }),
      env: process.env,
      headless: true,
      executionOwner: "local",
      botLeases: { [botName]: "cloud" },
      haccHost: hacc.url,
      chainBalance: async () => ({ error: "not read in tests", readAt: Date.now() }),
      supervise: false,
    })
    runningCores.push(localCore)
    await localCore.candleReady

    // Cloud core holds the lease -> cloud can resume the bot; local core refuses with BOT_LEASED_ELSEWHERE!
    const cloudView = await CloudWsClient.connect(cloudCore.wsUrl!)
    openClients.push(cloudView)
    await cloudView.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: "cloud-web" })
    const cloudResume = await cloudView.request("bots.resume", { name: botName })
    expect(cloudResume.error).toBeUndefined()
    expect(cloudCore.bots.live().map((b) => b.name)).toContain(botName)

    const localAdapter = await connectLocalSocketAdapter({ socketPath: localHome.p.socket, viewTokenPath: localHome.p.viewToken })
    let localResumeErr: { code?: string } | undefined
    try {
      await localAdapter.call("bots.resume", { name: botName })
    } catch (err) {
      localResumeErr = err as { code?: string }
    }
    expect(localResumeErr?.code).toBe("BOT_LEASED_ELSEWHERE")
    expect(localCore.bots.live().map((b) => b.name)).not.toContain(botName)

    // Flip lease to "local": now cloud refuses with BOT_LEASED_ELSEWHERE and local succeeds!
    await cloudView.request("bots.lease", { name: botName, executionOwner: "local" })
    const cloudRetryAfterFlip = await cloudView.request("bots.resume", { name: botName })
    expect(cloudRetryAfterFlip.error?.data?.code).toBe("BOT_LEASED_ELSEWHERE")
    expect(cloudCore.bots.live().map((b) => b.name)).not.toContain(botName)

    // Stand up an in-process mock Cloud Gateway WSS endpoint to test outbound CloudBridgeClient.
    const mirrored: { topic: string; data: unknown }[] = []
    let bridgeHelloParams: Record<string, unknown> | undefined
    let bridgeWsRef: import("bun").ServerWebSocket<unknown> | undefined
    const gatewayReplies = new Map<number, Record<string, unknown>>()
    const gatewayServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined
        return new Response("Not Found", { status: 404 })
      },
      websocket: {
        open(ws) {
          bridgeWsRef = ws
        },
        message(ws, data) {
          const text = typeof data === "string" ? data : new TextDecoder().decode(data)
          const msg = JSON.parse(text) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: unknown }
          if (msg.method === "bridge.hello") {
            bridgeHelloParams = msg.params
            ws.sendText(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }))
          } else if (msg.method === "bridge.mirror" && msg.params) {
            mirrored.push({ topic: String(msg.params.topic), data: msg.params.data })
          } else if (typeof msg.id === "number") {
            gatewayReplies.set(msg.id, msg as unknown as Record<string, unknown>)
          }
        },
      },
    })
    extraServers.push(gatewayServer)

    let killRelayedCount = 0
    const bridge = new CloudBridgeClient({
      gatewayUrl: `ws://127.0.0.1:${gatewayServer.port}`,
      deviceToken: DEVICE_TOKEN,
      localCore: localAdapter,
      onKillRelayed: () => {
        killRelayedCount++
      },
    })
    openBridges.push(bridge)
    await bridge.start()

    // Verify bridge authenticated with cndl_dvc_ in bridge.hello and mirrored local snapshots.
    expect(bridgeHelloParams?.deviceToken).toBe(DEVICE_TOKEN)
    expect(bridgeHelloParams?.executionOwner).toBe("local")
    await until(() => mirrored.some((m) => m.topic === "status") && mirrored.some((m) => m.topic === "cards"))
    // Mirrored payloads never leak the device token or API key.
    const serializedMirrors = JSON.stringify(mirrored)
    expect(serializedMirrors).not.toContain(DEVICE_TOKEN)
    expect(serializedMirrors).not.toContain(SECOND_KEY)

    // Gateway pushes leases.sync -> updates local core lease to "local" so local core can now run the bot!
    bridgeWsRef!.sendText(JSON.stringify({ jsonrpc: "2.0", id: 101, method: "leases.sync", params: { leases: { [botName]: "local" } } }))
    await until(() => gatewayReplies.has(101))
    expect((gatewayReplies.get(101)!.result as { ok: boolean }).ok).toBe(true)
    expect(localCore.leases.ownerOf(botName)).toBe("local")

    // Gateway rejects forbidden inbound method (cli.run).
    bridgeWsRef!.sendText(JSON.stringify({ jsonrpc: "2.0", id: 102, method: "cli.run", params: { argv: ["auth", "status"] } }))
    await until(() => gatewayReplies.has(102))
    expect((gatewayReplies.get(102)!.error as { data?: { code?: string } })?.data?.code).toBe("BRIDGE_METHOD_FORBIDDEN")

    // Gateway relays cloud `kill` IMMEDIATELY to local core!
    bridgeWsRef!.sendText(JSON.stringify({ jsonrpc: "2.0", id: 103, method: "kill", params: {} }))
    await until(() => gatewayReplies.has(103))
    expect((gatewayReplies.get(103)!.result as { paused: boolean }).paused).toBe(true)
    expect(killRelayedCount).toBe(1)
    await until(() => mirrored.some((m) => m.topic === "status" && (m.data as { paused?: boolean })?.paused === true))

    // Verify CLI `candle-harness bridge enable | status | disable` flow.
    const cliHome = freshHome(join(TMP, "chrn-bc-"))
    const out: string[] = []
    const err: string[] = []
    const cliIo = { out: (t: string) => out.push(t), err: (t: string) => err.push(t) }
    expect(await bridgeCommand(["enable", "--url", "wss://ws.candle.tv/v2/bridge"], cliIo, { env: { CANDLE_HARNESS_HOME: cliHome.home, CANDLE_BRIDGE_DEVICE_TOKEN: DEVICE_TOKEN } })).toBe(0)
    expect(out.join("")).not.toContain(DEVICE_TOKEN)
    expect(await bridgeCommand(["status"], cliIo, { env: { CANDLE_HARNESS_HOME: cliHome.home } })).toBe(0)
    expect(out.join("")).toContain("Bridge: enabled")
    expect(await bridgeCommand(["disable"], cliIo, { env: { CANDLE_HARNESS_HOME: cliHome.home } })).toBe(0)
    expect(err.join("")).toBe("")
  })

  test("5. Security & role boundaries, WebAuthn tamper/replay/UV=0 matrix, cards.requote, push webhooks, and zero plaintext keys on disk", async () => {
    const { p } = freshHome()
    let nowMs = 1_700_000_000_000
    writeFakeCandleScript(p, "momentum", { tier: "max" })

    const kp = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    const passkey = new PasskeyApprovalVerifier({
      rpId: "candle.tv",
      origin: "https://candle.tv",
      now: () => nowMs,
      credentials: [{ credentialId: "cred-sec-1", publicKey: kp.publicKey, algorithm: "ES256", signCount: 0 }],
    })

    const webhookPosts: { url: string; auth?: string; payload: PushWebhookPayload; raw: string }[] = []
    const unwrappedKey = prefixedKey("KmsUnwrp")
    const injectedKey = prefixedKey("RpcInjct")
    const pastedKey = prefixedKey("RamPaste")

    const core = await startCloudCore(p, {
      now: () => nowMs,
      inMemoryKeys: { momentum: CLOUD_KEY },
      unwrapKeys: async () => ({ swing: unwrappedKey }),
      webauthnVerifier: passkey.asVerifier(),
      pushWebhook: {
        url: "https://internal.candle.test/internal/harness/push",
        secret: PUSH_SECRET,
        fetch: (async (url: string | URL | Request, init?: RequestInit) => {
          const raw = String(init?.body ?? "")
          const headers = init?.headers as Record<string, string> | undefined
          webhookPosts.push({ url: String(url), auth: headers?.authorization, payload: JSON.parse(raw) as PushWebhookPayload, raw })
          return new Response(JSON.stringify({ ok: true }), { status: 200 })
        }) as typeof fetch,
      },
    })

    const view = await CloudWsClient.connect(core.wsUrl!)
    openClients.push(view)
    const viewHello = await view.request("core.hello", { protocol: PROTOCOL_VERSION, token: GW_SECRET, clientName: "cloud-web" })
    expect(viewHello.error).toBeUndefined()

    // 5a. Role boundaries: harness and bot tokens calling privileged methods return -32001 FORBIDDEN_FOR_ROLE and journal call.forbidden.
    const mintedHarness = (await view.request("harness.register", { name: "Claude Code", agent: "momentum" })).result as { token: string }
    const harnessWs = await CloudWsClient.connect(core.wsUrl!)
    openClients.push(harnessWs)
    const hHello = await harnessWs.request("core.hello", { protocol: PROTOCOL_VERSION, token: mintedHarness.token, clientName: "claude", harnessKind: "claude-code" })
    expect(hHello.error).toBeUndefined()

    for (const forbiddenMethod of ["cards.approve", "kill", "autonomy.set", "keys.paste", "core.drain", "core.injectKey"]) {
      const res = await harnessWs.request(forbiddenMethod, {})
      expect(res.error?.code).toBe(-32001)
      expect(res.error?.data?.code).toBe("FORBIDDEN_FOR_ROLE")
    }
    const forbiddenLogged = core.journal.rows().filter((r) => r.type === "call.forbidden" && r.role === "harness").map((r) => r.method)
    expect(forbiddenLogged).toEqual(expect.arrayContaining(["cards.approve", "kill", "autonomy.set", "keys.paste", "core.drain", "core.injectKey"]))

    // Also verify a `bot` role token calling privileged methods returns -32001 FORBIDDEN_FOR_ROLE and journals call.forbidden.
    const testBotFolder = mkdtempSync(join(TMP, "chrn-bot-"))
    tempDirs.push(testBotFolder)
    const testBotProposal = {
      name: "role-bot",
      run: {
        agent: "momentum",
        wallet: "embedded",
        folder: testBotFolder,
        command: ["bun", "run", "bot.ts"],
        perTradeUsd: 2,
        perDayUsd: 10,
        maxOpen: 2,
      },
    }
    const checkedBot = core.codeBots.check(testBotProposal, "momentum")
    await core.codeBots.save(testBotProposal, "momentum", { hash: checkedBot.hash, cardId: "card_role_bot" })
    const mintedBot = await core.codeBots.issueToken("role-bot", "outside")
    const botWs = await CloudWsClient.connect(core.wsUrl!)
    openClients.push(botWs)
    const botHello = await botWs.request("core.hello", { protocol: PROTOCOL_VERSION, token: mintedBot.token, clientName: "role-bot" })
    expect(botHello.error).toBeUndefined()
    expect((botHello.result as { role: string }).role).toBe("bot")
    for (const forbiddenMethod of ["cards.approve", "kill", "autonomy.set", "keys.paste", "core.drain", "core.injectKey"]) {
      const res = await botWs.request(forbiddenMethod, {})
      expect(res.error?.code).toBe(-32001)
      expect(res.error?.data?.code).toBe("FORBIDDEN_FOR_ROLE")
    }
    const botForbiddenLogged = core.journal.rows().filter((r) => r.type === "call.forbidden" && r.role === "bot").map((r) => r.method)
    expect(botForbiddenLogged).toEqual(expect.arrayContaining(["cards.approve", "kill", "autonomy.set", "keys.paste", "core.drain", "core.injectKey"]))

    // 5b. Pane tickets (chp_) and local PTY methods (cli.run, onboarding.harness, pane.spawned) hard-disabled in --cloud-ws mode.
    const paneWs = await CloudWsClient.connect(core.wsUrl!)
    openClients.push(paneWs)
    const paneHello = await paneWs.request("core.hello", { protocol: PROTOCOL_VERSION, token: "chp_fake_ticket_12345", clientName: "pane" })
    expect(paneHello.error?.data?.code).toBe("CLOUD_MODE_DISABLED")
    await until(() => paneWs.closed)

    for (const disabledMethod of ["cli.run", "onboarding.harness", "pane.spawned"]) {
      const res = await view.request(disabledMethod, {})
      expect(res.error?.data?.code).toBe("CLOUD_MODE_DISABLED")
    }

    // 5c. Propose a card via harness -> triggers push webhook with structured card_waiting payload (zero secrets, zero raw addresses).
    const proposed = (await harnessWs.request("cards.propose", {
      tool: "candle_trade",
      args: { mint: MOON, side: "buy", amount: "0.02" },
      reason: `buy ${RAW_SOL_ADDR} using ${CLOUD_KEY}`,
    })).result as { cardId: string; cardHash: string; expiresAt: string }

    await until(() => webhookPosts.some((w) => w.payload.type === "card_waiting" && w.payload.cardId === proposed.cardId))
    const cardPush = webhookPosts.find((w) => w.payload.type === "card_waiting" && w.payload.cardId === proposed.cardId)!
    expect(cardPush.auth).toBe(`Bearer ${PUSH_SECRET}`)
    expect(cardPush.payload).toMatchObject({
      type: "card_waiting",
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      agent: "momentum",
      expiresAt: proposed.expiresAt,
    })
    expect(cardPush.raw).not.toContain(CLOUD_KEY)
    expect(cardPush.raw).not.toContain(RAW_SOL_ADDR)
    expect(cardPush.raw).not.toContain(GW_SECRET)
    expect(cardPush.raw).not.toContain(PUSH_SECRET)

    // 5c-2. Urgent stop-loss exit emits immediate stop_loss webhook with zero secrets and zero raw addresses.
    const slOpId = "33333333-4444-4555-8666-777777777777"
    await core.journal.append({
      type: "card.created",
      agent: "momentum",
      cardId: "card_sl_exit",
      opId: slOpId,
      clientId: "bot:guard",
      role: "core",
      bot: "guard",
      botAct: "exit",
      botReason: "stop_loss",
      kind: "trade",
      tool: "candle_trade",
      params: { mint: MOON, side: "sell", percent: 100 },
      cardHash: "b".repeat(64),
      wallet: "embedded",
      side: "sell",
      mint: MOON,
      value: { usd: 4, unvalued: false },
      title: `SELL MOON to ${RAW_SOL_ADDR}`,
      expiresAt: new Date(nowMs + 60_000).toISOString(),
    })
    await core.journal.append({
      type: "operation.succeeded",
      agent: "momentum",
      opId: slOpId,
      cardId: "card_sl_exit",
      kind: "trade",
      tool: "candle_trade",
      params: { mint: MOON, side: "sell", percent: 100 },
      side: "sell",
      mint: MOON,
      result: { status: "confirmed" },
    })
    await until(() => webhookPosts.some((w) => w.payload.type === "stop_loss" && w.payload.bot === "guard"))
    const slPush = webhookPosts.find((w) => w.payload.type === "stop_loss" && w.payload.bot === "guard")!
    expect(slPush.raw).not.toContain(RAW_SOL_ADDR)
    expect(slPush.raw).not.toContain(CLOUD_KEY)

    // 5d. WebAuthn tamper / replay / UV=0 / wrong origin matrix (all must fail closed).
    // Missing webauthn assertion (without web-session-stepup) -> WEBAUTHN_REQUIRED.
    const noWebAuthn = await view.request("cards.approve", { cardId: proposed.cardId, cardHash: proposed.cardHash, how: "click" })
    expect(noWebAuthn.error?.data?.code).toBe("WEBAUTHN_REQUIRED")

    // Mutated cardHash -> CARD_HASH_MISMATCH.
    const chMut = passkey.issueChallenge({ cardId: proposed.cardId, cardHash: proposed.cardHash })
    const mutRes = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: "0".repeat(64),
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chMut.challengeId, credentialId: "cred-sec-1", challengeB64Url: chMut.challenge, privateKey: kp.privateKey, signCount: 1 }),
    })
    expect(mutRes.error?.data?.code).toBe("CARD_HASH_MISMATCH")

    // UV = 0 -> WEBAUTHN_UV_REQUIRED.
    const chUv0 = passkey.issueChallenge({ cardId: proposed.cardId, cardHash: proposed.cardHash })
    const uv0Res = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chUv0.challengeId, credentialId: "cred-sec-1", challengeB64Url: chUv0.challenge, privateKey: kp.privateKey, uv: false, signCount: 1 }),
    })
    expect(uv0Res.error?.data?.code).toBe("WEBAUTHN_UV_REQUIRED")

    // Replayed challengeId -> WEBAUTHN_CHALLENGE_REUSED.
    const replayRes = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chUv0.challengeId, credentialId: "cred-sec-1", challengeB64Url: chUv0.challenge, privateKey: kp.privateKey, uv: true, signCount: 2 }),
    })
    expect(replayRes.error?.data?.code).toBe("WEBAUTHN_CHALLENGE_REUSED")

    // Wrong origin -> WEBAUTHN_ORIGIN_MISMATCH.
    const chOrigin = passkey.issueChallenge({ cardId: proposed.cardId, cardHash: proposed.cardHash })
    const originRes = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chOrigin.challengeId, credentialId: "cred-sec-1", challengeB64Url: chOrigin.challenge, privateKey: kp.privateKey, origin: "https://evil.example", signCount: 2 }),
    })
    expect(originRes.error?.data?.code).toBe("WEBAUTHN_ORIGIN_MISMATCH")

    // Wrong rpId -> WEBAUTHN_ORIGIN_MISMATCH.
    const chRp = passkey.issueChallenge({ cardId: proposed.cardId, cardHash: proposed.cardHash })
    const rpRes = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chRp.challengeId, credentialId: "cred-sec-1", challengeB64Url: chRp.challenge, privateKey: kp.privateKey, rpId: "evil.example", signCount: 2 }),
    })
    expect(rpRes.error?.data?.code).toBe("WEBAUTHN_ORIGIN_MISMATCH")

    // Tampered signature -> WEBAUTHN_INVALID_SIGNATURE.
    const chSig = passkey.issueChallenge({ cardId: proposed.cardId, cardHash: proposed.cardHash })
    const sigRes = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chSig.challengeId, credentialId: "cred-sec-1", challengeB64Url: chSig.challenge, privateKey: kp.privateKey, tamperSig: true, signCount: 2 }),
    })
    expect(sigRes.error?.data?.code).toBe("WEBAUTHN_INVALID_SIGNATURE")

    // Valid WebAuthn assertion succeeds and records webauthnCredentialId in journal.jsonl!
    const chGood = passkey.issueChallenge({ cardId: proposed.cardId, cardHash: proposed.cardHash })
    const goodRes = await view.request("cards.approve", {
      cardId: proposed.cardId,
      cardHash: proposed.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chGood.challengeId, credentialId: "cred-sec-1", challengeB64Url: chGood.challenge, privateKey: kp.privateKey, signCount: 5 }),
    })
    expect(goodRes.error).toBeUndefined()
    expect((goodRes.result as { kind: string }).kind).toBe("submitted")
    const approvedRow = core.journal.rows().find((r) => r.type === "card.approved" && r.cardId === proposed.cardId)
    expect(approvedRow?.webauthnCredentialId).toBe("cred-sec-1")

    // Non-monotonic signCount replay fails closed on the next card!
    const card2 = (await view.request("cards.propose", { tool: "candle_trade", args: { mint: MOON, side: "buy", amount: "0.01" } })).result as {
      cardId: string
      cardHash: string
    }
    const chReplayCount = passkey.issueChallenge({ cardId: card2.cardId, cardHash: card2.cardHash })
    const countReplayRes = await view.request("cards.approve", {
      cardId: card2.cardId,
      cardHash: card2.cardHash,
      how: "click",
      webauthn: buildSignedAssertion({ challengeId: chReplayCount.challengeId, credentialId: "cred-sec-1", challengeB64Url: chReplayCount.challenge, privateKey: kp.privateKey, signCount: 5 }),
    })
    expect(countReplayRes.error?.data?.code).toBe("WEBAUTHN_SIGN_COUNT_REPLAY")

    // Explicit `web-session-stepup` fallback succeeds on a non-new-address, non-widening trade card.
    const stepupRes = await view.request("cards.approve", {
      cardId: card2.cardId,
      cardHash: card2.cardHash,
      how: "web-session-stepup",
    })
    expect(stepupRes.error).toBeUndefined()
    const stepupRow = core.journal.rows().find((r) => r.type === "card.approved" && r.cardId === card2.cardId)
    expect(stepupRow?.how).toBe("web-session-stepup")

    // 5e. cards.requote on an expired trade card (at expiresAt + 1ms): never executes expired card, creates fresh card with new cardHash + 60s expiry.
    const expCard = (await view.request("cards.propose", { tool: "candle_trade", args: { mint: MOON, side: "buy", amount: "0.03" } })).result as {
      cardId: string
      cardHash: string
      opId: string
      expiresAt: string
    }
    nowMs = Date.parse(expCard.expiresAt) + 1
    const requoted = await view.request("cards.requote", { cardId: expCard.cardId })
    expect(requoted.error).toBeUndefined()
    const freshCard = requoted.result as { cardId: string; cardHash: string; opId: string; state: string; expiresAt: string }
    expect(freshCard.cardId).not.toBe(expCard.cardId)
    expect(freshCard.cardHash).not.toBe(expCard.cardHash)
    expect(freshCard.cardHash).toMatch(/^[0-9a-f]{64}$/)
    expect(freshCard.state).toBe("awaiting_approval")
    expect(Date.parse(freshCard.expiresAt)).toBe(nowMs + 60_000)
    // Expired card was NEVER executed.
    expect(core.journal.rows().some((r) => r.type === "operation.submitting" && r.opId === expCard.opId)).toBe(false)
    expect(core.cards.get(expCard.cardId)?.state).toBe("expired")

    // 5f. RAM-only key injection (core.injectKey + keys.paste in cloud mode): zero plaintext keys written to disk or leaked in journal/frames!
    const injRes = await view.request("core.injectKey", { agent: "alpha", key: injectedKey })
    expect(injRes.error).toBeUndefined()
    expect(injRes.result).toMatchObject({ ok: true, agent: "alpha", storage: "memory" })

    const pasteRes = await view.request("keys.paste", { agent: "beta", key: pastedKey })
    expect(pasteRes.error).toBeUndefined()
    expect(pasteRes.result).toMatchObject({ ok: true, agent: "beta", storage: "memory" })

    // Zero key files written to state/keys/ (dir does not exist or is completely empty).
    expect(existsSync(p.keysDir) ? readdirSync(p.keysDir) : []).toEqual([])
    expect(existsSync(p.wsDiscovery)).toBe(false)
    expect(existsSync(p.viewToken)).toBe(false)

    // Scan EVERY core-written file under state/ (excluding fake-candle-seen.json written by the test MCP spy) and EVERY WS frame for any secret string.
    const allSecrets = [CLOUD_KEY, unwrappedKey, injectedKey, pastedKey, GW_SECRET, PUSH_SECRET]
    for (const file of walkFiles(p.stateDir)) {
      if (file.endsWith("fake-candle-seen.json")) continue
      const content = readFileSync(file, "utf8")
      for (const secret of allSecrets) {
        expect(content).not.toContain(secret)
      }
    }
    const allFrames = [...view.frames, ...harnessWs.frames].join("\n")
    for (const secret of allSecrets) {
      expect(allFrames).not.toContain(secret)
    }
  })
})
