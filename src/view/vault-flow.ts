// A vault step, guided (shared/vault-flows.ts): what it does and the fields it takes, then the CLI's own steps drawn
// in place (ceremony-run.ts). "New agent wallet" is one wizard: promote, then fund it on the Move form's own rail.
// Pure: keys.ts routes keys here and app.tsx sends what it asks; a test reads what's drawn.
import type { CeremonyEvent } from "../shared/ceremony"
import { FACTOR_WORDS, type FactorChoice, flowProblem, MAC_FACTORS, NEW_AGENT_WALLET_STEPS, RESTORE_COUNT_MAX, RESTORE_COUNTS, RESTORE_COUNTS_HELP, type RestoreCount, VAULT_FLOWS, type VaultFlowId, type VaultFlowRequest, type VaultFlowStart } from "../shared/vault-flows"
import { type HomeWallet, vaultGroupLabel, type WalletHome, type WayIn } from "../shared/wallet-home"
import { short } from "../shared/wallet-names"
import { type CeremonyRun, newRun, promptPaneLines, type RunEffect, runEvent, runKey, runLines } from "./ceremony-run"
import { wrap } from "./format"
import { blank, chip, type Line, line, type Seg } from "./panes/lines"
import { C } from "./theme"

type Field = "factor" | "envelope" | "path" | "chain" | "label" | "from" | "agent" | RestoreCount

const FIELDS: Readonly<Record<VaultFlowId, readonly Field[]>> = {
  setup: [],
  "factor-add": ["factor"],
  "factor-remove": ["envelope"],
  backup: ["path"],
  "verify-backup": ["path"],
  "phrase-show": [],
  restore: ["vault", "tee", "external", "evm"],
  "new-key": ["chain", "label"],
  promote: ["from", "agent", "label"],
}

export interface VaultFlowState {
  kind: "vaultFlow"
  flow: VaultFlowId
  /** `intro`: what it does and its fields. `running`: the CLI's steps. `fund`: the new agent wallet's second step. */
  stage: "intro" | "running" | "fund"
  field: number
  factor: number
  envelope: number
  path: string
  chain: "solana" | "evm"
  label: string
  from: number
  agent: number
  /** `restore`: each count as typed, digits only; empty is the CLI's own default. */
  counts: Record<RestoreCount, string>
  problem?: string
  starting?: true
  refused?: { words: string; line?: string }
  run?: CeremonyRun
  early?: CeremonyEvent[]
  answer: string
}

export type VaultFlowEffect = { type: "vaultFlowStart"; request: VaultFlowRequest } | RunEffect

/** What a key did: the overlay after it (none: closed), what to send, a line for the input, or the Move form to open. */
export interface VaultFlowStep {
  state?: VaultFlowState
  effect?: VaultFlowEffect
  fill?: string
  /** The new agent wallet's second step: the Move form, from this vault key. */
  fundFrom?: string
}

const isCount = (f: Field): f is RestoreCount => Object.hasOwn(RESTORE_COUNTS, f)
const macHome = (home: WalletHome | undefined) => home?.vault.label === vaultGroupLabel("mac")
const factorsOf = (home: WalletHome | undefined): FactorChoice[] => (Object.keys(FACTOR_WORDS) as FactorChoice[]).filter((f) => macHome(home) || !MAC_FACTORS.includes(f))
const waysOf = (home: WalletHome | undefined): (WayIn & { id: string })[] => (home?.vault.vault.state === "present" ? home.vault.vault.waysIn.filter((w): w is WayIn & { id: string } => w.id !== undefined) : [])
const vaultKeysOf = (home: WalletHome | undefined): (HomeWallet & { label: string })[] => (home?.vault.keys ?? []).filter((k): k is HomeWallet & { label: string } => k.label !== undefined)
const agentsOf = (home: WalletHome | undefined): string[] => home?.agents.keys.map((k) => k.agent) ?? []

export function openVaultFlow(flow: VaultFlowId): VaultFlowState {
  return { kind: "vaultFlow", flow, stage: "intro", field: 0, factor: 0, envelope: 0, path: "", chain: "solana", label: "", from: 0, agent: 0, counts: { vault: "", tee: "", external: "", evm: "" }, answer: "" }
}

