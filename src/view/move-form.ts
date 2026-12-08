// The Move form: from, to, asset and amount; the rail's limits said before Review; then the CLI's own steps drawn in
// place as the core relays them (core/ceremony.ts), each answered by what the person types here. Pure: keys.ts routes
// keys here and app.tsx runs what it asks, so a test reads what's drawn.
//
// What the person types at a step lives in `answer` alone: never the input line, never its history, and it's
// cleared the moment it's sent. A secret is drawn as hidden, a typed confirm is typed by the person, a device wait is
// shown as one, and nothing is ever answered for them.
import {
  BRIDGE_PAIR,
  type CeremonyEvent,
  type CeremonyOutcome,
  type CeremonyStart,
  destinationsFor,
  endOf,
  type MoveEnd,
  type MoveRequest,
  newEnd,
  RAILS,
  type RailId,
  railAssets,
  railFor,
  railLimits,
  sourcesOf,
} from "../shared/ceremony"
import { chainOf, sameAddress } from "../shared/chains"
import type { PromptChannelStep } from "../shared/prompt-channel-contract"
import { HOME_KIND_WORDS, type HomeWallet, NO_VAULT_ON_WINDOWS, type WalletHome } from "../shared/wallet-home"
import { short } from "../shared/wallet-names"
import { wrap } from "./format"
import { blank, chip, type Line, line, type Seg } from "./panes/lines"
import { C } from "./theme"

export type MoveField = "from" | "to" | "asset" | "amount" | "dex"

export interface MoveRun {
  ceremonyId: string
  command: string
  notes: string[]
  warning?: string
  steps: PromptChannelStep[]
  /** The device waits that ended. */
  done: number[]
  /** The steps answered or cancelled: what was typed isn't kept. */
  answered: number[]
  outcome?: CeremonyOutcome
}

export interface MoveState {
  kind: "move"
  stage: "form" | "picker" | "review" | "running"
  field: MoveField
  from: MoveEnd
  to?: MoveEnd
  /** Home to its pinned vault, stopped for good first: `vault demote` in place of a transfer. */
  demote?: true
  asset: string
  amount: string
  dex: string
  /** The destination picker: the highlighted row, and the new address typed. */
  pick: number
  typed: string
  /** Why the form can't go on, in words. */
  problem?: string
  /** The core asks a click for an address never sent to: shown in groups of four. */
  newAddress?: { address: string; grouped: string }
  starting?: true
  /** Why the core refused the move, and today's line where an older CLI runs it in the prompt pane. */
  refused?: { words: string; line?: string }
  run?: MoveRun
  /** Steps that came before the start's answer. */
  early?: CeremonyEvent[]
  answer: string
}

export type MoveEffect =
  | { type: "moveStart"; request: MoveRequest }
  | { type: "ceremonyAnswer"; ceremonyId: string; step: number; text: string }
  | { type: "ceremonyCancel"; ceremonyId: string }

/** What a key did: the form after it (none: closed), what to run, and a line for the input when it closes onto one. */
export interface MoveStep {
  state?: MoveState
  effect?: MoveEffect
  fill?: string
}

const ANSWERED: ReadonlySet<PromptChannelStep["kind"]> = new Set(["line", "secret", "confirm", "path"])

/** The form, opened on the picked wallet (`m`), or with the picker on a new address (`w`). */
export function openMove(home: WalletHome | undefined, picked: HomeWallet | "vault" | undefined, opts: { withdraw?: boolean } = {}): MoveState | string {
  if (!home) return "No wallet read yet to move from."
  const sources = sourcesOf(home)
  const from = picked === "vault" ? sources.find((s) => s.kind === "vault") : picked ? endOf(picked) : undefined
  const start = from ?? sources[0]
  if (!start) return "No wallet read yet to move from."
  const s: MoveState = { kind: "move", stage: "form", field: "to", from: start, asset: "", amount: "", dex: "", pick: 0, typed: "", answer: "" }
  if (!opts.withdraw) return s
  const rows = pickRows(home, s)
  return { ...s, stage: "picker", pick: Math.max(0, rows.findIndex((r) => r.kind === "new")) }
}

