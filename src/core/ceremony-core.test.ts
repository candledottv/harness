// Moving money through a running core, with the fake CLI speaking the prompt channel: the view that starts a move sees
// every step in the CLI's own words and order (differential against the fake CLI's transcript), answers what it waits
// on, and learns how it ended; the secret it typed is found nowhere afterwards; no agent or harness connection, and no
// other view, can start, see, answer or cancel one; no vault rail opens a URL; an older CLI is said plainly.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, until } from "../../test/core-fixture"
import type { TestClient } from "../../test/core-test-client"
import { CEREMONY_METHODS, CEREMONY_TOPIC, type CeremonyEvent, type CeremonyOutcome, type CeremonyStart, VAULT_RAILS, WALLET_HISTORY_METHOD } from "../shared/ceremony"
import type { PromptChannelStep } from "../shared/prompt-channel-contract"
import type { Machine, WalletHome } from "../shared/wallet-home"
import type { CoreOptions } from "./core-main"
import { METHOD_ROLES } from "./server"

afterAll(() => cleanupHomes())

const SENTINEL = "sentinel-passphrase-7f3a9c1e"
const TREASURY = "TreasuryKey11111111111111111111111111111111"
const NEW_ADDRESS = "NewP1aceXq7mWvT3nJ5kR8sY2uZ4cB6dF9gH1jK3mN5"
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

interface Script {
  version?: string
  channelProtocol?: number
  transfer?: "sent" | "owner-not-yet" | "browser"
  transferConfirm?: "denied" | "expired"
  securityKeyMs?: number
}

async function setup(script: Script = {}, opts: { machine?: Machine } = {}) {
  const cliDir = mkdtempSync(join(tmpdir(), "chrn-move-cli-"))
  writeFileSync(join(cliDir, "fake-cli.json"), JSON.stringify({ version: "0.13.74", vault: { passphrase: SENTINEL }, authKeyPrefix: "Ownerkey", ...script }))
  const core: Partial<CoreOptions> = { env: { ...process.env, CANDLE_CONFIG_DIR: cliDir }, machine: opts.machine ?? "linux" }
  const t = await startTestCore(core, {
    keys: { momentum: prefixedKey("Momentum") },
    before: (p) => writeFileSync(p.destinations, `${JSON.stringify({ vaultList: [{ address: TREASURY, label: "treasury", kind: "vault-key" }] })}\n`, { mode: 0o600 }),
  })
  cores.push(t)
  const view = await t.view()
  await view.request("subscribe", { topics: ["portfolio", CEREMONY_TOPIC] })
  await until(() => view.events.some((e) => e.topic === "portfolio" && (e.data as { readAt?: unknown } | null)?.readAt != null), 15_000)
  const home = (await view.request("wallet.home", { fresh: true })).result as WalletHome
  const transcript = () =>
    existsSync(join(cliDir, "fake-cli-channel.jsonl"))
      ? readFileSync(join(cliDir, "fake-cli-channel.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { dir: "out" | "in"; frame: Record<string, unknown> })
      : []
  return { t, view, home, cliDir, transcript }
}

const events = (view: TestClient, id: string): CeremonyEvent[] => view.events.filter((e) => e.topic === CEREMONY_TOPIC).map((e) => e.data as CeremonyEvent | null).filter((e): e is CeremonyEvent => e?.ceremonyId === id)
const steps = (view: TestClient, id: string): PromptChannelStep[] => events(view, id).flatMap((e) => (e.type === "step" ? [e.step] : []))
const ended = async (view: TestClient, id: string): Promise<CeremonyOutcome> => {
  await until(() => events(view, id).some((e) => e.type === "ended"), 20_000)
  return (events(view, id).find((e) => e.type === "ended") as Extract<CeremonyEvent, { type: "ended" }>).outcome
}
const waitingOn = async (view: TestClient, id: string, kind: PromptChannelStep["kind"]): Promise<PromptChannelStep> => {
  await until(() => steps(view, id).some((s) => s.kind === kind), 20_000)
  return steps(view, id).find((s) => s.kind === kind)!
}

const vaultTransfer = { rail: "vault-transfer", from: TREASURY, to: NEW_ADDRESS, asset: "SOL", amount: "0.5" }

async function startVaultTransfer(view: TestClient): Promise<string> {
  const first = (await view.request("ceremony.start", vaultTransfer)).result as CeremonyStart
  expect(first).toMatchObject({ state: "new-address", address: NEW_ADDRESS })
  const started = (await view.request("ceremony.start", { ...vaultTransfer, newAddress: NEW_ADDRESS })).result as CeremonyStart
  expect(started.state).toBe("started")
  return (started as Extract<CeremonyStart, { state: "started" }>).ceremonyId
}

function everyFile(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    const st = statSync(path, { throwIfNoEntry: false })
    if (!st) return []
    return st.isDirectory() ? everyFile(path) : st.isFile() && st.size < 20_000_000 ? [path] : []
  })
}

