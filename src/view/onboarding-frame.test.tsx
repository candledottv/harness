// Connect Candle screen: single setup surface offering built-in Quant, 1-click OAuth,
// inline cndl_live_ key paste (catching cndl_test_ plainly), zero-wall Explore 1 Research,
// and optional Connect Claude Code / Codex BYO coding agents.
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { testRender } from "@opentui/react/test-utils"
import { act } from "react"
import { prefixedKey } from "../../test/core-fixture"
import { DEVICE_USER_CODE, DEVICE_VERIFICATION_URI } from "../../test/fake-device-api"
import { CLOCK, SceneSession } from "../../test/frame-scenes"
import { freshState, onboardingProgress, type OnboardingFacts, type OnboardingView } from "../setup/onboarding"
import { App } from "./app"
import type { EngineTopic } from "./panes/engines"

process.env.TZ = "UTC"
const DIR = join(import.meta.dir, "../../test/fixtures/frames")
const UPDATE = process.env.UPDATE_FRAMES === "1"

type Setup = Awaited<ReturnType<typeof testRender>>
let setup: Setup | undefined
afterEach(async () => {
  const s = setup
  setup = undefined
  if (s) await act(async () => s.dispose())
})

const facts = (over: Partial<OnboardingFacts> = {}): OnboardingFacts => ({
  signIn: { state: "signed-out", code: "NOT_SIGNED_IN" },
  vault: "missing",
  key: { state: "none" },
  wallet: { state: "unknown" },
  ...over,
})
const connectView = (over: Partial<OnboardingFacts> = {}): OnboardingView => onboardingProgress(freshState(CLOCK), facts(over))

const caps = { webSearch: false, webFetch: false, files: "own" as const, shellList: true, deltas: true }
const ENGINES: EngineTopic = {
  agents: {},
  engines: {
    quant: { label: "Quant", minVersion: "0.3.1", check: { ok: true, version: "0.3.1" }, capabilities: caps, signedIn: true, modelsReadAt: CLOCK },
    "claude-code": { label: "Claude Code", minVersion: "2.1.300", check: { ok: true, version: "2.1.316" }, capabilities: caps, signedIn: true, modelsReadAt: CLOCK },
    codex: { label: "Codex", minVersion: "0.160.0", check: { ok: true, version: "0.165.0" }, capabilities: caps, signedIn: false, signIn: "codex login", modelsReadAt: CLOCK },
    grok: { label: "Grok", minVersion: "1.0.60", check: { ok: true, version: "1.0.70" }, capabilities: caps, signedIn: true, modelsReadAt: CLOCK },
    opencode: { label: "OpenCode", minVersion: "1.19.0", check: { ok: true, version: "1.19.5" }, capabilities: caps, signedIn: false, needsModel: true, modelsReadAt: CLOCK },
    pi: { label: "Pi", minVersion: "1.4.0", check: { ok: false, message: 'Pi isn\'t installed (no "pi" found).' }, capabilities: caps, signedIn: null, needsModel: true, modelsReadAt: null },
  },
}

class ConnectSession extends SceneSession {
  view: OnboardingView
  oauthAuthorized = false
  constructor(view: OnboardingView) {
    super()
    this.view = view
  }
  override async request<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.requests.push({ method, params })
    if (method === "onboarding.get") return this.view as T
    if (method === "onboarding.fundLater" || (method === "onboarding.set" && params.explored === true)) {
      this.view = onboardingProgress({ ...this.view.state, explored: true, passed: ["connect"] }, this.view.facts)
      return this.view as T
    }
    if (method === "auth.startOAuth") {
      return {
        flowId: "flow_1",
        agent: "agent-a",
        userCode: DEVICE_USER_CODE,
        verificationUri: DEVICE_VERIFICATION_URI,
        verificationUriComplete: DEVICE_VERIFICATION_URI,
        expiresIn: 600,
        interval: 5,
        opened: true,
      } as T
    }
    if (method === "auth.pollOAuth") {
      if (!this.oauthAuthorized) return { status: "pending" } as T
      this.view = onboardingProgress(this.view.state, facts({ key: { state: "stored", prefix: "OauthKey" } }))
      return { status: "authorized", agent: "agent-a", prefix: "OauthKey", stored: true } as T
    }
    if (method === "keys.paste") {
      this.view = onboardingProgress(this.view.state, facts({ key: { state: "stored", prefix: "PasteLiv" } }))
      return { ok: true, agent: "agent-a", prefix: "PasteLiv", stored: true } as T
    }
    if (method === "onboarding.harness") return { ticket: "chp_fake2", ticketId: "t-harness", title: `${params.engine} login · your own sign-in` } as T
    return {} as T
  }
}

async function settle(s: Setup) {
  for (let i = 0; i < 4; i++) {
    await act(async () => Bun.sleep(5))
    await s.renderOnce()
  }
}

