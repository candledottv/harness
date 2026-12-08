// A stand-in for the user's `candle` CLI: no network, no keys. It records each run (arguments and
// environment) to $CANDLE_CONFIG_DIR/fake-cli-runs.jsonl, which the tests point at a temporary folder,
// and answers by its first argument:
//   sleep    never finishes (for the timeout)
//   exit3    exits 3, as a trade command does when a trade may have landed
//   badjson  prints something that isn't JSON
//   --version  the version: fake-cli.json's `version`, else 0.13.28 (the runtime minimum)
//   keys list  fake-cli.json's `keysList` as JSON, or its `keysListFail` (stderr and an exit code)
//   keys create  fake-cli.json's `keysCreate`; with its `ownerConfirm`, Candle's browser confirm first, as
//            0.13.20 shows it (cli/src/owner-confirm.ts): with --json one pending line on stderr, written in
//            two parts, else the summary, link and code in words; then approved (the key), denied or expired
//   with fake-cli.json's `tee` set, the TEE reads in the shapes recorded from Candle
//   (fixtures/candle-recorded/tee/clicmd-*): `tee status`, `keys wallets`, `swap status`, and
//   `wallets` (the key's TEE wallets, each signer "stored" unless `tee.signers` says otherwise);
//   and `swap <from> <to> … --wallet <address> --client-trade-id <id>` as the CLI runs it
//   (cli/src/commands/swap.ts): the id looked up first and printed if found, then claimed in
//   operations/<id>, then `tee.swapOutcome` (a fill unless set). Jobs it makes are kept in
//   fake-cli-jobs.json, where `swap status` finds them
//   `stake add|remove|finish … --wallet <address> --client-stake-id <id> --yes` from a TEE wallet as
//   cli/src/commands/stake.ts runs it: the id claimed in operations/<id>, the signed transaction saved
//   there before the submit, and a rerun under the same id resubmitting it (`resumed: true`); then
//   `tee.stakeOutcome` (confirmed unless set)
//   `image upload <path> [--banner]` as cli/src/commands/image.ts: the file read, then a made-up URL
//   naming its SHA-256, unless `uploadOutcome` says otherwise
//   `launch … --dry-run` and `launch`, and `lp add|remove|claim` (with `lpEnabled`),
//   for the card rows held until checked live: in shapes from the CLI's source, never recorded
//   with fake-cli.json's `vault` set, the prompt pane's rows: `vault status --unlock`
//   at a hidden prompt on stderr, in raw mode, where Ctrl-C is a byte it ignores until a SIGTERM, as
//   the real one was recorded (fixtures/candle-recorded/vault/clicmd-vault-status-unlock*); and `tee
//   disable` and `tee fund`, which ask the same way, then do what `paneOutcome` says; funds out:
//   `vault transfer`, `vault fund`, `tee sweep`, `external sweep` and `vault demote`, which unlock,
//   print where it goes in groups of four, and take a typed `confirm` naming the send (anything else is
//   exit 5, nothing sent), then do what `paneOutcome` says; and `vault list --json`, `vaultList` once unlocked
//   the vault's guided steps with the words CLI 0.13.78 asks in: `vault init`, `vault factor add|remove`, `vault backup`,
//   `vault verify-backup`, `vault phrase show`, `vault restore --phrase`, `vault new-key` and `vault promote`; a made
//   passphrase is fake-cli.json's `generated`, shown once. Init, phrase show, new-key and a transfer's confirm are held
//   to the real CLI's own run by test/fake-cli-honest.test.ts
//   `transfer` from the embedded wallet as CLI 0.13.78 runs it: with no Withdraw key, Candle's browser confirm for that
//   exact transfer and how it ended (fake-cli.json's `transfer` and `transferConfirm`), which no runner can pair
//   agent access: `keys stop|revoke` at once, `keys resume` refused for the web session, `keys rotate` (the prefix typed
//   back, the browser confirm, the new secret on stdout alone), `keys access|update` (widening: the prefix typed back and
//   the browser confirm), `keys limit`, `keys wallets set|scope`, and `keys signer approve` (the fingerprint typed back)
//   `wallets --json` with no key (the owner's profile): fake-cli.json's `ownerWallets`, when set
//   `wallets close-empty` as 0.13.5 runs it, from fake-cli.json's `closeEmpty`
//   lp       LP_NOT_ENABLED, as Candle answered every key on 2026-10-27, unless fake-cli.json's
//            `lpEnabled` is set (then `{ pools: [] }`: the served shape was never recorded)
//   anything else: exit 0, and with --json, `{ "ok": true, "argv": [...], "apiKey": ... }`, echoing the
//   key it was given, so a test can show the core redacts it before anything reaches the agent
// fake-cli.json is read from $CANDLE_CONFIG_DIR, when there is one.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import CLI_SOURCE from "../src/core/cli-source.json"
import { type FakeChannel, openFakeChannel, promptFdOf } from "./fake-prompt-channel"

const { fd: promptFd, argv } = promptFdOf(process.argv.slice(2))
const dir = process.env.CANDLE_CONFIG_DIR
// The open descriptors too, where /proc shows them: a pane's `candle` must hold none above 2.
const fds =
  process.platform === "linux"
    ? readdirSync("/proc/self/fd").flatMap((n) => {
        try {
          return [{ fd: Number(n), target: readlinkSync(`/proc/self/fd/${n}`) }]
        } catch {
          return [] // the listing's own handle, closed by now
        }
      })
    : undefined
if (dir) appendFileSync(join(dir, "fake-cli-runs.jsonl"), `${JSON.stringify({ argv, ...(promptFd !== undefined ? { promptFd } : {}), env: process.env, ...(fds ? { fds } : {}), tty: { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true } })}\n`)

interface FakeCliScript {
  version?: string
  /** The prompt channel's protocol its hello names (1 unless set). */
  channelProtocol?: number
  /**
   * `transfer` from the embedded wallet as CLI 0.13.78 runs it with no `CANDLE_API_KEY`. `browser` (the default): the profile
   * holds no Withdraw key, so the owner approves it in the browser, and it's sent unless `transferConfirm` ends it;
   * `owner-not-yet`: the same, on an API that doesn't serve the owner's route; `sent`: the profile holds a Withdraw key,
   * which sends after `Proceed? [y/N]` and pays from the embedded wallet at `embeddedWallet`.
   */
  transfer?: "sent" | "owner-not-yet" | "browser"
  /** How the owner's browser confirm for `transfer` ends: approved unless set. */
  transferConfirm?: "denied" | "expired"
  /** The account's embedded wallet, as a Withdraw key lists it. */
  embeddedWallet?: string
  /** `--factor security-key` on a funds-out row: the unlock waits on the key for this long. */
  securityKeyMs?: number
  keysList?: unknown
  keysListFail?: { stderr: string; exitCode: number }
  tee?: {
    /** The account's TEE wallets, each bound to one key by its prefix. */
    /** `chain: "hood"`: a Hood TEE wallet, whose trades answer in Hood's shape (as CLI 0.13.19 did live). */
    wallets: { id: string; address: string; label?: string; boundKeyPrefix: string; active?: boolean; lamports?: string; chain?: "hood" }[]
    /** Jobs `swap status` finds, by client id: the rail (`--kind`) and Candle's job row. */
    jobs?: Record<string, { kind: "trade" | "swap"; job: Record<string, unknown> }>
    /** `candle wallets --json`'s `signers` by wallet id; "stored" for each of the key's wallets when unset. */
    signers?: Record<string, string>
    /**
     * What a TEE `swap` run does after its claim:
     *   filled         a fill, in the submit's shape (the default)
     *   pending        a swap submitted, its settlement pending
     *   exit3          broadcast, outcome unseen: exit 3, the job left built with its signature
     *   requestFailed  it landed, and the answer was lost: REQUEST_FAILED, exit 1
     *   refused        Candle's build refused it (SPEND_LIMIT_EXCEEDED), exit 1, a job built and never sent
     *   usage          USAGE, exit 2, before any claim
     *   approvalFailed a Hood trade stopped at its approval leg: SWAP_FAILED, exit 1, "already known No leg landed",
     *                  the job failed with that leg failed and the rest planned (as answered live)
     *   sleep          never finishes
     */
    swapOutcome?: "filled" | "pending" | "exit3" | "requestFailed" | "refused" | "usage" | "sleep" | "approvalFailed"
    /**
     * What a TEE `stake` run does after its claim:
     *   confirmed          submitted and confirmed (the default)
     *   requestFailed      signed and saved, then the submit's answer lost: REQUEST_FAILED, exit 1
     *   signerUnavailable  SIGNER_UNAVAILABLE before anything was built, exit 1
     *   sleep              never finishes
     */
    stakeOutcome?: "confirmed" | "requestFailed" | "signerUnavailable" | "sleep"
  }
  lpEnabled?: boolean
  /**
   * `wallets close-empty`: each wallet's empty token accounts by address (none unless named);
   * `off` answers as a deployment with Candle's TEE close switched off; `outcome: "recovering"` closes and exits 3.
   */
  closeEmpty?: { accounts?: Record<string, number>; off?: boolean; outcome?: "recovering" }
  /** What `image upload` does: ok (the default), or requestFailed (the answer lost, exit 1). */
  uploadOutcome?: "ok" | "requestFailed"
  /** This machine's vault, for the prompt pane's rows: missing, or opened by `passphrase`. `status`: what `vault status --json` answers with no unlock, over the plain one. */
  vault?: { missing?: boolean; passphrase?: string; silentExit0?: boolean; status?: unknown }
  /**
   * What `tee disable` and `tee fund` do once unlocked: exit 0 (the default), 1, 2 or 3; sleep (until a
   * SIGTERM); or canary (print `canary`'s made-up phrase and key on the terminal, then exit 0).
   */
  paneOutcome?: 0 | 1 | 2 | 3 | "sleep" | "canary"
  canary?: { phrase: string; key: string }
  /** `vault phrase show`'s made-up 24 words, shown once unlocked and `understood` is typed. */
  phrase?: string
  /** The passphrase `vault init`, `vault factor add passphrase` and `vault restore` make: shown once, as the CLI's 8 words. */
  generated?: string
  /** `crash: "after-words"`: the CLI dies by SIGKILL right after it shows a secret, before anything clears it. */
  crash?: "after-words"
  /** `keys rotate`'s new secret: a key of the real shape with this prefix. */
  rotate?: { prefix: string }
  /** The fingerprint `keys signer approve` takes back, in full. */
  signerFingerprint?: string
  /** `auth status --json`'s key prefix; null for a profile holding no key of its own. */
  authKeyPrefix?: string | null
  /** `auth status --json`'s whole answer and exit, as recorded (fixtures/candle-recorded/cli-0.13.5/clicmd-auth-status*): over authKeyPrefix. */
  authStatus?: { exit: number; body: unknown }
  /** How long `auth status` takes before it answers, as on a slow machine. */
  authStatusDelayMs?: number
  /**
   * CLI 0.13.77 and later (commands/auth.ts): `auth status --json` says whether its credential store opens here, and
   * `auth login` refuses in the store's words before anything is put up for approval when it can't. Left out, an
   * older CLI's answers, with no such field.
   */
  credentialStore?: { canOpen: true } | { canOpen: false; reason: string }
  /**
   * What `keys create … --json` mints (cli/src/commands/keys.ts): a key of the real shape with this
   * prefix, built at run time. `storeError` answers as the CLI does when its own store failed (exit 1,
   * the key printed anyway).
   */
  keysCreate?: { prefix: string; storeError?: string; refuse?: { code: string; status: number; message: string }; ownerConfirm?: "approved" | "denied" | "expired" }
  /** `candle wallets --json` with the owner's profile (no CANDLE_API_KEY), as recorded. */
  ownerWallets?: unknown
  /** `vault list --json`'s body once unlocked (the recorded shape). */
  vaultList?: unknown
  /** `profile list --json`'s rows (cli/src/profiles.ts `profileTable`). */
  profileList?: unknown
  /**
   * `auth login`: Candle's device-code screen, as recorded, then after `waitMs` the profile is
   * signed in (kept in fake-cli-signed.json, so `auth status` as that profile answers signed in) and it exits 0.
   * `refuse` exits 1 with those words and signs nothing in.
   */
  authLogin?: { waitMs?: number; refuse?: string; code?: string }
  /**
   * The fake Candle MCP servers' scripts (test/fake-candle-mcp.ts) that share this account's state, for a run in tmux
   * end to end: `tee rename <address> <label>` relabels the wallet there, and `keys update <prefix>
   * --embedded-wallet allow|deny` sets the embedded wallet's permission in each.
   */
  mcpScripts?: string[]
}
const scriptFile = dir ? join(dir, "fake-cli.json") : undefined
const script: FakeCliScript = scriptFile && existsSync(scriptFile) ? JSON.parse(readFileSync(scriptFile, "utf8")) : {}
// `--prompt-fd <n>` first: the prompt channel (fake-prompt-channel.ts), or an older CLI's refusal of the option.
const channel: FakeChannel | undefined = promptFd !== undefined ? openFakeChannel(promptFd, { version: script.version ?? "0.13.28", ...(script.channelProtocol !== undefined ? { protocol: script.channelProtocol } : {}), ...(dir ? { dir } : {}) }) : undefined

