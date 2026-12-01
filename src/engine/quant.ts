// The built-in Quant engine: runs directly over the Candle MCP shim without requiring an external
// coding harness installation, preserving every gate, limit, and hash-bound approval card.
import { randomUUID } from "node:crypto"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { type ChainSlug, SOLANA_ADDRESS_SOURCE } from "../shared/chains"
import { VERSION } from "../version"
import { type Engine, type EngineCheck, type EngineModel, type EngineTurn } from "./engine"
import { type EngineEvent, sourceOf, type Turn } from "./events"

export const QUANT_DEFAULT_MODEL = "quant-built-in"

export interface QuantToolDef {
  name: string
  description?: string
  inputSchema?: Record<string, unknown>
}

export interface QuantMcpClient {
  listTools(): Promise<{ tools: QuantToolDef[] }>
  callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{ content?: unknown; isError?: boolean }>
  close(): Promise<void>
}

export interface QuantEngineOptions {
  /** Override MCP client creation (used by unit tests). */
  connectMcp?: (turn: EngineTurn) => Promise<QuantMcpClient>
  /** Clock for deterministic 7-day replay bounds in tests. */
  now?: () => number
}

function defaultConnectMcp(turn: EngineTurn): Promise<QuantMcpClient> {
  const client = new Client({ name: "candle-quant", version: VERSION })
  const transport = new StdioClientTransport({
    command: turn.mcp.command,
    args: turn.mcp.args,
    env: { ...turn.env, ...turn.mcp.env },
    stderr: "pipe",
  })
  return client.connect(transport).then(() => ({
    listTools: async () => {
      const res = await client.listTools()
      return { tools: res.tools as QuantToolDef[] }
    },
    callTool: async (params) => {
      const res = await client.callTool(params)
      return { content: res.content, isError: res.isError === true }
    },
    close: () => client.close().catch(() => {}),
  }))
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") return content
  if (Array.isArray(content)) {
    return content
      .map((item) => (item && typeof item === "object" && "text" in item ? String((item as { text: unknown }).text) : JSON.stringify(item)))
      .join("\n")
  }
  return JSON.stringify(content ?? "")
}

/** Pulls the person's latest request out of a full runner prompt (ignoring earlier conversation and session headers). */
export function extractQuantRequest(prompt: string): string {
  const convEnd = prompt.indexOf("</conversation>")
  const tail = convEnd >= 0 ? prompt.slice(convEnd + "</conversation>".length).trim() : prompt
  const nowMatch = /(?:^|\n)The person now says(?:, from outside the Candle Harness[^:\n]*)?:?\n([\s\S]+)$/.exec(tail)
  if (nowMatch) return nowMatch[1]!.trim()
  const triggerMatch = /<trigger-fired>\n([\s\S]+?)\n<\/trigger-fired>/.exec(tail)
  if (triggerMatch) return triggerMatch[1]!.trim()
  const blocks = tail.split(/\n\n+/).map((b) => b.trim()).filter(Boolean)
  // Session headers begin with fixed prefixes from core-main / transcript / memory; user message sits at the end.
  let idx = 0
  while (idx < blocks.length - 1) {
    const b = blocks[idx]!
    const isCoreHeader =
      /^It's \d{2}:\d{2} on /.test(b) ||
      /^What has gone through the Candle Harness/.test(b) ||
      /^Your (?:Hacc|Candle) replays/.test(b) ||
      /^Your memory/.test(b) ||
      /^You have no memory yet/.test(b) ||
      b.startsWith("<memory>") ||
      /^The person picked\b/.test(b) ||
      /^Active wallets?:/.test(b) ||
      /^\d{4}-\d{2}-\d{2}, UTC:/.test(b)
    if (!isCoreHeader) break
    idx++
  }
  return blocks.slice(idx).join("\n\n").trim() || tail.trim()
}

interface PlannedCall {
  name: string
  args: Record<string, unknown>
}

