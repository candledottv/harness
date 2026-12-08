// The ceremony relay: one rail's candle command run over the CLI's prompt channel, each step relayed to the view
// that started it and to no one else, and only that view's answers passed back.
//
// - The command comes from the closed rail table (railWords): a rail and the form's fields, each checked, never a
//   command line. The core then checks it against the CLI's own table and runs every funds-out guard (core-main).
// - The CLI gets one end of a socket pair as fd 3 and `--prompt-fd 3` first; nothing else opens a channel.
// - Every frame the CLI writes is checked against protocol 1 and passed on with only the fields the contract names,
//   in order. A step's text is never stored, logged or journalled here.
// - An answer goes to the CLI for the one step it waits on, then is gone: it is never kept, journalled, echoed in a
//   result or an error, or sent to any view.
// - A view that goes away mid-ceremony cancels the step the CLI waits on; a send already under way is left to end.
import { randomBytes } from "node:crypto"
import { type ChainSlug, chainOf, isAddressOn } from "../shared/chains"
import { type CeremonyEvent, type CeremonyOutcome, type MoveRequest, RAILS, type RailId, railAssets, updateTheCli, USE_THE_CARD } from "../shared/ceremony"
import { type FactorKind, type MenuChoice, PROMPT_CHANNEL_MAX_FRAME, PROMPT_CHANNEL_PROTOCOL, type PromptChannelStep } from "../shared/prompt-channel-contract"
import { refused } from "../shared/rpc"
import type { JournalInput } from "./journal"

/** What the channel's process gives the relay: its end of the socket pair, how it exits, and a signal. */
export interface ChannelRun {
  socket: {
    on(event: "data", listener: (chunk: Buffer) => void): unknown
    on(event: "close" | "end", listener: () => void): unknown
    on(event: "error", listener: (error: Error) => void): unknown
    write(line: string): unknown
    end(): unknown
    destroy(): unknown
  }
  exited: Promise<number | null>
  kill(signal: "SIGINT" | "SIGTERM"): void
}

export interface CeremonyPlan {
  /** What it is: a Move form rail, a vault flow, or a change to an agent's key. */
  kind: "move" | "vault" | "key"
  /** Its id in its own closed table (RAILS, VAULT_FLOWS, KEY_CHANGES): the journal's word for it. */
  id: string
  /** Its name in words, for how it ended. */
  label: string
  /** The words after `candle`, as checked and shown. */
  words: string[]
  /** What runs: the words, and the configured RPC's marker where the command takes one. */
  argv: string[]
  /** The agent whose key it runs with, where the rail runs as the wallet's agent. */
  agent?: string
  fundsOut: boolean
  /** The outcome words for exit 3, where the row has its own. */
  exit3?: string
  /** What a stop leaves undone, in words: "Nothing was sent." unless it says otherwise. */
  nothing?: string
  /** It may show a secret (the recovery phrase, a new passphrase): every step it relays is marked sensitive. */
  sensitive?: true
  /**
   * Its stdout carries a new key: held here, never relayed, handed to `keep` once it ends, then dropped. The CLI's
   * stderr and every prompt still go to the view. `keep` answers what became of it, in words.
   */
  keep?: (stdout: string, exitCode: number | null) => Promise<string | undefined>
}

/** The journal's tag for a plan: `rail` for a move, `flow` for a vault flow, `change` for a key. */
export const planTag = (plan: Pick<CeremonyPlan, "kind" | "id">): Record<string, string> => (plan.kind === "move" ? { rail: plan.id } : plan.kind === "vault" ? { flow: plan.id } : { change: plan.id })

/** How long the CLI has to say hello before it's taken as one without the channel. */
export const HELLO_MS = 15_000
const ANSWER_MAX_BYTES = 8192
const ANSWERED = new Set(["line", "secret", "confirm", "path"])
const FACTORS = new Set<FactorKind>(["security-key", "touch-id", "passkey"])
/** The CLI's own exit for "not confirmed, nothing done" (trading.ts CANCELLED_EXIT). */
const CANCELLED_EXIT = 5