const json = argv.includes("--json")
if (argv[0] === "--version") {
  process.stdout.write(`${script.version ?? "0.13.28"}\n`)
  process.exit(0)
}
if (argv[0] === "keys" && argv[1] === "list" && (script.keysList !== undefined || script.keysListFail)) {
  if (script.keysListFail) {
    process.stderr.write(`${script.keysListFail.stderr}\n`)
    process.exit(script.keysListFail.exitCode)
  }
  process.stdout.write(`${JSON.stringify(script.keysList)}\n`)
  process.exit(0)
}
/** Prints one JSON line and exits, as the CLI does under --json. */
function answer(body: unknown, code: number): never {
  process.stdout.write(`${JSON.stringify(body)}\n`)
  process.exit(code)
}
/** Candle's browser confirm as CLI 0.13.20 shows and ends it (cli/src/owner-confirm.ts, client.ts apiRequest). */
async function ownerConfirm(outcome: "approved" | "denied" | "expired", summary: string): Promise<void> {
  const challenge = { userCode: "WDJB-MJHT", verificationUriComplete: "https://candle.tv/dev/agent/confirm?code=WDJB-MJHT", expiresIn: 300, step: "keys.create", summary }
  if (argv.includes("--json")) {
    const line = `${JSON.stringify({ ok: false, pending: true, code: "OWNER_CONFIRM_REQUIRED", ownerConfirm: challenge })}\n`
    process.stderr.write(line.slice(0, 40))
    await Bun.sleep(20)
    process.stderr.write(line.slice(40))
  } else {
    process.stderr.write(`This needs your approval in the browser: ${summary}\nOpen ${challenge.verificationUriComplete}\nCode: ${challenge.userCode}\nOnly approve if you just ran this command.\nWaiting for approval (expires in 5 minutes)...\n`)
  }
  await Bun.sleep(50)
  if (outcome === "denied") answer({ ok: false, code: "OWNER_CONFIRM_DENIED", message: "Denied in the browser; nothing changed." }, 1)
  if (outcome === "expired") answer({ ok: false, code: "OWNER_CONFIRM_EXPIRED", message: "The confirmation expired; nothing changed. Run the command again." }, 1)
  if (!argv.includes("--json")) process.stderr.write("Approved. Sending the request again.\n")
}
/**
 * A hidden prompt as the CLI's: the prompt on stderr, the terminal in raw mode, Enter ends it. Ctrl-C is
 * a byte, ignored: only a signal ends it.
 */
async function hiddenPrompt(prompt: string): Promise<string> {
  if (channel) return channel.ask(prompt, !/^Type [a-z]+ to /.test(prompt))
  process.stderr.write(prompt)
  if (!process.stdin.isTTY) return ((await Bun.stdin.text()).split("\n")[0] ?? "").trim()
  process.stdin.setRawMode(true)
  return new Promise((resolve) => {
    let line = ""
    // One listener a prompt, dropped when it ends, so a second prompt in the same run reads its own line.
    const onData = (chunk: Buffer) => {
      for (const b of chunk) {
        if (b === 0x0d || b === 0x0a) {
          process.stdin.off("data", onData)
          process.stdin.setRawMode(false)
          process.stdin.pause()
          process.stderr.write("\n")
          resolve(line)
          return
        }
        if (b === 0x03) continue
        line += String.fromCharCode(b)
      }
    }
    process.stdin.on("data", onData)
    process.stdin.resume()
  })
}
/** A plain line prompt (`promptLine`): over the channel, or a line on stdin. */
async function linePrompt(prompt: string): Promise<string> {
  if (channel) return channel.ask(prompt, false)
  process.stderr.write(prompt)
  return ((await Bun.stdin.text()).split("\n")[0] ?? "").trim()
}
const UNLOCK_FAILED = { ok: false, code: "VAULT_UNLOCK_FAILED", message: "Could not open the vault: wrong passphrase, or the file is corrupt." }
const VAULT_MISSING = { ok: false, code: "VAULT_MISSING", message: "No vault on this machine. Run candle vault init." }
/** Unlocks as the CLI does: false, with the refusal printed, when it doesn't open. */
async function unlock(prompt = "Vault passphrase (input hidden): "): Promise<boolean> {
  if (script.vault?.missing) {
    process.stdout.write(json ? `${JSON.stringify(VAULT_MISSING)}\n` : `${VAULT_MISSING.message}\n`)
    return false
  }
  if (channel && script.securityKeyMs !== undefined) {
    process.stderr.write("Touch your security key to unlock the vault.\n")
    await channel.factor("security-key", script.securityKeyMs)
    return true
  }
  const typed = await hiddenPrompt(prompt)
  if (typed !== script.vault?.passphrase) {
    process.stdout.write(json ? `${JSON.stringify(UNLOCK_FAILED)}\n` : `${UNLOCK_FAILED.message}\n`)
    return false
  }
  process.stderr.write("Deriving the vault key (Argon2id, 64 MiB)\n")
  return true
}
if (script.vault && argv[0] === "vault" && argv[1] === "status" && argv.includes("--unlock")) {
  // `silentExit0`: an exit 0 with nothing written, which must never count as unlocked.
  if (script.vault.silentExit0) process.exit(0)
  if (!(await unlock())) process.exit(1)
  answer({ ok: true, path: "~/.config/candle/vault.enc", version: 2, unlocked: { entries: [] } }, 0)
}
// `vault status --json` with no unlock: the facts, or VAULT_MISSING (cli/src/commands/vault-status.ts).
if (script.vault && argv[0] === "vault" && argv[1] === "status") {
  if (script.vault.missing) answer(VAULT_MISSING, 1)
  if (script.vault.status !== undefined) answer(script.vault.status, 0)
  answer({ ok: true, path: "~/.config/candle/vault.enc", version: 2, generation: 7, envelopes: [{ id: "fake-envelopeId-1", factor: "passphrase" }] }, 0)
}
// The profile a run acts as: --profile, else CANDLE_PROFILE (the CLI's own order, profiles.ts).
// With neither, the CLI's own pick: profileList's active row, as resolveProfileName picks activeProfile.
const listedActive = Array.isArray(script.profileList) ? (script.profileList as { name?: string; active?: boolean }[]).find((r) => r.active)?.name : undefined
const actingProfile = argv.includes("--profile") ? argv[argv.indexOf("--profile") + 1] : (process.env.CANDLE_PROFILE ?? listedActive)
const signedFile = dir ? join(dir, "fake-cli-signed.json") : undefined
const signed: string[] = signedFile && existsSync(signedFile) ? JSON.parse(readFileSync(signedFile, "utf8")) : []
if (argv[0] === "profile" && argv[1] === "list" && script.profileList !== undefined) answer(script.profileList, 0)
if (argv[0] === "auth" && argv[1] === "login" && script.credentialStore?.canOpen === false) {
  process.stderr.write(`${script.credentialStore.reason}\n`)
  process.exit(1)
}
if (argv[0] === "auth" && argv[1] === "login" && script.authLogin) {
  const code = script.authLogin.code ?? "WXYZ-4821"
  const api = argv.includes("--api-url") ? argv[argv.indexOf("--api-url") + 1] : "https://api.candle.example"
  process.stdout.write(`Authorize this device\n\n  API          ${api}\n  Device code  ${code}\n  Approve at   https://candle.example/dev/agent/device?code=${code}\n\n`)
  await Bun.sleep(script.authLogin.waitMs ?? 300)
  if (script.authLogin.refuse) {
    process.stderr.write(`${script.authLogin.refuse}\n`)
    process.exit(1)
  }
  if (signedFile && actingProfile) writeFileSync(signedFile, JSON.stringify([...signed, actingProfile]))
  process.stdout.write(`Signed in as ${actingProfile}.\n`)
  process.exit(0)
}
/** `auth status --json`'s answer, with the credential store's field where this CLI reports one. */
const statusOf = (body: unknown) => (script.credentialStore && typeof body === "object" && body !== null ? { ...body, credentialStore: script.credentialStore } : body)
if (argv[0] === "auth" && argv[1] === "status" && actingProfile && signed.includes(actingProfile)) {
  answer(statusOf({ backend: "keychain", profile: actingProfile, deviceTokenPrefix: "FakeDvc9", keyPrefix: "FakeKey9", account: "WalletFake999999999999999999999999999999999", rows: [{ check: "Device token", state: "PASS", detail: "valid" }] }), 0)
}
if (argv[0] === "auth" && argv[1] === "status" && script.authStatusDelayMs) Bun.sleepSync(script.authStatusDelayMs)
if (argv[0] === "auth" && argv[1] === "status" && script.authStatus) answer(statusOf(script.authStatus.body), script.authStatus.exit)
if (argv[0] === "auth" && argv[1] === "status" && script.authKeyPrefix !== undefined) {
  answer(statusOf({ signedIn: true, profile: "default", ...(script.authKeyPrefix ? { keyPrefix: script.authKeyPrefix } : {}) }), 0)
}
/** One prompt, hidden or not: over the channel, else a line read raw from the terminal. */
const ask = (prompt: string, hidden: boolean): Promise<string> => (channel ? channel.ask(prompt, hidden) : hiddenPrompt(prompt))
const saveScript = (next: FakeCliScript) => scriptFile && writeFileSync(scriptFile, JSON.stringify(next))
const flagOf = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
/** The CLI's notice in plain mode (presentation.ts): a blank line, the mark and the text, a blank line. */
const notice = (level: "note" | "warning", text: string) => process.stdout.write(`\n  ${level === "note" ? "-" : "!"} ${text}\n\n`)
/** The CLI's writeFields in plain mode: a heading, then labels padded to the widest. */
const writeFields = (rows: [string, string | number][], heading?: string) => {
  const width = Math.max(...rows.map(([label]) => label.length))
  process.stdout.write(`${heading ? `${heading}\n\n` : ""}${rows.map(([label, value]) => `  ${label.padEnd(width)}  ${value}\n`).join("")}`)
}
/** The CLI's failure in plain mode (writeVaultFailure): the message and its suggestion on stderr. */
const fail = (message: string, exitCode: number): never => {
  process.stderr.write(`${message}\n`)
  process.exit(exitCode)
}
const DERIVING = "Deriving the vault key (Argon2id, 64 MiB)\n"
/** A derived index as one base58 letter, so each made-up address stays a valid one. */
const INDEX_LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ"
/** A passphrase the CLI makes, shown once as its words; `vault init`'s is acknowledged, a new factor's or a restore's typed back. */
async function shownPassphrase(heading: string, typedBack: boolean, warning = "Write it down now; it is shown once."): Promise<string> {
  const made = script.generated ?? "amber basin cedar delta ember fable grove harbor"
  writeFields([["Words", 8], ["Entropy", "103 bits"]], heading)
  if (typedBack) notice("warning", warning)
  process.stdout.write(`    ${made}\n\n`)
  if (script.crash === "after-words") process.kill(process.pid, "SIGKILL")
  if (!typedBack) {
    notice("warning", "Save it now, in your password manager or on paper. This CLI keeps no copy and cannot recover it. If you lose it, your 24-word recovery phrase is the way back in.")
    await ask("Press Enter when you have saved it: ", false)
  } else if ((await ask("Type it back in full to confirm (input hidden): ", true)).trim() !== made) fail("That did not match the passphrase shown above. Nothing was written.", 1)
  return made
}
/** A passphrase the person chooses: typed twice, hidden, 16 characters or more. */
async function ownPassphrase(first: string): Promise<string> {
  const a = await ask(first, true)
  if (a.length < 16) fail(`A passphrase you choose must be at least 16 characters; that one is ${a.length}. Nothing was written. Run without --own-passphrase to have one generated instead.`, 1)
  if ((await ask("Type it again to confirm: ", true)) !== a) fail("The passphrases did not match. Nothing was written.", 1)
  return a
}
/**
 * The 24 words as commands/vault-phrase.ts shows them: a warning, `understood`, six rows of four, Enter, a clear, three
 * typed back (always words 3, 11 and 20 here; the CLI draws them), a clear, then the record. A wrong word fails after all three.
 */
