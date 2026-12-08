// One run of the CLI's own steps, as the core relays them on the `ceremony` topic (core/ceremony.ts): drawn in place
// and answered by what the person types, for a move, a vault step or a change to a key alike. Pure: the overlay that
// holds a run routes keys here and app.tsx sends what it asks.
//
// What the person types lives in the overlay's `answer` alone and is cleared the moment it's sent. A `clear` drops
// everything shown before it, as the terminal would. A run whose steps came marked sensitive keeps what the contract
// allows (`CeremonyEvent` in shared/ceremony.ts): once it ends finished or pending, only what the CLI said after its last
// ask or clear, and nothing otherwise. Nothing is ever answered for the person: a typed confirm is typed by them.
import type { CeremonyEvent, CeremonyOutcome } from "../shared/ceremony"
import type { PromptChannelStep } from "../shared/prompt-channel-contract"
import { wrap } from "./format"
import { blank, chip, type Line, line, type Seg } from "./panes/lines"
import { C } from "./theme"

export interface CeremonyRun {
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
  /** Its steps may show a secret: their text goes at a clear, and at the end all but what came after the last ask or clear. */
  sensitive?: true
  /** Shown text a clear or the end dropped, so the person knows it was there. */
  wiped?: true
}

/** What a sensitive run tells the person it keeps, true however it ends: the contract's rule (`CeremonyEvent`) in words. */
export const SECRET_KEPT_WORDS =
  "It may show a secret: write it down away from any screen. This window wipes what it showed at each clear; when it ends, only what it said after its last question or clear stays, and nothing if it was cancelled or failed."

export type RunEffect = { type: "ceremonyAnswer"; ceremonyId: string; step: number; text: string } | { type: "ceremonyCancel"; ceremonyId: string }

const ANSWERED: ReadonlySet<PromptChannelStep["kind"]> = new Set(["line", "secret", "confirm", "path"])

export const newRun = (started: { ceremonyId: string; command: string; notes: string[]; warning?: string; sensitive?: boolean }): CeremonyRun => ({
  ceremonyId: started.ceremonyId,
  command: started.command,
  notes: started.notes,
  ...(started.warning ? { warning: started.warning } : {}),
  steps: [],
  done: [],
  answered: [],
  ...(started.sensitive ? { sensitive: true as const } : {}),
})

/** The step the CLI waits on the person for, if any. */
export function waitingStep(run: CeremonyRun | undefined): PromptChannelStep | undefined {
  if (!run || run.outcome) return undefined
  const last = run.steps.findLast((st) => ANSWERED.has(st.kind) || st.kind === "factor")
  if (!last) return undefined
  if (last.kind === "factor") return run.done.includes(last.id) ? undefined : last
  return run.answered.includes(last.id) ? undefined : last
}

/** One event for this run: a clear drops what was shown before it, and a sensitive run's end all but its closing notes. */
export function runEvent(run: CeremonyRun, e: CeremonyEvent): CeremonyRun {
  if (run.ceremonyId !== e.ceremonyId || run.outcome) return run
  if (e.type === "step") {
    const sensitive = run.sensitive || e.sensitive ? { sensitive: true as const } : {}
    if (e.step.kind === "clear") return { ...run, ...sensitive, steps: [e.step], wiped: true }
    return { ...run, ...sensitive, steps: [...run.steps, e.step] }
  }
  if (e.type === "done") return { ...run, done: [...run.done, e.id] }
  if (e.type === "ended") {
    if (!run.sensitive) return { ...run, outcome: e.outcome }
    // One that ran to its end keeps what the CLI said after the last thing it asked or cleared: its closing notes. A
    // secret it showed came before it asked for that secret back, so it goes.
    const ran = e.outcome.kind === "finished" || e.outcome.kind === "pending"
    const last = run.steps.map((st) => st.kind !== "show").lastIndexOf(true)
    return { ...run, outcome: e.outcome, steps: ran && last >= 0 ? run.steps.slice(last + 1) : [], wiped: true }
  }
  return run
}

/** A key while the run is open: the answer typed so far, and what to send. Undefined when it's over (the overlay decides). */
export function runKey(run: CeremonyRun, answer: string, key: { name: string }, ch: string | undefined, enter: boolean): { answer: string; run: CeremonyRun; effect?: RunEffect } | undefined {
  if (run.outcome) return undefined
  const waiting = waitingStep(run)
  if (key.name === "escape") return { answer: "", run, effect: { type: "ceremonyCancel", ceremonyId: run.ceremonyId } }
  if (!waiting || waiting.kind === "factor") return { answer, run }
  if (key.name === "backspace") return { answer: answer.slice(0, -1), run }
  if (enter) {
    const choice = waiting.kind === "line" && waiting.choices.length > 0 && !waiting.choices.some((c) => c.answer === answer)
    if (choice) return { answer, run }
    return { answer: "", run: { ...run, answered: [...run.answered, waiting.id] }, effect: { type: "ceremonyAnswer", ceremonyId: run.ceremonyId, step: waiting.id, text: answer } }
  }
  if (ch !== undefined && answer.length < 4096) return { answer: answer + ch, run }
  return { answer, run }
}

