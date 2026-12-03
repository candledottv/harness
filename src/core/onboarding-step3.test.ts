// Connect Candle setup through a core: storing an uncapped agent key, optional limits opt-in,
// immediate zero-wall exploration into 1 Research, and remembering the exploration choice on restart.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, until } from "../../test/core-fixture"
import { parseConfig } from "../config"
import { viewOpening } from "../main"
import { recordAgentLimits, storeNewAgentKey } from "../setup/key-add"
import { freeAgentName, type OnboardingView } from "../setup/onboarding"
import type { Card } from "./cards"
import { METHOD_ROLES } from "./server"
import { PANES } from "../../test/panes"

afterAll(() => cleanupHomes())
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

const SIGNED = { exit: 0, body: { profile: "candle-harness", account: "WalletFake111111111111111111111111111111111", rows: [{ check: "Device token", state: "PASS" }] } }

async function setupCore(opts: { straightIn?: boolean } = {}) {
  const cliDir = mkdtempSync(join(tmpdir(), "chrn-onb-step3-cli-"))
  const profileList = [{ name: "candle-harness", active: true, account: "WalletFake111111111111111111111111111111111", cachedAge: "1m", apiUrl: "https://api.candle.example", keyPrefix: "Ownerkey", rpcHost: null }]
  writeFileSync(join(cliDir, "fake-cli.json"), JSON.stringify({ vault: { missing: true }, keysCreate: { prefix: "Agentaaa" }, authKeyPrefix: "Ownerkey", authStatus: SIGNED, profileList }))
  const t = await startTestCore(
    { env: { ...process.env, CANDLE_CONFIG_DIR: cliDir } },
    {
      config: { agents: {}, activeAgent: "" },
      before: (p) => {
        rmSync(p.keyFile("momentum"))
        rmSync(p.keyFile("swing"))
        const at = new Date().toISOString()
        writeFileSync(p.onboarding, JSON.stringify({ version: 1, startedAt: at, updatedAt: at, straightIn: opts.straightIn === true, passed: [] }), { mode: 0o600 })
      },
    },
  )
  cores.push(t)
  const view = await t.view()
  await view.request("subscribe", { topics: ["onboarding"] })
  const get = async () => (await view.request("onboarding.get", { straightIn: opts.straightIn === true })).result as OnboardingView
  const set = async (params: Record<string, unknown>) => {
    const r = await view.request("onboarding.set", params)
    if (r.error) throw new Error(r.error.message)
    return r.result as OnboardingView
  }
  const pane = async (argv: string[], report: Record<string, unknown>, before?: () => Promise<void>) => {
    const r = (await view.request("cli.run", { argv })).result as { kind: string; ticket: string; ticketId: string; card: Card }
    expect(r.kind).toBe("pane")
    await view.request("pane.spawned", { ticketId: r.ticketId, pid: process.pid })
    const { client } = await t.hello(r.ticket)
    const redeemed = (await client.request("pane.redeem")).result as { steps: { stage: string; argv: string[] }[] }
    await before?.()
    const reported = (await client.request("pane.report", { stage: "command", exit: 0, ...report })).result as { words: string }
    return { card: r.card, redeemed, reported }
  }
  return { t, view, get, set, pane }
}