export type PickRow = { kind: "head"; text: string } | { kind: "end"; end: MoveEnd; demote?: true } | { kind: "new" } | { kind: "none"; text: string }

/** The destination picker's rows: your wallets, saved addresses, a new address. */
export function pickRows(home: WalletHome, s: MoveState): PickRow[] {
  const groups = destinationsFor(home, s.from)
  const pinned = s.from.kind === "agent" && !s.from.stopped && s.from.pinnedVault ? s.from.pinnedVault : undefined
  const demote: PickRow[] = pinned ? [{ kind: "end", end: { kind: "vault", address: pinned, chain: s.from.chain, name: "its pinned vault key, stopped for good" }, demote: true }] : []
  return [
    { kind: "head", text: "YOUR WALLETS" },
    ...groups.yours.map((end): PickRow => ({ kind: "end", end })),
    ...demote,
    ...(groups.yours.length + demote.length === 0 ? [{ kind: "none" as const, text: "none of yours takes this" }] : []),
    { kind: "head", text: "SAVED" },
    ...groups.saved.map((end): PickRow => ({ kind: "end", end })),
    ...(groups.saved.length === 0 ? [{ kind: "none" as const, text: "none saved on Candle" }] : []),
    { kind: "head", text: "NEW ADDRESS" },
    { kind: "new" },
  ]
}

const pickable = (r: PickRow | undefined) => r?.kind === "end" || r?.kind === "new"

/** The rail the form's ends take, or why none does. */
export function railOf(s: MoveState): { rail: RailId } | { none: string } | undefined {
  if (s.demote) return { rail: "vault-demote" }
  if (!s.to) return undefined
  return railFor(s.from, s.to)
}

const fieldsOf = (rail: RailId | undefined): MoveField[] => {
  if (rail === "tee-sweep" || rail === "vault-demote") return ["from", "to"]
  if (rail === "perps-transfer") return ["from", "to", "amount", "dex"]
  return ["from", "to", "asset", "amount"]
}

const AMOUNT = /^(?:\d{1,12}(?:\.\d{0,18})?|max)$/

/** What goes to the core: the rail and the fields, never a command line. */
export function moveRequest(s: MoveState, newAddress?: string): MoveRequest | string {
  const r = railOf(s)
  if (!r) return "Pick where it goes."
  if ("none" in r) return r.none
  const rail = r.rail
  const fields = fieldsOf(rail)
  if (fields.includes("asset") && s.asset === "") return "Pick the asset."
  if (fields.includes("amount") && (!AMOUNT.test(s.amount) || (s.amount !== "max" && Number(s.amount) <= 0))) return rail === "vault-transfer" ? "Type the amount, or max." : "Type the amount."
  if (s.amount === "max" && rail !== "vault-transfer") return "Only a transfer from the vault takes max: type the amount."
  if (rail === "perps-transfer" && !/^[a-z][a-z0-9]{0,15}$/.test(s.dex)) return "Type the builder dex, such as xyz."
  return {
    rail,
    from: s.from.address,
    ...(s.to && rail !== "tee-sweep" && rail !== "vault-demote" ? { to: s.to.address } : {}),
    ...(fields.includes("asset") ? { asset: s.asset } : {}),
    ...(fields.includes("amount") ? { amount: s.amount } : {}),
    ...(rail === "perps-transfer" ? { dex: s.dex, toDex: true } : {}),
    ...(newAddress ? { newAddress } : {}),
  }
}

/** The step the CLI waits on the person for, if any. */
export function waitingStep(run: MoveRun | undefined): PromptChannelStep | undefined {
  if (!run || run.outcome) return undefined
  const last = run.steps.findLast((st) => ANSWERED.has(st.kind) || st.kind === "factor")
  if (!last) return undefined
  if (last.kind === "factor") return run.done.includes(last.id) ? undefined : last
  return run.answered.includes(last.id) ? undefined : last
}

/** The start's answer: running, or an address to click through first. */
export function moveStarted(s: MoveState, answer: CeremonyStart): MoveState {
  const { starting: _s, early, ...rest } = s
  if (answer.state === "new-address") return { ...rest, stage: "review", newAddress: { address: answer.address, grouped: answer.grouped } }
  const { newAddress: _n, refused: _r, ...clean } = rest
  let next: MoveState = { ...clean, stage: "running", run: { ceremonyId: answer.ceremonyId, command: answer.command, notes: answer.notes, ...(answer.warning ? { warning: answer.warning } : {}), steps: [], done: [], answered: [] } }
  for (const e of early ?? []) next = moveEvent(next, e)
  return next
}

