// The vault's guided steps: each one the candle CLI's own command, run by the core over the CLI's prompt channel and
// drawn step by step in the view that started it, exactly as the Move form's rails are (ceremony.ts). The table is
// closed: a view sends a flow and its fields, never a command line, and the core builds the words. The CLI asks every
// question itself; a view answers only what the person typed.
//
// A flow that may show a secret (a new passphrase, the recovery phrase) is `sensitive`: each of its steps comes on the
// `ceremony` topic marked so. A view drops that text at a `clear` and at the end. The one thing that may stay is what
// the CLI said after its last ask or `clear`, only when the flow ended `finished` or `pending` (`CeremonyEvent` in
// ceremony.ts has the whole rule).
//
// What the vault card says to do next comes from `candle vault status --json` alone (no unlock): no vault, one way in,
// no verified backup, a backup older than the vault's last change. What the spec leaves to the terminal stays there,
// and the card says so with the command. View only, as every wallet method is.
import { NO_VAULT_ON_WINDOWS, type VaultState } from "./wallet-home"

/** Starts one vault flow for this view: a `VaultFlowRequest` in, a `VaultFlowStart` back. Its steps come on the `ceremony` topic. */
export const VAULT_FLOW_METHOD = "vault.flow"

export type VaultFlowId = "setup" | "factor-add" | "factor-remove" | "backup" | "verify-backup" | "phrase-show" | "restore" | "new-key" | "promote"

export interface VaultFlow {
  id: VaultFlowId
  /** The CLI command it runs. */
  runs: string
  label: string
  /** What it is, said before it starts. */
  does: string
  /** It may show a secret on screen: its steps are marked sensitive. */
  sensitive: boolean
  /** Whether it needs a vault here, or needs there to be none. */
  needs: "vault" | "no-vault"
  /** What a stop leaves undone. */
  nothing: string
}

export const VAULT_FLOWS: Readonly<Record<VaultFlowId, VaultFlow>> = {
  setup: {
    id: "setup",
    runs: "candle vault init",
    label: "Set up a vault",
    does: "Makes a vault on this machine. The CLI offers a passphrase it makes (8 words, shown once) or one you choose, then your 24 recovery words.",
    sensitive: true,
    needs: "no-vault",
    nothing: "The vault card says whether the CLI made the vault before it stopped.",
  },
  "factor-add": {
    id: "factor-add",
    runs: "candle vault factor add",
    label: "Add a way in",
    does: "Adds a way to open the vault: a passphrase, a security key, or on a Mac Touch ID or a passkey. A passphrase the CLI makes is shown once.",
    sensitive: true,
    needs: "vault",
    nothing: "No way in was added.",
  },
  "factor-remove": {
    id: "factor-remove",
    runs: "candle vault factor remove",
    label: "Remove a way in",
    does: "Removes one way in. The CLI refuses to remove the last passphrase, or any that would leave no way to recover the vault.",
    sensitive: false,
    needs: "vault",
    nothing: "No way in was removed.",
  },
  backup: {
    id: "backup",
    runs: "candle vault backup",
    label: "Back up",
    does: "Writes an encrypted copy of the vault to a file or to iCloud Drive, then opens the copy and checks it in full, step by step.",
    sensitive: false,
    needs: "vault",
    nothing: "No backup was written.",
  },
  "verify-backup": {
    id: "verify-backup",
    runs: "candle vault verify-backup",
    label: "Verify a backup",
    does: "Opens a backup file and checks it in eight steps, the last that it holds every key this vault holds now.",
    sensitive: false,
    needs: "vault",
    nothing: "Nothing was checked.",
  },
  "phrase-show": {
    id: "phrase-show",
    runs: "candle vault phrase show",
    label: "Show the recovery phrase",
    does: "Shows your 24 words once, then asks three of them back. Anyone with these words has every key: write them down away from any screen.",
    sensitive: true,
    needs: "vault",
    nothing: "Nothing in the vault changed.",
  },
  restore: {
    id: "restore",
    runs: "candle vault restore --phrase",
    label: "Restore from the recovery phrase",
    does: "Makes this machine's vault again from your 24 words, typed hidden. The CLI then offers a new passphrase or one you choose.",
    sensitive: true,
    needs: "no-vault",
    nothing: "No vault was restored.",
  },
  "new-key": {
    id: "new-key",
    runs: "candle vault new-key",
    label: "New vault key",
    does: "Makes a new key in the vault, on Solana or Robinhood Chain. Only you sign for it.",
    sensitive: false,
    needs: "vault",
    nothing: "No key was made.",
  },
  promote: {
    id: "promote",
    runs: "candle vault promote",
    label: "New agent wallet",
    does: "Makes a new agent wallet from your vault, bound to one agent's key, with a vault key as the one place it can always sweep home to. Then you fund it.",
    sensitive: false,
    needs: "vault",
    nothing: "No agent wallet was made.",
  },
}

