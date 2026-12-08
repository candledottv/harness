// Onboarding state & single Connect Candle progress: zero-wall exploration into 1 Research,
// single-step completion when a key is stored, resilient persistence, and zero external credential reads.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupHomes, fakeCandle, prefixedKey, testConfig } from "../../test/core-fixture"
import { connectTestClient, type TestClient } from "../../test/core-test-client"
import { parseConfig } from "../config"
import { startCore, type RunningCore } from "../core/core-main"
import { readViewToken } from "../core/tokens"
import { paths, type Paths } from "../paths"
import { PROTOCOL_VERSION } from "../shared/rpc"
import { storeNewAgentKey } from "./key-add"
import { applyChange, changeFrom, credentialStoreClosed, freshState, keyFrom, type OnboardingView, onboardingProgress, parseState, signInFrom, stepBack } from "./onboarding"
import { modeOf } from "../../test/mode"

afterAll(() => cleanupHomes())

const recorded = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, "../../test/fixtures/candle-recorded/cli-0.13.5", `${name}.json`), "utf8")) as { exit: number; stdout: unknown }
const NOW = Date.parse("2026-11-01T12:00:00.000Z")
const facts = (over: Partial<Parameters<typeof onboardingProgress>[1]> = {}) => ({ signIn: { state: "signed-out" as const }, vault: "missing" as const, key: { state: "none" as const }, wallet: { state: "unknown" as const }, ...over })