/** What goes to the core: the flow and its fields, never a command line; or why it can't go yet. */
export function flowRequest(s: VaultFlowState, home: WalletHome | undefined): VaultFlowRequest | string {
  const req: VaultFlowRequest = { flow: s.flow }
  for (const f of FIELDS[s.flow]) {
    if (f === "factor") req.factor = factorsOf(home)[s.factor]
    if (f === "envelope") {
      const way = waysOf(home)[s.envelope]
      if (!way) return "No way in to remove: the vault's status lists none by its id."
      req.envelope = way.id
    }
    if (f === "path") req.path = s.path.trim()
    if (f === "chain") req.chain = s.chain
    if (f === "from") {
      const key = vaultKeysOf(home)[s.from]
      if (!key) return "Unlock to list your vault keys first: the new agent wallet sweeps home to one of them."
      req.from = key.label
    }
    if (f === "agent") {
      const agent = agentsOf(home)[s.agent]
      if (!agent) return "No agent has a key in the Candle Harness to bind it to."
      req.agent = agent
    }
    if (f === "label") req.label = s.label.trim() || (s.flow === "promote" && req.agent ? `${req.agent}-tee` : "")
    if (isCount(f) && s.counts[f] !== "") req.counts = { ...req.counts, [f]: Number(s.counts[f]) }
  }
  return flowProblem(req, macHome(home)) ?? req
}

export function vaultFlowStarted(s: VaultFlowState, answer: VaultFlowStart): VaultFlowState {
  const { starting: _s, early, refused: _r, problem: _p, ...rest } = s
  let next: VaultFlowState = { ...rest, stage: "running", run: newRun(answer) }
  for (const e of early ?? []) next = vaultFlowEvent(next, e)
  return next
}

export function vaultFlowRefused(s: VaultFlowState, words: string, line?: string): VaultFlowState {
  const { starting: _s, early: _e, ...rest } = s
  return { ...rest, stage: "intro", refused: { words, ...(line ? { line } : {}) } }
}

export function vaultFlowEvent(s: VaultFlowState, e: CeremonyEvent): VaultFlowState {
  if (s.starting && !s.run) return { ...s, early: [...(s.early ?? []), e] }
  if (!s.run) return s
  const run = runEvent(s.run, e)
  return run === s.run ? s : { ...s, run, ...(run.outcome ? { answer: "" } : {}) }
}

const typedChar = (key: { name: string; ctrl?: boolean; meta?: boolean; sequence?: string }): string | undefined => {
  const ch = key.sequence ?? ""
  return !key.ctrl && !key.meta && ch.length === 1 && ch >= " " && ch !== "\u007f" ? ch : undefined
}

function start(s: VaultFlowState, home: WalletHome | undefined): VaultFlowStep {
  const req = flowRequest(s, home)
  if (typeof req === "string") return { state: { ...s, problem: req } }
  const { problem: _p, refused: _r, ...clean } = s
  return { state: { ...clean, starting: true }, effect: { type: "vaultFlowStart", request: req } }
}

const fundsFrom = (s: VaultFlowState, home: WalletHome | undefined) => vaultKeysOf(home)[s.from]?.address

export function vaultFlowKey(s: VaultFlowState, home: WalletHome | undefined, key: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string }): VaultFlowStep {
  const ch = typedChar(key)
  const enter = key.name === "return" || key.name === "enter"
  if (s.stage === "fund") {
    if (enter) {
      const from = fundsFrom(s, home)
      return from ? { fundFrom: from } : { state: { ...s, problem: "That vault key isn't listed any more: unlock to list them, then fund it from the Move form." } }
    }
    return key.name === "escape" ? {} : { state: s }
  }
  if (s.stage === "running" && s.run) {
    if (s.run.outcome) {
      if (enter && s.run.outcome.line) return { fill: s.run.outcome.line }
      if (enter && s.flow === "promote" && s.run.outcome.kind === "finished") return { state: { ...s, stage: "fund" } }
      if (enter || key.name === "escape") return {}
      return { state: s }
    }
    const next = runKey(s.run, s.answer, key, ch, enter)!
    return { state: { ...s, answer: next.answer, run: next.run }, ...(next.effect ? { effect: next.effect } : {}) }
  }
  if (key.name === "escape") return {}
  if (s.starting) return { state: s }
  if (s.refused?.line && enter) return { fill: s.refused.line }
  const fields = FIELDS[s.flow]
  const field = fields[s.field]
  const { problem: _p, ...clear } = s
  if (key.name === "up" || (key.name === "tab" && key.shift)) return { state: { ...clear, field: Math.max(0, s.field - 1) } }
  if (key.name === "down" || key.name === "tab") return { state: { ...clear, field: Math.min(Math.max(0, fields.length - 1), s.field + 1) } }
  if (enter) return s.field < fields.length - 1 ? { state: { ...clear, field: s.field + 1 } } : start(s, home)
  const cycle = (n: number, count: number, step: number) => (count === 0 ? 0 : (n + step + count) % count)
  if (key.name === "left" || key.name === "right") {
    const step = key.name === "left" ? -1 : 1
    if (field === "factor") return { state: { ...clear, factor: cycle(s.factor, factorsOf(home).length, step) } }
    if (field === "envelope") return { state: { ...clear, envelope: cycle(s.envelope, waysOf(home).length, step) } }
    if (field === "chain") return { state: { ...clear, chain: s.chain === "solana" ? "evm" : "solana" } }
    if (field === "from") return { state: { ...clear, from: cycle(s.from, vaultKeysOf(home).length, step) } }
    if (field === "agent") return { state: { ...clear, agent: cycle(s.agent, agentsOf(home).length, step) } }
    return { state: s }
  }
  if (field !== undefined && isCount(field)) {
    const now = s.counts[field]
    if (key.name === "backspace") return { state: { ...clear, counts: { ...s.counts, [field]: now.slice(0, -1) } } }
    if (ch !== undefined && /[0-9]/.test(ch) && now.length < String(RESTORE_COUNT_MAX).length) return { state: { ...clear, counts: { ...s.counts, [field]: now + ch } } }
    return { state: s }
  }
  if (field === "path" || field === "label") {
    const now = field === "path" ? s.path : s.label
    if (key.name === "backspace") return { state: { ...clear, [field]: now.slice(0, -1) } }
    const ok = field === "path" ? ch !== undefined && now.length < 1024 : ch !== undefined && /[A-Za-z0-9._-]/.test(ch) && now.length < 40
    if (ok) return { state: { ...clear, [field]: now + ch } }
  }
  return { state: s }
}

