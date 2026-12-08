// The vault's guided steps and agent access through a running core, with the fake CLI speaking the prompt channel in
// CLI 0.13.74's own words: each flow's steps reach the view that started it exactly as the CLI said them (differential
// against the fake CLI's transcript) and every answer is the person's; shown and typed secrets are found nowhere else,
// after a finish, a cancel, a CLI crash or a view gone mid-step; a key's change runs at once only where the CLI's own
// table says it narrows; a rotated key goes to the key store unseen; the `wallet` topic says the home and each deposit;
// and none of it is open to an agent. On Windows the vault's steps are absent, and agent access works.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, until } from "../../test/core-fixture"
import type { TestClient } from "../../test/core-test-client"
import { AGENT_ACCESS_METHODS, type AgentAccess, KEY_CHANGE_METHOD, type KeyChangeAnswer, type KeyChangeId, WALLET_KEYS_METHOD } from "../shared/agent-access"
import { CEREMONY_TOPIC, type CeremonyEvent, type CeremonyOutcome } from "../shared/ceremony"
import type { PromptChannelStep } from "../shared/prompt-channel-contract"
import { rowFor } from "../shared/cli-table"
import { RESTORE_COUNT_MAX, VAULT_FLOW_METHOD, VAULT_FLOWS, type VaultFlowRequest, type VaultFlowStart, vaultTodos } from "../shared/vault-flows"
import { type Machine, NO_VAULT_ON_WINDOWS, type WalletHome } from "../shared/wallet-home"
import { WALLET_TOPIC, type WalletTopicEvent } from "../shared/wallet-topic"
import { changeWords, parseKeyRows } from "./agent-access"
import { resolveCall } from "./cli-tool"
import type { CoreOptions } from "./core-main"
import { METHOD_ROLES } from "./server"
import type { HistoryRead } from "./wallet-history"
import { parseVaultStatus } from "./wallet-home"

afterAll(() => cleanupHomes())

const SENTINEL = "sentinel-passphrase-5c2e8b0d"
const GENERATED = Array.from({ length: 8 }, (_, i) => `gensentinel${i}`).join(" ")
const WORDS = Array.from({ length: 24 }, (_, i) => `phrasesentinel${i}`)
const PHRASE = WORDS.join(" ")
const SECRETS = [SENTINEL, "gensentinel", "phrasesentinel"]
const TREASURY = "TreasuryKey11111111111111111111111111111111"
const ROTATED = "Rotatedk"
// The prompt channel is a socket pair the CLI inherits as fd 3, on macOS and Linux.
const channel = test.skipIf(process.platform === "win32")
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

const KEYS_LIST = {
  success: true,
  keys: [
    { keyPrefix: "Momentum", label: "momentum", scopes: ["launch:write", "launch:read", "activity:write", "swap:write", "account:read"], walletScope: "all", embeddedWallet: "allowed", txLimit: { usdMicros: 50_000_000, reset: "daily" }, usage: { todayUsdMicros: 12_000_000 }, revokedAt: null },
    { keyPrefix: "Otherkey", label: "laptop", scopes: ["account:read"], walletScope: "all", embeddedWallet: "denied", revokedAt: null },
  ],
}