const rec = (v: unknown): Record<string, unknown> | undefined => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v)

type Frame = { type: "hello"; protocol: unknown; cli: string } | { type: "step"; step: PromptChannelStep } | { type: "done"; id: number } | { type: "end"; exitCode: number }

/** One line the CLI wrote, read as protocol 1, keeping only the contract's fields; a problem in words otherwise. */
export function readFrame(line: string, expectStep: number): Frame | { problem: string } {
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return { problem: "a line that isn't JSON" }
  }
  const f = rec(raw)
  if (!f || f.v !== 1) return { problem: "a frame that isn't protocol 1" }
  if (f.type === "hello") return typeof f.cli === "string" && f.cli.length <= 40 ? { type: "hello", protocol: f.protocol, cli: f.cli } : { problem: "a hello with no version" }
  if (f.type === "done") return int(f.id) ? { type: "done", id: f.id } : { problem: "a done with no step" }
  if (f.type === "end") return int(f.exitCode) ? { type: "end", exitCode: f.exitCode } : { problem: "an end with no exit code" }
  if (f.type !== "step") return { problem: "a frame of no known type" }
  if (f.id !== expectStep) return { problem: `step ${String(f.id)} where ${expectStep} was next` }
  if (typeof f.text !== "string") return { problem: "a step with no text" }
  const base = { v: 1 as const, type: "step" as const, id: expectStep, text: f.text }
  const secretIs = (want: boolean) => f.secret === want
  switch (f.kind) {
    case "show":
      if (!secretIs(false) || (f.stream !== "stdout" && f.stream !== "stderr")) break
      return { type: "step", step: { ...base, kind: "show", stream: f.stream, secret: false } }
    case "clear":
      if (!secretIs(false)) break
      return { type: "step", step: { ...base, kind: "clear", secret: false } }
    case "line": {
      if (!secretIs(false) || typeof f.enter !== "boolean" || !Array.isArray(f.choices)) break
      const choices: MenuChoice[] = []
      for (const c of f.choices) {
        const r = rec(c)
        if (!r || typeof r.answer !== "string" || typeof r.label !== "string") return { problem: "a menu row that isn't an answer and a label" }
        choices.push({ answer: r.answer, label: r.label })
      }
      return { type: "step", step: { ...base, kind: "line", secret: false, enter: f.enter, choices } }
    }
    case "secret":
      if (!secretIs(true)) break
      return { type: "step", step: { ...base, kind: "secret", secret: true } }
    case "confirm":
      if (!secretIs(false) || typeof f.word !== "string") break
      return { type: "step", step: { ...base, kind: "confirm", secret: false, word: f.word } }
    case "path":
      if (!secretIs(false)) break
      return { type: "step", step: { ...base, kind: "path", secret: false } }
    case "factor":
      if (!secretIs(false) || !FACTORS.has(f.factor as FactorKind)) break
      return { type: "step", step: { ...base, kind: "factor", secret: false, factor: f.factor as FactorKind } }
  }
  return { problem: `a ${typeof f.kind === "string" ? f.kind.slice(0, 20) : "nameless"} step that isn't as protocol 1 has it` }
}

interface Running {
  id: string
  owner: string
  plan: CeremonyPlan
  run: ChannelRun
  hello: boolean
  next: number
  waiting?: { id: number; kind: string }
  factor?: number
  cancelled: boolean
  broken?: string
  noChannel?: string
  endCode?: number
  ownerGone: boolean
  buffer: Buffer
  /** A `keep` plan's stdout, in the core alone until it ends. */
  held: string[]
  /** What `keep` said became of it. */
  kept?: string
  helloTimer?: ReturnType<typeof setTimeout>
  finished: Promise<CeremonyOutcome>
}

/** An address as a command word: nothing that could read as a flag or hold a space. */
const WORDLIKE = /^[0-9A-Za-z]{20,64}$/
const AMOUNT = /^(?:0|[1-9]\d{0,11})(?:\.\d{1,18})?$/
const DEX = /^[a-z][a-z0-9]{0,15}$/