async function phraseCeremony(): Promise<never> {
  notice("warning", "The 24 words below re-derive every key this vault derives, on any BIP-39 wallet, with no passphrase and no server.\n    They do NOT restore any key you imported from an older wallet store; the vault file plus a factor does that.\n    Anyone who reads them can move every derived key's funds.")
  if ((await ask("Type understood to continue, or anything else to stop: ", false)).trim().toLowerCase() !== "understood") {
    notice("note", "Stopped. Nothing was displayed and nothing was written.")
    process.exit(1)
  }
  const words = (script.phrase ?? "").split(" ")
  process.stdout.write("\n")
  for (let i = 0; i < words.length; i += 4) process.stdout.write(`    ${words.slice(i, i + 4).map((w, n) => `${String(i + n + 1).padStart(2)}. ${w.padEnd(9)}`).join("  ").trimEnd()}\n`)
  process.stdout.write("\n")
  if (script.crash === "after-words") process.kill(process.pid, "SIGKILL")
  await ask("Press Enter when you have saved the 24 words offline; the screen will clear for the check: ", false)
  process.stdout.write("\x1b[2J\x1b[H")
  notice("warning", "The phrase is no longer on screen. Clear your terminal's scrollback: the words were rendered there and this CLI cannot remove them.")
  let confirmed = true
  for (const n of [3, 11, 20]) if ((await ask(`Type word ${n}: `, false)).trim().toLowerCase() !== words[n - 1]) confirmed = false
  process.stdout.write("\x1b[2J\x1b[H")
  notice("warning", "This vault now records that the recovery phrase was exported; that record never resets.")
  if (!confirmed) fail("One of the words you typed back did not match, so the copy you wrote down may be wrong. The export is already recorded, because the words were on the screen. Run `candle vault phrase show` again and check your copy.", 1)
  notice("note", "Read-back matched.")
  process.exit(0)
}
// `vault init` (commands/vault-init.ts at 0.13.75): a passphrase it makes or one chosen, the vault, then the offer of the
// 24 words. It's kept in fake-cli.json, so `vault status` and every unlock find it. One already there is refused.
if (argv[0] === "vault" && argv[1] === "init" && script.vault) {
  if (!script.vault.missing) answer({ ok: false, code: "VAULT_EXISTS", message: "A vault already exists on this machine." }, 1)
  notice("note", "Your vault passphrase is about to be generated and shown once. This CLI keeps no copy and cannot recover it. To choose your own instead, type own at the prompt below.")
  const own = (await ask("Passphrase for this vault. Press Enter to have one generated (8 words, shown once), or type own to choose your own (16+ characters, typed twice, never shown): ", false)).trim() === "own"
  const pass = own ? await ownPassphrase("Choose a vault passphrase, 16 characters or more (input hidden): ") : await shownPassphrase("Your vault passphrase", false)
  if (own) notice("note", "Recorded as chosen by you: this CLI cannot know its entropy and `vault status` says so.")
  process.stderr.write(`${DERIVING}Verifying the vault key (Argon2id, 64 MiB)\n`)
  saveScript({ ...script, vault: { passphrase: pass } })
  writeFields([["Path", join(dir ?? "~/.config/candle", "vault.enc")], ["Vault id", "FakeVau1tId0000000000A"], ["Factors", "1 (passphrase, human-memory)"], ["Keys", 0]], "Vault created")
  process.stdout.write("\n")
  writeFields([["Verified", "file re-read, opened with your passphrase, root blob decrypted"], ["Create a key", "candle vault new-key --chain solana"]])
  if (process.platform === "darwin") notice("note", "Keep this passphrase and your recovery phrase outside the Apple account that holds a synced passkey: an Apple-generated password saved to iCloud Keychain lands in that account.")
  notice("warning", "This vault has exactly one recoverable factor: the passphrase. Lose it and no copy of this file can be opened, and the recovery phrase becomes the only route back. To add a security key later, run this separate optional command: candle vault enroll security-key")
  notice("note", "This vault has a 24-word recovery phrase. It re-derives every key this vault derives, on any BIP-39 wallet, and it is the only way back if you lose both the file and your backups.")
  if ((await ask("Show the recovery phrase now? Type yes to see it, anything else to skip: ", false)).trim().toLowerCase() !== "yes") {
    notice("note", "Skipped. You can run the ceremony later with: candle vault phrase show")
    process.exit(0)
  }
  if ((await ask("Vault passphrase, again, to show the recovery phrase (input hidden): ", true)) !== pass) answer(UNLOCK_FAILED, 1)
  process.stderr.write(DERIVING)
  await phraseCeremony()
}
/** Changes the fake Candle's own state, as the real CLI's call to Candle would. */
const editMcp = (edit: (s: Record<string, unknown>) => void) => {
  for (const path of script.mcpScripts ?? []) {
    const body = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : {}
    edit(body)
    writeFileSync(path, JSON.stringify(body))
  }
}
if (argv[0] === "tee" && argv[1] === "rename" && script.mcpScripts && argv[2] && argv[3]) {
  let found = false
  editMcp((s) => {
    for (const w of (s.teeWallets as { address: string; label?: string }[] | undefined) ?? []) if (w.address === argv[2]) ((w.label = argv[3]), (found = true))
  })
  if (!found) answer({ ok: false, code: "WALLET_NOT_FOUND", message: `No linked wallet ${argv[2]}.` }, 1)
  process.stdout.write(`Renamed ${argv[2]} to ${argv[3]}.\n`)
  process.exit(0)
}
if (argv[0] === "keys" && argv[1] === "update" && script.mcpScripts && argv.includes("--embedded-wallet")) {
  const to = argv[argv.indexOf("--embedded-wallet") + 1]
  // Allowing widens the key: the real CLI asks for its prefix back at a terminal, unless --yes.
  if (to === "allow" && !argv.includes("--yes") && (await hiddenPrompt(`Type ${argv[2]} to allow it the embedded wallet: `)) !== argv[2]) answer({ ok: false, code: "CONFIRMATION_FAILED", message: "Nothing changed." }, 1)
  editMcp((s) => (s.embeddedWalletPermission = to === "allow" ? "allowed" : "denied"))
  answer({ success: true, keyPrefix: argv[2], embeddedWallet: to === "allow" ? "allowed" : "denied" }, 0)
}
if (argv[0] === "keys" && argv[1] === "create" && script.keysCreate) {
  // A `#` in the prefix is the key's number on the account, so a run in tmux can make several.
  const listed = (script.keysList as { keys?: Record<string, unknown>[] } | undefined)?.keys
  const prefix = script.keysCreate.prefix.replace("#", String((listed?.length ?? 0) + 1))
  const key = `${["cndl", "live", ""].join("_")}${prefix}${"k".repeat(43 - prefix.length)}`
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
  const scopes = flag("--scopes")?.split(",") ?? (flag("--access") === "read" ? ["account:read"] : ["launch:write", "launch:read", "activity:write", "swap:write", "account:read"])
  const body = { key, keyPrefix: prefix, scopes, environment: "live", embeddedWallet: "denied" }
  if (script.keysCreate.ownerConfirm) await ownerConfirm(script.keysCreate.ownerConfirm, `Create an API key labelled ${flag("--label") ?? "(none)"}`)
  // Candle refusing the key, in the CLI's --json error envelope (render.ts errorEnvelope), as a new account's is.
  if (script.keysCreate.refuse) answer({ ok: false, ...script.keysCreate.refuse }, 1)
  if (script.keysCreate.storeError) answer({ ...body, stored: false, storeError: script.keysCreate.storeError }, 1)
  // With a key list, the new key joins it, so the owner's `keys list` finds it as Candle would.
  if (listed && scriptFile) {
    const row = { keyPrefix: prefix, label: flag("--label") ?? null, environment: "production", embeddedWallet: "denied", walletScope: "selected", scopes, createdAt: new Date().toISOString(), revokedAt: null }
    writeFileSync(scriptFile, JSON.stringify({ ...script, keysList: { ...(script.keysList as object), keys: [...listed, row] } }))
  }
  answer({ ...body, stored: false }, 0)
}
if (script.vault && argv[0] === "tee" && (argv[1] === "disable" || argv[1] === "fund")) {
  if (!(await unlock())) process.exit(1)
  const outcome = script.paneOutcome ?? 0
  if (outcome === "sleep") await Bun.sleep(600_000)
  if (outcome === "canary") {
    process.stdout.write(`Your recovery words: ${script.canary?.phrase}\nNew key: ${script.canary?.key}\n`)
    process.exit(0)
  }
  process.stdout.write(argv[1] === "disable" ? `Stop requested for ${argv[2]}.\n` : `Send SOL to ${argv[2]} from your vault wallet.\n`)
  process.exit(outcome)
}
// Funds out (commands/vault-transfer.ts, vault-fund.ts, tee.ts, external.ts): the unlock, then where it goes on its own
// line in groups of four, and a typed confirm naming the send (vault-support.ts typedConfirm). Anything but the word is
// DESTINATION_NOT_CONFIRMED, exit 5; a sweep's unconfirmed vault is VAULT_NOT_CONFIRMED, exit 1.
const FUNDS_OUT = ["vault transfer", "vault fund", "vault demote", "tee sweep", "external sweep"]
if (script.vault && FUNDS_OUT.includes(`${argv[0]} ${argv[1]}`)) {
  if (!(await unlock())) process.exit(1)
  // The first positional wherever the flags sit, as the CLI's parseArgs reads it (`--from cold <to>` too).
  const positional = argv.slice(2).find((a, i, rest) => !a.startsWith("-") && !(i > 0 && ["--amount", "--asset", "--from", "--to"].includes(rest[i - 1]!)))
  const sweep = argv[1] === "sweep" || argv[1] === "demote"
  const to = sweep ? (flagOf("--to") ?? `PinnedVau1t${"v".repeat(33)}`) : positional!
  process.stdout.write(`${(sweep ? "vault" : "to").padEnd(4)} ${(to.match(/.{1,4}/g) ?? [to]).join(" ")}\n`)
  const action = sweep ? `sweep everything to ${to}` : `send ${flagOf("--amount")}${flagOf("--asset") ? ` ${flagOf("--asset")}` : ""} to ${to}`
  if ((await ask(`Type confirm to ${action}: `, false)).trim().toLowerCase() !== "confirm") {
    if (argv[0] === "tee") fail("The vault was not confirmed. Nothing was signed.", 1)
    fail("The send was not confirmed; nothing was done. Nothing was signed. Run it again and type confirm at the prompt.", 5)
  }
  const outcome = script.paneOutcome ?? 0
  if (outcome === "sleep") await Bun.sleep(600_000)
  process.stdout.write(outcome === 0 ? "Sent: FakeSig1111\n" : outcome === 3 ? "Broadcast FakeSig1111, not finalized yet.\n" : "Refused.\n")
  process.exit(outcome === "canary" ? 0 : outcome)
}
// `transfer` from the embedded wallet as CLI 0.13.78 runs it, Candle signing (candle-monorepo 51db76b38:
// commands/transfer.ts payerOrOwner and embeddedTransfer, owner-confirm.ts cliOwnerConfirmHooks, client.ts apiRequest).
// With no Withdraw key on the profile, the owner's sign-in moves it when `--wallet` is absent or `embedded`: what moves
// and its client id, Candle's browser confirm for that exact transfer, then how the confirm ended. Any other `--wallet`
// keeps the key's own refusal. A profile holding a Withdraw key moves it after `Proceed? [y/N]`, and to that key
// `embedded` names no wallet.
if (argv[0] === "transfer" && argv[1] !== "status" && process.env.CANDLE_API_KEY === undefined) {
  const to = flagOf("--to")!
  const asset = flagOf("--asset")!
  const amount = flagOf("--amount")!
  const named = flagOf("--wallet")
  const chain = asset === "ETH" || asset === "USDG" ? "hood" : "solana"
  const chainName = chain === "hood" ? "Robinhood Chain" : "Solana"
  const id = flagOf("--client-id") ?? `transfer-${crypto.randomUUID()}`
  const mode = script.transfer ?? "browser"
  const refuse = (code: string, message: string): never => (json ? answer({ ok: false, code, message, details: { clientTransferId: id } }, 1) : fail(message, 1))
  const lines = (...said: string[]) => {
    for (const line of said) (json ? process.stderr : process.stdout).write(`${line}\n`)
  }
  const decimals: Record<string, number> = { SOL: 9, USDC: 6, CNDL: 6, ETH: 18, USDG: 6 }
  const [whole, part = ""] = amount.split(".")
  const amountRaw = (BigInt(whole!) * 10n ** BigInt(decimals[asset] ?? 9) + BigInt(part.padEnd(decimals[asset] ?? 9, "0") || "0")).toString()
  const receipt = (body: Record<string, unknown>, exitCode: number): never => {
    process.stdout.write(json ? `${JSON.stringify(body)}\n` : `${JSON.stringify(body, null, 2)}\n`)
    process.exit(exitCode)
  }
  if (mode === "sent") {
    if (named?.toLowerCase() === "embedded") {
      refuse("TEE_WALLET_REQUIRED", `"${named}" is not a wallet this account can pay from. On ${chainName} it can pay from: embedded (${script.embeddedWallet ?? "EmbeddedWa11et1111111111111111111111111111"}).`)
    }
    lines(`Transfer ${amount} ${asset} from the embedded wallet (${chain}) to ${to}`, `Client id: ${id} (if the answer is lost, read it with candle transfer status ${id}; do not send again under a new id)`)
    if ((await linePrompt("Proceed? [y/N] ")).trim().toLowerCase() !== "y") receipt({ success: true, status: "cancelled", wallet: "embedded", to }, 5)
    receipt({ success: true, chain, signature: "FakeKeySig1111", asset, amountRaw, to, clientTransferId: id }, 0)
  }
  if (named !== undefined && named.toLowerCase() !== "embedded") {
    if (script.authKeyPrefix === null) refuse("API_KEY_REQUIRED", "Select the profile holding this TEE wallet's bound API key. A device/session cannot pay.")
    refuse("SCOPE_MISSING", "The bound key needs transfer:write.")
  }
  lines(
    `Transfer ${amount} ${asset} from your embedded wallet (${chain}) to ${to}`,
    `Client id: ${id} (if the answer is lost, run this command again with --client-id ${id}: Candle answers with that transfer and never sends it twice)`,
    "This profile has no Withdraw key, so Candle asks you to approve this exact transfer in the browser. Nothing moves until you do.",
  )
  if (mode === "owner-not-yet") {
    refuse("OWNER_TRANSFER_UNAVAILABLE", "This Candle API does not take the owner's transfer from the embedded wallet yet. Nothing was sent. Move it with a Withdraw key (candle keys create --access withdraw --embedded-wallet allow), or from candle.tv.")
  }
  const account = { wallet: "AcctFake1111111111111111111111111111111111", displayName: "Economic-Brown-Mollusk" }
  const as = `${account.displayName} (${account.wallet.slice(0, 4)}…${account.wallet.slice(-4)})`
  const summary = `Send ${amount} ${asset} on ${chainName} from your embedded wallet to one of your own wallets\nTo: ${to}`
  const challenge = { userCode: "KQ7M-3XPD", verificationUriComplete: "https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD", expiresIn: 300, step: "embedded_wallet.transfer", summary, account }
  if (json) process.stderr.write(`${JSON.stringify({ ok: false, pending: true, code: "OWNER_CONFIRM_REQUIRED", ownerConfirm: challenge })}\n`)
  else {
    process.stderr.write(
      `This needs your approval in the browser as ${as}: ${summary}\nOpen ${challenge.verificationUriComplete}\nCode: ${challenge.userCode}\nThe browser must be signed in as ${as}.\nOnly approve if you just ran this command.\nWaiting for approval (expires in 5 minutes)...\n`,
    )
  }
  await Bun.sleep(50)
  if (script.transferConfirm === "denied") refuse("OWNER_CONFIRM_DENIED", "Denied in the browser; nothing changed.")
  if (script.transferConfirm === "expired") refuse("OWNER_CONFIRM_EXPIRED", "The confirmation expired; nothing changed. Run the command again.")
  if (!json) process.stderr.write("Approved. Sending the request again.\n")
  receipt({ success: true, chain, destinationClass: "own", signature: "FakeOwnerSig1111", asset, amountRaw, to, clientTransferId: id }, 0)
}
// `vault list --json` with stdout piped: the prompt on the terminal, the JSON on stdout.
if (script.vault && argv[0] === "vault" && argv[1] === "list") {
  if (!(await unlock())) process.exit(1)
  answer(script.vaultList ?? { ok: true, entries: [] }, 0)
}
if (argv[0] === "wallets" && argv.length <= 2 && script.ownerWallets !== undefined && process.env.CANDLE_API_KEY === undefined) answer(script.ownerWallets, 0)
// `vault phrase show` (commands/vault-phrase.ts): a fresh unlock, then the words' ceremony. Exit 1 before the words or
// after them: the read-back failed.
if (script.vault && argv[0] === "vault" && argv[1] === "phrase" && argv[2] === "show") {
  if (!(await unlock())) process.exit(1)
  await phraseCeremony()
}
const ways = () => ((script.vault?.status as { envelopes?: { id: string; factor: string }[] } | undefined)?.envelopes ?? [{ id: "fake-envelopeId-1", factor: "passphrase" }]).map((e) => ({ ...e }))
const withWays = (envelopes: { id: string; factor: string }[]) => saveScript({ ...script, vault: { ...script.vault, status: { ...((script.vault?.status as object) ?? { ok: true, version: 2, generation: 7 }), envelopes, updatedAt: new Date().toISOString() } } })
// `vault factor add <kind>` (commands/vault-factor.ts): the unlock, then the new way in: a passphrase made and typed back,
// or a security key's PIN and touch. Touch ID and a passkey are a Mac's.
if (script.vault && argv[0] === "vault" && argv[1] === "factor" && argv[2] === "add") {
  if (!(await unlock("Current vault passphrase, to unlock (input hidden): "))) process.exit(1)
  const kind = argv[3]
  if (kind === "passphrase") await shownPassphrase("The new passphrase", true, "Written down now; it is shown once.")
  else if (kind === "security-key") {
    await ask("PIN for YubiKey 5 (input hidden): ", true)
    process.stderr.write("Touch YubiKey 5 to register the vault's credential on it.\n")
    if (channel) await channel.factor("security-key", script.securityKeyMs ?? 30)
  } else answer({ ok: false, code: "FACTOR_UNSUPPORTED", message: `${kind} is on macOS only.` }, 1)
  const id = `fake-envelopeId-${ways().length + 1}`
  withWays([...ways(), { id, factor: kind === "passphrase" ? "passphrase" : "passkey-prf" }])
  if (kind === "passphrase") process.stderr.write(DERIVING)
  process.stdout.write(`ok Added ${kind} factor ${id}.\n`)
  if (kind === "passphrase") writeFields([["Strength", "generated, 8 words (about 103 bits)"], ["Verified", "vault re-read and opened with the new passphrase"]])
  process.exit(0)
}
// `vault factor remove <id>` (commands/vault-factor.ts): the unlock, then the envelope gone, and that it isn't revocation.
if (script.vault && argv[0] === "vault" && argv[1] === "factor" && argv[2] === "remove") {
  if (!(await unlock())) process.exit(1)
  const all = ways()
  if (!all.some((e) => e.id === argv[3])) fail(`This vault has no envelope with id ${argv[3]}. Run: candle vault factor list (which prints every envelope id this vault has)`, 1)
  if (all.filter((e) => e.factor === "passphrase" && e.id !== argv[3]).length === 0) fail("That is this vault's only passphrase factor, and every vault keeps one as its recovery floor. Add another passphrase factor first: candle vault factor add passphrase", 1)
  withWays(all.filter((e) => e.id !== argv[3]))
  process.stdout.write(`ok Removed envelope ${argv[3]}.\n`)
  notice("warning", "Removing a factor is not revocation.")
  notice("warning", `Envelope ${argv[3]} is gone from this file, and nothing else changed.`)
  process.exit(0)
}
// `vault backup --to <path|icloud>`: the unlock, the encrypted copy, then its own 8-step check.
if (script.vault && argv[0] === "vault" && argv[1] === "backup") {
  if (!(await unlock())) process.exit(1)
  const to = flagOf("--to") === "icloud" ? "iCloud Drive/Candle/vault.candlevault" : flagOf("--to")!
  process.stderr.write(`${DERIVING.trimEnd()} -- opening the vault\n${DERIVING.trimEnd()} -- re-opening the copy to verify it\n`)
  writeFields([["Path", to], ["Size", "3 KB (2567 bytes)"], ["Mode", "0600"]], "Backup written")
  writeFields([["Copy", to], ["Steps", "all 8 passed, in order"]], "Backup verified")
  process.exit(0)
}
// `vault verify-backup <file>` (commands/vault-backup.ts): the live vault's unlock, then the copy opened and checked.
if (script.vault && argv[0] === "vault" && argv[1] === "verify-backup") {
  if (!(await unlock())) process.exit(1)
  if (argv[2]?.includes("broken")) fail("Step 3 of 8 failed: the backup doesn't open.", 1)
  process.stderr.write(`${DERIVING.trimEnd()} -- opening the live vault\n${DERIVING.trimEnd()} -- opening the copy\n`)
  writeFields([["Copy", argv[2]!], ["Steps", "all 8 passed, in order"]], "Backup verified")
  process.exit(0)
}
// `vault restore --phrase` (commands/vault-restore.ts): the 24 words hidden, then a new passphrase made or chosen, the new
// vault checked in full, and its keys. With no API key stored no exposure is read, so it ends at exit 3, as a person's
// first restore on a new machine does. It refuses a vault already here.
if (script.vault && argv[0] === "vault" && argv[1] === "restore") {
  if (!script.vault.missing) answer({ ok: false, code: "VAULT_EXISTS", message: "A vault already exists on this machine." }, 1)
  notice("note", "This builds a NEW vault from your 24 words, and it gets a NEW passphrase: the one that opened the vault the words came from does not carry over. The words carry the keys; a passphrase belongs to one file.")
  notice("note", "Type your 24-word recovery phrase. It is not echoed, and nothing is written until its checksum checks out.")
  const typed = (await ask("Recovery phrase (24 words, input hidden): ", true)).trim().split(/\s+/)
  if (typed.length !== 24) fail("A recovery phrase is 24 words. Nothing was written.", 1)
  const own = (await ask("Passphrase for the new vault. Press Enter to have one generated (8 words, shown once, typed back), or type own to choose your own (16+ characters, typed twice, never shown): ", false)).trim() === "own"
  const pass = own ? await ownPassphrase("Choose a passphrase for the new vault, 16 characters or more (input hidden): ") : await shownPassphrase("The new vault's passphrase", true)
  process.stderr.write(`${DERIVING}${DERIVING}`)
  saveScript({ ...script, vault: { passphrase: pass } })
  writeFields([["Path", join(dir ?? "~/.config/candle", "vault.enc")], ["Verified", "in full (all eight steps)"]], "New vault")
  if (process.platform === "darwin") notice("note", "Keep this passphrase and your recovery phrase outside the Apple account that holds a synced passkey: an Apple-generated password saved to iCloud Keychain lands in that account.")
  process.stderr.write("\n  ! No API key is stored for this profile, so this restore read no exposure at all.\n\n")
  // Each branch from index 0 up to its count, 1 when left out (parseCounts); the branch is the path's last step.
  const branches = [["solanaVault", "--count", "vault"], ["solanaTee", "--tee-count", "vault"], ["solanaExternal", "--external-count", "external"]] as const
  const counts = branches.map(([, flag]) => Number(flagOf(flag) ?? 1))
  const keys = branches.flatMap(([, , role], b) => Array.from({ length: counts[b]! }, (_, n) => ({ address: `Rest${"VTE"[b]}${INDEX_LETTERS[n]}${"r".repeat(37)}`, path: `m/44'/501'/${n}'/${b}'`, role })))
  // Robinhood Chain's vault keys after them, from 0 up to --evm-count, none when it is left out.
  const evm = Number(flagOf("--evm-count") ?? 0)
  for (let n = 0; n < evm; n++) keys.push({ address: `0x${"cd".repeat(19)}${n.toString(16).padStart(2, "0")}`, path: `m/44'/60'/${n}'/0/0`, role: "vault" })
  process.stdout.write(`ok Recovered ${keys.length} address(es) from the phrase.\n`)
  writeFields(keys.flatMap((k): [string, string][] => [["Address", k.address], ["Derivation", k.path], ["Role", k.role], ["This account imported it", "not observed"]]))
  notice("warning", "Every one of them is recorded with an unknown history and stays that way: this phrase may have been restored under another account, under another deployment, or outside Candle entirely, and no read can rule that out.")
  notice("note", "This vault does not allocate. `vault new-key`, `vault promote --from` and `candle external new` refuse here; the exit is `candle vault init` for a fresh root and `candle vault transfer` to move funds across.")
  notice("note", "The Phase 1 TEE wallet store was not read, and no migrated-tee entry was restored: the phrase does not restore those keys, and the vault file plus a factor does.")
  for (const [b, [branch]] of branches.entries()) if (counts[b]! <= 1) notice("note", `  ${branch}: index 0 only. If you derived more, re-run with --count/--tee-count/--external-count, or with --rpc-url to gap-scan.`.trim())
  if (counts.some((n) => n <= 1) && process.env.CANDLE_SOLANA_RPC_URL) notice("note", "A gap scan runs only with --rpc-url on this command; CANDLE_SOLANA_RPC_URL and profile settings are not used for it.")
  if (evm === 0) notice("warning", "evm: none. If this root has EVM keys, re-run with --evm-count <n>; the EVM branch is never gap-scanned.")
  else writeFields([["EVM", `indices 0 to ${evm - 1}, on m/44'/60'/n'/0/0`]])
  notice("warning", "No exposure was recorded: no API key is stored, so no exposure could be read.")
  notice("note", "A partial list that happened to be empty would read as good news, so nothing was flagged at all. Run `candle vault reconcile-exposure` once the read succeeds.")
  process.exit(3)
}
if (script.vault && argv[0] === "vault" && argv[1] === "new-key") {
  if (!(await unlock())) process.exit(1)
  const label = flagOf("--label") ?? "key"
  const chain = flagOf("--chain") ?? "solana"
  const entries = ((script.vaultList as { entries?: { chain?: string }[] } | undefined)?.entries ?? []) as { chain?: string }[]
  // The next index on its chain's branch.
  const n = entries.filter((e) => (e.chain ?? "solana") === chain).length
  const address = chain === "evm" ? `0x${"ab".repeat(19)}${n.toString(16).padStart(2, "0")}` : `NewVau1t${INDEX_LETTERS[n]}${"k".repeat(35)}`
  saveScript({ ...script, vaultList: { ...((script.vaultList as object) ?? { ok: true }), entries: [...entries, { label, address, chain }] } })
  process.stderr.write(DERIVING)
  writeFields([["Address", address], ["Label", label], ["Derivation", chain === "evm" ? `m/44'/60'/${n}'/0/0` : `m/44'/501'/${n}'/0'`], ["Verified", "re-read from the vault and re-derived from its root"]], "Key created")
  process.exit(0)
}
// `vault promote --from <label> --label <name> --to-key <prefix>`: the unlock, then a typed confirm naming the pinned vault key.
if (script.vault && argv[0] === "vault" && argv[1] === "promote") {
  if (!(await unlock())) process.exit(1)
  const from = ((script.vaultList as { entries?: { label?: string; address?: string }[] } | undefined)?.entries ?? []).find((e) => e.label === flagOf("--from"))
  if (!from?.address) answer({ ok: false, code: "VAULT_KEY_UNKNOWN", message: `No vault key labelled ${flagOf("--from")}.` }, 1)
  process.stderr.write(`A new TEE wallet ${flagOf("--label")} for key ${flagOf("--to-key")}, pinned to your vault key ${from!.label}.\n`)
  if ((await ask(`Type confirm to promote a new TEE wallet with pinned vault ${from!.address}: `, false)) !== "confirm") {
    process.stdout.write("Not confirmed. Nothing was made.\n")
    process.exit(5)
  }
  process.stdout.write(`Promoted: ${flagOf("--label")} PromotedTee${"w".repeat(33)}, bound to ${flagOf("--to-key")}.\n`)
  process.exit(0)
}
// Agent access (commands/keys.ts): what narrows asks nothing (or takes --yes); what widens asks for the key's prefix
// typed back, then Candle's browser confirm. A resume always needs the person's session on the web.
const keyRow = (prefix: string, edit: (row: Record<string, unknown>) => void) => {
  const listed = (script.keysList as { keys?: Record<string, unknown>[] } | undefined)?.keys
  if (!listed) return
  for (const row of listed) if (row.keyPrefix === prefix) edit(row)
  saveScript(script)
}
if (argv[0] === "keys" && (argv[1] === "stop" || argv[1] === "revoke")) {
  keyRow(argv[2]!, (row) => (row[argv[1] === "stop" ? "pausedAt" : "revokedAt"] = new Date().toISOString()))
  answer(argv[1] === "stop" ? { success: true, paused: true, changed: true } : { success: true, keyPrefix: argv[2], clearedLocal: false }, 0)
}
if (argv[0] === "keys" && argv[1] === "resume") {
  process.stderr.write(`Resuming ${argv[2]} widens it, which needs your signed-in session: resume it in Candle's web key manager.\n`)
  process.exit(1)
}
if (argv[0] === "keys" && argv[1] === "rotate") {
  const prefix = argv[2]!
  if ((await ask(`Rotate ${prefix}? The old secret stops working in 1h. Type the prefix to confirm: `, false)) !== prefix) {
    process.stderr.write("KEY_ROTATE_CANCELLED: nothing changed.\n")
    process.exit(1)
  }
  await ownerConfirm("approved", `Rotate key ${prefix}`)
  const next = script.rotate?.prefix ?? "Rotatedk"
  process.stderr.write(`New secret for ${prefix}. The old one works for 1 more hour.\n`)
  process.stdout.write(`${["cndl", "live", ""].join("_")}${next}${"r".repeat(43 - next.length)}\n`)
  process.exit(0)
}
if (argv[0] === "keys" && (argv[1] === "access" || argv[1] === "update") && !script.mcpScripts) {
  const prefix = argv[2]!
  const widens = flagOf("--access") === "write" || flagOf("--embedded-wallet") === "allow"
  if (widens) {
    if ((await ask(`Type the key prefix ${prefix} to ${argv[1] === "access" ? "widen" : "allow"} it: `, false)) !== prefix) answer({ ok: false, code: "CONFIRMATION_FAILED", message: "Nothing changed." }, 1)
    await ownerConfirm("approved", `${argv[1] === "access" ? "Widen" : "Allow the embedded wallet for"} key ${prefix}`)
  } else if (!argv.includes("--yes") && (await ask(`Narrow ${prefix}? [y/N] `, false)) !== "y") process.exit(5)
  keyRow(prefix, (row) => (argv[1] === "access" ? (row.scopes = flagOf("--access") === "read" ? ["account:read"] : ["launch:write", "launch:read", "activity:write", "swap:write", "account:read"]) : (row.embeddedWallet = widens ? "allowed" : "denied")))
  answer({ success: true, keyPrefix: prefix }, 0)
}
if (argv[0] === "keys" && argv[1] === "limit") {
  await ownerConfirm("approved", `Change key ${argv[2]}'s cap`)
  answer({ ok: true, keyPrefix: argv[2], ...(argv.includes("--clear") ? { clearTxLimit: true } : { txLimit: { usd: Number(flagOf("--tx-limit")), reset: flagOf("--reset") } }) }, 0)
}
if (argv[0] === "keys" && argv[1] === "wallets" && (argv[2] === "set" || argv[2] === "scope")) {
  keyRow(argv[3]!, (row) => (argv[2] === "scope" ? (row.walletScope = flagOf("--scope")) : undefined))
  answer({ ok: true, keyPrefix: argv[3], ...(argv[2] === "set" ? { wallets: flagOf("--wallets")?.split(",") ?? [] } : { walletScope: flagOf("--scope") }) }, 0)
}
if (argv[0] === "keys" && argv[1] === "signer" && argv[2] === "approve") {
  if ((await ask("Type the full fingerprint the trading machine printed, all three groups: ", false)).trim() !== (script.signerFingerprint ?? "AB12-CD34-EF56")) answer({ ok: false, code: "FINGERPRINT_MISMATCH", message: "That isn't the fingerprint. Nothing was approved." }, 1)
  await ownerConfirm("approved", `Approve a signer for key ${flagOf("--key")}`)
  process.stdout.write(`Approved the signer for ${flagOf("--key")}.\n`)
  process.exit(0)
}
// `secrets set <name>` (commands/secrets.ts): the value at a hidden prompt only, kept on this machine; empty is exit 2.
if (argv[0] === "secrets" && argv[1] === "set") {
  const value = await hiddenPrompt("Secret value (input hidden): ")
  if (value === "") process.exit(2)
  writeFileSync(join(dir!, "fake-cli-secrets.json"), JSON.stringify({ [argv[2]!]: value }))
  process.exit(0)
}
const tee = script.tee
const ownPrefix = (process.env.CANDLE_API_KEY ?? "").replace(/^cndl_(live|test)_/, "").slice(0, 8)
const positional = argv.filter((a, i) => !a.startsWith("--") && !argv[i - 1]?.startsWith("--kind"))
if (tee && argv[0] === "tee" && argv[1] === "status") {
  const address = positional[2]
  const w = tee.wallets.find((x) => x.address === address && x.boundKeyPrefix === ownPrefix)
  if (!w) {
    answer({ ok: false, code: "TEE_WALLET_NOT_ON_KEY", message: `${address} is not a TEE wallet bound to key ${ownPrefix}.`, suggestion: "Pass --verify to read it from this machine's vault, or select the profile holding its key." }, 1)
  }
  // `candle tee status <address> --json` under the bound key, as recorded (cli/src/commands/tee-status-wallet.ts).
  answer({
    address: w.address,
    label: w.label ?? null,
    source: "server",
    verified: false,
    linkedWalletId: w.id,
    vaultDestination: null,
    vaultLifecycle: null,
    localState: null,
    retainedSweepReceipts: null,
    pendingSweepTransactions: null,
    observedAt: "2026-09-01T00:00:00.000Z",
    server: { success: true, id: w.id, chain: "solana", address: w.address, state: "enabled", remoteAuthority: (w.active ?? true) ? "verified-active" : "unverified", evidenceObservedAt: 1_790_000_000_000, revokedAt: null, sweptAt: null, boundKeyPrefix: w.boundKeyPrefix, everRemoteExposed: true, lifecycleVersion: 1, bridges: [] },
    balances: { lamports: w.lamports ?? "0", tokens: [] },
  }, 0)
}
if (tee && argv[0] === "keys" && argv[1] === "wallets" && positional.length === 3) {
  const prefix = positional[2]!
  const bound = tee.wallets.filter((w) => w.boundKeyPrefix === prefix)
  answer({
    keyPrefix: prefix,
    profileId: "fake-profileId-1",
    walletScope: "selected",
    wallets: bound.map((w) => ({ address: w.address, assignedAt: 1_790_000_000_000, chain: w.chain === "hood" ? "evm" : "solana", ...(w.label ? { label: w.label } : {}), linkedWalletId: w.id, spendCapable: w.active ?? true })),
    scopeLimit: { max: 1000, rows: bound.length },
  }, 0)
}
type Job = { kind: "trade" | "swap"; job: Record<string, unknown> }
const jobsFile = dir ? join(dir, "fake-cli-jobs.json") : undefined
const madeJobs = (): Record<string, Job> => (jobsFile && existsSync(jobsFile) ? JSON.parse(readFileSync(jobsFile, "utf8")) : {})
const keepJob = (id: string, job: Job) => jobsFile && writeFileSync(jobsFile, JSON.stringify({ ...madeJobs(), [id]: job }))
if (tee && argv[0] === "swap" && argv[1] !== "status") {
  const flag = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
  const values = new Set(["--amount", "--percent", "--wallet", "--client-trade-id", "--slippage-bps", "--rpc-url"])
  const [from, to] = argv.slice(1).filter((a, i, rest) => !a.startsWith("--") && !values.has(rest[i - 1] ?? ""))
  const id = flag("--client-trade-id") ?? "swap-fake"
  const base = (a: string | undefined) => a !== undefined && ["SOL", "USDC", "CNDL", "ETH", "USDG"].includes(a.toUpperCase())
  const kind = base(from) && base(to) ? "swap" : "trade"
  const outcome = tee.swapOutcome ?? "filled"
  if (outcome === "usage") answer({ ok: false, code: "USAGE", message: "Usage: candle swap <from> <to> --amount <decimal> | --percent <n> …" }, 2)
  // The id is looked up on Candle first, and what's found is printed instead of trading (swap.ts:492-493).
  const prior = { ...tee.jobs, ...madeJobs() }[id]
  if (prior && prior.kind === kind) answer({ job: prior.job, kind, clientTradeId: id }, 0)
  const wallet = tee.wallets.find((w) => w.address === flag("--wallet") && w.boundKeyPrefix === ownPrefix)
  if (!wallet) answer({ ok: false, code: "TEE_WALLET_REQUIRED", message: `"${flag("--wallet")}" is not a wallet this account can pay from. Operation ${id}; use candle swap status ${id} before another attempt.` }, 1)
  const claim = join(dir!, "operations", id)
  if (existsSync(claim)) answer({ ok: false, code: "OPERATION_ALREADY_STARTED", message: "This machine already started this id; no write was resent." }, 1)
  mkdirSync(join(dir!, "operations"), { recursive: true })
  writeFileSync(claim, "{}")
  const signature = `FakeSig${id.replace(/-/g, "").slice(0, 20)}`
  const now = 1_790_000_000_000
  // A bridge (SOL or USDC to ETH or USDG, or back): the deposit sent, its receipt at exit 0, and Relay's fill followed by
  // `swap status`, which moves it on a phase per read (depositing, filling, filled). The receipt is the CLI's own
  // (swap.ts bridgeSwap at cli-v0.13.20): the submit's answer, then `bridge` (the two assets, where it lands, the
  // deposit's hash) and Relay's quote, with no `bridgeStatus`, which only `swap status` adds.
  const side = (a: string | undefined) => (["ETH", "USDG"].includes((a ?? "").toUpperCase()) ? "evm" : "solana")
  if (kind === "swap" && side(from) !== side(to)) {
    const blockingUntil = Date.now() + 2 * 3_600_000
    keepJob(id, { kind, job: { status: "submitted", clientTradeId: id, bridge: { state: "open", blockingUntil }, settlement: { state: "pending", legs: [{ status: "submitted" }] }, fakeReads: 0 } })
    const destination = flag("--to") ?? tee.wallets.find((w) => (w.chain === "hood" ? "evm" : "solana") === side(to))?.address
    answer(
      {
        success: true,
        payload: { hashes: [signature], expectedOutRaw: "71000000000000000", settlement: { state: "pending", legs: [{ chain: side(from) === "evm" ? "hood" : "solana", hash: signature, status: "pending" }] } },
        clientTradeId: id,
        kind,
        bridge: { from, to, ...(destination ? { destination } : {}), depositHash: signature },
        quote: { venue: "relay", candleFee: "none", relayFees: "about $0.05 as Relay reports it", estimatedTime: "about 2s as Relay reports it", minimumReceived: "0.0708 ETH" },
        wallet: wallet!.address,
      },
      0,
    )
  }
  const hood = wallet!.chain === "hood"
  const filledJob = hood && kind === "trade"
    ? { status: "confirmed", clientTradeId: id, chain: "hood", side: base(from) ? "buy" : "sell", mint: base(from) ? to : from, quoteAsset: "eth", amountRaw: "470000000000000", createdAt: now, updatedAt: now, operation: { operationId: `op-${id}`, kind: "trade", status: "completed", plannedLegCount: 2, currentLegIndex: 2, legs: [{ kind: "trade", status: "landed" }, { kind: "feeTransfer", status: "landed" }] } }
    : kind === "swap" ? { status: "confirmed", clientTradeId: id, kind, signature, settlement: { state: "settled", settledOutRaw: "1000000" } } : { status: "confirmed", clientTradeId: id, chain: "solana", side: base(from) ? "buy" : "sell", mint: base(from) ? to : from, amountRaw: "1", signature, createdAt: now, updatedAt: now }
  const quote = { intent: `Swap ${flag("--amount") ?? `${flag("--percent")}%`} ${from} to ${to}`, wallet: wallet!.address, venue: "jupiter", fee: { bps: 25, feeRaw: "0" } }
  switch (outcome) {
    case "sleep":
      await Bun.sleep(60_000)
      break
    case "pending":
      keepJob(id, { kind, job: { status: "submitted", clientTradeId: id, kind, hashes: [signature], settlement: { state: "pending" } } })
      answer({ success: true, payload: { hashes: [signature], settlement: { state: "pending" } }, clientTradeId: id, kind, quote, wallet: wallet!.address, settlement: { state: "pending" } }, 0)
    case "exit3":
      keepJob(id, { kind, job: kind === "swap" ? { status: "submitted", stage: "unconfirmed", hashes: [signature], signature: null } : { ...filledJob, status: "built" } })
      answer({ ok: false, code: "TRANSACTION_UNCONFIRMED", message: `Submitted; the outcome wasn't seen. Operation ${id}; use candle swap status ${id} before another attempt.`, details: { stage: "unconfirmed", signature } }, 3)
    case "requestFailed":
      keepJob(id, { kind, job: filledJob })
      answer({ ok: false, code: "REQUEST_FAILED", message: `Network request failed. Operation ${id}; use candle swap status ${id} before another attempt.` }, 1)
    case "refused":
      keepJob(id, { kind, job: kind === "swap" ? { status: "built", clientTradeId: id, kind, signature: null } : { ...filledJob, status: "built", signature: undefined } })
      answer({ ok: false, code: "SPEND_LIMIT_EXCEEDED", message: `Over this key's per-trade cap. Operation ${id}; use candle swap status ${id} before another attempt.` }, 1)
    case "approvalFailed":
      keepJob(id, { kind, job: { status: "failed", clientTradeId: id, chain: "hood", side: base(from) ? "buy" : "sell", errorCode: "SWAP_FAILED", operation: { operationId: `op-${id}`, kind: "trade", status: "failed", plannedLegCount: 4, currentLegIndex: 0, legs: [{ kind: "approval", status: "failed", nonce: 2 }, { kind: "permit2Approval", status: "planned" }, { kind: "trade", status: "planned" }, { kind: "feeTransfer", status: "planned" }] } } })
      answer({ ok: false, code: "SWAP_FAILED", message: `The approval leg failed: already known No leg landed. Operation op-${id}; use candle swap status op-${id} before another attempt.` }, 1)
    default:
      keepJob(id, { kind, job: filledJob })
      if (hood && kind === "trade") {
        const hash = (n: number) => `0x${n}${id.replace(/[^0-9a-f]/g, "").padEnd(63, "0").slice(0, 63)}`
        const buy = base(from)
        const amounts = buy
          ? { amountRaw: "470000000000000", expectedOutRaw: "22241349318215453756701", minOutRaw: "22130142571624376487917", quoteAsset: "eth", actualOutRaw: "22241349318215453756701", slippageBps: 0 }
          : { amountRaw: "22241349318215453756701", expectedOutRaw: "441626360486918", minOutRaw: "439418228684483", quoteAsset: "eth" }
        answer({ success: true, status: "executed", clientTradeId: id, chain: "hood", signature: hash(1), feeSignature: hash(2), fee: { bps: 25, feeRaw: buy ? "1175000000000" : "1105561218748" }, amounts, kind: "trade", quote: { ...quote, venue: "dex", legs: buy ? ["trade", "fee"] : ["Permit2 approve", "trade", "fee"] }, wallet: wallet!.address, operationId: `op-${id}`, landedLegs: [{ kind: "trade", hash: hash(1) }, { kind: "feeTransfer", hash: hash(2) }], signatures: [hash(1), hash(2)] }, 0)
      }
      if (kind === "swap") answer({ success: true, payload: { hashes: [signature], settlement: filledJob.settlement }, clientTradeId: id, kind, quote, wallet: wallet!.address, settlement: filledJob.settlement }, 0)
      answer({ success: true, status: "executed", signature, clientTradeId: id, kind, quote, wallet: wallet!.address }, 0)
  }
}
if (tee && argv[0] === "swap" && argv[1] === "status") {
  const id = positional[2]!
  const kind = argv[argv.indexOf("--kind") + 1]
  const found = { ...tee.jobs, ...madeJobs() }[id]
  // A bridge moves on a phase each read: filling (the deposit landed, Relay filling), then filled.
  if (found && found.kind === kind && found.job.bridge !== undefined && found.job.status !== "confirmed") {
    const reads = Number(found.job.fakeReads ?? 0) + 1
    const job = reads === 1
      ? { ...found.job, fakeReads: reads, settlement: { state: "pending", legs: [{ status: "confirmed" }] } }
      : { ...found.job, fakeReads: reads, status: "confirmed", bridge: undefined, settlement: { state: "settled", legs: [{ status: "confirmed" }], settledOutRaw: "70800000000000000" } }
    keepJob(id, { kind, job })
    answer({ job, success: true, kind, clientTradeId: id, bridgeStatus: reads === 1 ? { phase: "filling", open: "open", blockingUntil: (found.job.bridge as { blockingUntil?: number }).blockingUntil } : { phase: "filled", settledOutRaw: "70800000000000000" } }, 0)
  }
  if (found && found.kind === kind) answer({ job: found.job, success: true, kind, clientTradeId: id }, 0)
  answer({
    ok: false,
    code: "JOB_NOT_FOUND",
    message: `No operation ${id} is visible to key ${ownPrefix} on the ${kind} rail(s). Nothing was resent.`,
    suggestion: `Trade and launch jobs are readable by any key on this account; swap jobs only by the key that placed them. If another key or profile placed it, run: candle swap status ${id} --profile <that profile>`,
  }, 1)
}
if (tee && argv[0] === "wallets" && positional.length === 1) {
  // `candle wallets --json` under the agent's key, cut to the recorded fields the doctor reads.
  const mine = tee.wallets.filter((w) => w.boundKeyPrefix === ownPrefix)
  answer({
    embedded: { success: true, wallets: {}, embeddedWalletPermission: "allowed" },
    linked: { success: true, isDone: true, page: mine.map((w) => ({ _id: w.id, address: w.address, label: w.label ?? null, boundKeyPrefix: w.boundKeyPrefix, chain: "solana", walletKind: "tee", remoteAuthority: "verified-active" })) },
    signers: tee.signers ?? Object.fromEntries(mine.map((w) => [w.id, "stored"])),
    walletCount: mine.length,
    truncated: false,
  }, 0)
}
if (tee && argv[0] === "stake" && ["add", "remove", "finish"].includes(argv[1] ?? "")) {
  const id = flagOf("--client-stake-id") ?? "stake-fake"
  const action = argv[1] === "add" ? "stake" : argv[1] === "remove" ? "unstake" : "finish"
  const claim = join(dir!, "operations", id)
  const signature = `FakeStakeSig${id.replace(/-/g, "").slice(0, 16)}`
  const confirmed = { success: true, dryRun: false, replay: false, status: "confirmed", signature, clientStakeId: id, action, wallet: flagOf("--wallet") }
  // A saved signed transaction resumes by posting those bytes to /submit again (stake.ts).
  if (existsSync(claim) && JSON.parse(readFileSync(claim, "utf8")).signature) answer({ ...confirmed, resumed: true }, 0)
  const wallet = tee.wallets.find((w) => w.address === flagOf("--wallet") && w.boundKeyPrefix === ownPrefix)
  if (!wallet) answer({ ok: false, code: "STAKING_WALLET_REQUIRED", message: "--wallet must name one eligible Solana wallet by main, id, address or label. See candle stake." }, 1)
  const outcome = tee.stakeOutcome ?? "confirmed"
  if (outcome === "signerUnavailable") answer({ ok: false, code: "SIGNER_UNAVAILABLE", message: "No key signer for this TEE wallet on this machine." }, 1)
  if (outcome === "sleep") await Bun.sleep(60_000)
  mkdirSync(join(dir!, "operations"), { recursive: true })
  writeFileSync(claim, JSON.stringify({ kind: "stake", signature }))
  if (outcome === "requestFailed") answer({ ok: false, code: "REQUEST_FAILED", message: "Network request failed." }, 1)
  answer(confirmed, 0)
}
if (argv[0] === "image" && argv[1] === "upload") {
  const path = argv[2]!
  if (!existsSync(path)) answer({ ok: false, code: "IMAGE_UNREADABLE", message: `Could not read ${path}: there is no file at that path. Nothing was uploaded.` }, 1)
  const bytes = readFileSync(path)
  const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex")
  if (script.uploadOutcome === "requestFailed") answer({ ok: false, code: "REQUEST_FAILED", message: "Network request failed." }, 1)
  answer({ success: true, imageUrl: `https://fake-images.example/${hash.slice(0, 16)}.png`, contentType: "image/png", bytes: bytes.length }, 0)
}
if (argv[0] === "launch") {
  const id = flagOf("--client-trade-id") ?? "launch-fake"
  if (argv.includes("--dry-run")) answer({ success: true, dryRun: true, clientTradeId: id, kind: "launch" }, 0)
  answer({ success: true, status: "confirmed", mint: `FakeMint${id.replace(/-/g, "").slice(0, 20)}`, clientTradeId: id, kind: "launch" }, 0)
}
if (argv[0] === "lp" && script.lpEnabled && ["add", "remove", "claim"].includes(argv[1] ?? "")) {
  const id = flagOf("--client-trade-id") ?? "lp-fake"
  answer({ success: true, clientTradeId: id, kind: "lp", action: argv[1], signature: `FakeLpSig${id.replace(/-/g, "").slice(0, 16)}`, wallet: flagOf("--wallet") }, 0)
}
if ((argv[0] === "wallets" || argv[0] === "wallet") && argv[1] === "close-empty") {
  // As cli/src/commands/wallets-close-empty.ts runs it at 0.13.5, in the shapes production
  // answered (fixtures/candle-recorded/cli-0.13.5/clicmd-close-empty-*): a named id that ran prints its
  // stored job; then Candle's preview; with nothing, `nothing_to_close`; without --yes and no terminal, the
  // preview on stderr and CONFIRMATION_REQUIRED; with --yes, the close, kept under its id, and the wallet's
  // count goes to 0.
  const wallet = flagOf("--wallet") ?? "embedded"
  const id = flagOf("--client-trade-id")
  const closeFile = dir ? join(dir, "fake-cli-close.json") : undefined
  const kept: { jobs: Record<string, unknown>; closed: string[] } = closeFile && existsSync(closeFile) ? JSON.parse(readFileSync(closeFile, "utf8")) : { jobs: {}, closed: [] }
  const keep = () => closeFile && writeFileSync(closeFile, JSON.stringify(kept))
  const close = script.closeEmpty ?? {}
  if (id && kept.jobs[id]) answer({ success: true, job: kept.jobs[id], clientTradeId: id }, 0)
  // A stand-in for a deployment with it off: production serves it, so the real refusal is unrecorded.
  if (close.off) answer({ ok: false, code: "CLOSE_EMPTY_DISABLED", message: "Closing a TEE wallet's empty token accounts is not enabled on this deployment." }, 1)
  const n = kept.closed.includes(wallet) ? 0 : (close.accounts?.[wallet] ?? 0)
  const rent = 2039280
  const lamports = rent * n
  const sol = (l: number) => (l / 1e9).toFixed(9).replace(/\.?0+$/, "") || "0"
  const txs = Math.ceil(n / 20)
  const fee = 5000 * txs
  const linkedWalletId = `linked-${wallet.slice(0, 8)}`
  const accounts = Array.from({ length: n }, (_, i) => ({ mint: `Mint${i}`, account: `Acct${i}`, lamports: String(rent), tokenProgram: "spl-token" }))
  const name = `TEE wallet ${wallet}`
  if (n === 0) {
    process.stderr.write(`No empty token accounts to close on the ${name}.\n`)
    const preview = { success: true, wallet, linkedWalletId, keep: [], accounts: [], accountCount: 0, totalLamports: "0", totalSol: "0", transactions: 0, estimatedFeeLamports: "0", netLamports: "0", netSol: "0", skipped: [], undecodable: [], closesPerTransaction: 20, maxAccountsPerCall: 200 }
    answer({ success: true, status: "nothing_to_close", wallet, preview }, 0)
  }
  process.stderr.write(`Close ${n} empty token account${n === 1 ? "" : "s"} on the ${name}\n`)
  process.stderr.write(`Rent returned to that same wallet: ${sol(lamports)} SOL in ${txs} transaction${txs === 1 ? "" : "s"}, network fee about ${sol(fee)} SOL, net ${sol(lamports - fee)} SOL\n`)
  for (const a of accounts) process.stderr.write(`  ${a.mint}  ${a.tokenProgram}  ${sol(rent)} SOL\n`)
  if (!argv.includes("--yes")) answer({ ok: false, code: "CONFIRMATION_REQUIRED", message: "Run interactively to confirm, or use --yes to close without a prompt." }, 1)
  const runId = id ?? "close-fake"
  process.stderr.write(`Operation: ${runId}\n`)
  const signatures = Array.from({ length: txs }, (_, i) => `CloseSig${i}`)
  const result = {
    success: true,
    status: "completed",
    clientTradeId: runId,
    wallet,
    linkedWalletId,
    keep: [],
    closed: accounts,
    transactions: signatures.map((signature, index) => ({ index, signature, accounts: accounts.slice(index * 20, index * 20 + 20).map((a) => a.account), lamports: String(rent * accounts.slice(index * 20, index * 20 + 20).length) })),
    signatures,
    lamportsRecovered: String(lamports),
    solRecovered: sol(lamports),
    feeLamports: String(fee),
    netLamports: String(lamports - fee),
    netSol: sol(lamports - fee),
    failed: [],
    unattempted: [],
    notClosed: [],
    skipped: [],
    remaining: 0,
  }
  const at = Date.now()
  kept.jobs[runId] = { clientTradeId: runId, kind: "close-empty", walletKind: "tee", linkedWalletId, status: "completed", submitState: "done", createdAt: at, finishedAt: at, httpStatus: 200, reconciled: true, result }
  kept.closed.push(wallet)
  keep()
  if (close.outcome === "recovering") {
    process.stderr.write(`note: Not every close is settled on chain yet; nothing will be sent again. Read it again with: candle wallet close-empty --wallet ${wallet} --client-trade-id ${runId}\n`)
    answer({ success: true, status: "recovering", clientTradeId: runId, wallet, signatures, unresolved: [{ index: 0, accounts: ["Acct0"], signature: "CloseSig0", reason: "no confirmed outcome yet" }] }, 3)
  }
  answer(result, 0)
}
if (argv[0] === "lp") {
  if (script.lpEnabled) answer({ pools: [] }, 0)
  answer({ ok: false, code: "LP_NOT_ENABLED", message: "This Candle deployment does not serve LP routes (LP_ENABLED is off there, or the API predates them)." }, 1)
}
// `help` as 0.13.5 answers it: words, never JSON, even with --json, and exit 0. Its groups and
// rows come from the CLI's source read, so the words are the CLI's own.
if (argv[0] === "help") {
  const help = (CLI_SOURCE as { help: Record<string, { group: string; summary: string; rows: { invocation: string; description: string }[] }> }).help
  const topic = argv.slice(1).find((a) => !a.startsWith("-"))
  if (topic && help[topic]) {
    const t = help[topic]!
    process.stdout.write(`candle ${topic}: ${t.summary}.\n\nUsage: candle ${topic} <subcommand> [flags]\n\n${t.rows.map((r) => `  ${r.invocation}\n    ${r.description}`).join("\n")}\n`)
  } else {
    const groups = new Map<string, string[]>()
    for (const [name, t] of Object.entries(help)) groups.set(t.group, [...(groups.get(t.group) ?? []), `  ${name.padEnd(10)} ${t.summary}`])
    process.stdout.write(`Candle CLI: Your wallets and agent tools, one command away.\n\nUsage: candle <command> [<subcommand>] [flags]\n       candle help <command> [--more]\n\n${[...groups].map(([g, rows]) => `${g}\n${rows.join("\n")}`).join("\n\n")}\n`)
  }
  process.exit(0)
}
switch (argv[0]) {
  case "sleep":
    await Bun.sleep(60_000)
    break
  case "exit3":
    process.stdout.write(json ? `${JSON.stringify({ ok: false, code: "OUTCOME_UNKNOWN" })}\n` : "may have landed\n")
    process.exit(3)
  case "badjson":
    process.stdout.write("not json\n")
    break
  default:
    process.stdout.write(json ? `${JSON.stringify({ ok: true, argv, apiKey: process.env.CANDLE_API_KEY ?? null })}\n` : `ran ${argv.join(" ")}\n`)
}