async function setup(script: Record<string, unknown> = {}, opts: { machine?: Machine; chainHistory?: CoreOptions["chainHistory"] } = {}) {
  const cliDir = mkdtempSync(join(tmpdir(), "chrn-vault-cli-"))
  const base = { version: "0.13.74", vault: { passphrase: SENTINEL }, phrase: PHRASE, generated: GENERATED, authKeyPrefix: "Ownerkey", vaultList: { ok: true, entries: [{ label: "treasury", address: TREASURY }] }, keysList: KEYS_LIST, rotate: { prefix: ROTATED } }
  writeFileSync(join(cliDir, "fake-cli.json"), JSON.stringify({ ...base, ...script }))
  const t = await startTestCore(
    { env: { ...process.env, CANDLE_CONFIG_DIR: cliDir }, machine: opts.machine ?? "linux", ...(opts.chainHistory ? { chainHistory: opts.chainHistory } : {}) },
    {
      keys: { momentum: prefixedKey("Momentum") },
      before: (p) => writeFileSync(p.destinations, `${JSON.stringify({ vaultList: [{ address: TREASURY, label: "treasury", kind: "vault-key" }] })}\n`, { mode: 0o600 }),
    },
  )
  cores.push(t)
  const view = await t.view()
  await view.request("subscribe", { topics: [CEREMONY_TOPIC] })
  const channel = join(cliDir, "fake-cli-channel.jsonl")
  const runsFile = join(cliDir, "fake-cli-runs.jsonl")
  const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
  return {
    t,
    view,
    cliDir,
    transcript: () => lines(channel) as { dir: "out" | "in"; frame: Record<string, unknown> }[],
    runs: () => lines(runsFile) as { argv: string[]; promptFd?: number }[],
    fresh: () => writeFileSync(channel, ""),
  }
}

const events = (view: TestClient, id: string): CeremonyEvent[] => view.events.filter((e) => e.topic === CEREMONY_TOPIC).map((e) => e.data as CeremonyEvent | null).filter((e): e is CeremonyEvent => e?.ceremonyId === id)
const steps = (view: TestClient, id: string): PromptChannelStep[] => events(view, id).flatMap((e) => (e.type === "step" ? [e.step] : []))
const ASKS = new Set(["line", "secret", "confirm", "path"])

/** What the person types at each step: a typed confirm is the word itself, typed by them. */
function person(st: PromptChannelStep): string {
  const t = st.text
  if (st.kind === "confirm") return st.word
  const word = /^Type word (\d+): $/.exec(t)?.[1]
  if (word) return WORDS[Number(word) - 1]!
  if (t === "Vault passphrase (input hidden): " || t === "Current vault passphrase, to unlock (input hidden): ") return SENTINEL
  if (t.startsWith("Vault passphrase, again") || t.startsWith("Type it back in full")) return GENERATED
  if (t.startsWith("PIN for")) return "123456"
  if (t.startsWith("Recovery phrase")) return PHRASE
  if (t.startsWith("Type the full fingerprint")) return "AB12-CD34-EF56"
  if (st.kind === "line") return ""
  throw new Error(`no answer for ${t}`)
}

/** Answers each step the CLI waits on as the person would, until it ends; `stop` is asked first at each. */
async function drive(view: TestClient, id: string, stop?: (st: PromptChannelStep) => boolean): Promise<{ outcome: CeremonyOutcome; answered: number[] }> {
  const answered: number[] = []
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    const end = events(view, id).find((e) => e.type === "ended")
    if (end?.type === "ended") return { outcome: end.outcome, answered }
    const waiting = steps(view, id).findLast((st) => ASKS.has(st.kind))
    if (waiting && !answered.includes(waiting.id)) {
      answered.push(waiting.id)
      if (stop?.(waiting)) await view.request("ceremony.cancel", { ceremonyId: id })
      else expect((await view.request("ceremony.answer", { ceremonyId: id, step: waiting.id, text: person(waiting) })).error).toBeUndefined()
    }
    await Bun.sleep(15)
  }
  throw new Error("the flow didn't end")
}

async function startFlow(view: TestClient, req: VaultFlowRequest): Promise<VaultFlowStart> {
  const answer = await view.request(VAULT_FLOW_METHOD, { ...req })
  if (answer.error) throw new Error(JSON.stringify(answer.error))
  return answer.result as VaultFlowStart
}

function everyFile(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    const st = statSync(path, { throwIfNoEntry: false })
    if (!st) return []
    return st.isDirectory() ? everyFile(path) : st.isFile() && st.size < 20_000_000 ? [path] : []
  })
}