/** Today's line for a plan, as the prompt pane runs it. */
export const lineOf = (words: readonly string[]): string => `candle ${words.join(" ")}`

/**
 * The rail table, closed: a rail and the form's fields to the command's words, each field checked for its rail.
 * `fromLabel`: the vault's label for the wallet a vault transfer leaves from, which the CLI's `--from` takes.
 */
export function railWords(
  req: MoveRequest,
  ctx: { fromChain: ChainSlug; toChain?: ChainSlug; fromLabel?: string; fromKind?: "embedded" | "agent" | "vault" },
): { ok: true; words: string[]; lifts: string[] } | { ok: false; code: string; message: string } {
  const no = (code: string, message: string) => ({ ok: false as const, code, message })
  const rail = RAILS[req.rail as RailId]
  if (!rail || !Object.hasOwn(RAILS, req.rail)) return no("NOT_A_RAIL", "That isn't one of the Move form's rails.")
  if (req.rail === "bridge") return no(USE_THE_CARD, "A bridge is a card you approve: propose it with candle_bridge.")
  const fromChain = ctx.fromChain
  if (typeof req.from !== "string" || !WORDLIKE.test(req.from)) return no("BAD_FROM", "from is the address of one of your wallets.")
  const from = { kind: ctx.fromKind ?? "agent", address: req.from, chain: fromChain, name: "" } as const
  const sweep = req.rail === "tee-sweep" || req.rail === "vault-demote"
  const amount = req.amount
  if (!sweep) {
    if (typeof amount !== "string" || !(AMOUNT.test(amount) || (amount === "max" && req.rail === "vault-transfer")) || (amount !== "max" && Number(amount) <= 0)) {
      return no("BAD_AMOUNT", req.rail === "vault-transfer" ? "amount is a number above 0, or max." : "amount is a number above 0.")
    }
  }
  const assets = railAssets(req.rail, from)
  const asset = typeof req.asset === "string" ? req.asset.toUpperCase() : undefined
  const token = req.rail === "vault-transfer" && typeof req.asset === "string" && isAddressOn(fromChain, req.asset)
  if (assets.length > 0 && !token && (asset === undefined || !assets.includes(asset))) return no("BAD_ASSET", `asset is ${assets.join(", ")}${req.rail === "vault-transfer" ? ", or a token by its address" : ""}.`)
  const assetWord = token ? req.asset! : asset!
  const to = req.to
  const toChain = ctx.toChain
  if (!sweep && (typeof to !== "string" || !WORDLIKE.test(to) || toChain === undefined)) return no("BAD_TO", "to is the address it goes to, in full.")
  const sameChain = ["vault-fund", "vault-transfer", "transfer"].includes(req.rail)
  if (sameChain && toChain !== fromChain) return no("OTHER_CHAIN", `It sends on ${chainOf(fromChain).name} only: only the bridge crosses chains.`)
  const embedded = ctx.fromKind === "embedded"
  switch (req.rail) {
    case "vault-fund":
      return { ok: true, words: ["vault", "fund", to!, "--amount", amount!, "--asset", assetWord], lifts: [] }
    case "vault-transfer":
      if (!ctx.fromLabel) return no("UNKNOWN_SOURCE", "The vault doesn't list that wallet by a label yet: list the vault's keys (candle vault list), then pick it again.")
      return { ok: true, words: ["vault", "transfer", to!, "--amount", amount!, "--asset", assetWord, "--from", ctx.fromLabel], lifts: ["--from"] }
    case "tee-sweep":
      return { ok: true, words: ["tee", "sweep", req.from], lifts: [] }
    case "vault-demote":
      return { ok: true, words: ["vault", "demote", req.from], lifts: [] }
    case "transfer":
      // `embedded`, not the address: CLI 0.13.78 takes the owner's browser confirm only for a run naming no wallet or this one.
      return { ok: true, words: ["transfer", "--to", to!, "--asset", assetWord, "--amount", amount!, "--wallet", "embedded"], lifts: ["--to"] }
    case "perps-deposit":
      if (chainOf(toChain!).family !== "evm") return no("BAD_TO", "A Hyperliquid deposit goes to a Hood wallet's account.")
      return { ok: true, words: ["perps", "deposit", amount!, assetWord, "--wallet", req.from, ...(to !== req.from ? ["--to", to!] : [])], lifts: ["--to"] }
    case "perps-withdraw":
      return { ok: true, words: ["perps", "withdraw", amount!, "--to", chainOf(toChain!).family === "evm" ? "hood" : "solana", ...(embedded ? [] : ["--wallet", req.from])], lifts: ["--to"] }
    case "perps-transfer":
      if (typeof req.dex !== "string" || !DEX.test(req.dex)) return no("BAD_DEX", "dex is a builder dex's name, such as xyz.")
      return { ok: true, words: ["perps", "transfer", req.toDex === false ? "--from-dex" : "--to-dex", req.dex, amount!, ...(embedded ? [] : ["--wallet", req.from])], lifts: [] }
  }
  return no("NOT_A_RAIL", "That isn't one of the Move form's rails.")
}