describe("single Connect Candle progress and helpers", () => {
  test("signInFrom reads device token status and sanitizes secrets in stderr", () => {
    const ok = recorded("clicmd-auth-status")
    expect(signInFrom({ exitCode: ok.exit, json: ok.stdout })).toEqual({ state: "signed-in", account: "WalletFake111111111111111111111111111111111", profile: "production" })
    const unknown = recorded("clicmd-auth-status-unknown-profile")
    expect(signInFrom({ exitCode: unknown.exit, json: unknown.stdout })).toEqual({ state: "signed-out", code: "PROFILE_UNRESOLVED" })
    expect(signInFrom({ exitCode: 1, json: undefined, stderr: `\x1b[31mbad key cndl_live_${"q".repeat(30)}\x1b[0m` })).toEqual({ state: "unreadable", said: "bad key cndl_…" })
  })

  test("a credential store the CLI says can't open makes not signed in say why, in its words; an open one, or none said, is as before", () => {
    const reason = "No keychain available and no CANDLE_KEYRING_PASSPHRASE set; set it to use the encrypted file store on this machine"
    const status = (credentialStore?: unknown) => ({ exitCode: 0, json: { backend: "encrypted-file", profile: "default", rows: [], ...(credentialStore === undefined ? {} : { credentialStore }) } })
    expect(signInFrom(status({ canOpen: false, reason }))).toEqual({ state: "unreadable", said: reason })
    expect(signInFrom(status({ canOpen: false, reason: `\x1b[31m${reason}\x1b[0m` }))).toEqual({ state: "unreadable", said: reason })
    expect(signInFrom(status({ canOpen: false }))).toEqual({ state: "unreadable", said: "The candle CLI can't open its credential store here." })
    expect(signInFrom(status({ canOpen: true }))).toEqual({ state: "signed-out" })
    expect(signInFrom(status())).toEqual({ state: "signed-out" })
    expect(credentialStoreClosed({ credentialStore: { canOpen: "false", reason } })).toBeUndefined()
    expect(credentialStoreClosed(null)).toBeUndefined()
  })

  test("keyFrom detects stored or orphaned key prefixes", () => {
    const agent = { name: "agent-a", askedAt: new Date(NOW).toISOString() }
    const list = (keys: unknown[]) => ({ exitCode: 0, json: { success: true, keys } })
    expect(keyFrom({ agent, storedPrefix: "Agentaaa", heldPrefixes: new Set(), keysList: undefined })).toEqual({ state: "stored", prefix: "Agentaaa" })
    expect(keyFrom({ agent, heldPrefixes: new Set(), keysList: list([{ keyPrefix: "Agentaaa", label: "agent-a", createdAt: NOW + 5_000, revokedAt: null }]) })).toEqual({ state: "made-not-stored", prefixes: ["Agentaaa"] })
    expect(keyFrom({ agent, heldPrefixes: new Set(["Agentaaa"]), keysList: list([{ keyPrefix: "Agentaaa", label: "agent-a", createdAt: NOW + 5_000, revokedAt: null }]) })).toEqual({ state: "none" })
  })

  test("Connect Candle completes when a key is stored OR user chooses immediate exploration", () => {
    const state = freshState(NOW)
    expect(onboardingProgress(state, facts()).at).toBe("connect")
    expect(onboardingProgress(state, facts({ key: { state: "stored", prefix: "Agentaaa" } })).at).toBe("done")

    const explored = applyChange(state, { explored: true }, NOW)
    const expView = onboardingProgress(explored, facts())
    expect(expView.at).toBe("done")
    expect(expView.state.explored).toBe(true)

    const back = stepBack(expView, NOW)
    expect("state" in back && onboardingProgress(back.state, facts()).at).toBe("connect")
  })

  test("changeFrom and parseState validate inputs and safely ignore legacy step names", () => {
    expect(changeFrom({ explored: true })).toEqual({ explored: true })
    expect(changeFrom({ passed: "connect" })).toEqual({ passed: "connect" })
    expect(changeFrom({ passed: "welcome" })).toMatchObject({ problem: expect.any(String) })
    expect(changeFrom({ engine: "quant" })).toEqual({ engine: "quant" })
    expect(changeFrom({ engine: "nope" })).toMatchObject({ problem: expect.any(String) })
    expect(changeFrom({ agent: "Bad Name" })).toMatchObject({ problem: expect.any(String) })
    expect(parseState("not json")).toBeUndefined()
    expect(parseState(JSON.stringify({ version: 2 }))).toBeUndefined()
    const migrated = parseState(JSON.stringify({ ...freshState(NOW), passed: ["welcome", "connect", "nope"], engine: "nope", agent: { name: "../x", askedAt: "y" } }))
    expect(migrated).toEqual({ ...freshState(NOW), passed: ["connect"] })
  })

  test("stepBack reports when already on first step or connected", () => {
    expect(stepBack(onboardingProgress(freshState(NOW), facts()), NOW)).toEqual({ problem: "This is the first step." })
    expect(stepBack(onboardingProgress(freshState(NOW), facts({ key: { state: "stored", prefix: "Agentaaa" } })), NOW)).toEqual({
      problem: "Your Candle key is connected. Carry on from here.",
    })
  })
})

