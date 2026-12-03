// Tests for Sign in with Candle (Candle's device routes, faked by test/fake-device-api.ts) and
// in-process key validation/storage (keys.paste, keys.list, keys.provisionScoped) with zero
// default spend caps and zero secret leakage.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, testEngine, until } from "../../test/core-fixture"
import type { TestClient } from "../../test/core-test-client"
import { DEVICE_API, DEVICE_CODE, DEVICE_TOKEN, DEVICE_USER_CODE, DEVICE_VERIFICATION_URI, type DeviceAnswer, fakeDeviceApi, type FakeDeviceApi } from "../../test/fake-device-api"
import { parseConfig } from "../config"
import type { CoreOptions } from "./core-main"
import { pollOAuthDeviceToken, startOAuthDeviceFlow } from "./oauth"
import { TMP } from "../../test/tmp"
import { modeOf } from "../../test/mode"

afterAll(() => cleanupHomes())
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

describe("OAuth device flow and inline key connect RPCs", () => {
  const signIn = async (api: FakeDeviceApi, opts: Partial<CoreOptions> = {}) => {
    const t = await startTestCore({ oauthApiUrl: DEVICE_API, oauthFetch: api.fetch, openBrowser: () => true, ...opts }, { config: { agents: {}, activeAgent: "", engine: { ...testEngine, default: "quant" } } })
    cores.push(t)
    return { t, view: await t.view() }
  }
  const filesUnder = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []))
  const expectNeverSeen = (t: TestCore, view: TestClient, secrets: string[], keptIn?: string) => {
    const sent = JSON.stringify(view.frames)
    for (const secret of secrets) expect(sent).not.toContain(secret)
    // fake-candle-seen.json is the fake Candle's own record of the environment it was given, the agent's key with it.
    for (const file of filesUnder(dirname(t.p.stateDir)).filter((f) => !f.endsWith("fake-candle-seen.json"))) {
      const bytes = readFileSync(file)
      for (const secret of secrets) expect({ file, holds: bytes.includes(secret) }).toEqual({ file, holds: file === keptIn })
    }
  }

  test("Sign in with Candle stores the nested live key 0600 and uncapped, and the device token and code are seen nowhere", async () => {
    const liveKey = prefixedKey("OauthKey")
    const openedUrls: string[] = []
    const api = fakeDeviceApi(["authorization_pending", "slow_down", { key: liveKey }])
    const { t, view } = await signIn(api, {
      openBrowser: (url) => {
        openedUrls.push(url)
        return true
      },
    })

    const started = (await view.request("auth.startOAuth", { clientName: "Desktop app" })).result as Record<string, unknown>
    expect(api.calls[0]).toEqual({ url: "https://oauth.candle.test/api/v1/agent/device/code", body: { singleConsent: true, clientName: "Desktop app" } })
    expect(openedUrls).toEqual([DEVICE_VERIFICATION_URI])
    expect(started).toEqual({
      flowId: expect.any(String),
      agent: "agent-a",
      userCode: DEVICE_USER_CODE,
      verificationUri: DEVICE_VERIFICATION_URI,
      verificationUriComplete: DEVICE_VERIFICATION_URI,
      expiresIn: 600,
      interval: 5,
      opened: true,
    })

    const poll = async () => (await view.request("auth.pollOAuth", { flowId: started.flowId })).result as Record<string, unknown>
    expect(await poll()).toEqual({ status: "pending" })
    expect(api.calls[1]).toEqual({ url: "https://oauth.candle.test/api/v1/agent/device/token", body: { deviceCode: DEVICE_CODE } })
    expect(await poll()).toEqual({ status: "pending", slowDown: true })
    expect(await poll()).toEqual({ status: "authorized", agent: "agent-a", prefix: "OauthKey", stored: true })

    expect(readFileSync(t.p.keyFile("agent-a"), "utf8")).toBe(`${liveKey}\n`)
    expect(modeOf(t.p.keyFile("agent-a"))).toBe(0o600)
    expect(parseConfig(readFileSync(t.p.configFile, "utf8"), t.p.configFile).config.agents["agent-a"]!.limits).toBeUndefined()

    await until(() => t.core.pool.agents().includes("agent-a"))
    const listed = (await view.request("keys.list", {})).result as { activeAgent: string; agents: Record<string, unknown>[] }
    expect(listed.activeAgent).toBe("agent-a")
    expect(listed.agents[0]).toMatchObject({ agent: "agent-a", prefix: "OauthKey", hasKey: true })
    expectNeverSeen(t, view, [DEVICE_TOKEN, DEVICE_CODE])
    expectNeverSeen(t, view, [liveKey], t.p.keyFile("agent-a"))
  }, 30_000)

  test("an approval that makes no key ends the sign-in in Candle's words, and keeps nothing", async () => {
    const api = fakeDeviceApi([{ apiKeyError: "You are at the active key limit; revoke one first" }])
    const { t, view } = await signIn(api)
    const { flowId } = (await view.request("auth.startOAuth", {})).result as { flowId: string }
    expect((await view.request("auth.pollOAuth", { flowId })).result).toEqual({ status: "denied", message: "You are at the active key limit; revoke one first" })
    expect((await view.request("auth.pollOAuth", { flowId })).error?.data?.code).toBe("UNKNOWN_OAUTH_FLOW")
    expect(existsSync(t.p.keyFile("agent-a"))).toBe(false)
    expectNeverSeen(t, view, [DEVICE_TOKEN, DEVICE_CODE])
  }, 30_000)

  test("a poll that overlaps a slow exchange waits for its key, and Candle is asked once", async () => {
    const api = fakeDeviceApi([{ key: prefixedKey("SlowKey1") }])
    const held = Promise.withResolvers<void>()
    api.gate = held.promise
    const { t, view } = await signIn(api)
    const other = await t.view()
    const { flowId } = (await view.request("auth.startOAuth", {})).result as { flowId: string }
    const first = view.request("auth.pollOAuth", { flowId })
    await until(() => api.calls.length === 2)
    expect((await other.request("auth.pollOAuth", { flowId })).result).toEqual({ status: "pending" })
    held.resolve()
    expect((await first).result).toMatchObject({ status: "authorized", prefix: "SlowKey1" })
    expect(api.calls).toHaveLength(2)
  }, 30_000)

  test("the device routes' other answers end the sign-in, or say why it can't start, in Candle's words", async () => {
    const poll = (answers: DeviceAnswer[]) => pollOAuthDeviceToken({ apiUrl: DEVICE_API, deviceCode: DEVICE_CODE, fetchFn: fakeDeviceApi(answers).fetch })
    expect(await poll(["access_denied"])).toMatchObject({ status: "denied" })
    expect(await poll(["expired_token"])).toMatchObject({ status: "expired" })
    expect(await poll([])).toMatchObject({ status: "expired", message: expect.stringContaining("already used") })
    await expect(startOAuthDeviceFlow({ apiUrl: DEVICE_API, clientName: "candle-desktop", fetchFn: fakeDeviceApi([]).fetch })).rejects.toThrow('clientName may not contain "candle"')
  })

  // Windows opens with System32's rundll32, which is always there: run there, this would open the browser.
  test.skipIf(process.platform === "win32")("a browser opener that's missing or can't run is reported as not opened, and the core goes on", async () => {
    const bin = mkdtempSync(join(TMP, "chrn-opener-"))
    try {
      const { view } = await signIn(fakeDeviceApi([]), { openBrowser: undefined, env: { ...process.env, PATH: bin } })
      const opened = async () => ((await view.request("auth.startOAuth", {})).result as { opened: boolean }).opened
      expect(await opened()).toBe(false)
      for (const name of ["open", "xdg-open"]) writeFileSync(join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o644 })
      expect(await opened()).toBe(false)
      for (const name of ["open", "xdg-open"]) chmodSync(join(bin, name), 0o755)
      expect(await opened()).toBe(true)
      expect((await view.request("core.status", {})).error).toBeUndefined()
    } finally {
      rmSync(bin, { recursive: true, force: true })
    }
  }, 30_000)

  test("keys.paste rejects cndl_test_ keys with a plain message, stores cndl_live_ keys uncapped at 0600, and hot-loads agent", async () => {
    const testKey = ["cndl", "test", `TestKey1${"a".repeat(35)}`].join("_")
    const liveKey = prefixedKey("PasteLiv")
    const t = await startTestCore({}, { config: { agents: {}, activeAgent: "" } })
    cores.push(t)
    const view = await t.view()

    const refusedTest = await view.request("keys.paste", { key: testKey })
    expect(refusedTest.error).toMatchObject({ data: { code: "TEST_KEY" }, message: expect.stringContaining("cndl_test_") })

    const badFormat = await view.request("keys.paste", { key: "not-a-valid-key" })
    expect(badFormat.error).toMatchObject({ data: { code: "INVALID_FORMAT" } })

    const ok = (await view.request("keys.paste", { key: `  ${liveKey}  ` })).result as Record<string, unknown>
    expect(ok).toEqual({ ok: true, agent: "agent-a", prefix: "PasteLiv", stored: true })
    expect(readFileSync(t.p.keyFile("agent-a"), "utf8")).toBe(`${liveKey}\n`)
    expect(modeOf(t.p.keyFile("agent-a"))).toBe(0o600)
    expect(parseConfig(readFileSync(t.p.configFile, "utf8"), t.p.configFile).config.agents["agent-a"]!.limits).toBeUndefined()
    expect(JSON.stringify(view.frames)).not.toContain(liveKey)
    expect(readFileSync(t.p.journal, "utf8")).not.toContain(liveKey)

    const scoped = (await view.request("keys.provisionScoped", { agent: "scout", label: "scout-agent" })).error
    expect(scoped?.data?.code).toBe("PROVISION_FAILED")
  }, 30_000)
})
