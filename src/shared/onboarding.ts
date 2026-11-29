// Pure onboarding types, key-paste validation, and harness sign-in metadata shared between core and UI views.
import { apiKeyPrefix } from "./api-key"
import type { CodingEngineId, EngineId } from "./engines"

export type KeyPasteValidation =
  | { ok: true; key: string; prefix: string }
  | { ok: false; code: "EMPTY" | "TEST_KEY" | "INVALID_FORMAT"; message: string }

/** Validates an inline pasted Candle API key in-process, rejecting cndl_test_ keys with a plain message. */
export function validateKeyPaste(raw: string): KeyPasteValidation {
  const key = raw.trim()
  if (key === "") {
    return { ok: false, code: "EMPTY", message: "Paste your Candle live key (cndl_live_...)." }
  }
  if (key.startsWith("cndl_test_")) {
    return {
      ok: false,
      code: "TEST_KEY",
      message: "That's a test key (cndl_test_). Candle Harness is live-only; paste a cndl_live_ key instead.",
    }
  }
  const prefix = apiKeyPrefix(key)
  if (prefix === undefined) {
    return {
      ok: false,
      code: "INVALID_FORMAT",
      message: "That isn't a Candle live key: keys start with cndl_live_ and are 53 characters on one line.",
    }
  }
  return { ok: true, key, prefix }
}

export interface HarnessSignIn {
  /** The words after the harness's binary. */
  args: readonly string[]
  /** Said before the pane opens: what to pick in the harness's own screens. */
  before?: string
  /** Said as the pane runs: what to type there. */
  typeThis?: string
}

/** What a Claude, ChatGPT or Grok subscription signed in through OpenCode or Pi does here. */
export const HELD_BACK =
  "A ChatGPT, Claude or Grok subscription signed in here won't be used: for those, use Codex, Claude Code or Grok, each with its own sign-in."

export const HARNESS_SIGN_INS: Readonly<Record<CodingEngineId, HarnessSignIn>> = {
  "claude-code": { args: ["auth", "login"] },
  codex: { args: ["login", "--device-auth"] },
  grok: { args: ["login"] },
  opencode: {
    args: ["auth", "login"],
    before: `OpenCode's own sign-in opens next, as you. Pick OpenRouter, or a provider you have an API key for. ${HELD_BACK}`,
  },
  pi: {
    args: ["--no-tools", "--no-extensions"],
    before: `Pi opens next, as you, with its tools off. Type /login, then pick "Sign in with an API key" and a provider such as OpenRouter. ${HELD_BACK}`,
    typeThis: "type /login, then pick an API key; ctrl-c twice leaves Pi",
  },
}

/** The exact argv a harness's sign-in runs: its configured binary, then the fixed words. */
export function harnessSignInArgv(engine: CodingEngineId, bin: string): string[] {
  return [bin, ...HARNESS_SIGN_INS[engine].args]
}

/** How to install a harness that isn't on this machine, in each engine's own words: copied by the person, never run by the Candle Harness. */
export const INSTALL_LINES: Readonly<Record<CodingEngineId, string>> = {
  "claude-code": "curl -fsSL https://claude.ai/install.sh | bash",
  codex: "npm install -g @openai/codex",
  grok: "x.ai/cli",
  opencode: "npm install -g opencode-ai",
  pi: "npm install -g @earendil-works/pi-coding-agent",
}

export interface ProfileRow {
  name: string
  active: boolean
  /** The account's wallet, where the CLI has it cached. */
  account?: string
  apiUrl?: string
}

/** The single setup screen: connect Candle (or explore 1 Research right away). */
export const ONBOARDING_STEPS = ["connect"] as const
export type OnboardingStep = (typeof ONBOARDING_STEPS)[number]

export interface OnboardingState {
  version: 1
  startedAt: string
  updatedAt: string
  straightIn: boolean
  /** Steps the person went past that leave nothing behind. */
  passed: OnboardingStep[]
  /** True when the user chose zero-wall exploration into 1 Research without connecting a key first. */
  explored?: boolean
  /** Optional engine and model chosen from the BYO coding harness option. */
  engine?: EngineId
  model?: string
  /** Optional one-word test outcome on an external coding engine. */
  tested?: { engine: EngineId; model?: string; at: string }
  /** Deferred to optional Pro/Settings action. */
  vaultChoice?: "now" | "later"
  /** The agent's name, and when its key was asked for: a key made but not stored is found by both. */
  agent?: { name: string; askedAt: string }
  /** When setup reached its end: connected or explored into 1 Research. */
  finishedAt?: string
}

/** What onboarding read back, each from where it lives. */
export interface OnboardingFacts {
  /** `auth status`, as the Candle Harness's profile, or the CLI's own pick while none is recorded: `profile` is the one it answered as. */
  signIn: { state: "signed-in"; account?: string; profile?: string } | { state: "signed-out"; code?: string } | { state: "unreadable"; said?: string }
  /** The profile the Candle Harness acts as, recorded in config.toml; undefined until the person picks. */
  profile?: string
  /** The machine's profiles, read only while none is recorded: so the person can pick one, or sign in a new one. */
  profiles?: ProfileRow[]
  vault: "present" | "missing" | "unreadable"
  key: { state: "stored"; prefix: string } | { state: "made-not-stored"; prefixes: string[] } | { state: "none" } | { state: "unreadable" }
  /**
   * What the agent may pay from, read with its own key: the first one (the embedded wallet first) for the fund
   * step, with its name; or none, with whether Candle denies its key the embedded wallet.
   */
  wallet: { state: "payable"; count: number; address?: string; kind?: "embedded" | "tee"; name?: string } | { state: "none"; embedded?: "denied" } | { state: "unknown" }
  /** The account's plan, from the agent's status read: a wallet of its own needs Pro or Max. */
  plan?: string
  /** The one vault key a fresh TEE wallet is promoted from (the chips' route); none, or several, leaves it out. */
  vaultKey?: string
  /** Candle's code when the last `keys create` made no key (such as `AGENT_WALLET_NOT_DELEGATED` on a new account). */
  keyRefused?: string
}

export interface StepProgress {
  id: OnboardingStep
  state: "done" | "skipped" | "todo"
  /** For the key's step: a key made but not stored, offered for revoking as a typed line. */
  revoke?: { prefix: string; line: string }[]
}

export interface OnboardingView {
  state: OnboardingState
  facts: OnboardingFacts
  steps: StepProgress[]
  /** The first step still to do, or "done". */
  at: OnboardingStep | "done"
}
