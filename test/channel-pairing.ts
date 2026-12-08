// One person at the Wallet tab, driving the candle CLI's steps through a running core: every answer comes from what the
// view was shown, as someone reading the screen would give it. The real-CLI pairing (real-cli.live.test.ts) and the
// fake's own check (fake-cli-honest.test.ts) run the same flows with this person, and each ceremony comes out as a
// shape: its steps' kinds in order (a run of `show` steps counts once), every prompt in its own words with an address
// or a word's number made general, and how it ended. The real CLI's shapes are recorded in
// test/fixtures/candle-recorded/prompt-channel/, and both CLIs are held to them.
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { CEREMONY_START_METHOD, CEREMONY_TOPIC, type CeremonyEvent, type CeremonyOutcome, type CeremonyOutcomeKind, type MoveRequest } from "../src/shared/ceremony"
import type { FactorKind, MenuChoice, PromptChannelStep } from "../src/shared/prompt-channel-contract"
import { VAULT_FLOW_METHOD, type VaultFlowRequest } from "../src/shared/vault-flows"
import type { TestClient } from "./core-test-client"

const ROOT = join(import.meta.dir, "..")

/** The CLI release install.sh pins, by its version. */
export const PINNED_CLI = /^CLI_TAG='cli-v([^']+)'/m.exec(readFileSync(join(ROOT, "install.sh"), "utf8"))![1]!

/** The real CLI's shapes at the pinned release. */
export const SHAPES_FILE = join(ROOT, "test", "fixtures", "candle-recorded", "prompt-channel", `cli-v${PINNED_CLI}.json`)

export type Then = "answer" | "cancel"

export type ShapeStep =
  | { kind: "show" }
  | { kind: "clear" }
  | { kind: "line"; text: string; enter: boolean; choices: MenuChoice[]; then: Then }
  | { kind: "secret"; text: string; then: Then }
  | { kind: "confirm"; text: string; word: string; then: Then }
  | { kind: "path"; text: string; then: Then }
  | { kind: "factor"; text: string; factor: FactorKind }

export interface ChannelShape {
  steps: ShapeStep[]
  exitCode: number | null
  outcome: CeremonyOutcomeKind
}

export interface RecordedShapes {
  cli: string
  flows: Record<string, ChannelShape & { said: string[] }>
}

export const readShapes = (): RecordedShapes => JSON.parse(readFileSync(SHAPES_FILE, "utf8")) as RecordedShapes

/** What the person knows and means to do. */
export interface Person {
  /** Type `own` at the vault's passphrase choice, then this twice. Unset: Enter, and the CLI makes one. */
  own?: string
  /** Yes at "Show the recovery phrase now?". */
  showPhrase?: boolean
  /** The vault's passphrase: the one chosen, or the one the CLI made, read off the screen where it was shown. */
  passphrase?: string
  /** Stop here instead of answering. */
  stopAt?: RegExp
  /** What they type at a send's typed confirm. */
  confirmSend?: string
  /** The 24 words, for a restore. */
  phrase?: string[]
  /** A second passphrase the CLI made for a new way in, read off the screen and typed back. */
  added?: string
}

/** The flows both CLIs run, in this order, each with how it starts and what the person does. */
export const FLOWS = {
  setup: "setup: a passphrase it makes, the recovery phrase shown and three of its words typed back",
  phrase: "phrase-show, to the end",
  phraseStopped: "phrase-show, stopped once the words were shown",
  newKey: "new-key on Solana",
  newKeySecond: "new-key on Solana, a second, for a restore to find again",
  newKeyEvm: "new-key on Robinhood Chain, for a restore to find again",
  sendDeclined: "vault transfer, answered no at the typed confirm",
  sendCancelled: "vault transfer, cancelled at the typed confirm",
  factorAdd: "factor-add passphrase: a second passphrase it makes, typed back",
  backup: "backup to a file",
  verifyBackup: "verify-backup of that file",
  factorRemove: "factor-remove: the second passphrase taken off",
  setupOwn: "setup: a passphrase chosen and typed twice, the recovery phrase skipped",
  restore: "restore from the 24 words into a new vault, a passphrase chosen, three Solana vault keys, two agent wallets and two Robinhood Chain keys asked for",
} as const

