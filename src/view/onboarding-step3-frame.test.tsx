// Tests for onboarding helpers (setupPaneFailed, maskKeyDisplay, BYO harness prompt foot and pre-screen).
import { afterEach, expect, test } from "bun:test"
import { testRender } from "@opentui/react/test-utils"
import { act } from "react"
import { CLOCK, SceneSession } from "../../test/frame-scenes"
import { freshState, onboardingProgress, type OnboardingFacts, type OnboardingView } from "../setup/onboarding"
import { App, setupPaneFailed } from "./app"
import { maskKeyDisplay, waitingWords } from "./onboarding"
import type { EngineTopic } from "./panes/engines"

process.env.TZ = "UTC"
type Setup = Awaited<ReturnType<typeof testRender>>
let setup: Setup | undefined
afterEach(async () => {
  const s = setup
  setup = undefined
  if (s) await act(async () => s.dispose())
})

const caps = { webSearch: false, webFetch: false, files: "own" as const, shellList: true, deltas: true }
const ENGINES: EngineTopic = {
  agents: {},
  engines: {
    quant: { label: "Quant", minVersion: "0.3.1", check: { ok: true, version: "0.3.1" }, capabilities: caps, signedIn: true, modelsReadAt: CLOCK },
    "claude-code": { label: "Claude Code", minVersion: "2.1.300", check: { ok: true, version: "2.1.316" }, capabilities: caps, signedIn: true, modelsReadAt: CLOCK },
    opencode: { label: "OpenCode", minVersion: "1.19.0", check: { ok: true, version: "1.19.5" }, capabilities: caps, signedIn: false, needsModel: true, modelsReadAt: CLOCK },
  },
}

test("setupPaneFailed tells whether the prompt pane settled with a failure", () => {
  expect(setupPaneFailed({ exited: undefined }, undefined)).toBe(false)
  expect(setupPaneFailed({ exited: 0 }, { state: "refused" })).toBe(true)
  expect(setupPaneFailed({ exited: 0 }, { state: "succeeded" })).toBe(false)
  expect(setupPaneFailed({ exited: 1 }, undefined)).toBe(true)
  expect(setupPaneFailed({ exited: 0 }, undefined)).toBe(false)
})

test("maskKeyDisplay hides full secrets beyond the 14-char public prefix and waitingWords names harness guidance", () => {
  const sample = ["cndl", "live", "1234567890abcdef"].join("_")
  expect(maskKeyDisplay(sample)).toStartWith("cndl_live_1234")
  expect(maskKeyDisplay(sample)).not.toContain("abcdef")
  expect(waitingWords("pi")).toContain("/login")
})

test("Connect OpenCode from BYO list shows subscription notice first before opening pane", async () => {
  const view: OnboardingView = onboardingProgress(freshState(CLOCK), {
    signIn: { state: "signed-out" },
    vault: "missing",
    key: { state: "none" },
    wallet: { state: "unknown" },
  } as OnboardingFacts)
  const session = new (class extends SceneSession {
    override async request<T>(method: string): Promise<T> {
      if (method === "onboarding.get") return view as T
      return {} as T
    }
  })()
  const s = (setup = await testRender(<App session={session} onQuit={() => {}} now={() => CLOCK} tickMs={0} onboarding={{ straightIn: false, asked: false }} />, { width: 120, height: 30 }))
  await s.renderOnce()
  await act(async () => {
    session.push("status", { agents: [], activeAgent: "", paused: true, setup: true }, true)
    session.push("engine", ENGINES, true)
    session.push("onboarding", view, true)
  })
  for (let i = 0; i < 4; i++) {
    await act(async () => Bun.sleep(5))
    await s.renderOnce()
  }
  await act(async () => {
    s.mockInput.pressArrow("down")
    s.mockInput.pressArrow("down")
    s.mockInput.pressArrow("down")
    s.mockInput.pressEnter()
  })
  await s.renderOnce()
  await act(async () => {
    s.mockInput.pressArrow("down")
    s.mockInput.pressArrow("down")
    s.mockInput.pressEnter()
  })
  await s.renderOnce()
  const frame = s.captureCharFrame()
  expect(frame).toContain("Connect OpenCode")
  expect(frame).toContain("Open OpenCode sign-in")
})