/** No secret in the journal, any file the core or the CLI's folder holds, or any frame to a connection but the starter. */
function foundNowhere(s: Awaited<ReturnType<typeof setup>>, others: TestClient[]): void {
  const journal = JSON.stringify(s.t.core.journal.rows())
  // The fake CLI's own script holds what it checks against, and its transcript is the terminal it wrote to.
  const files = [...everyFile(s.t.p.stateDir), ...everyFile(s.cliDir)].filter((f) => !f.endsWith("fake-cli.json") && !f.endsWith("fake-cli-channel.jsonl"))
  for (const secret of SECRETS) {
    expect({ secret, journal: journal.includes(secret) }).toEqual({ secret, journal: false })
    for (const file of files) expect({ file, secret, holds: readFileSync(file, "latin1").includes(secret) }).toEqual({ file, secret, holds: false })
    for (const client of others) expect({ secret, frames: client.frames.join("\n").includes(secret) }).toEqual({ secret, frames: false })
  }
}

/** One flow, start to end: the differential against the transcript, the answers, and the sensitive marks. */
async function runFlow(s: Awaited<ReturnType<typeof setup>>, req: VaultFlowRequest): Promise<{ shown: PromptChannelStep[]; outcome: CeremonyOutcome }> {
  s.fresh()
  const started = await startFlow(s.view, req)
  expect(started).toMatchObject({ state: "started", flow: req.flow, sensitive: VAULT_FLOWS[req.flow].sensitive })
  const { outcome, answered } = await drive(s.view, started.ceremonyId)
  const shown = steps(s.view, started.ceremonyId)
  const said = s.transcript().filter((f) => f.dir === "out" && f.frame.type === "step").map((f) => f.frame)
  expect({ flow: req.flow, shown }).toEqual({ flow: req.flow, shown: said as unknown as PromptChannelStep[] })
  // Every answer the CLI read was one the person gave, in order: none was given for them.
  expect(s.transcript().filter((f) => f.dir === "in").map((f) => f.frame.id)).toEqual(answered)
  const marks = events(s.view, started.ceremonyId).flatMap((e) => (e.type === "step" ? [e.sensitive === true] : []))
  expect(marks.every((m) => m === VAULT_FLOWS[req.flow].sensitive)).toBe(true)
  // The flow's own run, with the prompt channel: the core reads the home again once it ends.
  const run = s.runs().findLast((r) => `candle ${r.argv.join(" ")}`.startsWith(VAULT_FLOWS[req.flow].runs))
  expect(run?.promptFd).toBeDefined()
  return { shown, outcome }
}

const texts = (shown: PromptChannelStep[]) => shown.map((st) => st.text)

