// The fake CLI is held to the real one: the same person runs the same flows through a core with test/fake-candle-cli.ts
// as the real-CLI pairing runs with Candle's real CLI on a CI runner (real-cli.live.test.ts), and every ceremony must
// come out in the shape the real CLI's did at the pinned release (its steps' kinds in order, each prompt's words, how
// it ended), saying what tests pin of its words.
import { afterAll, afterEach, expect, test } from "bun:test"
import { mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CEREMONY_TOPIC } from "../src/shared/ceremony"
import { WALLET_HOME_METHOD, type WalletHome } from "../src/shared/wallet-home"
import { type ChannelShape, drive, type Driven, FLOWS, NOWHERE, type Person, PINNED_CLI, RESTORE_ASKED, readShapes, shapeOf, shownOf, startFlow, startMove } from "./channel-pairing"
import { cleanupHomes, fakeCandle, startTestCore, type TestCore } from "./core-fixture"
import type { TestClient } from "./core-test-client"
import { TMP } from "./tmp"

afterAll(() => cleanupHomes())
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

const MADE = "amber basin cedar delta ember fable grove harbor"
const PHRASE = "abandon ability able about above absent absorb abstract absurd abuse access accident account accuse achieve acid acoustic acquire across act action actor actress actual"
const OWN = "own-passphrase-chosen-for-the-fake"

async function fakeCore(cliDir: string, vaultKeys: { address: string; label: string }[] = []): Promise<TestClient> {
  // An RPC set, as the live pairing's core has: the CLI is handed it as CANDLE_SOLANA_RPC_URL, never on its command line.
  const candle = { mcp: { route: "cli" as const, path: "candle-mcp" }, cliPath: await fakeCandle(), rpcUrl: "http://127.0.0.1:9/never-read", profile: undefined }
  const t = await startTestCore(
    { env: { ...process.env, CANDLE_CONFIG_DIR: cliDir } },
    { config: { candle }, before: (p) => vaultKeys.length && writeFileSync(p.destinations, `${JSON.stringify({ vaultList: vaultKeys.map((k) => ({ ...k, kind: "vault-key" })) })}\n`, { mode: 0o600 }) },
  )
  cores.push(t)
  const view = await t.view()
  await view.request("subscribe", { topics: [CEREMONY_TOPIC] })
  return view
}

function cliHome(): string {
  const dir = mkdtempSync(join(TMP, "chrn-honest-cli-"))
  writeFileSync(join(dir, "fake-cli.json"), JSON.stringify({ version: PINNED_CLI, vault: { missing: true }, phrase: PHRASE, generated: MADE }))
  return dir
}

test.skipIf(process.platform === "win32")("the fake CLI's ceremonies have the shapes the real CLI's had at the pinned release", async () => {
  const runs = new Map<string, Driven>()
  const made: Person = { showPhrase: true }
  const a = cliHome()
  let view = await fakeCore(a)
  const run = async (name: string, start: () => Promise<string>, person: Person) => runs.set(name, await drive(view, await start(), person))
  await run(FLOWS.setup, () => startFlow(view, { flow: "setup" }), made)
  expect(made.passphrase).toBe(MADE)
  await run(FLOWS.phrase, () => startFlow(view, { flow: "phrase-show" }), made)
  await run(FLOWS.phraseStopped, () => startFlow(view, { flow: "phrase-show" }), { ...made, stopAt: /^Press Enter when you have saved the 24 words/ })
  await run(FLOWS.newKey, () => startFlow(view, { flow: "new-key", chain: "solana", label: "cold" }), made)
  await run(FLOWS.newKeySecond, () => startFlow(view, { flow: "new-key", chain: "solana", label: "warm" }), made)
  await run(FLOWS.newKeyEvm, () => startFlow(view, { flow: "new-key", chain: "evm", label: "hood" }), made)
  const cold = /Address\s+([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(shownOf(runs.get(FLOWS.newKey)!.shown))?.[1]
  expect(cold).toBeDefined()
  view = await fakeCore(a, [{ address: cold!, label: "cold" }])
  const send = () => startMove(view, { rail: "vault-transfer", from: cold!, to: NOWHERE, asset: "SOL", amount: "0.1" })
  await run(FLOWS.sendDeclined, send, { ...made, confirmSend: "no" })
  await run(FLOWS.sendCancelled, send, { ...made, stopAt: /^Type confirm to send/ })
  await run(FLOWS.factorAdd, () => startFlow(view, { flow: "factor-add", factor: "passphrase" }), { ...made })
  const backupFile = join(a, "vault.candlevault")
  await run(FLOWS.backup, () => startFlow(view, { flow: "backup", path: backupFile }), made)
  await run(FLOWS.verifyBackup, () => startFlow(view, { flow: "verify-backup", path: backupFile }), made)
  const ways = ((await view.request(WALLET_HOME_METHOD, { fresh: true })).result as WalletHome).vault.vault
  await run(FLOWS.factorRemove, () => startFlow(view, { flow: "factor-remove", envelope: ways.state === "present" ? ways.waysIn.at(-1)?.id : undefined }), made)
  view = await fakeCore(cliHome())
  await run(FLOWS.setupOwn, () => startFlow(view, { flow: "setup" }), { own: OWN, passphrase: OWN, showPhrase: false })
  view = await fakeCore(cliHome())
  await run(FLOWS.restore, () => startFlow(view, { flow: "restore", counts: RESTORE_ASKED }), { own: OWN, passphrase: OWN, phrase: PHRASE.split(" ") })

  const recorded = readShapes()
  expect(recorded.cli).toBe(PINNED_CLI)
  // Every flow at once, so one run shows each difference: its shape, and any pinned words it didn't say.
  const flows = [...runs.keys()]
  const got = flows.map((name) => ({ name, shape: shapeOf(runs.get(name)!) as ChannelShape | undefined, unsaid: (recorded.flows[name]?.said ?? []).filter((w) => !shownOf(runs.get(name)!.shown).includes(w)) }))
  const want = flows.map((name) => {
    const { said: _, ...shape } = recorded.flows[name] ?? { said: [] }
    return { name, shape: recorded.flows[name] ? (shape as ChannelShape) : undefined, unsaid: [] }
  })
  expect(got).toEqual(want)
  expect(Object.keys(recorded.flows).sort()).toEqual(Object.values(FLOWS).sort())
}, 120_000)