export type FactorChoice = "passphrase" | "security-key" | "touch-id" | "passkey"
/** The factors only a Mac has. */
export const MAC_FACTORS: readonly FactorChoice[] = ["touch-id", "passkey"]
export const FACTOR_WORDS: Readonly<Record<FactorChoice, string>> = { passphrase: "a passphrase", "security-key": "a security key", "touch-id": "Touch ID", passkey: "a passkey" }

/** What a view sends to `vault.flow`: a flow and its fields, never a command line. */
export interface VaultFlowRequest {
  flow: VaultFlowId
  /** `factor-add`: which kind. */
  factor?: FactorChoice
  /** `factor-remove`: the way in's id, as `wallet.home` lists it. */
  envelope?: string
  /** `backup`: `icloud`, or a new file's absolute path. `verify-backup`: the backup file's absolute path. */
  path?: string
  /** `new-key`: the chain. */
  chain?: "solana" | "evm"
  /** `new-key`: the key's label. `promote`: the new agent wallet's name. */
  label?: string
  /** `promote`: the vault key's label that the new agent wallet sweeps home to. */
  from?: string
  /** `promote`: the agent whose key it's bound to. */
  agent?: string
  /** `restore`: how many of each the person had. One left out is the CLI's own default, its `empty`. */
  counts?: Partial<Record<RestoreCount, number>>
}

export type RestoreCount = "vault" | "tee" | "external" | "evm"
/**
 * Each branch the CLI derives (commands/vault-restore.ts), in the order its flags go, with what it derives when the
 * count is left out: 1 on each Solana branch, none on Robinhood Chain's.
 */
export const RESTORE_COUNTS: Readonly<Record<RestoreCount, { flag: string; field: string; empty: number }>> = {
  vault: { flag: "--count", field: "Solana vault keys", empty: 1 },
  tee: { flag: "--tee-count", field: "Solana agent wallets", empty: 1 },
  external: { flag: "--external-count", field: "Solana external keys", empty: 1 },
  evm: { flag: "--evm-count", field: "Robinhood Chain vault keys", empty: 0 },
}
/** The CLI takes any whole number from 0; its own gap scan stops at 500 (SCAN_CEILING), and so does this. */
export const RESTORE_COUNT_MAX = 500
export const RESTORE_COUNTS_HELP =
  "How many of each kind of key you had; external keys are those candle external new made. The CLI derives each kind from 0 up to that number from your words and never makes a new key, so a larger number is safe: it only finds addresses your words already hold. A Solana count left empty is 1, and Robinhood Chain's is 0."

export interface VaultFlowStart {
  state: "started"
  ceremonyId: string
  flow: VaultFlowId
  command: string
  notes: string[]
  sensitive: boolean
  warning?: string
}

/** A label the CLI takes as one word. */
export const LABEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/
/** A path the person typed: absolute, one line. */
export const ABSOLUTE_PATH = /^\/[^\0\r\n]{1,1023}$/