/** The start refused: the core's words, and today's line where the CLI has no channel. */
export function moveRefused(s: MoveState, words: string, line?: string): MoveState {
  const { starting: _s, early: _e, ...rest } = s
  return { ...rest, stage: "review", refused: { words, ...(line ? { line } : {}) } }
}

/** One event of the `ceremony` topic, for the run it belongs to. */
export function moveEvent(s: MoveState, e: CeremonyEvent): MoveState {
  if (s.starting && !s.run) return { ...s, early: [...(s.early ?? []), e] }
  const run = s.run
  if (!run || run.ceremonyId !== e.ceremonyId || run.outcome) return s
  if (e.type === "step") return { ...s, run: { ...run, steps: [...run.steps, e.step] } }
  if (e.type === "done") return { ...s, run: { ...run, done: [...run.done, e.id] } }
  if (e.type === "ended") return { ...s, answer: "", run: { ...run, outcome: e.outcome } }
  return s
}

const typedChar = (key: { name: string; ctrl?: boolean; meta?: boolean; sequence?: string }): string | undefined => {
  const ch = key.sequence ?? ""
  return !key.ctrl && !key.meta && ch.length === 1 && ch >= " " && ch !== "\u007f" ? ch : undefined
}

/** A key on the form. */
export function moveKey(s: MoveState, home: WalletHome | undefined, key: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string }): MoveStep {
  const ch = typedChar(key)
  const enter = key.name === "return" || key.name === "enter"
  if (s.stage === "running") return runningKey(s, key, ch, enter)
  if (s.stage === "review") {
    if (key.name === "escape") {
      const { newAddress: _n, refused: _r, ...back } = s
      return { state: { ...back, stage: "form" } }
    }
    if (s.starting) return { state: s }
    if (s.refused?.line && enter) return { fill: s.refused.line }
    if (s.newAddress) return { state: { ...s, problem: "A new address is sent to only with a click on it: check it, group by group." } }
    if (enter) return start(s)
    return { state: s }
  }
  if (!home) return key.name === "escape" ? {} : { state: s }
  if (s.stage === "picker") return pickerKey(s, home, key, ch, enter)
  const rail = railOf(s)
  const fields = fieldsOf(rail && "rail" in rail ? rail.rail : undefined)
  const at = Math.max(0, fields.indexOf(s.field))
  const { problem: _p, ...clear } = s
  if (key.name === "escape") return {}
  if (key.name === "up" || (key.name === "tab" && key.shift)) return { state: { ...clear, field: fields[Math.max(0, at - 1)]! } }
  if (key.name === "down" || key.name === "tab") return { state: { ...clear, field: fields[Math.min(fields.length - 1, at + 1)]! } }
  if (key.name === "left" || key.name === "right") {
    const step = key.name === "left" ? -1 : 1
    if (s.field === "from") {
      const sources = sourcesOf(home)
      const i = sources.findIndex((e) => e.kind === s.from.kind && sameAddress(e.address, s.from.address))
      const from = sources[(i + step + sources.length) % sources.length] ?? s.from
      const { to: _t, demote: _d, ...rest } = clear
      return { state: { ...rest, from, asset: "", amount: "" } }
    }
    if (s.field === "asset" && rail && "rail" in rail) {
      const assets = railAssets(rail.rail, s.from)
      const i = assets.indexOf(s.asset)
      return { state: { ...clear, asset: assets[(i + step + assets.length) % assets.length] ?? "" } }
    }
    return { state: s }
  }
  if (key.name === "backspace") {
    if (s.field === "amount") return { state: { ...clear, amount: s.amount.slice(0, -1) } }
    if (s.field === "dex") return { state: { ...clear, dex: s.dex.slice(0, -1) } }
    return { state: s }
  }
  if (enter) {
    if (s.field === "to") return { state: { ...clear, stage: "picker", pick: Math.max(0, pickRows(home, s).findIndex(pickable)) } }
    if (at < fields.length - 1) return { state: { ...clear, field: fields[at + 1]! } }
    return review(s)
  }
  if (ch !== undefined) {
    if (s.field === "amount" && /[0-9.max]/.test(ch) && s.amount.length < 32) return { state: { ...clear, amount: s.amount + ch } }
    if (s.field === "dex" && /[a-z0-9]/.test(ch) && s.dex.length < 16) return { state: { ...clear, dex: s.dex + ch } }
  }
  return { state: s }
}

