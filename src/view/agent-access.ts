// Agent access on the Wallet tab (shared/agent-access.ts): every key on the account with its level, caps and use, the
// wallets it may use and its state; and each change to one. Whether a change runs at once or as the CLI's own steps is
// the core's to say, from the CLI's own table: this only draws what it said and sends what the person picked.
// Pure: keys.ts routes keys here and app.tsx sends what it asks.
import type { AccessKey, AgentAccess, CapReset, KeyChangeAnswer, KeyChangeId, KeyChangeRequest, KeyChangeWay } from "../shared/agent-access"
import type { CeremonyEvent } from "../shared/ceremony"
import { capWords } from "../shared/wallet-home"
import { type CeremonyRun, newRun, type RunEffect, runEvent, runKey, runLines } from "./ceremony-run"
import { wrap } from "./format"
import { blank, chip, type Line, line, type Seg } from "./panes/lines"
import { C } from "./theme"

export type KeysInput = { change: "cap"; text: string; reset: CapReset } | { change: "approve-signer"; text: string } | { change: "wallets"; keep: string[]; at: number }

export interface KeysState {
  kind: "keys"
  access?: AgentAccess
  pick: number
  input?: KeysInput
  /** What the last change did, or why it isn't here. */
  said?: { words: string; tone: "good" | "bad" | "info" }
  starting?: true
  refused?: { words: string; line?: string }
  run?: CeremonyRun
  early?: CeremonyEvent[]
  answer: string
}

export type KeysEffect = { type: "keysRead"; fresh: boolean } | { type: "keyChange"; request: KeyChangeRequest } | RunEffect

export interface KeysStep {
  state?: KeysState
  effect?: KeysEffect
  fill?: string
}

/** Each change's letter on the keys overlay. `s` stops a key, or resumes a stopped one. */
export const CHANGE_KEYS: readonly { key: string; change: KeyChangeId; words: (k: AccessKey) => string }[] = [
  { key: "s", change: "stop", words: () => "stop" },
  { key: "s", change: "resume", words: () => "resume" },
  { key: "r", change: "rotate", words: () => "rotate" },
  { key: "x", change: "revoke", words: () => "revoke" },
  { key: "c", change: "cap", words: () => "cap" },
  { key: "l", change: "level", words: (k) => (k.level === "Read" ? "make Write" : "make Read") },
  { key: "e", change: "embedded", words: (k) => (k.wallets.embedded === "allowed" ? "deny embedded" : "allow embedded") },
  { key: "w", change: "wallets", words: () => "fewer wallets" },
  { key: "o", change: "scope", words: (k) => (k.wallets.scope === "all" ? "only selected" : "every wallet") },
  { key: "a", change: "approve-signer", words: () => "approve a signer" },
]

export const openKeys = (): KeysState => ({ kind: "keys", pick: 0, answer: "" })

export function keysGot(s: KeysState, access: AgentAccess): KeysState {
  return { ...s, access, pick: Math.min(s.pick, Math.max(0, access.keys.length - 1)) }
}

export function keyChanged(s: KeysState, answer: KeyChangeAnswer): KeysStep {
  const { starting: _s, early, refused: _r, ...rest } = s
  if (answer.state === "done") return { state: { ...rest, said: { words: answer.words, tone: answer.ok ? "good" : "bad" } }, effect: { type: "keysRead", fresh: true } }
  let next: KeysState = { ...rest, run: newRun(answer) }
  for (const e of early ?? []) next = keysEvent(next, e)
  return { state: next }
}

export function keyRefused(s: KeysState, words: string, line?: string): KeysState {
  const { starting: _s, early: _e, ...rest } = s
  return { ...rest, refused: { words, ...(line ? { line } : {}) } }
}

export function keysEvent(s: KeysState, e: CeremonyEvent): KeysState {
  if (s.starting && !s.run) return { ...s, early: [...(s.early ?? []), e] }
  if (!s.run) return s
  const run = runEvent(s.run, e)
  return run === s.run ? s : { ...s, run, ...(run.outcome ? { answer: "" } : {}) }
}

const typedChar = (key: { name: string; ctrl?: boolean; meta?: boolean; sequence?: string }): string | undefined => {
  const ch = key.sequence ?? ""
  return !key.ctrl && !key.meta && ch.length === 1 && ch >= " " && ch !== "\u007f" ? ch : undefined
}