describe("the vault's guided steps", () => {
  channel("each flow on a vault here: the CLI's steps in its own words and order, the person's answers only, each finished", async () => {
    const s = await setup()
    const passphrase = await runFlow(s, { flow: "factor-add", factor: "passphrase" })
    expect(passphrase.outcome.kind).toBe("finished")
    // A passphrase it makes is shown once, then typed back by the person, hidden.
    expect(passphrase.shown.some((st) => st.kind === "show" && st.stream === "stdout" && st.text.includes(GENERATED))).toBe(true)
    expect(passphrase.shown.find((st) => st.text.startsWith("Type it back in full"))?.kind).toBe("secret")
    const key = await runFlow(s, { flow: "factor-add", factor: "security-key" })
    expect(key.shown.find((st) => st.kind === "factor")).toMatchObject({ factor: "security-key" })
    // Two ways in now, so one comes off; the last passphrase never could.
    const removed = await runFlow(s, { flow: "factor-remove", envelope: "fake-envelopeId-2" })
    expect(removed.outcome.kind).toBe("finished")
    expect((await runFlow(s, { flow: "backup", path: "icloud" })).shown.some((st) => st.text.includes("all 8 passed, in order"))).toBe(true)
    expect((await runFlow(s, { flow: "verify-backup", path: "/backups/vault-2026.candlevault" })).outcome.kind).toBe("finished")
    const phrase = await runFlow(s, { flow: "phrase-show" })
    expect(phrase.shown.filter((st) => st.kind === "confirm").map((st) => st.kind === "confirm" && st.word)).toEqual(["understood"])
    expect(phrase.shown.filter((st) => st.kind === "clear")).toHaveLength(2)
    expect(texts(phrase.shown).filter((t) => /^Type word \d+: $/.test(t))).toEqual(["Type word 3: ", "Type word 11: ", "Type word 20: "])
    expect((await runFlow(s, { flow: "new-key", chain: "solana", label: "cold-2" })).outcome.kind).toBe("finished")
    const promoted = await runFlow(s, { flow: "promote", from: "treasury", agent: "momentum", label: "momentum-tee" })
    // The confirm names the pinned vault key in full, and the person types it.
    expect(promoted.shown.find((st) => st.kind === "confirm")).toMatchObject({ word: "confirm", text: `Type confirm to promote a new TEE wallet with pinned vault ${TREASURY}: ` })
    expect(s.runs().findLast((r) => r.argv[1] === "promote")?.argv).toEqual(["vault", "promote", "--from", "treasury", "--label", "momentum-tee", "--to-key", "Momentum"])
    expect(s.t.opened).toEqual([])
  }, 120_000)

  channel("no vault here: set up (a passphrase it makes, then the 24 words and three typed back), and restore from the words", async () => {
    const s = await setup({ vault: { missing: true } })
    expect((await s.view.request(VAULT_FLOW_METHOD, { flow: "phrase-show" })).error?.data?.code).toBe("NO_VAULT")
    const made = await runFlow(s, { flow: "setup" })
    expect(made.outcome.kind).toBe("finished")
    expect(made.shown.filter((st) => st.kind === "confirm").map((st) => st.kind === "confirm" && st.word)).toEqual(["yes", "understood"])
    expect(texts(made.shown).filter((t) => /^Type word \d+: $/.test(t))).toHaveLength(3)
    expect((await s.view.request(VAULT_FLOW_METHOD, { flow: "restore" })).error?.data?.code).toBe("VAULT_EXISTS")
    const r = await setup({ vault: { missing: true } })
    for (const counts of [{ vault: -1 }, { vault: RESTORE_COUNT_MAX + 1 }, { vault: 1.5 }, { vault: "3" }, { evm: RESTORE_COUNT_MAX + 1 }, { evmTee: 2 }, [3], null]) {
      expect({ counts, code: (await r.view.request(VAULT_FLOW_METHOD, { flow: "restore", counts })).error?.data?.code }).toEqual({ counts, code: "BAD_FIELD" })
    }
    const restored = await runFlow(r, { flow: "restore", counts: { vault: 3, tee: 0, evm: 2 } })
    // With no API key stored the CLI reads no exposure and ends at exit 3: the restore's own words, never a send's.
    expect(restored.outcome).toMatchObject({ kind: "pending", exitCode: 3, words: rowFor("vault restore")!.pane!.exit3 })
    expect(restored.shown.find((st) => st.text.startsWith("Recovery phrase"))?.kind).toBe("secret")
    // Each count goes as the CLI's own flag, and the one left out is the CLI's own 1.
    expect(texts(restored.shown).some((t) => t.includes("Recovered 6 address(es) from the phrase."))).toBe(true)
  }, 120_000)

  channel("the fields are the closed table's: a command line, a relative path, a way in the vault doesn't list, a Mac's factor elsewhere are refused before anything runs", async () => {
    const s = await setup()
    const code = async (req: Record<string, unknown>) => (await s.view.request(VAULT_FLOW_METHOD, req)).error?.data?.code
    expect(await code({ flow: "candle vault init" })).toBeDefined()
    expect(await code({ flow: "backup", path: "backups/vault" })).toBe("BAD_FIELD")
    expect(await code({ flow: "backup", path: "/tmp/x --accept-shared-domain" })).toBeUndefined()
    expect(await code({ flow: "factor-remove", envelope: "nope" })).toBe("NOT_A_WAY_IN")
    expect(await code({ flow: "factor-add", factor: "touch-id" })).toBe("BAD_FIELD")
    expect(await code({ flow: "promote", from: "nope", agent: "momentum", label: "x" })).toBe("NOT_A_VAULT_KEY")
    expect(await code({ flow: "promote", from: "treasury", agent: "ghost", label: "x" })).toBe("NO_AGENT_KEY")
    // The path the person typed is one word to the CLI, whatever it holds.
    expect(s.runs().filter((r) => r.argv.includes("backup")).at(-1)?.argv.slice(-3)).toEqual(["backup", "--to", "/tmp/x --accept-shared-domain"])
  }, 60_000)

  test("what the card says next comes from vault status alone: none, one way in, no verified backup, a backup older than the last change", () => {
    const at = (iso: string) => iso
    const status = (over: Record<string, unknown>) => parseVaultStatus({ exitCode: 0, json: { ok: true, envelopes: [{ id: "a", factor: "passphrase" }, { id: "b", factor: "passkey-prf", transport: "ctap2" }], updatedAt: at("2026-12-01T00:00:00Z"), sidecar: { lastBackupAt: at("2026-12-02T00:00:00Z"), lastVerifiedBackupAt: at("2026-12-02T00:00:00Z") }, ...over } }, Date.parse("2026-12-07T00:00:00Z"))
    expect(vaultTodos(parseVaultStatus({ exitCode: 1, json: { ok: false, code: "VAULT_MISSING" } }, 0)).map((t) => t.id)).toEqual(["setup"])
    expect(vaultTodos(status({})).map((t) => t.id)).toEqual([])
    expect(vaultTodos(status({ envelopes: [{ id: "a", factor: "passphrase" }] })).map((t) => t.id)).toEqual(["second-way"])
    expect(vaultTodos(status({ sidecar: null })).map((t) => t.id)).toEqual(["backup"])
    expect(vaultTodos(status({ updatedAt: at("2026-12-05T00:00:00Z") })).map((t) => t.id)).toEqual(["stale-backup"])
    for (const todo of vaultTodos(status({ envelopes: [{ id: "a", factor: "passphrase" }], sidecar: null }))) expect(Object.hasOwn(VAULT_FLOWS, todo.flow)).toBe(true)
  })
})