function review(s: MoveState): MoveStep {
  const req = moveRequest(s)
  if (typeof req === "string") return { state: { ...s, problem: req } }
  return { state: { ...s, stage: "review" } }
}

function start(s: MoveState, newAddress?: string): MoveStep {
  const req = moveRequest(s, newAddress)
  if (typeof req === "string") return { state: { ...s, problem: req } }
  const { problem: _p, refused: _r, ...rest } = s
  return { state: { ...rest, starting: true }, effect: { type: "moveStart", request: req } }
}

/** The click on a new address, group by group checked: the move starts to it. */
export function moveClick(s: MoveState, ref: string): MoveStep {
  if (ref === "move:new" && s.stage === "review" && s.newAddress && !s.starting) return start(s, s.newAddress.address)
  if (ref === "move:review" && s.stage === "form") return review(s)
  if (ref === "move:start" && s.stage === "review" && !s.newAddress && !s.starting) return start(s)
  if (ref === "move:prompt" && s.refused?.line) return { fill: s.refused.line }
  if (ref === "move:cancel" && s.run && !s.run.outcome) return { state: s, effect: { type: "ceremonyCancel", ceremonyId: s.run.ceremonyId } }
  if (ref === "move:close") return s.run && !s.run.outcome ? { state: s } : {}
  return { state: s }
}

function pickerKey(s: MoveState, home: WalletHome, key: { name: string; shift?: boolean }, ch: string | undefined, enter: boolean): MoveStep {
  const rows = pickRows(home, s)
  const { problem: _p, ...clear } = s
  const move = (step: number) => {
    let i = s.pick
    for (let n = 0; n < rows.length; n++) {
      i = Math.max(0, Math.min(rows.length - 1, i + step))
      if (pickable(rows[i])) return i
    }
    return s.pick
  }
  if (key.name === "escape") return { state: { ...clear, stage: "form" } }
  if (key.name === "up") return { state: { ...clear, pick: move(-1) } }
  if (key.name === "down" || key.name === "tab") return { state: { ...clear, pick: move(1) } }
  const newAt = rows.findIndex((r) => r.kind === "new")
  if (key.name === "backspace") return { state: { ...clear, pick: newAt, typed: s.typed.slice(0, -1) } }
  if (enter) {
    const row = rows[s.pick]
    if (row?.kind === "end") return { state: withTo({ ...clear, stage: "form" }, row.end, row.demote) }
    if (row?.kind === "new") {
      const end = newEnd(s.typed, s.from)
      if (!end) return { state: { ...s, problem: `That isn't a ${chainOf(s.from.chain).name} address in full: paste it whole.` } }
      return { state: withTo({ ...clear, stage: "form" }, end) }
    }
    return { state: s }
  }
  if (ch !== undefined && /[0-9A-Za-z]/.test(ch) && s.typed.length < 64) return { state: { ...clear, pick: newAt, typed: s.typed + ch } }
  return { state: s }
}

function withTo(s: MoveState, to: MoveEnd, demote?: true): MoveState {
  const { demote: _d, ...rest } = s
  const next: MoveState = { ...rest, to, ...(demote ? { demote } : {}) }
  const r = railOf(next)
  const assets = r && "rail" in r ? railAssets(r.rail, next.from) : []
  const fields = fieldsOf(r && "rail" in r ? r.rail : undefined)
  return { ...next, asset: assets.includes(s.asset) ? s.asset : (assets[0] ?? ""), field: fields.includes("asset") ? "asset" : fields.includes("amount") ? "amount" : "to" }
}