describe("moving money over the CLI's prompt channel", () => {
  test("a vault transfer: every step in the CLI's words and order, the person's answers only, and the secret found nowhere after", async () => {
    const s = await setup()
    const other = await s.t.view()
    await other.request("subscribe", { topics: [CEREMONY_TOPIC] })
    const { client: harness } = await s.t.harness(s.view)
    const id = await startVaultTransfer(s.view)

    const secret = await waitingOn(s.view, id, "secret")
    expect(secret.text).toBe("Vault passphrase (input hidden): ")
    expect((await other.request("ceremony.answer", { ceremonyId: id, step: secret.id, text: "wrong" })).error?.data?.code).toBe("NO_SUCH_CEREMONY")
    expect((await harness.request("ceremony.answer", { ceremonyId: id, step: secret.id, text: "wrong" })).error).toBeDefined()
    const answered = await s.view.request("ceremony.answer", { ceremonyId: id, step: secret.id, text: SENTINEL })
    expect(answered.result).toEqual({ answered: true })

    const confirm = await waitingOn(s.view, id, "confirm")
    expect(confirm).toMatchObject({ kind: "confirm", word: "confirm", text: `Type confirm to send 0.5 SOL to ${NEW_ADDRESS}: ` })
    expect(steps(s.view, id).some((st) => st.kind === "show" && st.text.startsWith("to   NewP 1ace"))).toBe(true)
    await s.view.request("ceremony.answer", { ceremonyId: id, step: confirm.id, text: "confirm" })

    const outcome = await ended(s.view, id)
    expect(outcome).toMatchObject({ kind: "finished", exitCode: 0 })

    // Differential: what the view was shown is what the CLI said, step for step.
    const said = s.transcript().filter((f) => f.dir === "out" && f.frame.type === "step").map((f) => f.frame)
    expect(steps(s.view, id)).toEqual(said as unknown as PromptChannelStep[])
    expect(s.transcript().filter((f) => f.dir === "in").map((f) => f.frame)).toEqual([
      { v: 1, type: "answer", id: secret.id, secret: true },
      { v: 1, type: "answer", id: confirm.id, text: "confirm" },
    ])

    // Only the view that started it saw it.
    expect(other.events.filter((e) => e.topic === CEREMONY_TOPIC && !e.snapshot)).toEqual([])
    expect(harness.events.filter((e) => e.topic === CEREMONY_TOPIC)).toEqual([])

    // The secret: in no journal row, file under the core's state or the CLI's folder, message to any connection.
    await until(() => s.t.core.journal.rows().some((r) => r.type === "ceremony.ended"))
    const rows = s.t.core.journal.rows().filter((r) => typeof r.type === "string" && r.type.startsWith("ceremony."))
    expect(rows.map((r) => r.type)).toEqual(["ceremony.started", "ceremony.answered", "ceremony.answered", "ceremony.ended"])
    expect(rows.find((r) => r.type === "ceremony.started")).toMatchObject({ rail: "vault-transfer", argv: ["vault", "transfer", NEW_ADDRESS, "--amount", "0.5", "--asset", "SOL", "--from", "treasury"] })
    expect(JSON.stringify(s.t.core.journal.rows())).not.toContain(SENTINEL)
    // The fake CLI's own script holds the passphrase it checks against: every other file is scanned.
    for (const file of [...everyFile(s.t.p.stateDir), ...everyFile(s.cliDir)].filter((f) => !f.endsWith("fake-cli.json"))) expect({ file, holds: readFileSync(file, "latin1").includes(SENTINEL) }).toEqual({ file, holds: false })
    for (const client of [s.view, other, harness]) expect(client.frames.join("\n")).not.toContain(SENTINEL)
    // No vault rail opens a URL or waits on the web.
    expect(s.t.opened).toEqual([])
    expect(JSON.stringify(steps(s.view, id))).not.toMatch(/https?:\/\//)
  }, 60_000)

  test("cancel: the step the CLI waits on is cancelled, nothing is sent, and how it ended is said", async () => {
    const s = await setup()
    const id = await startVaultTransfer(s.view)
    await waitingOn(s.view, id, "secret")
    expect((await s.view.request("ceremony.cancel", { ceremonyId: id })).result).toEqual({ cancelled: "step" })
    const outcome = await ended(s.view, id)
    expect(outcome.kind).toBe("cancelled")
    expect(outcome.words).toContain("Nothing was sent.")
    expect(s.transcript().filter((f) => f.dir === "in").map((f) => f.frame.type)).toEqual(["cancel"])
  }, 60_000)

  test("a security key: the device wait shown as a factor step, then done; nothing is answered for the person", async () => {
    const s = await setup({ securityKeyMs: 300 })
    const id = await startVaultTransfer(s.view)
    const factor = await waitingOn(s.view, id, "factor")
    expect(factor).toMatchObject({ kind: "factor", factor: "security-key", text: "Touch your security key to unlock the vault." })
    await until(() => events(s.view, id).some((e) => e.type === "done"), 10_000)
    const confirm = await waitingOn(s.view, id, "confirm")
    await Bun.sleep(300)
    expect(events(s.view, id).some((e) => e.type === "ended")).toBe(false)
    await s.view.request("ceremony.answer", { ceremonyId: id, step: confirm.id, text: "confirm" })
    expect((await ended(s.view, id)).kind).toBe("finished")
  }, 60_000)

  test("only the person: no harness can call a ceremony method or wallet.history, and each refusal is journalled", async () => {
    for (const method of [...CEREMONY_METHODS, WALLET_HISTORY_METHOD]) expect(METHOD_ROLES[method]).toEqual({ view: "yes", harness: "no" })
    const s = await setup()
    const { client: harness } = await s.t.harness(s.view)
    expect((await harness.request("subscribe", { topics: [CEREMONY_TOPIC] })).error).toBeDefined()
    for (const method of [...CEREMONY_METHODS, WALLET_HISTORY_METHOD]) expect((await harness.request(method, { ...vaultTransfer, ceremonyId: "x", step: 1, text: "confirm" })).error).toBeDefined()
    const forbidden = s.t.core.journal.rows().filter((r) => r.type === "call.forbidden").map((r) => r.method)
    for (const method of [...CEREMONY_METHODS, WALLET_HISTORY_METHOD]) expect(forbidden).toContain(method)
    const popped = await s.t.view("candle-harness --pane wallet")
    await popped.request("subscribe", { topics: [CEREMONY_TOPIC] })
    expect((await popped.request("ceremony.start", vaultTransfer)).error?.data?.code).toBe("MAIN_VIEW_ONLY")
    const unsubscribed = await s.t.view()
    expect((await unsubscribed.request("ceremony.start", vaultTransfer)).error?.data?.code).toBe("SUBSCRIBE_FIRST")
  }, 60_000)

  test("guards: a lookalike, a wallet that isn't yours, a rail the pair doesn't take, and Windows's vault rails are refused before anything runs", async () => {
    const s = await setup()
    const lookalike = `${TREASURY.slice(0, 4)}Zz${"9".repeat(32)}${TREASURY.slice(-4)}`
    expect((await s.view.request("ceremony.start", { ...vaultTransfer, to: lookalike, newAddress: lookalike })).error?.data?.code).toBe("LOOKALIKE_DESTINATION")
    expect((await s.view.request("ceremony.start", { ...vaultTransfer, from: NEW_ADDRESS })).error?.data?.code).toBe("NOT_YOUR_WALLET")
    expect((await s.view.request("ceremony.start", { ...vaultTransfer, rail: "vault-fund" })).error?.data?.code).toBe("NOT_THIS_RAIL")
    expect((await s.view.request("ceremony.start", { ...vaultTransfer, amount: "--yes" })).error?.data?.code).toBe("BAD_AMOUNT")
    expect((await s.view.request("ceremony.start", { ...vaultTransfer, rail: "candle vault transfer" })).error).toBeDefined()
    expect(s.transcript()).toEqual([])
    const win = await setup({}, { machine: "windows" })
    for (const rail of VAULT_RAILS) expect((await win.view.request("ceremony.start", { ...vaultTransfer, rail })).error?.data?.code).toBe("NO_VAULT_HERE")
  }, 60_000)

  test("an older CLI: the move is refused with update words and today's line for the prompt pane; another protocol ends as no channel", async () => {
    const old = await setup({ version: "0.13.73" })
    await old.view.request("ceremony.start", vaultTransfer)
    const refusedOld = await old.view.request("ceremony.start", { ...vaultTransfer, newAddress: NEW_ADDRESS })
    expect(refusedOld.error?.data).toMatchObject({ code: "CLI_NO_CHANNEL", found: "0.13.73", line: `candle vault transfer ${NEW_ADDRESS} --amount 0.5 --asset SOL --from treasury` })
    expect(refusedOld.error?.message).toContain("run candle update")
    const other = await setup({ channelProtocol: 2 })
    const id = await startVaultTransfer(other.view)
    const outcome = await ended(other.view, id)
    expect(outcome).toMatchObject({ kind: "no-channel", line: `candle vault transfer ${NEW_ADDRESS} --amount 0.5 --asset SOL --from treasury` })
    expect(outcome.words).toContain("speaks prompt channel 2")
  }, 60_000)

  // The owner's withdrawal from the embedded wallet needs an account, so no runner pairs it with the real CLI: the fake
  // says it in CLI 0.13.79's words and order, from candle-monorepo 51db76b38 (packages/cli/src/commands/transfer.ts
  // embeddedTransfer, owner-confirm.ts cliOwnerConfirmHooks, client.ts apiRequest, and their tests) and 8b6e3d000
  // (trading.ts namesEmbeddedWallet: `--wallet embedded` names the embedded wallet for a Withdraw key too).
  describe("the embedded wallet's own rail, as CLI 0.13.79 runs it", () => {
    const moveOf = (s: Awaited<ReturnType<typeof setup>>) => ({ rail: "transfer", from: s.home.embedded.wallets.find((w) => w.chain === "solana")!.address, to: TREASURY, asset: "SOL", amount: "0.1" })
    const embeddedMove = async (script: Script) => {
      const s = await setup(script)
      const started = (await s.view.request("ceremony.start", moveOf(s))).result as Extract<CeremonyStart, { state: "started" }>
      const outcome = await ended(s.view, started.ceremonyId)
      const said = steps(s.view, started.ceremonyId)
      // Nothing is asked at the terminal: the browser approval is the confirm.
      expect(said.map((st) => st.kind).filter((k) => k !== "show")).toEqual([])
      expect(s.transcript().filter((f) => f.dir === "in")).toEqual([])
      const text = said.map((st) => st.text).join("").replace(/transfer-[0-9a-f-]{36}/g, "<client id>")
      return { s, started, outcome, text }
    }
    const asked = [
      "Transfer 0.1 SOL from your embedded wallet (solana) to TreasuryKey11111111111111111111111111111111",
      "Client id: <client id> (if the answer is lost, run this command again with --client-id <client id>: Candle answers with that transfer and never sends it twice)",
      "This profile has no Withdraw key, so Candle asks you to approve this exact transfer in the browser. Nothing moves until you do.",
      "This needs your approval in the browser as Economic-Brown-Mollusk (Acct…1111): Send 0.1 SOL on Solana from your embedded wallet to one of your own wallets",
      "To: TreasuryKey11111111111111111111111111111111",
      "Open https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD",
      "Code: KQ7M-3XPD",
      "The browser must be signed in as Economic-Brown-Mollusk (Acct…1111).",
      "Only approve if you just ran this command.",
      "Waiting for approval (expires in 5 minutes)...",
    ].join("\n")

    test("approved: `--wallet embedded`, what moves, Candle's browser confirm, the wait, then sent", async () => {
      const { s, started, outcome, text } = await embeddedMove({})
      expect(started.command).toBe(`candle transfer --to ${TREASURY} --asset SOL --amount 0.1 --wallet embedded`)
      expect(text.startsWith(`${asked}\nApproved. Sending the request again.\n{\n  "success": true,`)).toBe(true)
      expect(text).toContain('"signature": "FakeOwnerSig1111"')
      expect(outcome).toMatchObject({ kind: "finished", exitCode: 0 })
      // The CLI shows the link; the core opens nothing.
      expect(s.t.opened).toEqual([])
    }, 60_000)

    test("declined in the browser, or left to expire: nothing changed, in the CLI's words", async () => {
      for (const [confirm, words] of [
        ["denied", "Denied in the browser; nothing changed."],
        ["expired", "The confirmation expired; nothing changed. Run the command again."],
      ] as const) {
        const { outcome, text } = await embeddedMove({ transfer: "browser", transferConfirm: confirm })
        expect(text).toBe(`${asked}\n${words}\n`)
        expect(outcome).toMatchObject({ kind: "didnt_finish", exitCode: 1 })
      }
    }, 60_000)

    test("an API that doesn't serve the owner's route: refused before any confirm, nothing sent", async () => {
      const { outcome, text } = await embeddedMove({ transfer: "owner-not-yet" })
      expect(text).toBe(`${asked.split("\n").slice(0, 3).join("\n")}\nThis Candle API does not take the owner's transfer from the embedded wallet yet. Nothing was sent. Move it with a Withdraw key (candle keys create --access withdraw --embedded-wallet allow), or from candle.tv.\n`)
      expect(outcome).toMatchObject({ kind: "didnt_finish", exitCode: 1 })
    }, 60_000)

    test("the Move form's one request: a profile with a Withdraw key sends it once its Proceed is typed y; one without asks the owner's browser", async () => {
      const keyed = await setup({ transfer: "sent" })
      const owner = await setup({ transfer: "browser" })
      expect(moveOf(keyed)).toEqual(moveOf(owner))
      const sent = (await keyed.view.request("ceremony.start", moveOf(keyed))).result as Extract<CeremonyStart, { state: "started" }>
      const asked = (await owner.view.request("ceremony.start", moveOf(owner))).result as Extract<CeremonyStart, { state: "started" }>
      expect(sent.command).toBe(`candle transfer --to ${TREASURY} --asset SOL --amount 0.1 --wallet embedded`)
      expect(asked.command).toBe(sent.command)
      const proceed = await waitingOn(keyed.view, sent.ceremonyId, "confirm")
      expect(proceed).toMatchObject({ kind: "confirm", text: "Proceed? [y/N] ", word: "y" })
      await keyed.view.request("ceremony.answer", { ceremonyId: sent.ceremonyId, step: proceed.id, text: "y" })
      expect(await ended(keyed.view, sent.ceremonyId)).toMatchObject({ kind: "finished", exitCode: 0 })
      const shown = steps(keyed.view, sent.ceremonyId).filter((st) => st.kind === "show").map((st) => st.text).join("").replace(/transfer-[0-9a-f-]{36}/g, "<client id>")
      expect(shown.startsWith(`Transfer 0.1 SOL from the embedded wallet (solana) to ${TREASURY}\nClient id: <client id> (if the answer is lost, read it with candle transfer status <client id>; do not send again under a new id)\n{\n  "success": true,`)).toBe(true)
      expect(shown).toContain('"signature": "FakeKeySig1111"')
      expect(await ended(owner.view, asked.ceremonyId)).toMatchObject({ kind: "finished", exitCode: 0 })
      expect(steps(owner.view, asked.ceremonyId).map((st) => st.text).join("")).toContain("This needs your approval in the browser as Economic-Brown-Mollusk (Acct…1111)")
    }, 60_000)
  })
})