const RESETS: readonly CapReset[] = ["daily", "weekly", "monthly", "never"]

function send(s: KeysState, request: KeyChangeRequest): KeysStep {
  const { input: _i, said: _s, refused: _r, ...rest } = s
  return { state: { ...rest, starting: true }, effect: { type: "keyChange", request } }
}

/** A change's letter on the picked key: why not, its fields first, or sent. */
function act(s: KeysState, k: AccessKey, change: KeyChangeId): KeysStep {
  const way = k.changes[change]
  if (!way) return { state: s }
  if (way.way === "not-here") return { state: { ...s, said: { words: way.why, tone: "info" } } }
  if (change === "cap") return { state: { ...s, input: { change, text: "", reset: "daily" } } }
  if (change === "approve-signer") return { state: { ...s, input: { change, text: "" } } }
  if (change === "wallets") return { state: { ...s, input: { change, keep: (k.wallets.selected ?? []).map((w) => w.address), at: 0 } } }
  const base = { change, key: k.prefix }
  if (change === "level") return send(s, { ...base, level: k.level === "Read" ? "write" : "read" })
  if (change === "embedded") return send(s, { ...base, embedded: k.wallets.embedded === "allowed" ? "deny" : "allow" })
  if (change === "scope") return send(s, { ...base, scope: k.wallets.scope === "all" ? "selected" : "all" })
  return send(s, base)
}

function inputKey(s: KeysState, k: AccessKey, input: KeysInput, key: { name: string }, ch: string | undefined, enter: boolean): KeysStep {
  if (key.name === "escape") {
    const { input: _i, ...rest } = s
    return { state: rest }
  }
  if (input.change === "wallets") {
    const all = k.wallets.selected ?? []
    if (key.name === "up" || key.name === "down") return { state: { ...s, input: { ...input, at: Math.max(0, Math.min(all.length - 1, input.at + (key.name === "up" ? -1 : 1))) } } }
    if (ch === " ") {
      const address = all[input.at]?.address
      if (!address) return { state: s }
      const keep = input.keep.includes(address) ? input.keep.filter((a) => a !== address) : [...input.keep, address]
      return { state: { ...s, input: { ...input, keep } } }
    }
    if (enter) return send(s, { change: "wallets", key: k.prefix, wallets: input.keep })
    return { state: s }
  }
  if (key.name === "backspace") return { state: { ...s, input: { ...input, text: input.text.slice(0, -1) } } }
  if (input.change === "cap" && (key.name === "left" || key.name === "right")) {
    const i = RESETS.indexOf(input.reset)
    return { state: { ...s, input: { ...input, reset: RESETS[(i + (key.name === "left" ? -1 : 1) + RESETS.length) % RESETS.length]! } } }
  }
  if (enter) {
    if (input.change === "approve-signer") return send(s, { change: "approve-signer", key: k.prefix, code: input.text.trim() })
    if (input.text === "clear") return send(s, { change: "cap", key: k.prefix, capUsd: "clear" })
    const usd = Number(input.text)
    if (!(usd > 0) || !/^\d{1,9}(?:\.\d{1,2})?$/.test(input.text)) return { state: { ...s, said: { words: "The cap is a dollar figure above 0, with at most two decimals, or clear.", tone: "bad" } } }
    return send(s, { change: "cap", key: k.prefix, capUsd: usd, reset: input.reset })
  }
  const ok = input.change === "cap" ? ch !== undefined && /[0-9.clear]/.test(ch) && input.text.length < 12 : ch !== undefined && /[A-Za-z0-9-]/.test(ch) && input.text.length < 64
  return ok ? { state: { ...s, input: { ...input, text: input.text + ch } } } : { state: s }
}