function runningKey(s: MoveState, key: { name: string }, ch: string | undefined, enter: boolean): MoveStep {
  const run = s.run!
  if (run.outcome) {
    if (enter && run.outcome.line) return { fill: run.outcome.line }
    if (enter || key.name === "escape") return {}
    return { state: s }
  }
  const waiting = waitingStep(run)
  if (key.name === "escape") return { state: { ...s, answer: "" }, effect: { type: "ceremonyCancel", ceremonyId: run.ceremonyId } }
  if (!waiting || waiting.kind === "factor") return { state: s }
  if (key.name === "backspace") return { state: { ...s, answer: s.answer.slice(0, -1) } }
  if (enter) {
    const choice = waiting.kind === "line" && waiting.choices.length > 0 && !waiting.choices.some((c) => c.answer === s.answer)
    if (choice) return { state: s }
    return { state: { ...s, answer: "", run: { ...run, answered: [...run.answered, waiting.id] } }, effect: { type: "ceremonyAnswer", ceremonyId: run.ceremonyId, step: waiting.id, text: s.answer } }
  }
  if (ch !== undefined && s.answer.length < 4096) return { state: { ...s, answer: s.answer + ch } }
  return { state: s }
}

// The lines.

const LABEL_W = 9
const label = (text: string): Seg => ({ text: text.padEnd(LABEL_W), fg: C.dim })
const KIND: Readonly<Record<MoveEnd["kind"], string>> = { ...HOME_KIND_WORDS, hyperliquid: "Hyperliquid", saved: "saved", new: "new address" }
const endWords = (e: MoveEnd) => `${e.name} · ${KIND[e.kind]} · ${chainOf(e.chain).name}`
const groups4 = (address: string) => (address.match(/.{1,4}/g) ?? [address]).join(" ")

function fieldLine(s: MoveState, field: MoveField, text: string, opts: { cycles?: boolean; typed?: boolean } = {}): Line {
  const lit = s.stage === "form" && s.field === field
  const segs: Seg[] = [{ text: lit ? "▸ " : "  ", fg: C.hi }, label(field === "dex" ? "Dex" : field[0]!.toUpperCase() + field.slice(1))]
  if (opts.cycles && lit) segs.push({ text: `‹ ${text} ›`, fg: C.hi, bold: true })
  else segs.push({ text, fg: text.startsWith("(") ? C.dim : C.hi, ...(lit ? { bold: true } : {}) })
  if (opts.typed && lit) segs.push({ text: "▏", fg: C.hi })
  return { segs, ...(lit ? { bg: C.sel } : {}) }
}

function limitLines(s: MoveState, width: number): Line[] {
  const r = railOf(s)
  if (!r) return []
  if ("none" in r) return wrap(r.none, width).map((t) => line(t, C.look))
  const to = s.to ?? s.from
  const l = railLimits(r.rail, s.from, to)
  const rail = RAILS[r.rail]
  const row = (name: string, text: string, fg: string = C.ink): Line[] => wrap(text, width - LABEL_W - 2).map((t, i) => ({ segs: [{ text: "  ", fg: C.ink }, label(i === 0 ? name : ""), { text: t, fg }] }))
  return [
    ...row("Runs", `${rail.runs} · ${rail.signs}`, C.dim),
    ...row("Takes", l.asset),
    ...row("Minimum", l.minimum),
    ...row("Fee", l.fee),
    ...row("After", l.after),
    ...(l.note ? row("Note", l.note, C.look) : []),
  ]
}