/** What came of a ceremony, in words, from how it ended. */
export function outcomeOf(r: Pick<Running, "hello" | "broken" | "noChannel" | "endCode" | "cancelled" | "plan" | "kept">, exit: number | null): CeremonyOutcome {
  const line = lineOf(r.plan.words)
  if (r.noChannel !== undefined || !r.hello) return { kind: "no-channel", exitCode: exit, words: updateTheCli(r.noChannel), line }
  const code = r.endCode ?? exit
  if (r.broken !== undefined) {
    return { kind: "broken", exitCode: code, words: `The CLI's prompt channel broke protocol (${r.broken}), so nothing more was asked.${r.plan.fundsOut ? " Check the wallet before sending again." : ""}` }
  }
  if (code === 0) return { kind: "finished", exitCode: 0, words: `Done: ${r.plan.label.toLowerCase()} finished.${r.kept ? ` ${r.kept}` : ""}` }
  if (code === 3) return { kind: "pending", exitCode: 3, words: r.plan.exit3 ?? "Sent, not final yet (exit 3): it may still land. Check the signature before sending again." }
  if (r.cancelled || code === CANCELLED_EXIT) {
    const what = r.plan.id === "vault-demote" ? "Nothing was sent; the wallet may already be stopped." : (r.plan.nothing ?? "Nothing was sent.")
    return { kind: "cancelled", exitCode: code, words: `${r.cancelled ? "Cancelled." : "Not confirmed."} ${what}` }
  }
  return {
    kind: "didnt_finish",
    exitCode: code,
    words: r.plan.fundsOut ? `It didn't finish (exit ${code ?? "?"}): refused, answered no, or failed partway. Check the wallet before sending again.` : `It didn't finish (exit ${code ?? "?"}): the CLI's own words above say why.`,
  }
}

export class CeremonyRelay {
  private readonly running = new Map<string, Running>()

  constructor(
    private readonly deps: {
      open: (plan: CeremonyPlan) => ChannelRun
      /** To the owner's connection alone. */
      send: (owner: string, event: CeremonyEvent) => void
      journal: (row: JournalInput) => Promise<unknown>
      ended?: (plan: CeremonyPlan, outcome: CeremonyOutcome) => void
      helloMs?: number
    },
  ) {}

  /** The ceremony this view is running, if any. */
  runningFor(owner: string): string | undefined {
    for (const r of this.running.values()) if (r.owner === owner) return r.id
    return undefined
  }

  /** How it ended, once it has: for tests and the core's stop. */
  finished(id: string): Promise<CeremonyOutcome> | undefined {
    return this.running.get(id)?.finished
  }

