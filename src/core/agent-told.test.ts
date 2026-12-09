// What the agent is told holds to what the Candle Harness does: every trade runs live after the person's
// press, so no text the agent is given says paper mode can be on, and a trade marked paper is refused.
import { afterAll, afterEach, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { AGENT_KEY, cleanupHomes, startTestCore, type TestCore, until } from "../../test/core-fixture"
import { startFakeHacc } from "../../test/fake-hacc"
import { barePrompt, traderPrompt } from "../engine/prompt"
import { SHIM_INSTRUCTIONS } from "../mcp/shim"

const cores: TestCore[] = []
const stops: (() => void)[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
  for (const stop of stops.splice(0)) stop()
})
afterAll(cleanupHomes)

/**
 * Words that say the Candle Harness, a bot or a trigger can be on paper, or live as one choice of two. Candle's own
 * skills (skills/, build-skills/) are copied unchanged from Candle, so they're Candle's to say.
 */
const PAPER_STATE = /\bpaper[- ]mode\b|\blive mode\b|\bpaper form\b|\b(in|on) paper\b|\bpaper or live\b|\bpaper (bot|trigger)s?\b|\bpaper-trade\b|\bis a paper trade\b|\bswitches modes\b/i

test("nothing the agent is told says paper mode can be on, and a trade marked paper is still refused", async () => {
  const hacc = startFakeHacc({ keys: [AGENT_KEY] })
  stops.push(() => hacc.stop())
  const c = await startTestCore({ haccHost: hacc.url }, { config: { hacc: { enabled: true } }, candle: { momentum: { tier: "max" } } })
  cores.push(c)
  const view = await c.view()
  await until(() => c.core.plans.planFor("momentum").plan === "max")
  const { client } = await c.harness(view)
  const tools = ((await client.request("tools.list", {})).result as { tools: { name: string }[] }).tools
  const skills = join(import.meta.dir, "../../skills-harness")
  const prompt = { agent: "momentum", researchDir: "/research", stepCap: 30, triggers: true, data: "hacc's data tools" }
  const told: Record<string, string> = {
    shim: SHIM_INSTRUCTIONS,
    trader: traderPrompt(prompt),
    bare: barePrompt(prompt),
    ...Object.fromEntries(tools.map((t) => [t.name, JSON.stringify(t)])),
    ...Object.fromEntries(readdirSync(skills).map((name) => [name, readFileSync(join(skills, name, "SKILL.md"), "utf8")])),
  }
  expect(tools.length).toBeGreaterThan(50)
  expect(Object.entries(told).filter(([, words]) => PAPER_STATE.test(words)).map(([where, words]) => `${where}: ${PAPER_STATE.exec(words)![0]}`)).toEqual([])

  const marked = await client.request("tools.call", { name: "candle_trade", args: { mint: "MoonFake11111111111111111111111111111111111", side: "buy", amount: "0.1", paper: true } })
  expect(JSON.stringify(marked)).toContain("PAPER_REMOVED")
  expect(c.core.cards.list()).toEqual([])
})