describe("shown secrets are secrets", () => {
  channel("the phrase and a made passphrase shown, and passphrases typed: in no journal row, file, or frame to another connection; every step marked sensitive", async () => {
    const s = await setup({ vault: { missing: true } })
    const other = await s.t.view()
    await other.request("subscribe", { topics: [CEREMONY_TOPIC, WALLET_TOPIC] })
    const { client: harness } = await s.t.harness(s.view)
    await runFlow(s, { flow: "setup" })
    await until(() => s.t.core.journal.rows().some((r) => r.type === "ceremony.ended"))
    // The starting view saw them, as the CLI's terminal would have.
    expect(s.view.frames.join("\n")).toContain("phrasesentinel7")
    foundNowhere(s, [other, harness])
  }, 60_000)

  channel("cancelled after the words were shown, the CLI killed right after showing them, and the view gone mid-step: nowhere else, each said how it ended", async () => {
    const s = await setup()
    const other = await s.t.view()
    await other.request("subscribe", { topics: [CEREMONY_TOPIC] })
    // Cancelled at the step after the words.
    const cancelled = await startFlow(s.view, { flow: "phrase-show" })
    const stopped = await drive(s.view, cancelled.ceremonyId, (st) => st.text.startsWith("Press Enter when you have saved the 24 words"))
    expect(stopped.outcome.kind).toBe("cancelled")
    expect(stopped.outcome.words).toBe("Cancelled. Nothing in the vault changed.")
    // The view that started it goes away with the words on its screen: the step is cancelled, and nobody else sees a thing.
    const leaving = await s.t.view()
    await leaving.request("subscribe", { topics: [CEREMONY_TOPIC] })
    const left = await startFlow(leaving, { flow: "phrase-show" })
    for (const prompt of ["Vault passphrase", "Type understood"]) {
      await until(() => steps(leaving, left.ceremonyId).some((st) => st.text.startsWith(prompt)), 10_000)
      const st = steps(leaving, left.ceremonyId).find((x) => x.text.startsWith(prompt))!
      await leaving.request("ceremony.answer", { ceremonyId: left.ceremonyId, step: st.id, text: person(st) })
    }
    await until(() => steps(leaving, left.ceremonyId).some((st) => st.text.startsWith("Press Enter when you have saved")), 10_000)
    expect(leaving.frames.join("\n")).toContain("phrasesentinel7")
    leaving.close()
    await until(() => s.t.core.journal.rows().some((r) => r.type === "ceremony.ended" && r.ceremonyId === left.ceremonyId), 20_000)
    expect(s.t.core.journal.rows().find((r) => r.type === "ceremony.ended" && r.ceremonyId === left.ceremonyId)).toMatchObject({ flow: "phrase-show" })
    foundNowhere(s, [other])
    // The CLI killed right after it showed the words, before anything cleared them.
    const crash = await setup({ crash: "after-words" })
    const watcher = await crash.t.view()
    await watcher.request("subscribe", { topics: [CEREMONY_TOPIC] })
    const died = await startFlow(crash.view, { flow: "phrase-show" })
    const { outcome } = await drive(crash.view, died.ceremonyId)
    expect(outcome.kind).toBe("didnt_finish")
    expect(steps(crash.view, died.ceremonyId).some((st) => st.text.includes("phrasesentinel3"))).toBe(true)
    foundNowhere(crash, [watcher])
  }, 120_000)
})