  start(owner: string, plan: CeremonyPlan): string {
    if (this.runningFor(owner)) throw refused("CEREMONY_RUNNING", "The CLI is already asking you something in this window: finish or cancel it first. Nothing was run.")
    const id = randomBytes(9).toString("base64url")
    const run = this.deps.open(plan)
    let settle!: (o: CeremonyOutcome) => void
    const r: Running = { id, owner, plan, run, hello: false, next: 1, cancelled: false, ownerGone: false, buffer: Buffer.alloc(0), held: [], finished: new Promise((resolve) => (settle = resolve)) }
    this.running.set(id, r)
    r.helloTimer = setTimeout(() => {
      if (r.hello) return
      r.noChannel ??= undefined
      r.run.kill("SIGTERM")
      r.run.socket.destroy()
    }, this.deps.helloMs ?? HELLO_MS)
    r.helloTimer.unref?.()
    run.socket.on("data", (chunk) => this.onData(r, chunk))
    run.socket.on("error", () => {})
    let socketDone!: () => void
    const closed = new Promise<void>((resolve) => (socketDone = resolve))
    run.socket.on("close", () => socketDone())
    void Promise.all([run.exited.catch(() => null), closed]).then(async ([exit]) => {
      clearTimeout(r.helloTimer)
      this.running.delete(id)
      if (plan.keep) {
        const stdout = r.held.join("")
        r.held = []
        r.kept = await plan.keep(stdout, r.endCode ?? exit).catch(() => undefined)
      }
      const outcome = outcomeOf(r, exit)
      await this.deps.journal({ type: "ceremony.ended", ceremonyId: id, ...planTag(plan), outcome: outcome.kind, exitCode: outcome.exitCode }).catch(() => {})
      this.send(r, { ceremonyId: id, type: "ended", outcome })
      this.deps.ended?.(plan, outcome)
      settle(outcome)
    })
    return id
  }

  private send(r: Running, event: CeremonyEvent): void {
    if (r.ownerGone) return
    try {
      this.deps.send(r.owner, event)
    } catch {}
  }

  private stop(r: Running, why: string): void {
    r.broken ??= why
    r.run.kill("SIGTERM")
    r.run.socket.destroy()
  }

  private onData(r: Running, chunk: Buffer): void {
    r.buffer = r.buffer.length ? Buffer.concat([r.buffer, chunk]) : chunk
    for (let at = r.buffer.indexOf(0x0a); at >= 0; at = r.buffer.indexOf(0x0a)) {
      const line = r.buffer.subarray(0, at)
      r.buffer = r.buffer.subarray(at + 1)
      if (line.length > PROMPT_CHANNEL_MAX_FRAME) return this.stop(r, "a frame over 64 KiB")
      this.onLine(r, line.toString("utf8"))
      if (r.broken !== undefined || r.noChannel !== undefined) return
    }
    if (r.buffer.length > PROMPT_CHANNEL_MAX_FRAME) this.stop(r, "a frame over 64 KiB")
  }

  private onLine(r: Running, line: string): void {
    const frame = readFrame(line, r.next)
    if ("problem" in frame) return this.stop(r, frame.problem)
    if (!r.hello) {
      if (frame.type !== "hello") return this.stop(r, "no hello first")
      if (frame.protocol !== PROMPT_CHANNEL_PROTOCOL) {
        r.noChannel = `candle ${frame.cli} speaks prompt channel ${String(frame.protocol).slice(0, 8)}, and this Candle Harness speaks ${PROMPT_CHANNEL_PROTOCOL}`
        r.run.kill("SIGTERM")
        r.run.socket.destroy()
        return
      }
      r.hello = true
      clearTimeout(r.helloTimer)
      return this.send(r, { ceremonyId: r.id, type: "hello", cli: frame.cli })
    }
    switch (frame.type) {
      case "hello":
        return this.stop(r, "a second hello")
      case "step": {
        const step = frame.step
        if (ANSWERED.has(step.kind) || step.kind === "factor") {
          if (r.waiting || r.factor !== undefined) return this.stop(r, "a prompt while another was open")
          if (step.kind === "factor") r.factor = step.id
          else r.waiting = { id: step.id, kind: step.kind }
        }
        r.next++
        // A new key's stdout stays here: the view never sees its text.
        if (r.plan.keep && step.kind === "show" && step.stream === "stdout") r.held.push(step.text)
        else this.send(r, { ceremonyId: r.id, type: "step", step, ...(r.plan.sensitive ? { sensitive: true as const } : {}) })
        // A view that's gone can't answer: the prompt is cancelled, as closing the channel would.
        if (r.ownerGone && r.waiting) this.cancelWaiting(r)
        return
      }
      case "done":
        if (frame.id !== r.factor) return this.stop(r, "a done for no device wait")
        r.factor = undefined
        return this.send(r, { ceremonyId: r.id, type: "done", id: frame.id })
      case "end":
        r.endCode = frame.exitCode
        return
    }
  }