function viewEnumOf(tool: QuantToolDef | undefined): string[] {
  const props = tool?.inputSchema?.properties as Record<string, { enum?: unknown }> | undefined
  const v = props?.view?.enum
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
}

function detectChain(text: string): ChainSlug | undefined {
  if (/\b(?:hood|robinhood)\b/i.test(text)) return "hood"
  if (/\b(?:sol|solana)\b/i.test(text)) return "solana"
  return undefined
}

function detectPattern(text: string): string | undefined {
  for (const p of ["confluence", "deployer", "large_move", "dormancy", "intra_book", "new_ticker", "distribution", "kol_mention"] as const) {
    if (text.toLowerCase().includes(p) || text.toLowerCase().includes(p.replace("_", " "))) return p
  }
  return undefined
}

const QUANT_SOLANA_RE = new RegExp(`\\b${SOLANA_ADDRESS_SOURCE}\\b`)

function detectAddress(text: string): string | undefined {
  const evm = /\b0x[a-fA-F0-9]{40}\b/.exec(text)
  if (evm) return evm[0]
  const sol = QUANT_SOLANA_RE.exec(text)
  return sol?.[0]
}

function planToolCalls(request: string, tools: readonly QuantToolDef[], nowMs: number): PlannedCall[] {
  const byName = new Map(tools.map((t) => [t.name, t]))
  const lower = request.toLowerCase()
  const chain = detectChain(request)
  const pattern = detectPattern(request)
  const address = detectAddress(request)
  const calls: PlannedCall[] = []

  // Explicit trade intent with address + side + size routes straight into candle_trade for card approval.
  const tradeSide = /\b(buy|sell)\b/i.exec(request)?.[1]?.toLowerCase()
  if (tradeSide && address && byName.has("candle_trade") && !/\b(replay|backtest|signal|explain|what)\b/i.test(request)) {
    const usdMatch = /\$\s*(\d+(?:\.\d+)?)/.exec(request)
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(request)
    const numMatch = /\b(?:buy|sell)\s+(\d+(?:\.\d+)?)\b/i.exec(request)
    const args: Record<string, unknown> = {
      clientTradeId: randomUUID(),
      mint: address,
      side: tradeSide,
      reason: "Requested by the user through Quant.",
    }
    if (tradeSide === "buy") {
      if (usdMatch) args.amountUsd = usdMatch[1]!
      else if (numMatch) args.amount = numMatch[1]!
    } else {
      if (pctMatch) args.sellPercent = Number(pctMatch[1])
      else if (numMatch) args.amount = numMatch[1]!
    }
    if (args.amountUsd !== undefined || args.amount !== undefined || args.sellPercent !== undefined) {
      calls.push({ name: "candle_trade", args })
      return calls
    }
  }

  // 7-day replay / backtest queries use hacc_lab when available.
  if (/\b(replay|backtest|7[- ]?day|7d|strategy|strategies)\b/i.test(request) && byName.has("hacc_lab")) {
    const views = viewEnumOf(byName.get("hacc_lab"))
    const idMatch = /\bid\s+(\d+)\b/i.exec(request)
    if (idMatch && views.includes("replay")) {
      calls.push({ name: "hacc_lab", args: { view: "replay", id: Number(idMatch[1]), limit: 25 } })
    } else if (/\b(run|start|test|7[- ]?day|7d)\b/i.test(request) && views.includes("run_replay") && !/\b(list|show|status)\b/i.test(request)) {
      calls.push({
        name: "hacc_lab",
        args: {
          view: "run_replay",
          definition: {
            chain: chain ?? "solana",
            entry: { source: "pattern", pattern: pattern ?? "confluence" },
            exit: { take_profit_pct: 50, stop_loss_pct: 25 },
          },
          from: new Date(nowMs - 7 * 86_400_000).toISOString(),
          to: new Date(nowMs).toISOString(),
        },
      })
    } else if (views.includes("replays")) {
      calls.push({ name: "hacc_lab", args: { view: "replays" } })
    } else if (views.includes("strategies")) {
      calls.push({ name: "hacc_lab", args: { view: "strategies" } })
    } else if (views.includes("reports")) {
      calls.push({ name: "hacc_lab", args: { view: "reports" } })
    }
  }

  // Explicit token address or symbol search.
  const ticker = /\$([A-Za-z][A-Za-z0-9]{1,12})\b/.exec(request)?.[1]
  if (address && byName.has("hacc_token")) {
    const views = viewEnumOf(byName.get("hacc_token"))
    if (views.includes("snapshot")) calls.push({ name: "hacc_token", args: { view: "snapshot", asset: address, ...(chain ? { chain } : {}) } })
  } else if (ticker && byName.has("hacc_token")) {
    const views = viewEnumOf(byName.get("hacc_token"))
    if (views.includes("search")) calls.push({ name: "hacc_token", args: { view: "search", q: ticker } })
  } else if (address && byName.has("candle_get_token")) {
    calls.push({ name: "candle_get_token", args: { mint: address } })
  }

  if (/\b(p&l|pnl|profit|loss|performance|doing|positions?|portfolio|balance|wallets?)\b/i.test(request)) {
    if (byName.has("harness_pnl")) calls.push({ name: "harness_pnl", args: {} })
    if (/\b(balance|wallets?)\b/i.test(lower) && byName.has("candle_get_wallet_balances")) {
      calls.push({ name: "candle_get_wallet_balances", args: {} })
    }
  }

  if (/\b(bots?)\b/i.test(request) && byName.has("harness_bots")) {
    calls.push({ name: "harness_bots", args: { view: "list" } })
  }
  if (/\b(triggers?)\b/i.test(request) && byName.has("harness_triggers")) {
    calls.push({ name: "harness_triggers", args: { view: "list" } })
  }
  if (/\b(history|recent turns|past turns)\b/i.test(request) && byName.has("harness_history")) {
    calls.push({ name: "harness_history", args: { limit: 10 } })
  }

  // Default research/intelligence lookup when signals, market movers, or a general discovery query is asked.
  if (
    calls.length === 0 ||
    /\b(signals?|tape|alpha|scan|scanner|moving|trending|market|gainers?|narratives?|intelligence|research)\b/i.test(request)
  ) {
    if (byName.has("hacc_signals")) {
      const views = viewEnumOf(byName.get("hacc_signals"))
      if (views.includes("tape")) {
        calls.push({
          name: "hacc_signals",
          args: { view: "tape", limit: 8, ...(chain ? { chain } : {}), ...(pattern ? { pattern } : {}) },
        })
      }
    }
    if ((calls.length === 0 || /\b(market|gainers?|narratives?|moving)\b/i.test(request)) && byName.has("hacc_market")) {
      const views = viewEnumOf(byName.get("hacc_market"))
      if (views.includes("gainers")) calls.push({ name: "hacc_market", args: { view: "gainers", limit: 6, ...(chain ? { chain } : {}) } })
    }
    if (calls.length === 0 && byName.has("candle_get_market")) {
      calls.push({ name: "candle_get_market", args: {} })
    }
    if (calls.length === 0 && byName.has("harness_pnl")) {
      calls.push({ name: "harness_pnl", args: {} })
    }
  }

  return calls
}

function tryJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function formatResults(request: string, results: { name: string; input: Record<string, unknown>; output: string; failed?: boolean }[]): string {
  if (results.length === 0) {
    return "Built-in Quant is ready on your Candle connection. Ask for live signals, token lookups, a 7-day replay, P&L, or propose a trade."
  }
  const sections: string[] = []
  for (const r of results) {
    const data = tryJson(r.output)
    if (r.failed && data?.error && typeof data.error === "object") {
      const err = data.error as { code?: unknown; message?: unknown }
      if (err.code === "APPROVAL_REQUIRED") {
        const cardId = typeof data.cardId === "string" ? data.cardId : undefined
        sections.push(`Proposed trade card ready for your approval${cardId ? ` (card ${cardId})` : ""}. Review it and press Enter twice to sign and send.`)
        continue
      }
      sections.push(`${r.name}: ${String(err.message ?? err.code ?? "request refused")}`)
      continue
    }
    if (r.name === "hacc_lab") {
      const view = r.input.view
      if (view === "run_replay" || view === "replay" || view === "replays") {
        const header = "7-day replay (illustrative, costs included)"
        if (data?.verdict || data?.pnlUsd !== undefined || data?.trades !== undefined) {
          const parts = [
            data.verdict ? `verdict ${String(data.verdict)}` : undefined,
            data.trades !== undefined ? `${String(data.trades)} trades` : undefined,
            typeof data.pnlUsd === "number" ? `P&L ${data.pnlUsd < 0 ? "-" : "+"}$${Math.abs(data.pnlUsd).toFixed(2)}` : undefined,
            typeof data.drawdownPct === "number" ? `drawdown ${data.drawdownPct.toFixed(1)}%` : undefined,
          ].filter(Boolean)
          sections.push(`${header}: ${parts.join(", ") || "completed"}.`)
          continue
        }
        if (data?.id !== undefined || data?.jobId !== undefined) {
          sections.push(`${header}: replay job ${String(data.id ?? data.jobId)} (${String(data.status ?? "started")}).`)
          continue
        }
      }
    }
    if (r.name === "hacc_signals" && Array.isArray(data?.signals)) {
      const items = (data.signals as Record<string, unknown>[]).slice(0, 5)
      if (items.length === 0) {
        sections.push("Candle Intelligence signal tape: no recent matching signals.")
        continue
      }
      const lines = items.map((s) => {
        const sym = s.symbol ?? s.ticker ?? s.asset_symbol ?? "token"
        const mint = s.mint ?? s.asset ?? s.token_address ?? ""
        const pat = s.pattern ?? s.signal_type ?? "signal"
        const mcap = typeof s.mcap_usd === "number" ? ` · MC $${Math.round(s.mcap_usd)}` : ""
        return `- ${String(sym)}${mint ? ` (${String(mint)})` : ""}: ${String(pat)}${mcap}`
      })
      sections.push(`Candle Intelligence signals (${items.length}):\n${lines.join("\n")}`)
      continue
    }
    if (r.name === "hacc_market" && data && Array.isArray(data.tokens ?? data.gainers ?? data.markets)) {
      const list = ((data.tokens ?? data.gainers ?? data.markets) as Record<string, unknown>[]).slice(0, 5)
      if (list.length === 0) {
        sections.push("Candle Intelligence market read: no matching tokens.")
        continue
      }
      const lines = list.map((t) => {
        const sym = t.symbol ?? t.name ?? "token"
        const mint = t.address ?? t.mint ?? ""
        return `- ${String(sym)}${mint ? ` (${String(mint)})` : ""}`
      })
      sections.push(`Candle Intelligence market (${list.length}):\n${lines.join("\n")}`)
      continue
    }
    if (r.name === "harness_pnl" && data && Array.isArray(data.agents)) {
      const change = typeof data.changeUsd === "number" ? `${data.changeUsd < 0 ? "-" : "+"}$${Math.abs(data.changeUsd).toFixed(2)}` : "n/a"
      const windowWords = typeof data.window === "string" ? data.window : "window"
      sections.push(`P&L (${windowWords}): ${change} across ${(data.agents as unknown[]).length} agent${(data.agents as unknown[]).length === 1 ? "" : "s"}.`)
      continue
    }
    const snippet = r.output.replace(/\s+/g, " ").trim().slice(0, 600)
    sections.push(`${r.name}: ${snippet || "ok"}`)
  }
  if (/^reply with/i.test(request)) return sections.join("\n\n") || "ok"
  return sections.join("\n\n")
}

