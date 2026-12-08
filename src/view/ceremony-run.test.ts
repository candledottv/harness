// What a run that may show a secret tells the person it keeps is what it keeps, however it ends: the contract's rule
// (`CeremonyEvent` in shared/ceremony.ts) for every ending, with the step text left on screen and the words that say so.
import { expect, test } from "bun:test"
import type { CeremonyEvent, CeremonyOutcomeKind } from "../shared/ceremony"
import type { PromptChannelStep } from "../shared/prompt-channel-contract"
import { newRun, runEvent, runLines, SECRET_KEPT_WORDS } from "./ceremony-run"

const show = (id: number, text: string): PromptChannelStep => ({ v: 1, type: "step", id, kind: "show", stream: "stdout", text: `${text}\n`, secret: false })
const ask = (id: number): PromptChannelStep => ({ v: 1, type: "step", id, kind: "line", text: "Press Enter when you have saved it: ", secret: false, enter: true, choices: [] })
const clear = (id: number): PromptChannelStep => ({ v: 1, type: "step", id, kind: "clear", text: "", secret: false })
const factor = (id: number): PromptChannelStep => ({ v: 1, type: "step", id, kind: "factor", factor: "security-key", text: "Touch your security key.", secret: false })

const KEPT = "What it showed up to its last question or clear is gone from this window. After that it said:"
const NONE = "What it showed is gone from this window."
const ENDINGS: CeremonyOutcomeKind[] = ["finished", "pending", "cancelled", "didnt_finish", "broken", "no-channel"]
const RUNS: { name: string; steps: PromptChannelStep[]; tail?: string }[] = [
  { name: "shown, asked, then a closing note", steps: [show(1, "secret words one"), ask(2), show(3, "closing note one")], tail: "closing note one" },
  { name: "shown, cleared, then a closing note", steps: [show(1, "secret words two"), ask(2), show(3, "secret words three"), clear(4), show(5, "closing note two")], tail: "closing note two" },
  { name: "shown, a key touched, then a closing note", steps: [show(1, "secret words four"), factor(2), show(3, "closing note three")], tail: "closing note three" },
  { name: "shown, then asked last", steps: [show(1, "secret words five"), ask(2)] },
]

const screen = (events: CeremonyEvent[]) => {
  const run = events.reduce(runEvent, newRun({ ceremonyId: "c", command: "candle vault phrase show", notes: [], sensitive: true }))
  return runLines(run, "", 2000, "flow")
    .map((l) => l.segs.map((s) => s.text).join(""))
    .join("\n")
}
const stepsOf = (steps: PromptChannelStep[]): CeremonyEvent[] => steps.map((step) => ({ ceremonyId: "c", type: "step", step, sensitive: true }))

test("while it runs, the words say the rule; a clear drops what came before it", () => {
  const running = screen(stepsOf([show(1, "secret words"), ask(2)]))
  expect(running).toContain(SECRET_KEPT_WORDS)
  expect(running).toContain("secret words")
  const cleared = screen(stepsOf([show(1, "secret words"), ask(2), clear(3)]))
  expect(cleared).not.toContain("secret words")
  expect(cleared).toContain("the CLI cleared its screen")
  expect(cleared).toContain(SECRET_KEPT_WORDS)
})

test("at its end it keeps only what came after its last question or clear, and only if it finished or is pending; the words say which", () => {
  for (const r of RUNS) {
    for (const kind of ENDINGS) {
      const ended = screen([...stepsOf(r.steps), { ceremonyId: "c", type: "ended", outcome: { kind, exitCode: kind === "pending" ? 3 : kind === "finished" ? 0 : 1, words: "How it ended." } }])
      const keeps = r.tail !== undefined && (kind === "finished" || kind === "pending")
      const got = { run: r.name, kind, secret: /secret words/.test(ended), tail: r.tail !== undefined && ended.includes(r.tail), kept: ended.includes(KEPT), none: ended.includes(NONE), rule: ended.includes(SECRET_KEPT_WORDS) }
      expect(got).toEqual({ run: r.name, kind, secret: false, tail: keeps, kept: keeps, none: !keeps, rule: false })
    }
  }
})