/** What the restore asks for: more keys on each chain than the vault had, and the external count left to the CLI's own 1. */
export const RESTORE_ASKED = { vault: 3, tee: 2, evm: 2 } as const

/** A destination no one holds a key to: the send never gets past its typed confirm. */
export const NOWHERE = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"

const ASKS = new Set(["line", "secret", "confirm", "path"])

export const ceremonyEvents = (view: TestClient, id: string): CeremonyEvent[] =>
  view.events
    .filter((e) => e.topic === CEREMONY_TOPIC)
    .map((e) => e.data as CeremonyEvent | null)
    .filter((e): e is CeremonyEvent => e?.ceremonyId === id)

export const stepsOf = (events: readonly CeremonyEvent[]): PromptChannelStep[] => events.flatMap((e) => (e.type === "step" ? [e.step] : []))

/** What a terminal would hold now: everything shown since the last clear. */
export function screenOf(steps: readonly PromptChannelStep[]): string {
  const from = steps.findLastIndex((s) => s.kind === "clear") + 1
  return steps
    .slice(from)
    .flatMap((s) => (s.kind === "show" ? [s.text] : []))
    .join("")
}

/** Everything shown over the whole run, clears and all. */
export const shownOf = (steps: readonly PromptChannelStep[]): string => steps.flatMap((s) => (s.kind === "show" ? [s.text] : [])).join("")

/** The 24 words as the ceremony drew them, read off the screen the way a person copies them. */
export function phraseOn(screen: string): string[] {
  const words: string[] = []
  for (const line of screen.split("\n")) {
    if (!/^ {4} ?\d+\. [a-z]/.test(line)) continue
    for (const m of line.matchAll(/(\d+)\. ([a-z]+)/g)) words[Number(m[1]) - 1] = m[2]!
  }
  return words
}

/** The passphrase the CLI made, as it shows it: eight words on a line of their own. */
export const madePassphraseOn = (screen: string): string | undefined => /\n {4}([a-z][a-z-]*(?: [a-z][a-z-]*){7})\n/.exec(`\n${screen}`)?.[1]

/** What the person types at `step`, from what's on the screen, or that they stop there. */
export function answerFor(step: PromptChannelStep, shown: readonly PromptChannelStep[], person: Person): string | typeof CANCEL {
  const t = step.text
  if (person.stopAt?.test(t)) return CANCEL
  if (/^Passphrase for (this|the new) vault\./.test(t)) return person.own === undefined ? "" : "own"
  if (/^(Choose a (vault )?passphrase|Type it again to confirm)/.test(t)) return person.own!
  if (/^Recovery phrase \(24 words, input hidden\): $/.test(t)) return person.phrase!.join(" ")
  if (t.startsWith("Type it back in full")) {
    person.added = madePassphraseOn(screenOf(shown))
    if (person.added === undefined) throw new Error("The person was never shown the new passphrase to type back.")
    return person.added
  }
  if (t.startsWith("Show the recovery phrase now?")) return person.showPhrase ? "yes" : "no"
  if (/^(Vault passphrase\b.*|Current vault passphrase, to unlock |Passphrase this backup was sealed under )\(input hidden\): $/.test(t)) {
    person.passphrase ??= madePassphraseOn(shownOf(shown))
    if (person.passphrase === undefined) throw new Error("The person was never shown a passphrase to type here.")
    return person.passphrase
  }
  if (t.startsWith("Type understood")) return "understood"
  const n = /^Type word (\d+): $/.exec(t)?.[1]
  if (n !== undefined) {
    const before = shown.slice(0, shown.indexOf(step))
    const words = phraseOn(shownOf(before))
    return words[Number(n) - 1] ?? ""
  }
  if (t.startsWith("Type confirm to send")) return person.confirmSend ?? "confirm"
  if (step.kind === "line" && step.enter) return ""
  throw new Error(`The person has no answer for: ${t}`)
}

export const CANCEL = Symbol("cancel")

export interface Driven {
  ceremonyId: string
  events: CeremonyEvent[]
  shown: PromptChannelStep[]
  outcome: CeremonyOutcome
  /** Each step the person answered or stopped at, and which. */
  thens: Map<number, Then>
}