  private mine(owner: string, ceremonyId: unknown): Running {
    const r = typeof ceremonyId === "string" ? this.running.get(ceremonyId) : undefined
    if (!r || r.owner !== owner) throw refused("NO_SUCH_CEREMONY", "Nothing the CLI asks in this window runs by that id.")
    return r
  }

  /** The person's answer to the step the CLI waits on. The text goes to the CLI and nowhere else. */
  async answer(owner: string, ceremonyId: unknown, step: unknown, text: unknown): Promise<void> {
    const r = this.mine(owner, ceremonyId)
    if (!r.waiting || r.waiting.id !== step) throw refused("NOT_WAITING", "The CLI isn't waiting on that step.")
    if (typeof text !== "string" || /[\r\n\0]/.test(text) || Buffer.byteLength(text, "utf8") > ANSWER_MAX_BYTES) throw refused("BAD_ANSWER", "An answer is one line of text.")
    const { id, kind } = r.waiting
    r.waiting = undefined
    r.run.socket.write(`${JSON.stringify({ v: 1, type: "answer", id, text })}\n`)
    await this.deps.journal({ type: "ceremony.answered", ceremonyId: r.id, ...planTag(r.plan), step: id, kind }).catch(() => {})
  }

  private cancelWaiting(r: Running): void {
    const id = r.waiting!.id
    r.waiting = undefined
    r.cancelled = true
    r.run.socket.write(`${JSON.stringify({ v: 1, type: "cancel", id })}\n`)
  }

  /** The person's stop: the step the CLI waits on is cancelled, or a device wait interrupted as Ctrl-C would. */
  async cancel(owner: string, ceremonyId: unknown): Promise<{ cancelled: "step" | "device" }> {
    const r = this.mine(owner, ceremonyId)
    if (r.waiting) {
      const step = r.waiting.id
      this.cancelWaiting(r)
      await this.deps.journal({ type: "ceremony.cancelled", ceremonyId: r.id, step }).catch(() => {})
      return { cancelled: "step" }
    }
    if (r.factor !== undefined) {
      r.cancelled = true
      r.run.kill("SIGINT")
      await this.deps.journal({ type: "ceremony.cancelled", ceremonyId: r.id, step: r.factor }).catch(() => {})
      return { cancelled: "device" }
    }
    throw refused("CEREMONY_BUSY", "The CLI isn't waiting on you: it may be sending. It ends on its own, and says how.")
  }

  /** The view went: its prompts are cancelled, and a send under way is left to end. */
  detached(owner: string): void {
    for (const r of this.running.values()) {
      if (r.owner !== owner) continue
      r.ownerGone = true
      if (r.waiting) this.cancelWaiting(r)
      else if (r.factor !== undefined) r.run.kill("SIGINT")
    }
  }

  /** The core is stopping: every prompt cancelled, every process told to stop. */
  async stopAll(): Promise<void> {
    const all = [...this.running.values()]
    for (const r of all) {
      r.ownerGone = true
      if (r.waiting) this.cancelWaiting(r)
      r.run.kill("SIGTERM")
    }
    await Promise.all(all.map((r) => r.finished))
  }
}
