// This repo's real core with Candle's real CLI, over the prompt channel, on a CI runner. install.sh puts the pinned CLI
// in a throwaway home as it does for a person (--yes), and the core runs the vault's steps against it with no account
// and no network but a stand-in Solana RPC on 127.0.0.1 that refuses to send: a vault set up with the passphrase the CLI
// makes, its recovery phrase shown and three words typed back, the phrase shown again and once stopped mid-step, a new
// key, a send from it answered no and cancelled at its typed confirm, a second passphrase added, a backup to a file and
// its check, the second passphrase taken off, a second vault with a passphrase chosen and typed twice, and a third
// restored from the first's 24 words (on Linux with no CANDLE_KEYRING_PASSPHRASE, as nothing is stored for the CLI there).
// Then the CLI's credential store as `auth status --json` says it, and as setup and the doctor say it, with that variable
// and without. Each run: the hello is protocol 1 and names the version, the view was shown exactly what the CLI sent
// and in order, the CLI read only the person's answers, a cancel ends the CLI with an `end`, and no typed or shown
// secret is anywhere afterwards. Each ceremony's shape is held to the recorded one the fake is held to as well.
//
// It refuses to run anywhere but a GitHub-hosted runner (pairing-ground.ts). Run there with:
//   bun run test:live test/real-cli.live.test.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { CandleCli } from "../src/core/candle-cli"
import type { ChannelRun } from "../src/core/ceremony"
import { paths } from "../src/paths"
import { runDoctor } from "../src/setup/doctor"
import type { OnboardingView } from "../src/setup/onboarding"
import { CEREMONY_TOPIC } from "../src/shared/ceremony"
import { rowFor } from "../src/shared/cli-table"
import { newRun, runEvent, runLines } from "../src/view/ceremony-run"
import { type VaultState, WALLET_HOME_METHOD, type WalletHome } from "../src/shared/wallet-home"
import { WALLET_TOPIC } from "../src/shared/wallet-topic"
import { type ChannelShape, drive, type Driven, FLOWS, NOWHERE, type Person, PINNED_CLI, phraseOn, RESTORE_ASKED, readShapes, SHAPES_FILE, shapeOf, shownOf, startFlow, startMove } from "./channel-pairing"
import { cleanupHomes, startTestCore, type TestCore } from "./core-fixture"
import type { TestClient } from "./core-test-client"
import { pairingGround, thisMachine } from "./pairing-ground"

const ROOT = join(import.meta.dir, "..")
const ground = pairingGround(thisMachine())

if (!ground.ok) {
  test("the real CLI runs only on a GitHub-hosted runner, in a home made for it", () => {
    throw new Error(`Refused before anything ran: ${ground.why}. The pairing runs in CI only (.github/workflows/ci.yml, "Real CLI pairing").`)
  })
} else {
  pairing(ground.temp)
}

/** One channel run as the CLI wrote it and as the core answered it, read off the core's end of the socket pair. */
interface Tapped {
  argv: string[]
  frames: Record<string, unknown>[]
  replies: Record<string, unknown>[]
  exited: Promise<number | null>
}