export function keysKey(s: KeysState, key: { name: string; ctrl?: boolean; meta?: boolean; shift?: boolean; sequence?: string }): KeysStep {
  const ch = typedChar(key)
  const enter = key.name === "return" || key.name === "enter"
  if (s.run) {
    if (s.run.outcome) {
      if (enter && s.run.outcome.line) return { fill: s.run.outcome.line }
      if (enter || key.name === "escape") {
        const { run: _r, answer: _a, ...rest } = s
        return { state: { ...rest, answer: "", said: { words: s.run.outcome.words, tone: s.run.outcome.kind === "finished" ? "good" : "info" } }, effect: { type: "keysRead", fresh: true } }
      }
      return { state: s }
    }
    const next = runKey(s.run, s.answer, key, ch, enter)!
    return { state: { ...s, answer: next.answer, run: next.run }, ...(next.effect ? { effect: next.effect } : {}) }
  }
  if (s.starting) return { state: s }
  const keys = s.access?.keys ?? []
  const k = keys[s.pick]
  if (s.input && k) return inputKey(s, k, s.input, key, ch, enter)
  if (key.name === "escape") return s.refused ? { state: { ...s, refused: undefined } } : {}
  if (s.refused?.line && enter) return { fill: s.refused.line }
  if (key.name === "up" || key.name === "down") return { state: { ...s, pick: Math.max(0, Math.min(keys.length - 1, s.pick + (key.name === "up" ? -1 : 1))), said: undefined } }
  if (!k || ch === undefined) return { state: s }
  const hit = CHANGE_KEYS.find((c) => c.key === ch && k.changes[c.change] !== undefined)
  return hit ? act(s, k, hit.change) : { state: s }
}

export function keysClick(s: KeysState, ref: string): KeysStep {
  if (ref === "keys:cancel" && s.run && !s.run.outcome) return { state: s, effect: { type: "ceremonyCancel", ceremonyId: s.run.ceremonyId } }
  if (ref === "keys:prompt") return s.refused?.line ? { fill: s.refused.line } : s.run?.outcome?.line ? { fill: s.run.outcome.line } : { state: s }
  if (ref.startsWith("keys:do:") && !s.run && !s.starting) {
    const [, , at, change] = ref.split(":")
    const k = s.access?.keys[Number(at)]
    if (k) return act({ ...s, pick: Number(at) }, k, change as KeyChangeId)
  }
  return { state: s }
}

// The lines.

const STATE_FG: Readonly<Record<AccessKey["state"], string>> = { active: C.ink, rotating: C.look, stopped: C.look, revoked: C.dim, expired: C.dim }
const WAY_WORDS: Readonly<Record<KeyChangeWay["way"], string>> = { "at-once": "now", steps: "steps", "not-here": "not here" }

function keyLines(k: AccessKey, i: number, s: KeysState, width: number, now: number, money: (usd: number) => string): Line[] {
  const picked = i === s.pick
  const who = [k.label, k.agent ? `agent ${k.agent}` : "not held here"].filter(Boolean).join(" · ")
  const out: Line[] = [{ segs: [{ text: picked ? "▸ " : "  ", fg: C.hi }, { text: k.prefix, fg: C.hi, bold: true }, { text: `  ${who}  `, fg: C.dim }, { text: k.level, fg: C.ink }, { text: `  ${k.stateWords}`, fg: STATE_FG[k.state] }], ...(picked ? { bg: C.sel } : {}) }]
  const indent = (t: string, fg: string = C.dim) => line(`    ${t}`, fg)
  if (k.caps.length === 0) out.push(indent("no cap on it", C.look))
  for (const cap of k.caps) out.push(...wrap(capWords(cap, now, money), width - 4).map((t) => indent(t)))
  const scope = k.wallets.scope === "all" ? "every wallet the account links" : k.wallets.selected === null ? "only its selected wallets (not read)" : `only ${k.wallets.selected.map((w) => w.name).join(", ") || "none"}`
  out.push(...wrap(`uses ${scope} · embedded wallet ${k.wallets.embedded}`, width - 4).map((t) => indent(t)))
  if (k.wallets.bound.length) out.push(...wrap(`agent wallets on it: ${k.wallets.bound.map((w) => `${w.name} (${w.chain})`).join(", ")}`, width - 4).map((t) => indent(t)))
  if (!picked) return out
  const chips: Seg[] = []
  for (const c of CHANGE_KEYS) {
    const way = k.changes[c.change]
    if (!way) continue
    if (chips.length) chips.push({ text: " ", fg: C.ink })
    chips.push({ text: `${c.key} `, fg: C.dim }, { ...chip(`${c.words(k)} · ${WAY_WORDS[way.way]}`, "wallet"), ref: `keys:do:${i}:${c.change}`, ...(way.way === "not-here" ? { fg: C.dim } : {}) })
  }
  const rows: Seg[][] = [[]]
  const cells = (segs: readonly Seg[]) => segs.reduce((n, seg) => n + seg.text.length, 0)
  for (let at = 0; at < chips.length; at += 3) {
    const item = chips.slice(at, at + 3)
    const row = rows.at(-1)!
    if (row.length && cells(row) + cells(item) + 4 > width) rows.push([])
    rows.at(-1)!.push(...item)
  }
  out.push(...rows.map((segs) => ({ segs: [{ text: "    ", fg: C.ink }, ...segs] })))
  return out
}