function formLines(s: MoveState, home: WalletHome | undefined, width: number): Line[] {
  const r = railOf(s)
  const rail = r && "rail" in r ? r.rail : undefined
  const fields = fieldsOf(rail)
  const assets = rail ? railAssets(rail, s.from) : []
  const out: Line[] = []
  if (home?.vault.vault.state === "unsupported") out.push(...wrap(`No vault rails here: ${NO_VAULT_ON_WINDOWS}`, width).map((t) => line(t, C.dim)), blank())
  out.push(fieldLine(s, "from", endWords(s.from), { cycles: true }))
  out.push(fieldLine(s, "to", s.demote && s.to ? `${s.to.name} (${groups4(s.to.address).slice(0, 14)}…)` : s.to ? endWords(s.to) : "(⏎ picks where it goes)"))
  if (fields.includes("asset")) out.push(fieldLine(s, "asset", s.asset || (assets.length ? "(← → picks)" : "(everything)"), { cycles: assets.length > 1 }))
  if (fields.includes("amount")) out.push(fieldLine(s, "amount", s.amount || (rail === "vault-transfer" ? "(a number, or max)" : "(a number)"), { typed: true }))
  if (fields.includes("dex")) out.push(fieldLine(s, "dex", s.dex || "(the builder dex, such as xyz)", { typed: true }))
  if (rail === "tee-sweep" || rail === "vault-demote") out.push(line(`  ${"".padEnd(LABEL_W)}everything it holds`, C.dim))
  out.push(blank(), ...limitLines(s, width), blank())
  if (s.problem) out.push(...wrap(s.problem, width).map((t) => line(t, C.look)))
  out.push({ segs: [{ ...chip("review", "wallet"), ref: "move:review" }, { text: "  ↑/↓ fields · ← → choices · esc closes", fg: C.dim }] })
  return out
}

function pickerLines(s: MoveState, home: WalletHome | undefined, width: number): Line[] {
  if (!home) return [line("Reading the wallets…", C.dim)]
  const out: Line[] = [line(`Where it goes, from ${s.from.name}`, C.hi), blank()]
  for (const [i, r] of pickRows(home, s).entries()) {
    const lit = i === s.pick
    const mark: Seg = { text: lit ? "▸ " : "  ", fg: C.hi }
    if (r.kind === "head") out.push(line(r.text, C.head))
    else if (r.kind === "none") out.push(line(`  ${r.text}`, C.dim))
    else if (r.kind === "end") {
      const pair = railFor(s.from, r.end)
      const via = r.demote ? RAILS["vault-demote"].label : "rail" in pair ? RAILS[pair.rail].label : ""
      out.push({ segs: [mark, { text: endWords(r.end), fg: C.hi }, { text: via ? `  ${via}` : "", fg: C.dim }], ...(lit ? { bg: C.sel } : {}) })
    } else out.push({ segs: [mark, { text: s.typed || "(type or paste an address)", fg: s.typed ? C.hi : C.dim }, ...(lit ? [{ text: "▏", fg: C.hi }] : [])], ...(lit ? { bg: C.sel } : {}) })
  }
  out.push(blank())
  if (s.problem) out.push(...wrap(s.problem, width).map((t) => line(t, C.look)))
  out.push(line("↑/↓ ⏎ picks · type an address · esc back", C.dim))
  return out
}

function sentence(s: MoveState): string {
  const r = railOf(s)
  const rail = r && "rail" in r ? r.rail : undefined
  const to = s.to ? `${s.to.name}${s.to.kind === "new" ? "" : ` (${short(s.to.address)})`}` : ""
  if (rail === "tee-sweep") return `Sweep everything from ${s.from.name} home to its pinned vault key.`
  if (rail === "vault-demote") return `Stop ${s.from.name} for good, then sweep everything home to its pinned vault key.`
  if (rail === "bridge") return `Bridge ${s.amount} ${s.asset} from ${s.from.name} to ${to}, landing as ${BRIDGE_PAIR[s.asset] ?? s.asset}.`
  if (rail === "perps-transfer") return `Move ${s.amount} USDC in ${s.from.name} to the ${s.dex} dex.`
  return `Send ${s.amount === "max" ? "all of its" : s.amount} ${s.asset} from ${s.from.name} to ${to}.`
}

function reviewLines(s: MoveState, width: number): Line[] {
  const out: Line[] = [...wrap(sentence(s), width).map((t) => line(t, C.hi)), blank(), ...limitLines(s, width), blank()]
  if (s.newAddress) {
    out.push(line("A NEW ADDRESS: nothing has been sent here before. Check it, group by group.", C.look))
    out.push(...wrap(s.newAddress.grouped, width).map((t) => line(t, C.look)))
    out.push({ segs: [{ ...chip("send to this new address", "wallet"), ref: "move:new" }, { text: "  a click, not ⏎ · esc back", fg: C.dim }] })
  } else if (s.refused) {
    out.push(...wrap(s.refused.words, width).map((t) => line(t, C.bad)))
    if (s.refused.line) out.push(blank(), { segs: [{ ...chip("run it in the prompt pane", "wallet"), ref: "move:prompt" }, { text: "  ⏎ puts it on the input line · esc back", fg: C.dim }] })
  } else if (s.starting) out.push(line("Starting…", C.dim))
  else out.push({ segs: [{ ...chip("start", "wallet"), ref: "move:start" }, { text: "  ⏎ starts it: the CLI asks each step here · esc back", fg: C.dim }] })
  if (s.problem) out.push(...wrap(s.problem, width).map((t) => line(t, C.look)))
  return out
}