async function draw(w: number, h: number, view: OnboardingView) {
  const session = new ConnectSession(view)
  const s = (setup = await testRender(<App session={session} onQuit={() => {}} now={() => CLOCK} tickMs={0} onboarding={{ straightIn: false, asked: false }} />, { width: w, height: h }))
  const push = async (topic: string, data: unknown) => {
    await act(async () => session.push(topic, data, true))
    await settle(s)
  }
  await s.renderOnce()
  await push("status", { agents: [], activeAgent: "", paused: true, setup: true })
  await push("engine", ENGINES)
  await push("onboarding", view)
  return { s, session }
}

async function press(s: Setup, ...keys: string[]) {
  for (const key of keys) {
    await act(async () => {
      if (key === "enter") s.mockInput.pressEnter()
      else if (key === "up" || key === "down") s.mockInput.pressArrow(key)
      else if (key === "escape") s.mockInput.pressEscape()
      else s.mockInput.typeText(key)
    })
    if (key === "escape") await act(async () => Bun.sleep(30))
    await settle(s)
  }
}

async function compare(name: string, s: Setup): Promise<void> {
  const chars = s.captureCharFrame()
  const runs = s
    .captureSpans()
    .lines.map((l, y) => `${y}: ${l.spans.map((sp) => `${[sp.fg.r, sp.fg.g, sp.fg.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}/${[sp.bg.r, sp.bg.g, sp.bg.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}${sp.attributes ? `+${sp.attributes}` : ""}×${sp.width}`).join(" ")}`)
    .join("\n")
  const got = `${chars}\n--- colours ---\n${runs}\n`
  const file = join(DIR, `${name}.txt`)
  if (UPDATE || !existsSync(file)) {
    if (!UPDATE) throw new Error(`No frame kept for ${name}: run with UPDATE_FRAMES=1 to keep this one.\n${got}`)
    mkdirSync(DIR, { recursive: true })
    writeFileSync(file, got)
    return
  }
  expect(got).toBe(readFileSync(file, "utf8"))
}

const SIZES = [
  [120, 30],
  [80, 24],
] as const

test("single Connect Candle screen shows built-in Quant, OAuth, live key paste, explore, and BYO coding option", async () => {
  for (const [w, h] of SIZES) {
    const { s } = await draw(w, h, connectView())
    const frame = s.captureCharFrame()
    expect(frame).toContain("Connect Candle")
    expect(frame).toContain("built-in Quant ready")
    expect(frame).toContain("1. Sign in with Candle")
    expect(frame).toContain("2. Live key")
    expect(frame).toContain("3. Explore")
    expect(frame).toContain("Connect Claude Code / Codex")
    expect(frame).not.toContain("step 1 of 5")
    expect(frame).not.toContain("Welcome to Candle")
    await compare(`onboarding-${w}x${h}-connect`, s)
    await act(async () => s.dispose())
    setup = undefined
  }
})

test("1. Sign in with Candle calls auth.startOAuth and shows copyable browser link and user code", async () => {
  const { s, session } = await draw(120, 30, connectView())
  await press(s, "enter")
  expect(session.requests.some((r) => r.method === "auth.startOAuth")).toBe(true)
  const frame = s.captureCharFrame()
  expect(frame).toContain("Waiting for Candle approval")
  expect(frame).toContain("⧉ code WXYZ-4821")
  expect(frame).toContain("⧉ link")
  await compare("onboarding-120x30-oauth-pending", s)
})

test("2. Inline key paste rejects cndl_test_ plainly and sends cndl_live_ to keys.paste without exposing secret on screen", async () => {
  const { s, session } = await draw(120, 30, connectView())
  await press(s, "down")
  const testKey = ["cndl", "test", `TestKey1${"a".repeat(35)}`].join("_")
  await act(async () => {
    s.mockInput.typeText(testKey)
  })
  await settle(s)
  let frame = s.captureCharFrame()
  expect(frame).toContain("test key refused")
  expect(frame).not.toContain(testKey)
  expect(session.requests.some((r) => r.method === "keys.paste")).toBe(false)

  await act(async () => {
    for (let i = 0; i < testKey.length; i++) s.mockInput.pressBackspace()
  })
  await settle(s)
  const liveKey = prefixedKey("PasteLiv")
  await act(async () => {
    s.mockInput.typeText(liveKey)
  })
  await settle(s)
  frame = s.captureCharFrame()
  expect(frame).toContain("⏎ connect key")
  expect(frame).not.toContain(liveKey)
  await press(s, "enter")
  expect(session.requests.filter((r) => r.method === "keys.paste").map((r) => r.params)).toEqual([{ key: liveKey }])
})

test("Esc explores immediately into the main view with zero wall, and expanding Connect Claude Code / Codex shows BYO coding agents", async () => {
  const { s, session } = await draw(120, 30, connectView())
  // Expand BYO coding harnesses
  await press(s, "down", "down", "down", "enter")
  let frame = s.captureCharFrame()
  expect(frame).toContain("Claude Code 2.1.316 · ready")
  expect(frame).toContain("Codex 0.165.0 · not signed in")
  await compare("onboarding-120x30-byo-harnesses", s)

  await press(s, "escape")
  expect(session.requests.some((r) => r.method === "onboarding.fundLater")).toBe(true)
  frame = s.captureCharFrame()
  expect(frame).not.toContain("Sign in with Candle")
})