describe("agent access", () => {
  test("every key with its level, caps and use, wallets and state; never a secret", async () => {
    const s = await setup()
    const access = (await s.view.request(WALLET_KEYS_METHOD, { fresh: true })).result as AgentAccess
    expect(access.keys.map((k) => [k.prefix, k.agent ?? null, k.level, k.state])).toEqual([
      ["Momentum", "momentum", "Write", "active"],
      ["Otherkey", null, "Read", "active"],
    ])
    expect(access.keys[0]!.caps.find((c) => c.by === "Candle")).toMatchObject({ usd: 50, usedUsd: 12, window: "day" })
    expect(access.keys[0]!.wallets).toMatchObject({ scope: "all", embedded: "allowed", selected: null })
    expect(JSON.stringify(access)).not.toContain("cndl_")
  }, 60_000)

  channel("the harness never decides what widens: each change's way is the CLI table's, a narrowing runs at once, anything else runs as the CLI's own steps", async () => {
    const s = await setup()
    const access = (await s.view.request(WALLET_KEYS_METHOD, { fresh: true })).result as AgentAccess
    const rows = parseKeyRows(KEYS_LIST)!
    for (const k of access.keys) {
      const row = rows.find((r) => r.prefix === k.prefix)!
      for (const [change, way] of Object.entries(k.changes) as [KeyChangeId, NonNullable<(typeof k.changes)[KeyChangeId]>][]) {
        const toggled = change === "level" ? { level: k.level === "Read" ? "write" : "read" } : change === "embedded" ? { embedded: k.wallets.embedded === "allowed" ? "deny" : "allow" } : change === "scope" ? { scope: k.wallets.scope === "all" ? "selected" : "all" } : change === "cap" ? { capUsd: "clear" } : change === "approve-signer" ? { code: "0000" } : {}
        const made = changeWords({ change, key: k.prefix, ...toggled } as Parameters<typeof changeWords>[0], { row, held: k.agent !== undefined, selected: [] })
        const resolved = made.ok ? resolveCall({ command: made.words[0], subcommand: made.words[1], args: made.words.slice(2), ...(k.agent ? { agent: k.agent } : {}) }, { defaultAgent: k.agent ?? "", agents: new Set(k.agent ? [k.agent] : []) }) : undefined
        const rule = resolved?.ok ? resolved.call.rule : undefined
        const want = rule === "less-access" ? "at-once" : rule === "owner" || rule === "ceremony" ? "steps" : "not-here"
        expect({ key: k.prefix, change, way: way.way }).toEqual({ key: k.prefix, change, way: want })
      }
    }
    expect(access.keys[1]!.changes.rotate).toMatchObject({ way: "not-here" })
    // A narrowing: at once, with the CLI's --yes where it takes one, and no prompt channel.
    const narrowed = (await s.view.request(KEY_CHANGE_METHOD, { change: "level", key: "Momentum", level: "read" })).result as KeyChangeAnswer
    expect(narrowed).toMatchObject({ state: "done", ok: true })
    expect(s.runs().findLast((r) => r.argv[1] === "access")).toMatchObject({ argv: ["keys", "access", "Momentum", "--access", "read", "--yes", "--json"] })
    expect(s.runs().findLast((r) => r.argv[1] === "access")!.promptFd).toBeUndefined()
    // Widening it back: the CLI's own steps, its typed prefix and the owner's browser confirm drawn in the view.
    s.fresh()
    const widen = (await s.view.request(KEY_CHANGE_METHOD, { change: "level", key: "Momentum", level: "write" })).result as KeyChangeAnswer
    expect(widen.state).toBe("started")
    const id = (widen as Extract<KeyChangeAnswer, { state: "started" }>).ceremonyId
    const { outcome, answered } = await drive(s.view, id)
    expect(outcome.kind).toBe("finished")
    const shown = steps(s.view, id)
    expect(shown.find((st) => st.kind === "confirm")).toMatchObject({ word: "Momentum", text: "Type the key prefix Momentum to widen it: " })
    expect(shown.some((st) => st.text.startsWith("This needs your approval in the browser"))).toBe(true)
    expect(s.transcript().filter((f) => f.dir === "in").map((f) => f.frame.id)).toEqual(answered)
    expect(s.runs().findLast((r) => r.argv[1] === "access")!.argv).toEqual(["keys", "access", "Momentum", "--access", "write"])
    // Widening a key to every wallet the CLI's table never runs from here; a key the harness doesn't hold changes in Candle's
    // console. Neither runs a change.
    const before = s.runs().length
    expect((await s.view.request(KEY_CHANGE_METHOD, { change: "scope", key: "Momentum", scope: "all" })).error?.data?.code).toBe("NOT_HERE")
    expect((await s.view.request(KEY_CHANGE_METHOD, { change: "scope", key: "Otherkey", scope: "selected" })).error?.data?.code).toBe("NOT_HELD_HERE")
    expect(s.runs().slice(before).filter((r) => r.argv.includes("scope"))).toEqual([])
  }, 90_000)

  test("no other path: only agent-access.ts in the core writes a change to a key's authority", () => {
    const dir = join(import.meta.dir)
    const changes = /"keys",\s*"(stop|resume|rotate|revoke|limit|access|update|signer)"|"keys",\s*"wallets",\s*"(set|scope)"/
    const writers = readdirSync(dir).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && changes.test(readFileSync(join(dir, f), "utf8")))
    expect(writers).toEqual(["agent-access.ts"])
  })

  channel("a rotated key goes where the core keeps keys, and is never shown, journalled or sent to a view", async () => {
    const s = await setup()
    const other = await s.t.view()
    await other.request("subscribe", { topics: [CEREMONY_TOPIC, WALLET_TOPIC] })
    const started = (await s.view.request(KEY_CHANGE_METHOD, { change: "rotate", key: "Momentum" })).result as Extract<KeyChangeAnswer, { state: "started" }>
    expect(started.state).toBe("started")
    const { outcome } = await drive(s.view, started.ceremonyId)
    expect(outcome.kind).toBe("finished")
    expect(outcome.words).toContain("never shown")
    const rotated = prefixedKey(ROTATED).replace(/x+$/, (xs) => "r".repeat(xs.length))
    expect(readFileSync(s.t.p.keyFile("momentum"), "utf8").trim()).toBe(rotated)
    expect(JSON.stringify(s.t.core.journal.rows())).not.toContain(rotated)
    for (const client of [s.view, other]) expect(client.frames.join("\n")).not.toContain(rotated)
    expect(s.t.core.journal.rows().find((r) => r.type === "key.rotated")).toMatchObject({ agent: "momentum", keyPrefix: ROTATED, was: "Momentum" })
  }, 60_000)
})

