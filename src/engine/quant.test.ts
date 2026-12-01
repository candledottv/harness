// Tests for the built-in Quant engine: zero external installs required, routes signals, 7-day replays,
// P&L, and trade card proposals through the real MCP client interface.
import { describe, expect, test } from "bun:test"
import type { EngineEvent } from "./events"
import { extractQuantRequest, quantEngine, type QuantMcpClient } from "./quant"
import type { EngineTurn } from "./engine"

const turnBase: EngineTurn = {
  prompt: "",
  systemPrompt: "Quant system prompt",
  researchDir: "/tmp/research",
  mcpConfig: "/tmp/mcp.json",
  mcp: { command: "candle-harness", args: ["mcp", "--token-file", "/tmp/tok"], env: {} },
  env: {},
  workDir: "/tmp/work",
}

async function collect(events: AsyncIterable<EngineEvent>): Promise<EngineEvent[]> {
  const out: EngineEvent[] = []
  for await (const e of events) out.push(e)
  return out
}

describe("built-in Quant engine", () => {
  test("check, signedIn, and models work built-in without external binaries or credentials", async () => {
    const q = quantEngine()
    expect(q.id).toBe("quant")
    expect(q.label).toBe("Quant")
    expect(await q.check({})).toMatchObject({ ok: true })
    expect(await q.signedIn!({})).toBe(true)
    const models = await q.models({})
    expect(models).toEqual([{ id: "quant-built-in", label: "Built-in Quant", isDefault: true }])
  })

  test("extracts the latest user request cleanly across session headers and conversation records", () => {
    expect(
      extractQuantRequest(
        "It's 10:00 on Tue 27 Oct 2026 on this machine (UTC).\n\nWhat has gone through the Candle Harness lately\n\nWhat signals are hot on SOL?",
      ),
    ).toBe("What signals are hot on SOL?")
    expect(
      extractQuantRequest(
        "<conversation>\nPerson: hi\nYou: hello\n</conversation>\n\nThe person now says:\nRun a 7-day replay on confluence",
      ),
    ).toBe("Run a 7-day replay on confluence")
  })

  test("answers one-word health checks directly without opening MCP", async () => {
    let connected = false
    const q = quantEngine({
      connectMcp: async () => {
        connected = true
        throw new Error("should not connect")
      },
    })
    const events = await collect(q.start({ ...turnBase, prompt: "Reply with the single word: ok" }).events)
    expect(connected).toBe(false)
    expect(events).toEqual([
      { type: "model", model: "quant-built-in" },
      { type: "text", delta: "ok" },
      { type: "done", text: "ok" },
    ])
  })

  test("routes Candle Intelligence signal, 7-day replay, and card trade calls through MCP", async () => {
    const calls: { name: string; args?: Record<string, unknown> }[] = []
    let closed = false
    const client: QuantMcpClient = {
      async listTools() {
        return {
          tools: [
            { name: "hacc_signals", inputSchema: { properties: { view: { enum: ["tape"] } } } },
            { name: "hacc_lab", inputSchema: { properties: { view: { enum: ["run_replay", "replays"] } } } },
            { name: "candle_trade", inputSchema: {} },
          ],
        }
      },
      async callTool({ name, arguments: args }) {
        calls.push({ name, ...(args ? { args } : {}) })
        if (name === "hacc_signals") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  signals: [{ symbol: "MOON", mint: "MoonFake11111111111111111111111111111111111", pattern: "confluence", mcap_usd: 250000 }],
                }),
              },
            ],
          }
        }
        if (name === "hacc_lab") {
          return {
            content: [{ type: "text", text: JSON.stringify({ jobId: 42, verdict: "pass", trades: 6, pnlUsd: 18.4, drawdownPct: 4.2 }) }],
          }
        }
        return {
          isError: true,
          content: [{ type: "text", text: JSON.stringify({ success: false, cardId: "card_abc", error: { code: "APPROVAL_REQUIRED", message: "Approve in card" } }) }],
        }
      },
      async close() {
        closed = true
      },
    }

    const q = quantEngine({ connectMcp: async () => client, now: () => Date.UTC(2026, 10, 29, 0, 0, 0) })
    const sigEvents = await collect(q.start({ ...turnBase, prompt: "Show top signals on Robinhood Hood" }).events)
    expect(calls[0]).toEqual({ name: "hacc_signals", args: { view: "tape", limit: 8, chain: "hood" } })
    expect(sigEvents.at(-1)).toMatchObject({ type: "done", text: expect.stringContaining("MOON") })
    expect(closed).toBe(true)

    const replayEvents = await collect(q.start({ ...turnBase, prompt: "Run a 7-day replay for confluence" }).events)
    expect(calls[1]).toEqual({
      name: "hacc_lab",
      args: {
        view: "run_replay",
        definition: { chain: "solana", entry: { source: "pattern", pattern: "confluence" }, exit: { take_profit_pct: 50, stop_loss_pct: 25 } },
        from: "2026-11-22T00:00:00.000Z",
        to: "2026-11-29T00:00:00.000Z",
      },
    })
    expect(replayEvents.at(-1)).toMatchObject({
      type: "done",
      text: expect.stringContaining("7-day replay (illustrative, costs included): verdict pass, 6 trades, P&L +$18.40, drawdown 4.2%."),
    })

    const tradeEvents = await collect(
      q.start({ ...turnBase, prompt: "buy $25 MoonFake11111111111111111111111111111111111" }).events,
    )
    expect(calls[2]!.name).toBe("candle_trade")
    expect(calls[2]!.args).toMatchObject({ mint: "MoonFake11111111111111111111111111111111111", side: "buy", amountUsd: "25" })
    expect(tradeEvents.at(-1)).toMatchObject({ type: "done", text: expect.stringContaining("card_abc") })
  })
})