export function vaultFlowClick(s: VaultFlowState, home: WalletHome | undefined, ref: string): VaultFlowStep {
  if (ref === "flow:start" && s.stage === "intro" && !s.starting) return start(s, home)
  if (ref === "flow:prompt") return s.refused?.line ? { fill: s.refused.line } : s.run?.outcome?.line ? { fill: s.run.outcome.line } : { state: s }
  if (ref === "flow:cancel" && s.run && !s.run.outcome) return { state: s, effect: { type: "ceremonyCancel", ceremonyId: s.run.ceremonyId } }
  if (ref === "flow:next" && s.run?.outcome?.kind === "finished" && s.flow === "promote") return { state: { ...s, stage: "fund" } }
  if (ref === "flow:fund" && s.stage === "fund") return vaultFlowKey(s, home, { name: "return" })
  if (ref.startsWith("fill:")) return { fill: ref.slice(5) }
  return { state: s }
}

// The lines.

const LABEL_W = 9
const FIELD_NAME: Readonly<Record<Field, string>> = {
  factor: "Kind",
  envelope: "Way in",
  path: "Where",
  chain: "Chain",
  label: "Name",
  from: "Home to",
  agent: "For",
  vault: RESTORE_COUNTS.vault.field,
  tee: RESTORE_COUNTS.tee.field,
  external: RESTORE_COUNTS.external.field,
  evm: RESTORE_COUNTS.evm.field,
}

function fieldLine(s: VaultFlowState, f: Field, i: number, text: string, opts: { cycles?: boolean; typed?: boolean }): Line {
  const lit = s.stage === "intro" && s.field === i
  const width = Math.max(LABEL_W, ...FIELDS[s.flow].map((g) => FIELD_NAME[g].length + 1))
  const segs: Seg[] = [{ text: lit ? "▸ " : "  ", fg: C.hi }, { text: FIELD_NAME[f].padEnd(width), fg: C.dim }]
  if (opts.cycles && lit) segs.push({ text: `‹ ${text} ›`, fg: C.hi, bold: true })
  else segs.push({ text, fg: text.startsWith("(") ? C.dim : C.hi, ...(lit ? { bold: true } : {}) })
  if (opts.typed && lit) segs.push({ text: "▏", fg: C.hi })
  return { segs, ...(lit ? { bg: C.sel } : {}) }
}