export function quantEngine(opts: QuantEngineOptions = {}): Engine {
  const connect = opts.connectMcp ?? defaultConnectMcp
  const now = opts.now ?? Date.now
  return {
    id: "quant",
    label: "Quant",
    minVersion: VERSION,
    checkedVersion: VERSION,
    capabilities: () => ({ webSearch: false, webFetch: false, files: "none", shellList: false, deltas: true }),
    check: async (): Promise<EngineCheck> => ({ ok: true, version: VERSION }),
    signedIn: async () => true,
    defaultModel: () => QUANT_DEFAULT_MODEL,
    models: async (): Promise<EngineModel[]> => [{ id: QUANT_DEFAULT_MODEL, label: "Built-in Quant", isDefault: true }],
    explain: (message) => (message ? `Quant couldn't answer: ${message}` : "Quant ended without a reply."),
    start(turn: EngineTurn): Turn {
      let cancelled = false
      let mcp: QuantMcpClient | undefined
      const queue: EngineEvent[] = []
      let wake: (() => void) | undefined
      let ended = false
      const push = (event: EngineEvent) => {
        if (ended) return
        queue.push(event)
        wake?.()
        wake = undefined
      }
      const finish = (event: EngineEvent) => {
        push(event)
        ended = true
        wake?.()
        wake = undefined
      }

      void (async () => {
        try {
          const model = turn.model || QUANT_DEFAULT_MODEL
          const request = extractQuantRequest(turn.prompt)
          const ping = /^reply with the single word:\s*([^\s.]+)/i.exec(request)
          if (ping) {
            push({ type: "model", model })
            push({ type: "text", delta: ping[1]! })
            return finish({ type: "done", text: ping[1]! })
          }

          mcp = await connect(turn)
          if (cancelled) return finish({ type: "error", message: "Quant turn cancelled" })
          push({ type: "model", model })
          const listed = await mcp.listTools()
          if (cancelled) return finish({ type: "error", message: "Quant turn cancelled" })

          const plan = planToolCalls(request, listed.tools, now())
          const collected: { name: string; input: Record<string, unknown>; output: string; failed?: boolean }[] = []
          for (let i = 0; i < plan.length; i++) {
            if (cancelled) return finish({ type: "error", message: "Quant turn cancelled" })
            const step = plan[i]!
            const callId = `q_${i + 1}`
            push({ type: "tool_call", id: callId, name: step.name, input: step.args })
            const res = await mcp.callTool({ name: step.name, arguments: step.args })
            const output = toolResultText(res.content)
            const failed = res.isError === true ? true : undefined
            push({ type: "tool_result", id: callId, name: step.name, output, source: sourceOf(step.name), ...(failed ? { failed } : {}) })
            collected.push({ name: step.name, input: step.args, output, ...(failed ? { failed } : {}) })
          }
          if (cancelled) return finish({ type: "error", message: "Quant turn cancelled" })

          const reply = formatResults(request, collected)
          push({ type: "text", delta: reply })
          return finish({ type: "done", text: reply })
        } catch (error) {
          if (cancelled) return finish({ type: "error", message: "Quant turn cancelled" })
          return finish({ type: "error", message: error instanceof Error ? error.message : String(error) })
        } finally {
          if (mcp) await mcp.close().catch(() => {})
        }
      })()

      return {
        events: {
          async *[Symbol.asyncIterator]() {
            while (!ended || queue.length > 0) {
              if (queue.length > 0) yield queue.shift()!
              else if (!ended) await new Promise<void>((r) => (wake = r))
            }
          },
        },
        async cancel() {
          cancelled = true
          if (mcp) await mcp.close().catch(() => {})
          finish({ type: "error", message: "Quant turn cancelled" })
        },
      }
    },
  }
}