function pairing(temp: string): void {
  const home = mkdtempSync(join(temp, "pairing-home-"))
  const path = process.env.PATH ?? ""
  const candle = join(home, ".local", "bin", "candle")
  const taps: Tapped[] = []
  const rpcMethods: string[] = []
  const cores: TestCore[] = []
  let current: { t: TestCore; view: TestClient; key: string } | undefined
  const drives = new Map<string, Driven>()
  const watchers: TestClient[] = []
  let rpcUrl = ""
  let stopRpc = () => {}

  // The core's end of each channel, read as the relay reads it: what the real CLI sent, and what went back.
  const open = CandleCli.prototype.openChannel
  CandleCli.prototype.openChannel = function (this: CandleCli, input: { agent?: string; argv: string[] }): ChannelRun {
    const run = open.call(this, input)
    const tap: Tapped = { argv: input.argv, frames: [], replies: [], exited: run.exited }
    taps.push(tap)
    let held = ""
    run.socket.on("data", (chunk: Buffer) => {
      held += chunk.toString("utf8")
      for (let at = held.indexOf("\n"); at >= 0; at = held.indexOf("\n")) {
        tap.frames.push(JSON.parse(held.slice(0, at)) as Record<string, unknown>)
        held = held.slice(at + 1)
      }
    })
    const write = run.socket.write.bind(run.socket)
    run.socket.write = (line: string) => {
      tap.replies.push(JSON.parse(line) as Record<string, unknown>)
      return write(line)
    }
    return run
  }

  // A Solana RPC on this machine for the send's and the restore's reads: the new key funded, every other address unused.
  // It never sends.
  beforeAll(() => {
    const context = { slot: 1000 }
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const { id, method, params } = (await req.json()) as { id: unknown; method: string; params?: unknown[] }
        rpcMethods.push(method)
        const result = (value: unknown) => Response.json({ jsonrpc: "2.0", id, result: value })
        switch (method) {
          case "getLatestBlockhash":
            return result({ context, value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 2000 } })
          case "getFeeForMessage":
            return result({ context, value: 5000 })
          case "getBalance":
            return result({ context, value: params?.[0] === cold ? 10_000_000_000 : 0 })
          case "getSignaturesForAddress":
            return result([])
          case "getAccountInfo":
            return result({ context, value: null })
          case "getTokenAccountsByOwner":
            return result({ context, value: [] })
          case "getMinimumBalanceForRentExemption":
            return result(890_880)
          case "isBlockhashValid":
            return result({ context, value: true })
          case "getSignatureStatuses":
            return result({ context, value: [null] })
          case "getEpochInfo":
            return result({ epoch: 800, slotIndex: 0, slotsInEpoch: 432_000, absoluteSlot: 1000, blockHeight: 1000 })
          default:
            return Response.json({ jsonrpc: "2.0", id, error: { code: -32601, message: `the pairing's RPC doesn't answer ${method}` } })
        }
      },
    })
    rpcUrl = `http://127.0.0.1:${server.port}`
    stopRpc = () => server.stop(true)
  })

  afterAll(async () => {
    await current?.t.close()
    CandleCli.prototype.openChannel = open
    stopRpc()
    cleanupHomes()
    rmSync(home, { recursive: true, force: true })
  })

  /**
   * A core on the throwaway home: no agent's key (so no `candle mcp`, and nothing asks Candle), the real CLI, the RPC above,
   * and the credential store's passphrase a person with no keychain sets, unless `keyringSet` is false.
   */
  async function pairedCore(configDir: string, vaultKeys: { address: string; label: string }[] = [], keyringSet = true): Promise<{ t: TestCore; view: TestClient }> {
    const key = JSON.stringify([configDir, vaultKeys, keyringSet])
    if (current?.key === key) return current
    await current?.t.close()
    current = undefined
    const candleConfig = { mcp: { route: "cli" as const, path: "candle-mcp" }, cliPath: candle, rpcUrl, profile: undefined }
    const t = await startTestCore(
      { env: { HOME: home, PATH: path, USER: "runner", LANG: "C.UTF-8", CANDLE_CONFIG_DIR: configDir, ...(keyringSet ? { CANDLE_KEYRING_PASSPHRASE: keyring } : {}) } },
      {
        config: { candle: candleConfig },
        before: (p) => {
          rmSync(p.keyFile("momentum"))
          rmSync(p.keyFile("swing"))
          writeFileSync(p.configFile, `[candle]\ncliPath = ${JSON.stringify(candle)}\nrpcUrl = ${JSON.stringify(rpcUrl)}\n`)
          // What the person's last `candle vault list` in the prompt pane left: the vault keys it may send from.
          if (vaultKeys.length) writeFileSync(p.destinations, `${JSON.stringify({ vaultList: vaultKeys.map((k) => ({ ...k, kind: "vault-key" })) })}\n`, { mode: 0o600 })
        },
      },
    )
    cores.push(t)
    const view = await t.view()
    await view.request("subscribe", { topics: [CEREMONY_TOPIC] })
    const watcher = await t.view()
    await watcher.request("subscribe", { topics: [CEREMONY_TOPIC, WALLET_TOPIC] })
    watchers.push(watcher)
    current = { t, view, key }
    return current
  }

  /** Runs one flow to its end, holding the run to what the CLI wrote. */
  async function paired(name: string, view: TestClient, start: () => Promise<string>, person: Person): Promise<Driven> {
    const before = taps.length
    const ceremonyId = await start()
    const d = await drive(view, ceremonyId, person)
    drives.set(name, d)
    expect(taps.length).toBe(before + 1)
    const tap = taps.at(-1)!
    // The hello: protocol 1, the version `candle --version` names, first.
    expect(tap.frames[0]).toEqual({ v: 1, type: "hello", protocol: 1, cli: PINNED_CLI })
    expect(d.events[0]).toEqual({ ceremonyId, type: "hello", cli: PINNED_CLI })
    // What the view was shown is what the CLI sent, every field, in order; then its `end`, and the process gone.
    expect(d.shown).toEqual(tap.frames.filter((f) => f.type === "step") as never)
    const end = tap.frames.at(-1)!
    expect(end).toMatchObject({ v: 1, type: "end" })
    expect(await tap.exited).toBe(end.exitCode as number)
    expect(d.outcome.exitCode).toBe(end.exitCode as number)
    expect(tap.frames.filter((f) => f.type === "end")).toHaveLength(1)
    // The CLI read the person's answers and stops, one for each step they acted on, and nothing else.
    expect(tap.replies.map((r) => [r.id, r.type])).toEqual([...d.thens].map(([id, then]) => [id, then]))
    // A secret typed is never sent back.
    for (const reply of tap.replies) {
      const asked = tap.frames.findIndex((f) => f.type === "step" && f.id === reply.id)
      if (reply.type === "answer" && (tap.frames[asked] as { kind?: string }).kind === "secret") {
        expect(JSON.stringify(tap.frames.slice(asked + 1)).includes(reply.text as string)).toBe(false)
      }
    }
    return d
  }

  const own = `own-${crypto.randomUUID()}`
  const ownRestored = `restored-${crypto.randomUUID()}`
  // What a person on a machine with no OS keychain sets for the CLI's own credential store (candle-cli.ts launch).
  const keyring = `keyring-${crypto.randomUUID()}`
  const made: Person = { showPhrase: true }
  const configA = join(home, ".config", "candle")
  const configB = join(home, ".config", "candle-own")
  const configC = join(home, ".config", "candle-restored")
  const backupFile = join(home, "backups", "vault.candlevault")
  const shown = { phrase: [] as string[], rows: [] as string[], added: "" }
  let cold = ""
  let warm = ""
  let hood = ""

  /** The vault as the core reads `vault status --json` now, for the views. */
  async function vaultNow(view: TestClient): Promise<VaultState> {
    const read = await view.request(WALLET_HOME_METHOD, { fresh: true })
    return (read.result as WalletHome).vault.vault
  }

  describe("Candle's CLI as install.sh installs it", () => {
    test("install.sh --yes puts the pinned CLI in a home of its own, checked against its pins and its signature", () => {
      expect(Bun.which("candle", { PATH: path })).toBeNull()
      const run = spawnSync("bash", [join(ROOT, "install.sh"), "--yes"], { cwd: home, env: { HOME: home, PATH: path, SHELL: "/bin/bash", LANG: "C.UTF-8" }, encoding: "utf8", timeout: 600_000 })
      process.stdout.write(`${run.stdout}${run.stderr}`)
      expect(run.status).toBe(0)
      expect(run.stdout).toContain(`Installed the Candle CLI ${PINNED_CLI} to ${join(home, ".local", "bin")}/candle`)
      const version = spawnSync(candle, ["--version"], { env: { HOME: home, PATH: path, CANDLE_CONFIG_DIR: configA, CANDLE_NO_UPDATE_NOTIFIER: "1" }, encoding: "utf8" })
      expect(version.stdout).toContain(PINNED_CLI)
    }, 600_000)
  })

  describe("the real core and the real CLI over the prompt channel", () => {
    test(FLOWS.setup, async () => {
      const { view } = await pairedCore(configA)
      const d = await paired(FLOWS.setup, view, () => startFlow(view, { flow: "setup" }), made)
      expect(d.outcome.kind).toBe("finished")
      expect(existsSync(join(configA, "vault.enc"))).toBe(true)
      expect(made.passphrase).toMatch(/^[a-z-]+( [a-z-]+){7}$/)
      shown.phrase = phraseOn(shownOf(d.shown))
      expect(shown.phrase).toHaveLength(24)
      shown.rows = shownOf(d.shown)
        .split("\n")
        .filter((l) => /^ {4} ?\d+\. [a-z]/.test(l))
        .map((l) => l.trim())
      expect(shown.rows).toHaveLength(6)
    }, 120_000)

    test(FLOWS.phrase, async () => {
      const { view } = await pairedCore(configA)
      const d = await paired(FLOWS.phrase, view, () => startFlow(view, { flow: "phrase-show" }), made)
      expect(d.outcome.kind).toBe("finished")
      expect(phraseOn(shownOf(d.shown))).toEqual(shown.phrase)
    }, 120_000)

    test(FLOWS.phraseStopped, async () => {
      const { view } = await pairedCore(configA)
      const d = await paired(FLOWS.phraseStopped, view, () => startFlow(view, { flow: "phrase-show" }), { ...made, stopAt: /^Press Enter when you have saved the 24 words/ })
      expect(d.outcome).toMatchObject({ kind: "cancelled", words: "Cancelled. Nothing in the vault changed." })
    }, 120_000)

    test(FLOWS.newKey, async () => {
      const { view } = await pairedCore(configA)
      const d = await paired(FLOWS.newKey, view, () => startFlow(view, { flow: "new-key", chain: "solana", label: "cold" }), made)
      expect(d.outcome.kind).toBe("finished")
      cold = /Address\s+([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(shownOf(d.shown))?.[1] ?? ""
      expect(cold).not.toBe("")
    }, 120_000)

    test(FLOWS.newKeySecond, async () => {
      const { view } = await pairedCore(configA)
      const d = await paired(FLOWS.newKeySecond, view, () => startFlow(view, { flow: "new-key", chain: "solana", label: "warm" }), made)
      expect(d.outcome.kind).toBe("finished")
      warm = /Address\s+([1-9A-HJ-NP-Za-km-z]{32,44})/.exec(shownOf(d.shown))?.[1] ?? ""
      expect(warm).not.toBe("")
      expect(warm).not.toBe(cold)
    }, 120_000)

    test(FLOWS.newKeyEvm, async () => {
      const { view } = await pairedCore(configA)
      const d = await paired(FLOWS.newKeyEvm, view, () => startFlow(view, { flow: "new-key", chain: "evm", label: "hood" }), made)
      expect(d.outcome.kind).toBe("finished")
      hood = /Address\s+(0x[0-9a-fA-F]{40})\b/.exec(shownOf(d.shown))?.[1] ?? ""
      expect(hood).not.toBe("")
    }, 120_000)

    test(FLOWS.sendDeclined, async () => {
      const { view } = await pairedCore(configA, [{ address: cold, label: "cold" }])
      const send = () => startMove(view, { rail: "vault-transfer", from: cold, to: NOWHERE, asset: "SOL", amount: "0.1" })
      const d = await paired(FLOWS.sendDeclined, view, send, { ...made, confirmSend: "no" })
      expect(d.outcome).toMatchObject({ kind: "cancelled", words: "Not confirmed. Nothing was sent." })
      const confirm = d.shown.find((s) => s.kind === "confirm")
      expect(confirm).toMatchObject({ word: "confirm", text: `Type confirm to send 0.1 SOL to ${NOWHERE}: ` })
    }, 120_000)

    test(FLOWS.sendCancelled, async () => {
      const { view } = await pairedCore(configA, [{ address: cold, label: "cold" }])
      const send = () => startMove(view, { rail: "vault-transfer", from: cold, to: NOWHERE, asset: "SOL", amount: "0.1" })
      const d = await paired(FLOWS.sendCancelled, view, send, { ...made, stopAt: /^Type confirm to send/ })
      expect(d.outcome).toMatchObject({ kind: "cancelled", words: "Cancelled. Nothing was sent." })
      expect(rpcMethods).not.toContain("sendTransaction")
      expect(rpcMethods).toContain("getBalance")
    }, 120_000)

    test(FLOWS.factorAdd, async () => {
      const { view } = await pairedCore(configA, [{ address: cold, label: "cold" }])
      const person: Person = { ...made }
      const d = await paired(FLOWS.factorAdd, view, () => startFlow(view, { flow: "factor-add", factor: "passphrase" }), person)
      expect(d.outcome.kind).toBe("finished")
      expect(person.added).toMatch(/^[a-z-]+( [a-z-]+){7}$/)
      shown.added = person.added!
      const vault = await vaultNow(view)
      expect(vault.state === "present" && vault.waysIn.map((w) => w.factor)).toEqual(["passphrase", "passphrase"])
    }, 120_000)

    test(FLOWS.backup, async () => {
      const { view } = await pairedCore(configA, [{ address: cold, label: "cold" }])
      mkdirSync(join(home, "backups"), { recursive: true })
      const d = await paired(FLOWS.backup, view, () => startFlow(view, { flow: "backup", path: backupFile }), made)
      expect(d.outcome.kind).toBe("finished")
      expect(existsSync(backupFile)).toBe(true)
    }, 120_000)

    test(FLOWS.verifyBackup, async () => {
      const { view } = await pairedCore(configA, [{ address: cold, label: "cold" }])
      const d = await paired(FLOWS.verifyBackup, view, () => startFlow(view, { flow: "verify-backup", path: backupFile }), made)
      expect(d.outcome.kind).toBe("finished")
      const vault = await vaultNow(view)
      expect(vault.state === "present" && vault.lastBackupAt !== null && vault.lastVerifiedBackupAt !== null).toBe(true)
    }, 120_000)

    test(FLOWS.factorRemove, async () => {
      const { view } = await pairedCore(configA, [{ address: cold, label: "cold" }])
      const before = await vaultNow(view)
      const second = before.state === "present" ? before.waysIn.at(-1)?.id : undefined
      expect(second).toBeDefined()
      const d = await paired(FLOWS.factorRemove, view, () => startFlow(view, { flow: "factor-remove", envelope: second }), made)
      expect(d.outcome.kind).toBe("finished")
      const after = await vaultNow(view)
      expect(after.state === "present" && after.waysIn.map((w) => w.id)).toEqual([before.state === "present" ? before.waysIn[0]!.id : ""])
    }, 120_000)

    test(FLOWS.setupOwn, async () => {
      const { view } = await pairedCore(configB)
      const d = await paired(FLOWS.setupOwn, view, () => startFlow(view, { flow: "setup" }), { own, passphrase: own, showPhrase: false })
      expect(d.outcome.kind).toBe("finished")
      expect(existsSync(join(configB, "vault.enc"))).toBe(true)
    }, 120_000)

    test(FLOWS.restore, async () => {
      // Nothing is stored for the CLI here, so on Linux, with no keychain, it restores with no CANDLE_KEYRING_PASSPHRASE too.
      const { view } = await pairedCore(configC, [], process.platform !== "linux")
      const d = await paired(FLOWS.restore, view, () => startFlow(view, { flow: "restore", counts: RESTORE_ASKED }), { own: ownRestored, passphrase: ownRestored, phrase: shown.phrase })
      // No API key is stored on the runner, so no exposure is read: exit 3, in the restore's own words.
      expect(d.outcome).toMatchObject({ kind: "pending", exitCode: 3, words: rowFor("vault restore")!.pane!.exit3 })
      // Every key the vault had comes back at its own path, Robinhood Chain's too, and as many as were asked for on each branch.
      const keys = [...shownOf(d.shown).matchAll(/Address\s+(\S+)\n\s+Derivation\s+(\S+)/g)].map(([, address, path]) => ({ address: address!, path: path! }))
      expect(keys.filter((k) => k.path.endsWith("/0'")).map((k) => k.path).sort()).toEqual(["m/44'/501'/0'/0'", "m/44'/501'/1'/0'", "m/44'/501'/2'/0'"])
      expect(keys.filter((k) => k.path.startsWith("m/44'/60'/")).map((k) => k.path).sort()).toEqual(["m/44'/60'/0'/0/0", "m/44'/60'/1'/0/0"])
      expect(["m/44'/501'/0'/0'", "m/44'/501'/1'/0'"].map((p) => keys.find((k) => k.path === p)?.address)).toEqual([cold, warm])
      expect(keys.find((k) => k.path === "m/44'/60'/0'/0/0")?.address.toLowerCase()).toBe(hood.toLowerCase())
      expect(keys).toHaveLength(RESTORE_ASKED.vault + RESTORE_ASKED.tee + 1 + RESTORE_ASKED.evm)
      // The view keeps the CLI's closing notes once it ends, its hint for the branch left at 1 too, and no secret.
      const run = d.events.reduce(runEvent, newRun({ ceremonyId: d.ceremonyId, command: "candle vault restore", notes: [], sensitive: true }))
      const kept = runLines(run, "", 200, "flow").map((l) => l.segs.map((s) => s.text).join("")).join("\n")
      for (const note of ["This vault does not allocate.", "solanaExternal: index 0 only.", "A gap scan runs only with --rpc-url on this command;", "indices 0 to 1, on m/44'/60'/n'/0/0", cold, warm]) expect(kept).toContain(note)
      expect(kept.toLowerCase()).toContain(hood.toLowerCase())
      for (const s of secretsOf(own, made.passphrase!, shown.phrase, shown.rows, shown.added, ownRestored, keyring)) expect({ what: s.what, kept: kept.includes(s.text) }).toEqual({ what: s.what, kept: false })
      expect(existsSync(join(configC, "vault.enc"))).toBe(true)
      expect((await vaultNow(view)).state).toBe("present")
    }, 120_000)

    test("no typed or shown secret is in a journal, a file in either home, or a frame to another view", async () => {
      const needles = secretsOf(own, made.passphrase!, shown.phrase, shown.rows, shown.added, ownRestored, keyring)
      const files = [...cores.flatMap((c) => [...everyFile(c.p.configDir), ...everyFile(c.p.stateDir)]), ...everyFile(home)]
      for (const c of cores) {
        const journal = JSON.stringify(c.core.journal.rows())
        for (const n of needles) expect({ secret: n.what, journal: journal.includes(n.text) }).toEqual({ secret: n.what, journal: false })
      }
      for (const file of files) {
        const text = readFileSync(file, "latin1")
        for (const n of needles) expect({ file, secret: n.what, holds: text.includes(n.text) }).toEqual({ file, secret: n.what, holds: false })
      }
      for (const w of watchers) for (const n of needles) expect({ secret: n.what, frames: w.frames.join("\n").includes(n.text) }).toEqual({ secret: n.what, frames: false })
      expect(files.length).toBeGreaterThan(0)
    })

    test("each ceremony's shape is the one recorded for this CLI, which the fake is held to", () => {
      const shapes: Record<string, ChannelShape> = {}
      for (const [name, d] of drives) shapes[name] = shapeOf(d)
      const needles = secretsOf(own, made.passphrase!, shown.phrase, shown.rows, shown.added, ownRestored, keyring)
      const kept = existsSync(SHAPES_FILE) ? readShapes() : undefined
      const unrecorded = Object.keys(shapes).filter((name) => kept?.flows[name] === undefined)
      if (unrecorded.length > 0) {
        const record = JSON.stringify({ cli: PINNED_CLI, flows: Object.fromEntries(Object.entries(shapes).map(([k, v]) => [k, { ...v, said: kept?.flows[k]?.said ?? [] }])) }, null, 2)
        // What each new screen said, for choosing the words to pin: the secrets masked, then checked gone.
        const screens = unrecorded
          .map((name) => {
            let text = shownOf(drives.get(name)!.shown)
            for (const n of [...needles].sort((x, y) => y.text.length - x.text.length)) text = text.split(n.text).join(`<${n.what}>`)
            text = text.replace(/^( {4} ?\d+\. [a-z].*)$/gm, "<a row of the recovery phrase>")
            return `### ${name}\n${text}`
          })
          .join("\n")
        for (const n of needles) expect(record.includes(n.text) || screens.includes(n.text)).toBe(false)
        process.stdout.write(`\n--- record as ${SHAPES_FILE.slice(ROOT.length + 1)} ---\n${record}\n--- end ---\n--- screens ---\n${screens}\n--- end ---\n`)
        throw new Error(`No shapes are recorded for CLI ${PINNED_CLI} of: ${unrecorded.join("; ")}. Record the ones printed above.`)
      }
      expect(kept!.cli).toBe(PINNED_CLI)
      expect(Object.keys(shapes).sort()).toEqual(Object.values(FLOWS).sort())
      for (const [name, shape] of Object.entries(shapes)) {
        const { said, ...want } = kept!.flows[name]!
        expect({ name, shape }).toEqual({ name, shape: want })
        const screen = shownOf(drives.get(name)!.shown)
        for (const words of said) expect({ name, said: words, shown: screen.includes(words) }).toEqual({ name, said: words, shown: true })
      }
    })
  })

  describe("the CLI's credential store, as its `auth status --json` says it", () => {
    // The CLI's words (secret-store.ts NO_STORE_PASSPHRASE): a Linux runner has no keychain, a Mac has its own.
    const NO_STORE = "No keychain available and no CANDLE_KEYRING_PASSPHRASE set; set it to use the encrypted file store on this machine"
    const configD = join(home, ".config", "candle-store")
    const doctorHome = join(home, "dh")

    test("with no keychain, no CANDLE_KEYRING_PASSPHRASE and no terminal it can't be opened, and setup and the doctor say why in its words; with the variable set, or on a Mac, nothing is said", async () => {
      mkdirSync(configD, { recursive: true })
      mkdirSync(doctorHome, { recursive: true })
      const nowhere = join(home, "no-engine")
      const engines = ["claude", "codex", "grok", "opencode", "pi"].map((e) => `[engine.${e}]\npath = ${JSON.stringify(nowhere)}\n`).join("")
      writeFileSync(paths({ CANDLE_HARNESS_HOME: doctorHome, HOME: home }).configFile, `[candle]\ncliPath = ${JSON.stringify(candle)}\n${engines}[hacc]\nenabled = false\n[agents.pair.limits]\nperTradeUsd = 10\nperDayUsd = 50\n`)
      for (const keyringSet of [false, true]) {
        const closed = process.platform === "linux" && !keyringSet
        const env = { HOME: home, PATH: path, USER: "runner", LANG: "C.UTF-8", CANDLE_CONFIG_DIR: configD, CANDLE_NO_UPDATE_NOTIFIER: "1", ...(keyringSet ? { CANDLE_KEYRING_PASSPHRASE: keyring } : {}) }
        const status = spawnSync(candle, ["auth", "status", "--json"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
        expect({ keyringSet, store: (JSON.parse(status.stdout) as { credentialStore?: unknown }).credentialStore }).toEqual({ keyringSet, store: closed ? { canOpen: false, reason: NO_STORE } : { canOpen: true } })
        const { view } = await pairedCore(configD, [], keyringSet)
        const facts = ((await view.request("onboarding.get", {})).result as OnboardingView).facts
        expect({ keyringSet, signIn: facts.signIn }).toEqual({ keyringSet, signIn: closed ? { state: "unreadable", said: NO_STORE } : { state: "signed-out" } })
        if (closed) {
          const refused = await view.request("onboarding.signIn", {})
          expect(refused.error?.data?.code).toBe("CREDENTIAL_STORE_CLOSED")
          expect(refused.error?.message).toBe(`${NO_STORE}. Nothing was started.`)
        }
        const checks = await runDoctor({ env: { ...env, CANDLE_HARNESS_HOME: doctorHome } })
        const said = checks.find((c) => c.area === "candle" && /credential store|candle\.profile/.test(c.text))
        expect({ keyringSet, said }).toMatchObject({
          keyringSet,
          said: closed
            ? { state: "fail", text: `the candle CLI can't open its credential store in the Candle Harness's runs, so no Candle sign-in can be kept here: ${NO_STORE}`, fix: expect.stringContaining("CANDLE_KEYRING_PASSPHRASE") }
            : { state: "ok", text: expect.stringContaining("config.toml names no candle.profile") },
        })
      }
    }, 180_000)
  })
}

/** Every typed and shown secret, as text that would give it away. */
function secretsOf(own: string, made: string, phrase: string[], rows: string[], added: string, restored: string, keyring: string): { what: string; text: string }[] {
  const windows = phrase.slice(0, -2).map((_, i) => phrase.slice(i, i + 3).join(" "))
  return [
    { what: "the passphrase typed twice", text: own },
    { what: "the passphrase the CLI made", text: made },
    { what: "the second passphrase the CLI made", text: added },
    { what: "the restored vault's passphrase", text: restored },
    { what: "the credential store's passphrase", text: keyring },
    { what: "the recovery phrase", text: phrase.join(" ") },
    ...windows.map((text, i) => ({ what: `recovery words ${i + 1} to ${i + 3}`, text })),
    ...rows.map((text, i) => ({ what: `the recovery phrase's row ${i + 1} as drawn`, text })),
  ].filter((n) => n.text !== "")
}

function everyFile(dir: string): string[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    const st = statSync(path, { throwIfNoEntry: false })
    if (!st) return []
    return st.isDirectory() ? everyFile(path) : st.isFile() && st.size < 20_000_000 ? [path] : []
  })
}