/** Answers each step the CLI waits on as the person would, until the ceremony ends. */
export async function drive(view: TestClient, ceremonyId: string, person: Person, ms = 60_000): Promise<Driven> {
  const thens = new Map<number, Then>()
  const deadline = Date.now() + ms
  // A run the person can't go on with is cancelled and waited out, so the next one can start.
  const stopped = async (why: Error): Promise<never> => {
    await view.request("ceremony.cancel", { ceremonyId })
    for (const until = Date.now() + 15_000; Date.now() < until && !ceremonyEvents(view, ceremonyId).some((e) => e.type === "ended"); ) await Bun.sleep(25)
    throw why
  }
  while (Date.now() < deadline) {
    const events = ceremonyEvents(view, ceremonyId)
    const ended = events.find((e) => e.type === "ended")
    if (ended?.type === "ended") return { ceremonyId, events, shown: stepsOf(events), outcome: ended.outcome, thens }
    const shown = stepsOf(events)
    const waiting = shown.findLast((s) => ASKS.has(s.kind))
    if (waiting && !thens.has(waiting.id)) {
      let answer: string | typeof CANCEL
      try {
        answer = answerFor(waiting, shown, person)
      } catch (error) {
        return stopped(error as Error)
      }
      thens.set(waiting.id, answer === CANCEL ? "cancel" : "answer")
      const reply = answer === CANCEL ? await view.request("ceremony.cancel", { ceremonyId }) : await view.request("ceremony.answer", { ceremonyId, step: waiting.id, text: answer })
      if (reply.error) throw new Error(`${answer === CANCEL ? "cancel" : "answer"} at "${waiting.text}" refused: ${reply.error.message}`)
    }
    await Bun.sleep(15)
  }
  return stopped(new Error(`the ceremony didn't end within ${ms / 1000} s`))
}

export async function startFlow(view: TestClient, req: VaultFlowRequest): Promise<string> {
  const answer = await view.request(VAULT_FLOW_METHOD, { ...req })
  if (answer.error) throw new Error(`${req.flow}: ${JSON.stringify(answer.error)}`)
  return (answer.result as { ceremonyId: string }).ceremonyId
}

/** A Move form send: a new address is clicked through as the person would, once it's shown in groups of four. */
export async function startMove(view: TestClient, req: MoveRequest): Promise<string> {
  let answer = await view.request(CEREMONY_START_METHOD, { ...req })
  if ((answer.result as { state?: string } | undefined)?.state === "new-address") answer = await view.request(CEREMONY_START_METHOD, { ...req, newAddress: req.to })
  if (answer.error) throw new Error(`${req.rail}: ${JSON.stringify(answer.error)}`)
  const started = answer.result as { state: string; ceremonyId: string }
  if (started.state !== "started") throw new Error(`${req.rail} didn't start: ${JSON.stringify(started)}`)
  return started.ceremonyId
}

/** A prompt's words with what differs from run to run (an address, which word is asked) made general. */
export const general = (text: string): string =>
  text
    .replace(/\b0x[0-9a-fA-F]{40}\b/g, "<address>")
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g, "<address>")
    .replace(/^Type word \d+: $/, "Type word <n>: ")

/** The ceremony as its shape. */
export function shapeOf(d: Driven): ChannelShape {
  const steps: ShapeStep[] = []
  for (const s of d.shown) {
    const then = d.thens.get(s.id) ?? "answer"
    switch (s.kind) {
      case "show":
        if (steps.at(-1)?.kind !== "show") steps.push({ kind: "show" })
        break
      case "clear":
        steps.push({ kind: "clear" })
        break
      case "line":
        steps.push({ kind: "line", text: general(s.text), enter: s.enter, choices: s.choices, then })
        break
      case "secret":
        steps.push({ kind: "secret", text: general(s.text), then })
        break
      case "confirm":
        steps.push({ kind: "confirm", text: general(s.text), word: s.word, then })
        break
      case "path":
        steps.push({ kind: "path", text: general(s.text), then })
        break
      case "factor":
        steps.push({ kind: "factor", text: general(s.text), factor: s.factor })
        break
    }
  }
  return { steps, exitCode: d.outcome.exitCode, outcome: d.outcome.kind }
}