describe("single Connect Candle setup through a core", () => {
  test.skipIf(!PANES)("storing a key via keys create completes onboarding uncapped, and opt-in limits can be recorded later", async () => {
    const s = await setupCore()
    await s.set({ agent: "agent-a" })
    expect((await s.get()).at).toBe("connect")

    const made = await s.pane(["keys", "create", "--label", "agent-a", "--tx-limit", "50", "--reset", "daily"], { captured: { prefix: "Agentaaa", agent: "agent-a", stored: true } }, async () => {
      expect(await storeNewAgentKey(s.t.p, "agent-a", prefixedKey("Agentaaa"))).toEqual({ ok: true, prefix: "Agentaaa" })
    })
    expect(made.reported.words).toBe("made agent-a (key Agentaaa…): it's in the Agents list now.")
    await until(() => s.t.core.pool.agents().includes("agent-a"))

    const v = await s.get()
    expect(v.at).toBe("done")
    expect(v.facts.key).toEqual({ state: "stored", prefix: "Agentaaa" })
    expect(v.state.finishedAt).toBeDefined()

    // New agent has NO default spend cap until opted in.
    expect(parseConfig(readFileSync(s.t.p.configFile, "utf8"), s.t.p.configFile).config.agents["agent-a"]!.limits).toBeUndefined()

    const refused = await s.view.request("onboarding.limits", { perTradeUsd: 60, perDayUsd: 50 })
    expect(refused.error?.data?.code).toBe("LIMITS_NOT_RECORDED")
    await s.view.request("onboarding.limits", { perTradeUsd: 5, perDayUsd: 25 })
    expect(parseConfig(readFileSync(s.t.p.configFile, "utf8"), s.t.p.configFile).config.agents["agent-a"]!.limits).toEqual({ perTradeUsd: 5, perDayUsd: 25 })
    const status = (await s.view.request("core.status", {})).result as { agents: { name: string; limits?: unknown }[] }
    expect(status.agents.find((a) => a.name === "agent-a")!.limits).toEqual({ perTradeUsd: 5, perDayUsd: 25 })
  }, 30_000)

  test("explore immediately exits Connect Candle without requiring a key and persists across restarts", async () => {
    const s = await setupCore()
    expect((await s.get()).at).toBe("connect")
    expect(viewOpening(s.t.p).onboarding).toBeDefined()

    const explored = (await s.view.request("onboarding.fundLater", {})).result as OnboardingView
    expect(explored.at).toBe("done")
    expect(explored.state.explored).toBe(true)
    expect(explored.state.finishedAt).toBeDefined()
    expect(viewOpening(s.t.p).onboarding).toBeUndefined()
  }, 30_000)

  test("limits and exploration are view-only methods", async () => {
    for (const m of ["onboarding.limits", "onboarding.fundLater", "auth.startOAuth", "auth.pollOAuth", "keys.paste", "keys.list", "keys.provisionScoped"]) {
      expect(METHOD_ROLES[m]).toEqual({ view: "yes", harness: "no" })
    }
    const s = await setupCore()
    expect((await s.view.request("onboarding.limits", { perTradeUsd: 5, perDayUsd: 25 })).error?.data?.code).toBe("NO_AGENT_YET")
  }, 30_000)
})

describe("optional limits and free agent naming in config.toml", () => {
  test("recordAgentLimits updates existing tables or inserts into uncapped agents, leaving other tables untouched", async () => {
    const home = mkdtempSync(join(tmpdir(), "chrn-onb-limits-"))
    const p = { configFile: join(home, "config.toml") } as Parameters<typeof recordAgentLimits>[0]
    const text = `[agents.agent-a]\n# a note\n[agents.agent-a.limits]\nperTradeUsd = 10\nperDayUsd = 50 # mine\n\n[agents.agent-b]\n\n[agents.agent-d]\n[agents.agent-d.limits]\nperTradeUsd = 10\nperDayUsd = 50\n`
    writeFileSync(p.configFile, text)
    expect(await recordAgentLimits(p, "agent-a", { perTradeUsd: 2.5, perDayUsd: 20 })).toEqual({ ok: true, wrote: true })
    expect(readFileSync(p.configFile, "utf8")).toContain("perTradeUsd = 2.5\nperDayUsd = 20")
    expect(await recordAgentLimits(p, "agent-a", { perTradeUsd: 2.5, perDayUsd: 20 })).toEqual({ ok: true, wrote: false })
    // Uncapped agent-b gets [agents.agent-b.limits] inserted cleanly.
    expect(await recordAgentLimits(p, "agent-b", { perTradeUsd: 5, perDayUsd: 25 })).toEqual({ ok: true, wrote: true })
    expect(readFileSync(p.configFile, "utf8")).toContain("[agents.agent-b.limits]\nperTradeUsd = 5\nperDayUsd = 25")
    expect(await recordAgentLimits(p, "agent-c", { perTradeUsd: 1, perDayUsd: 2 })).toEqual({ ok: false, why: "config.toml has no [agents.agent-c.limits] table" })
    expect((await recordAgentLimits(p, "agent-a", { perTradeUsd: 0.001, perDayUsd: 2 })).ok).toBe(false)
    expect(readFileSync(p.configFile, "utf8")).toContain("[agents.agent-d.limits]\nperTradeUsd = 10\nperDayUsd = 50")
  })

  test("the name offered: agent-a, then the next free one", () => {
    expect(freeAgentName(new Set())).toBe("agent-a")
    expect(freeAgentName(new Set(["agent-a", "agent-b"]))).toBe("agent-c")
  })
})