describe("only the person", () => {
  test("no harness can call a new method or read the wallet topic; each refusal journalled; a popped view can't start one", async () => {
    for (const method of [VAULT_FLOW_METHOD, ...AGENT_ACCESS_METHODS]) expect(METHOD_ROLES[method]).toEqual({ view: "yes", harness: "no" })
    const s = await setup()
    const { client: harness } = await s.t.harness(s.view)
    expect((await harness.request("subscribe", { topics: [WALLET_TOPIC] })).error).toBeDefined()
    for (const method of [VAULT_FLOW_METHOD, ...AGENT_ACCESS_METHODS]) expect((await harness.request(method, { flow: "phrase-show", change: "stop", key: "Momentum" })).error).toBeDefined()
    const forbidden = s.t.core.journal.rows().filter((r) => r.type === "call.forbidden").map((r) => r.method)
    for (const method of [VAULT_FLOW_METHOD, ...AGENT_ACCESS_METHODS]) expect(forbidden).toContain(method)
    const popped = await s.t.view("candle-harness --pane wallet")
    await popped.request("subscribe", { topics: [CEREMONY_TOPIC] })
    expect((await popped.request(VAULT_FLOW_METHOD, { flow: "phrase-show" })).error?.data?.code).toBe("MAIN_VIEW_ONLY")
    expect((await popped.request(KEY_CHANGE_METHOD, { change: "stop", key: "Momentum" })).error?.data?.code).toBe("MAIN_VIEW_ONLY")
    expect(s.runs().filter((r) => r.argv.includes("stop") || r.argv.includes("phrase"))).toEqual([])
  }, 60_000)
})