function inputLines(s: KeysState, k: AccessKey, input: KeysInput, width: number): Line[] {
  if (input.change === "wallets") {
    const all = k.wallets.selected ?? []
    return [
      line(`The wallets ${k.prefix} keeps: space takes one off or puts it back. Only fewer runs here.`, C.hi),
      ...all.map((w, i): Line => ({ segs: [{ text: i === input.at ? "▸ " : "  ", fg: C.hi }, { text: input.keep.includes(w.address) ? "[x] " : "[ ] ", fg: C.ink }, { text: `${w.name} (${w.chain})`, fg: C.ink }], ...(i === input.at ? { bg: C.sel } : {}) })),
      line("⏎ sends it · esc back", C.dim),
    ]
  }
  if (input.change === "approve-signer") return [line(`The code the trading machine printed, for ${k.prefix}: `, C.hi), { segs: [{ text: `  ${input.text}`, fg: C.hi, bold: true }, { text: "▏", fg: C.hi }], bg: C.sel }, ...wrap("Then the CLI asks for the full fingerprint, and Candle for your approval in the browser. ⏎ goes on · esc back", width).map((t) => line(t, C.dim))]
  return [
    line(`${k.prefix}'s cap, in dollars, or clear:`, C.hi),
    { segs: [{ text: `  $${input.text}`, fg: C.hi, bold: true }, { text: "▏", fg: C.hi }, { text: `   resets ‹ ${input.reset} ›`, fg: C.ink }], bg: C.sel },
    ...wrap("A cap is Candle's on the key: the CLI asks you, and Candle for your approval in the browser where it rises. ⏎ goes on · ← → reset · esc back", width).map((t) => line(t, C.dim)),
  ]
}

export function keysLines(s: KeysState, width: number, now: number, money: (usd: number) => string): Line[] {
  if (s.run) return runLines(s.run, s.answer, width, "keys")
  if (!s.access) return [line("Reading the keys…", C.dim)]
  if (s.access.failed) return wrap(`Couldn't read the keys: ${s.access.failed}`, width).map((t) => line(t, C.look))
  const k = s.access.keys[s.pick]
  if (s.input && k) return inputLines(s, k, s.input, width)
  const out: Line[] = []
  if (s.access.keys.length === 0) out.push(line("No keys on the account.", C.dim))
  s.access.keys.forEach((key, i) => out.push(...keyLines(key, i, s, width, now, money), ...(i < s.access!.keys.length - 1 ? [blank()] : [])))
  out.push(blank())
  if (s.refused) {
    out.push(...wrap(s.refused.words, width).map((t) => line(t, C.bad)))
    if (s.refused.line) out.push({ segs: [{ ...chip("run it in the prompt pane", "wallet"), ref: "keys:prompt" }, { text: "  ⏎ puts it on the input line", fg: C.dim }] })
  }
  if (s.said) out.push(...wrap(s.said.words, width).map((t) => line(t, s.said!.tone === "good" ? C.good : s.said!.tone === "bad" ? C.bad : C.look)))
  if (s.starting) out.push(line("Asking the core…", C.dim))
  out.push(...wrap("now: it only narrows, so it runs at once · steps: the CLI asks you here, and Candle may ask in your browser · ↑/↓ keys · esc closes", width).map((t) => line(t, C.dim)))
  return out
}

export const keysTitle = (s: KeysState): string => (s.run ? `agent access · ${s.run.outcome ? "ended" : "the CLI asks"}` : "agent access")