function fieldLines(s: VaultFlowState, home: WalletHome | undefined): Line[] {
  return FIELDS[s.flow].map((f, i) => {
    if (f === "factor") return fieldLine(s, f, i, FACTOR_WORDS[factorsOf(home)[s.factor] ?? "passphrase"], { cycles: true })
    if (f === "envelope") {
      const way = waysOf(home)[s.envelope]
      return fieldLine(s, f, i, way ? `${way.factor}${way.label ? ` "${way.label}"` : ""}` : "(none listed)", { cycles: true })
    }
    if (f === "path") return fieldLine(s, f, i, s.path || (s.flow === "backup" ? "(icloud, or a new file's full path)" : "(the backup file's full path)"), { typed: true })
    if (f === "chain") return fieldLine(s, f, i, s.chain === "solana" ? "Solana" : "Robinhood Chain", { cycles: true })
    if (f === "from") {
      const key = vaultKeysOf(home)[s.from]
      return fieldLine(s, f, i, key ? `${key.label} (${short(key.address)})` : "(unlock to list your vault keys)", { cycles: true })
    }
    if (f === "agent") return fieldLine(s, f, i, agentsOf(home)[s.agent] ?? "(no agent has a key here)", { cycles: true })
    if (isCount(f)) return fieldLine(s, f, i, s.counts[f] || `(${RESTORE_COUNTS[f].empty})`, { typed: true })
    const agent = agentsOf(home)[s.agent]
    return fieldLine(s, f, i, s.label || (s.flow === "promote" && agent ? `(${agent}-tee)` : "(letters, digits, dot, dash)"), { typed: true })
  })
}

function introLines(s: VaultFlowState, home: WalletHome | undefined, width: number): Line[] {
  const flow = VAULT_FLOWS[s.flow]
  const out: Line[] = []
  if (s.flow === "promote") out.push(line(`Step 1 of 2: ${NEW_AGENT_WALLET_STEPS[0].toLowerCase()}`, C.head))
  out.push(...wrap(flow.does, width).map((t) => line(t, C.ink)))
  out.push(line(`Runs     ${flow.runs}, step by step here`, C.dim))
  if (flow.sensitive) out.push(...wrap("It may show a secret. Write it down away from any screen: nothing of it is kept here once the CLI clears it.", width).map((t) => line(t, C.look)))
  const fields = fieldLines(s, home)
  if (s.flow === "restore") out.push(blank(), ...wrap(RESTORE_COUNTS_HELP, width).map((t) => line(t, C.dim)))
  if (fields.length) out.push(blank(), ...fields)
  if (s.flow === "promote" && vaultKeysOf(home).length === 0) out.push(blank(), { segs: [{ ...chip("unlock to list", "wallet"), ref: "fill:candle vault list" }, { text: "  lists your vault keys in the prompt pane", fg: C.dim }] })
  out.push(blank())
  if (s.refused) {
    out.push(...wrap(s.refused.words, width).map((t) => line(t, C.bad)))
    if (s.refused.line) out.push(blank(), ...promptPaneLines(s.refused.line, "flow:prompt", " · esc closes", width))
  }
  if (s.problem) out.push(...wrap(s.problem, width).map((t) => line(t, C.look)))
  if (s.starting) out.push(line("Starting…", C.dim))
  else if (!s.refused?.line) out.push({ segs: [{ ...chip("start", "wallet"), ref: "flow:start" }, { text: `  ⏎ ${FIELDS[s.flow].length ? "next field, then starts it" : "starts it"}: the CLI asks each step here · esc closes`, fg: C.dim }] })
  return out
}

function fundLines(s: VaultFlowState, home: WalletHome | undefined, width: number): Line[] {
  const key = vaultKeysOf(home)[s.from]
  return [
    line(`Step 2 of 2: ${NEW_AGENT_WALLET_STEPS[1].toLowerCase()}`, C.head),
    ...wrap(`The new agent wallet is made and bound. Fund it from ${key?.label ?? "your vault key"} on the Move form: you pick it there as where the funds go, and the CLI asks you to confirm.`, width).map((t) => line(t, C.ink)),
    blank(),
    ...(s.problem ? wrap(s.problem, width).map((t) => line(t, C.look)) : []),
    { segs: [{ ...chip("fund it", "wallet"), ref: "flow:fund" }, { text: "  ⏎ opens the Move form · esc closes", fg: C.dim }] },
  ]
}

export function vaultFlowLines(s: VaultFlowState, home: WalletHome | undefined, width: number): Line[] {
  if (s.stage === "fund") return fundLines(s, home, width)
  if (s.stage === "running" && s.run) {
    const out = runLines(s.run, s.answer, width, "flow")
    if (s.flow === "promote" && s.run.outcome?.kind === "finished") out.splice(out.length - 1, 1, { segs: [{ ...chip("next: fund it", "wallet"), ref: "flow:next" }, { text: "  ⏎ goes on to step 2 · esc closes", fg: C.dim }] })
    return out
  }
  return introLines(s, home, width)
}

export const vaultFlowTitle = (s: VaultFlowState): string => `vault · ${VAULT_FLOWS[s.flow].label.toLowerCase()}${s.stage === "running" ? (s.run?.outcome ? " · ended" : " · the CLI asks") : ""}`