describe("the wallet topic", () => {
  test("the home when it changes, and a deposit once a confirmed transfer in is in the history, never because a balance rose", async () => {
    let reads = 0
    const inbound = { signature: "DepositSig111", at: Date.now(), direction: "in" as const, counterparty: "Sender1111111111111111111111111111111111111", asset: "SOL", amount: 1.5 }
    const chainHistory = async (): Promise<HistoryRead> => ({ transfers: reads++ < 1 ? [] : [inbound], readAt: Date.now() })
    const s = await setup({}, { chainHistory })
    await s.view.request("subscribe", { topics: [CEREMONY_TOPIC, WALLET_TOPIC] })
    await until(() => s.view.events.some((e) => e.topic === WALLET_TOPIC && (e.data as WalletTopicEvent | null)?.type === "home"), 20_000)
    const said = () => s.view.events.filter((e) => e.topic === WALLET_TOPIC).map((e) => e.data as WalletTopicEvent | null).filter((e): e is WalletTopicEvent => e != null)
    // The first read is the baseline: nothing landed yet.
    await s.view.request("wallet.history", { fresh: true })
    expect(said().filter((e) => e.type === "deposit")).toEqual([])
    await s.view.request("wallet.history", { fresh: true })
    await until(() => said().some((e) => e.type === "deposit"), 10_000)
    expect(said().find((e) => e.type === "deposit")).toMatchObject({ type: "deposit", row: { direction: "in", amount: 1.5, asset: "SOL" } })
    const { client: harness } = await s.t.harness(s.view)
    expect(harness.frames.join("\n")).not.toContain("DepositSig111")
    const home = said().find((e) => e.type === "home") as Extract<WalletTopicEvent, { type: "home" }>
    expect((home.home as WalletHome).vault.vault.state).toBe("present")
  }, 60_000)
})

describe("Windows", () => {
  test("the vault's steps are absent with the decided sentence; agent access works", async () => {
    const s = await setup({}, { machine: "windows" })
    const refused = await s.view.request(VAULT_FLOW_METHOD, { flow: "phrase-show" })
    expect(refused.error?.data?.code).toBe("NO_VAULT_HERE")
    expect(refused.error?.message).toContain(NO_VAULT_ON_WINDOWS)
    expect(((await s.view.request(WALLET_KEYS_METHOD, { fresh: true })).result as AgentAccess).keys).toHaveLength(2)
    expect(((await s.view.request(KEY_CHANGE_METHOD, { change: "stop", key: "Momentum" })).result as KeyChangeAnswer).state).toBe("done")
  }, 60_000)
})
