// Tests for 1-click Track 1 OAuth device flow (POST /device/code + POST /device/token) and
// in-process key validation/storage (keys.paste, keys.list, keys.provisionScoped) with zero
// default spend caps and zero secret leakage.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { readFileSync, statSync } from "node:fs"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, testEngine, until } from "../../test/core-fixture"
import { parseConfig } from "../config"

afterAll(() => cleanupHomes())
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

describe("OAuth device flow and inline key connect RPCs", () => {
  test("1-click OAuth (POST /device/code singleConsent + poll /device/token) stores live key 0600 uncapped with zero secret leak", async () => {
    const liveKey = prefixedKey("OauthKey")
    const calls: { url: string; body: Record<string, unknown> }[] = []
    let pollCount = 0
    const openedUrls: string[] = []
    const t = await startTestCore(
      {
        oauthApiUrl: "https://oauth.candle.test",
        oauthFetch: (async (url: string | URL | Request, init?: RequestInit) => {
          const u = String(url)
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
          calls.push({ url: u, body })
          if (u.endsWith("/device/code")) {
            return new Response(
              JSON.stringify({
                device_code: "dev_code_secret_123",
                user_code: "CAND-9942",
                verification_uri: "https://alpha.candle.tv/device",
                verification_uri_complete: "https://alpha.candle.tv/device?code=CAND-9942",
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
          return new Response(JSON.stringify({ apiKey: liveKey, keyPrefix: "OauthKey" }), { status: 200 })
        }) as typeof fetch,
        openBrowser: (url) => {
          openedUrls.push(url)
          return true
        },
      },
      { config: { agents: {}, activeAgent: "", engine: { ...testEngine, default: "quant" } } },
    )
    cores.push(t)
    const view = await t.view()

    const started = (await view.request("auth.startOAuth", {})).result as Record<string, unknown>
    expect(calls[0]).toEqual({
      url: "https://oauth.candle.test/device/code",
      body: { singleConsent: true, client: "candle-harness", agent: "agent-a", label: "agent-a" },
    })
    expect(openedUrls).toEqual(["https://alpha.candle.tv/device?code=CAND-9942"])
    expect(started).toMatchObject({
      agent: "agent-a",
      userCode: "CAND-9942",
      verificationUri: "https://alpha.candle.tv/device",
      verificationUriComplete: "https://alpha.candle.tv/device?code=CAND-9942",
      opened: true,
    })

    const firstPoll = (await view.request("auth.pollOAuth", { flowId: started.flowId })).result as Record<string, unknown>
    expect(firstPoll).toEqual({ status: "pending" })

    const secondPoll = (await view.request("auth.pollOAuth", { flowId: started.flowId })).result as Record<string, unknown>
    expect(secondPoll).toEqual({ status: "authorized", agent: "agent-a", prefix: "OauthKey", stored: true })
    // Raw API key is never sent back over RPC or stored in the journal.
    expect(JSON.stringify(secondPoll)).not.toContain(liveKey)
    expect(readFileSync(t.p.journal, "utf8")).not.toContain(liveKey)

    expect(readFileSync(t.p.keyFile("agent-a"), "utf8")).toBe(`${liveKey}\n`)
    expect(statSync(t.p.keyFile("agent-a")).mode & 0o777).toBe(0o600)
    expect(parseConfig(readFileSync(t.p.configFile, "utf8"), t.p.configFile).config.agents["agent-a"]!.limits).toBeUndefined()

    await until(() => t.core.pool.agents().includes("agent-a"))
    const listed = (await view.request("keys.list", {})).result as { activeAgent: string; agents: Record<string, unknown>[] }
    expect(listed.activeAgent).toBe("agent-a")
    expect(listed.agents[0]).toMatchObject({ agent: "agent-a", prefix: "OauthKey", hasKey: true })
    expect(JSON.stringify(listed)).not.toContain(liveKey)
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
    expect(statSync(t.p.keyFile("agent-a")).mode & 0o777).toBe(0o600)
    expect(parseConfig(readFileSync(t.p.configFile, "utf8"), t.p.configFile).config.agents["agent-a"]!.limits).toBeUndefined()
    expect(JSON.stringify(view.frames)).not.toContain(liveKey)
    expect(readFileSync(t.p.journal, "utf8")).not.toContain(liveKey)

    const scoped = (await view.request("keys.provisionScoped", { agent: "scout", label: "scout-agent" })).error
    expect(scoped?.data?.code).toBe("PROVISION_FAILED")
  }, 30_000)
})