describe("through a core, across restarts without reading external credential stores", () => {
  const running: { core: RunningCore; clients: TestClient[] }[] = []
  afterEach(async () => {
    for (const r of running.splice(0)) {
      for (const c of r.clients) c.close()
      await r.core.stop("test")
    }
  })

  function plantedMachine() {
    const home = mkdtempSync(join(tmpdir(), "chrn-onb-home-"))
    const canaries = ["CANARY-cli-profile", "CANARY-keychain", "CANARY-claude", "CANARY-codex", "CANARY-grok", "CANARY-opencode", "CANARY-pi", "CANARY-env"]
    const plant = (path: string, text: string) => {
      mkdirSync(join(home, path, ".."), { recursive: true })
      writeFileSync(join(home, path), text, { mode: 0o600 })
    }
    plant(".config/candle/config.json", JSON.stringify({ profiles: { production: { apiKey: canaries[0] } }, activeProfile: "production" }))
    plant("Library/Keychains/login.keychain-db", canaries[1]!)
    plant(".claude/.credentials.json", JSON.stringify({ token: canaries[2] }))
    plant(".codex/auth.json", JSON.stringify({ token: canaries[3] }))
    plant(".grok/auth.json", JSON.stringify({ token: canaries[4] }))
    plant(".local/share/opencode/auth.json", JSON.stringify({ token: canaries[5] }))
    plant(".pi/agent/auth.json", JSON.stringify({ token: canaries[6] }))
    plant(".env", `CANDLE_API_KEY=${canaries[7]}\n`)
    const harness = join(home, "harness")
    mkdirSync(harness)
    const cliDir = mkdtempSync(join(tmpdir(), "chrn-onb-cli-"))
    return { home, harness, cliDir, canaries }
  }

  async function boot(m: { home: string; harness: string; cliDir: string }, clock: { now: number }) {
    const p: Paths = paths({ CANDLE_HARNESS_HOME: m.harness })
    const candle = await fakeCandle()
    const onDisk = existsSync(p.configFile) ? parseConfig(readFileSync(p.configFile, "utf8"), p.configFile, { setup: true }).config : undefined
    const base = testConfig(candle, { agents: onDisk?.agents ?? {}, activeAgent: onDisk?.activeAgent ?? "" })
    const core = await startCore({ paths: p, config: base, env: { ...process.env, HOME: m.home, CANDLE_CONFIG_DIR: m.cliDir }, headless: true, now: () => clock.now })
    await core.candleReady
    const view = await connectTestClient(p.socket)
    const hello = await view.request("core.hello", { protocol: PROTOCOL_VERSION, token: (await readViewToken(p.viewToken))!, clientName: "test" })
    if (hello.error) throw new Error(JSON.stringify(hello.error))
    running.push({ core, clients: [view] })
    const get = async () => (await view.request("onboarding.get", {})).result as OnboardingView
    return { p, core, view, get }
  }

  test("exploration and key connection survive restarts with zero canary leakage", async () => {
    const m = plantedMachine()
    const clock = { now: NOW }
    writeFileSync(join(m.cliDir, "fake-cli.json"), JSON.stringify({ vault: { missing: true }, authStatus: { exit: 1, body: { ok: false, code: "NOT_SIGNED_IN" } } }))

    let c = await boot(m, clock)
    expect((await c.get()).at).toBe("connect")
    await c.view.request("onboarding.fundLater", {})
    expect(modeOf(c.p.onboarding)).toBe(0o600)
    expect((await c.get()).at).toBe("done")
    for (const r of running.splice(0)) {
      for (const cl of r.clients) cl.close()
      await r.core.stop("restart")
    }

    expect(await storeNewAgentKey(paths({ CANDLE_HARNESS_HOME: m.harness }), "agent-a", prefixedKey("Agentaaa"))).toEqual({ ok: true, prefix: "Agentaaa" })
    c = await boot(m, clock)
    const after = await c.get()
    expect(after.at).toBe("done")
    expect(after.facts.key).toEqual({ state: "stored", prefix: "Agentaaa" })
    const again = (await c.view.request("onboarding.get", { again: true })).result as OnboardingView
    expect(again.state.passed).toEqual([])

    const kept = [readFileSync(c.p.onboarding, "utf8"), readFileSync(c.p.journal, "utf8"), ...c.view.frames]
    for (const canary of m.canaries) for (const text of kept) expect(text).not.toContain(canary)
  }, 30_000)

  test("onboarding.ts opens only its own state file and reads no credential stores", () => {
    const src = readFileSync(join(import.meta.dir, "onboarding.ts"), "utf8").split("\n").filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/**")).join("\n")
    for (const word of ["homedir", "process.env", "keychain", ".claude", ".codex", ".grok", "opencode/auth", ".pi/", "config.json", ".env"]) expect(`${word}: ${src.includes(word)}`).toBe(`${word}: false`)
    expect(src.match(/readFile\(|writeFile\(/g)).toHaveLength(2)
    expect(readdirSync(import.meta.dir)).toContain("onboarding.ts")
  })
})