function stepLines(st: PromptChannelStep, run: MoveRun, s: MoveState, width: number): Line[] {
  const waiting = waitingStep(run)?.id === st.id
  const text = st.text.replace(/\n+$/, "")
  if (st.kind === "show") return text === "" ? [] : wrap(text, width).map((t) => line(t, st.stream === "stderr" ? C.dim : C.ink))
  if (st.kind === "clear") return [line("·", C.dim)]
  const asked = wrap(text, width - 1)
  const head = asked.slice(0, -1).map((t) => line(t, C.hi))
  const last = asked.at(-1) ?? ""
  if (st.kind === "factor") {
    const ended = run.done.includes(st.id)
    return [...head, line(last, C.hi), line(ended ? "  ✓ done" : `  waiting on your ${st.factor === "touch-id" ? "Touch ID" : st.factor === "passkey" ? "passkey" : "security key"}…`, ended ? C.good : C.look)]
  }
  const answer: Seg[] = !waiting
    ? [{ text: " (answered)", fg: C.dim }]
    : st.kind === "secret"
      ? [{ text: s.answer.length ? " [hidden, typed]" : " [hidden]", fg: C.dim }, { text: "▏", fg: C.hi }]
      : [{ text: ` ${s.answer}`, fg: C.hi, bold: true }, { text: "▏", fg: C.hi }]
  const choices = st.kind === "line" ? st.choices.map((c) => line(`  ${c.answer}  ${c.label}`, C.dim)) : []
  return [...head, ...choices, { segs: [{ text: last, fg: C.hi }, ...answer], ...(waiting ? { bg: C.sel } : {}) }]
}

function runningLines(s: MoveState, width: number): Line[] {
  const run = s.run!
  const out: Line[] = [...wrap(run.command, width).map((t) => line(t, C.dim)), ...run.notes.flatMap((n) => wrap(n, width).map((t) => line(t, C.dim)))]
  if (run.warning) out.push(...wrap(run.warning, width).map((t) => line(t, C.look)))
  out.push(blank())
  for (const st of run.steps) out.push(...stepLines(st, run, s, width))
  if (run.steps.length === 0 && !run.outcome) out.push(line("Starting the CLI…", C.dim))
  out.push(blank())
  const o = run.outcome
  if (o) {
    const fg = o.kind === "finished" ? C.good : o.kind === "pending" || o.kind === "cancelled" ? C.look : C.bad
    out.push(...wrap(o.words, width).map((t) => line(t, fg)))
    out.push(o.line ? { segs: [{ ...chip("run it in the prompt pane", "wallet"), ref: "move:prompt" }, { text: "  ⏎ puts it on the input line · esc closes", fg: C.dim }] } : line("⏎ or esc closes", C.dim))
    return out
  }
  const waiting = waitingStep(run)
  const keys = !waiting ? "the CLI is working: it says how it ends" : waiting.kind === "factor" ? "esc cancels the wait" : "⏎ answers · esc cancels"
  out.push({ segs: [{ ...chip("cancel", "wallet"), ref: "move:cancel" }, { text: `  ${keys}`, fg: C.dim }] })
  return out
}

/** The form's lines, for its stage. */
export function moveLines(s: MoveState, home: WalletHome | undefined, width: number): Line[] {
  if (s.stage === "picker") return pickerLines(s, home, width)
  if (s.stage === "review") return reviewLines(s, width)
  if (s.stage === "running") return runningLines(s, width)
  return formLines(s, home, width)
}

export const moveTitle = (s: MoveState): string => (s.stage === "running" ? `move · ${s.run?.outcome ? "ended" : "the CLI asks"}` : s.stage === "review" ? "move · review" : "move")