/** The request's fields checked for its flow: why not, in words, or undefined when it can start. */
export function flowProblem(req: VaultFlowRequest, mac: boolean): string | undefined {
  switch (req.flow) {
    case "factor-add":
      if (!req.factor || !Object.hasOwn(FACTOR_WORDS, req.factor)) return "Pick the kind of way in."
      if (MAC_FACTORS.includes(req.factor) && !mac) return `${FACTOR_WORDS[req.factor]} is on a Mac only.`
      return undefined
    case "factor-remove":
      return typeof req.envelope === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(req.envelope) ? undefined : "Pick the way in to remove."
    case "backup":
      return req.path === "icloud" || (typeof req.path === "string" && ABSOLUTE_PATH.test(req.path)) ? undefined : "Type a new file's full path, starting with /, or icloud."
    case "verify-backup":
      return typeof req.path === "string" && ABSOLUTE_PATH.test(req.path) ? undefined : "Type the backup file's full path, starting with /."
    case "new-key":
      if (req.chain !== "solana" && req.chain !== "evm") return "Pick Solana or Robinhood Chain."
      return typeof req.label === "string" && LABEL.test(req.label) ? undefined : "Name it: letters, digits, dot, dash or underscore, up to 40."
    case "promote":
      if (typeof req.from !== "string" || !LABEL.test(req.from)) return "Pick the vault key it sweeps home to."
      if (typeof req.agent !== "string" || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(req.agent)) return "Pick the agent it's for."
      return typeof req.label === "string" && LABEL.test(req.label) ? undefined : "Name it: letters, digits, dot, dash or underscore, up to 40."
    case "restore": {
      if (req.counts === undefined) return undefined
      const fits = (n: unknown) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= RESTORE_COUNT_MAX
      const ok = typeof req.counts === "object" && req.counts !== null && !Array.isArray(req.counts) && Object.entries(req.counts).every(([k, n]) => Object.hasOwn(RESTORE_COUNTS, k) && fits(n))
      return ok ? undefined : `Each count is a whole number from 0 to ${RESTORE_COUNT_MAX}, or empty.`
    }
    case "setup":
    case "phrase-show":
      return undefined
  }
  return "That isn't one of the vault's steps."
}

/** What the vault card says to do next, from `vault status` alone, most pressing first. */
export interface VaultTodo {
  id: "setup" | "second-way" | "backup" | "stale-backup"
  words: string
  /** The flow that does it. */
  flow: VaultFlowId
  /** The chip's words. */
  act: string
}

export function vaultTodos(vault: VaultState): VaultTodo[] {
  if (vault.state === "missing") return [{ id: "setup", words: "No vault yet: keys only you can sign with.", flow: "setup", act: "set up a vault" }]
  if (vault.state !== "present") return []
  const out: VaultTodo[] = []
  if (vault.waysIn.length < 2) out.push({ id: "second-way", words: "Only one way in: add another, so losing it isn't losing the keys.", flow: "factor-add", act: "add a way in" })
  if (vault.lastBackupAt === null || vault.lastVerifiedBackupAt === null) out.push({ id: "backup", words: "No verified backup yet.", flow: "backup", act: "back up" })
  else if (vault.lastChangedAt != null && vault.lastChangedAt > vault.lastBackupAt) {
    out.push({ id: "stale-backup", words: "The vault changed after its last backup: that backup misses the change.", flow: "backup", act: "back up again" })
  }
  return out
}

/** The steps of "new agent wallet": promote, then fund it from a vault key on the Move form's own rail. */
export const NEW_AGENT_WALLET_STEPS = ["Make it (promote)", "Fund it"] as const

/** What stays in the terminal (spec 6.6), each with its command, run as it always has been. */
export const IN_THE_TERMINAL: readonly { does: string; line: string }[] = [
  { does: "promote or rename many keys from a file", line: "candle vault promote-batch --pairs-from " },
  { does: "move a key's signer to another machine", line: "candle keys signer move " },
  { does: "bring in the older TEE wallet store", line: "candle vault import-legacy" },
  { does: "export one key to a file", line: "candle vault export-key " },
  { does: "sign for a tool outside Candle", line: "candle sign --file " },
  { does: "record your vault's exposure again", line: "candle vault reconcile-exposure" },
  { does: "check this install of the CLI", line: "candle verify" },
]

/** Why the vault's steps aren't here: the decided sentence, where the CLI keeps no vault. */
export const NO_VAULT_FLOWS_HERE = NO_VAULT_ON_WINDOWS