/** A step's lines, the one waiting lit with what's typed (a secret only as typed or not). */
export function stepLines(st: PromptChannelStep, run: CeremonyRun, answer: string, width: number): Line[] {
  const waiting = waitingStep(run)?.id === st.id
  const text = st.text.replace(/\n+$/, "")
  // The CLI's own columns (its fields, the phrase's rows) are kept wherever a line fits.
  if (st.kind === "show") return text === "" ? [] : text.split("\n").flatMap((l) => (l.trimEnd().length <= width ? [l.trimEnd()] : wrap(l, width))).map((t) => line(t, st.stream === "stderr" ? C.dim : C.ink))
  if (st.kind === "clear") return [line("· the CLI cleared its screen: what it showed before is gone from here too", C.dim)]
  const asked = wrap(text, width - 1)
  const head = asked.slice(0, -1).map((t) => line(t, C.hi))
  const last = asked.at(-1) ?? ""
  if (st.kind === "factor") {
    const ended = run.done.includes(st.id)
    return [...head, line(last, C.hi), line(ended ? "  ✓ done" : `  waiting on your ${st.factor === "touch-id" ? "Touch ID" : st.factor === "passkey" ? "passkey" : "security key"}…`, ended ? C.good : C.look)]
  }
  const typed: Seg[] = !waiting
    ? [{ text: " (answered)", fg: C.dim }]
    : st.kind === "secret"
      ? [{ text: answer.length ? " [hidden, typed]" : " [hidden]", fg: C.dim }, { text: "▏", fg: C.hi }]
      : st.kind === "line" && st.enter
        ? [{ text: " ⏎", fg: C.dim }]
        : [{ text: ` ${answer}`, fg: C.hi, bold: true }, { text: "▏", fg: C.hi }]
  const choices = st.kind === "line" ? st.choices.map((c) => line(`  ${c.answer}  ${c.label}`, C.dim)) : []
  const lit = waiting ? { bg: C.sel } : {}
  // A prompt that names a whole address leaves no room after it: what's typed goes on its own line, never cut.
  if (last.length + typed.reduce((n, s) => n + s.text.length, 0) > width) return [...head, ...choices, { segs: [{ text: last, fg: C.hi }], ...lit }, { segs: typed, ...lit }]
  return [...head, ...choices, { segs: [{ text: last, fg: C.hi }, ...typed], ...lit }]
}

/**
 * The run's lines: the command, its notes, each step, then how it ended or what the keys do. `ref`: the overlay's own
 * prefix for its chips (`move`, `flow`, `keys`).
 */
/** The TUI's own words beside a command the CLI's steps can't be asked for here: the prompt pane runs it as it always has. */
export function promptPaneLines(command: string, ref: string, after: string, width: number): Line[] {
  return [
    ...wrap(`Until then it runs in the prompt pane: ${command}`, width).map((t) => line(t, C.dim)),
    { segs: [{ ...chip("run it in the prompt pane", "wallet"), ref }, { text: `  ⏎ puts it on the input line${after}`, fg: C.dim }] },
  ]
}

export function runLines(run: CeremonyRun, answer: string, width: number, ref: string): Line[] {
  const out: Line[] = [...wrap(run.command, width).map((t) => line(t, C.dim)), ...run.notes.flatMap((n) => wrap(n, width).map((t) => line(t, C.dim)))]
  if (run.warning) out.push(...wrap(run.warning, width).map((t) => line(t, C.look)))
  if (run.sensitive && !run.outcome) out.push(...wrap(SECRET_KEPT_WORDS, width).map((t) => line(t, C.look)))
  out.push(blank())
  const kept = run.outcome && run.wiped && run.sensitive && run.steps.length > 0
  if (kept) out.push(...wrap("What it showed up to its last question or clear is gone from this window. After that it said:", width).map((t) => line(t, C.dim)), blank())
  for (const st of run.steps) out.push(...stepLines(st, run, answer, width))
  if (run.steps.length === 0 && !run.outcome) out.push(line("Starting the CLI…", C.dim))
  if (run.outcome && run.wiped && run.sensitive && !kept) out.push(line("What it showed is gone from this window.", C.dim))
  out.push(blank())
  const o = run.outcome
  if (o) {
    const fg = o.kind === "finished" ? C.good : o.kind === "pending" || o.kind === "cancelled" ? C.look : C.bad
    out.push(...wrap(o.words, width).map((t) => line(t, fg)))
    if (o.line) out.push(...promptPaneLines(o.line, `${ref}:prompt`, " · esc closes", width))
    else out.push(line("⏎ or esc closes", C.dim))
    return out
  }
  const waiting = waitingStep(run)
  const keys = !waiting ? "the CLI is working: it says how it ends" : waiting.kind === "factor" ? "esc cancels the wait" : waiting.kind === "line" && waiting.enter ? "⏎ goes on · esc cancels" : "⏎ answers · esc cancels"
  out.push({ segs: [{ ...chip("cancel", "wallet"), ref: `${ref}:cancel` }, { text: `  ${keys}`, fg: C.dim }] })
  return out
}
