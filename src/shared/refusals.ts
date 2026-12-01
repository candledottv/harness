// Pure execution refusal mapping and pane-plan formatting helpers shared between core and UI views.
import { type ChainSlug, maybeChain } from "./chains"
import type { CliRule, Identity, PaneSpec } from "./cli-table"
import { terminalText } from "./terminal-text"

export const DEBUG_LOSE_NEXT_REPLY = "CANDLE_HARNESS_DEBUG_LOSE_NEXT_REPLY"
export const losesNextReply = (env: Record<string, string | undefined>): boolean => env[DEBUG_LOSE_NEXT_REPLY] === "1"
export const LOSE_NEXT_REPLY_NOTE = `${DEBUG_LOSE_NEXT_REPLY}=1: the answer to the next live trade, swap or CLI card row is dropped, once, to test reconciliation`

export interface OperationError {
  code: string
  message: string
  retryable: boolean
  stage?: string
  /** KEY_LIMIT_REACHED: when the key's window resets (epoch ms), or null for a lifetime cap. */
  resetsAt?: number | null
  /** KEY_LIMIT_REACHED's `limit_unavailable`, or `presign_refused` when Candle's pre-sign guard refused the build. */
  reason?: string
  /** With `presign_refused`: the pre-sign check that fired (`simulation_failed`, `fee_amount_mismatch`, ...). */
  refusal?: string
  /** With `presign_refused`: Candle's redacted sentence for why the pre-sign check refused the build. */
  detail?: string
  /** With `presign_refused`: the named cause when Candle knows it (`slippage_exceeded`, `insufficient_lamports`). */
  cause?: string
  /** With `limit_unavailable`: when to ask again (epoch ms), about 30 s out. */
  retryAfter?: number
  /** SWAP_ROUTE_FAILING: how long Candle refuses the pair from this key. */
  retryAfterSeconds?: number
}

/** Pre-sign build refusal fields (`reason: "presign_refused"`), wherever Candle or the CLI put them. */
export function presignRefusedFields(raw: Record<string, unknown>): Pick<OperationError, "reason" | "refusal" | "detail" | "cause"> {
  const details = typeof raw.details === "object" && raw.details !== null ? (raw.details as Record<string, unknown>) : {}
  const pick = (name: string) => (name in raw ? raw[name] : details[name])
  const reason = pick("reason")
  const stage = pick("stage")
  if (reason !== "presign_refused" && stage !== "presign_refused") return {}
  const refusal = pick("refusal")
  const detail = pick("detail")
  const cause = pick("cause")
  const cleanedDetail = typeof detail === "string" ? terminalText(detail, { maxLength: 500 }) : ""
  return {
    ...(reason === "presign_refused" ? { reason } : {}),
    ...(typeof refusal === "string" && /^[a-z0-9_]{1,64}$/.test(refusal) ? { refusal } : {}),
    ...(cleanedDetail.length > 0 ? { detail: cleanedDetail } : {}),
    ...(typeof cause === "string" && /^[a-z0-9_]{1,64}$/.test(cause) ? { cause } : {}),
  }
}

/** SWAP_ROUTE_FAILING's wait, wherever Candle or the CLI put it. */
export function routeWaitFields(raw: Record<string, unknown>): Pick<OperationError, "retryAfterSeconds"> {
  const details = typeof raw.details === "object" && raw.details !== null ? (raw.details as Record<string, unknown>) : {}
  const seconds = "retry_after_seconds" in raw ? raw.retry_after_seconds : details.retry_after_seconds
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? { retryAfterSeconds: seconds } : {}
}

/** The fields a held key needs from Candle's error body, wherever Candle or the CLI put them. */
export function keyLimitFields(raw: Record<string, unknown>): Pick<OperationError, "resetsAt" | "reason" | "retryAfter"> {
  const details = typeof raw.details === "object" && raw.details !== null ? (raw.details as Record<string, unknown>) : {}
  const pick = (name: string) => (name in raw ? raw[name] : details[name])
  const resetsAt = pick("resetsAt")
  const reason = pick("reason")
  const retryAfter = pick("retryAfter")
  return {
    ...(typeof resetsAt === "number" || resetsAt === null ? { resetsAt: resetsAt as number | null } : {}),
    ...(typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason) ? { reason } : {}),
    ...(typeof retryAfter === "number" ? { retryAfter } : {}),
  }
}

/**
 * Plain messages for the refusals a trader meets, from docs.candle.tv/developers/agent-trading and docs.candle.tv/developers/agent-access.
 * `chain` is the operation's own, where a message names the chain's asset; none is Solana, as a stored row reads.
 */
export function refusalMessage(code: string, error: Record<string, unknown>, chain?: ChainSlug): string | undefined {
  switch (code) {
    case "INSUFFICIENT_OWNER_BALANCE": {
      const asset = maybeChain(chain)?.native.symbol ?? "SOL"
      return `The wallet paying doesn't hold enough ${asset} for this trade and its fees. Nothing was sent. Send ${asset} to it (its address is in the Wallets pane, ⧉), or trade less.`
    }
    case "EMBEDDED_WALLET_NOT_PERMITTED":
      return "This agent's key isn't allowed to trade from the account's embedded wallet. The owner allows it with candle keys update <prefix> --embedded-wallet allow."
    case "DELEGATION_REVOKED":
      return "Candle can no longer sign for the embedded wallet: its delegation was revoked. Nothing was sent. Reconnect the wallet in the Candle app."
    case "PROFILE_PAUSED":
      return "Candle has this agent paused. Nothing was sent. The owner resumes it."
    case "RISK_LIMIT_REACHED":
      return "Candle stopped this agent's key (a loss limit or its circuit breaker), sells included, until the owner resumes it in Candle's Agent Console. Nothing was sent."
    case "KEY_EXPIRED":
      return "This agent's key has expired. Only a new key fixes that."
    case "KEY_LIMIT_REACHED": {
      if (keyLimitFields(error).reason === "limit_unavailable") return "Candle couldn't check this agent's key limit just now (its price or usage read was down). Nothing was sent. Try again in about 30 seconds."
      const resetsAt = keyLimitFields(error).resetsAt
      const at = typeof resetsAt === "number" ? new Date(resetsAt).toISOString() : undefined
      const when = at ? ` It resets at ${at.slice(11, 16)} UTC on ${at.slice(0, 10)}.` : resetsAt === null ? " It has no window, so it doesn't reset." : ""
      return `This agent's Candle key limit is used up: Candle counts buys, sells and swaps against it, so it can be reached before the Candle Harness's own day limit, which counts buys and swaps. Selling a token still works.${when} Nothing was sent.`
    }
    case "SPEND_LIMIT_EXCEEDED":
      return "Over this key's per-trade spend cap on Candle. Nothing was sent; a smaller amount can go."
    case "TIER_REQUIRED":
      return "Buying a token Candle didn't launch needs Pro or Max. Nothing was sent."
    case "RATE_LIMITED":
      return "Candle is rate-limiting this key. Nothing was sent; try again in a moment."
    case "SWAP_ROUTE_FAILING": {
      const s = routeWaitFields(error).retryAfterSeconds
      return `Candle is refusing this token on this side from this key for now: its last five swaps of it failed. Nothing was sent.${s ? ` It can be tried again in ${s < 120 ? `${Math.ceil(s)} s` : `${Math.ceil(s / 60)} minutes`}.` : ""} Other tokens aren't affected.`
    }
    case "TEST_ENVIRONMENT_FORBIDDEN":
      return "A test key can't trade. Nothing was sent; use a live key."
    case "IDEMPOTENCY_CONFLICT":
      return "Candle already holds a different request under this id. Nothing new was sent."
    default:
      return undefined
  }
}

export interface PaneStep {
  stage: "factor" | "preview" | "command"
  argv: string[]
}

/** A pane card's params: exactly what the launcher runs, and on whose behalf. The hash covers all of it. */
export interface PaneParams {
  pane: {
    row: string
    rule: CliRule
    identity: Identity
    agent?: string
    steps: PaneStep[]
    factorFirst: boolean
    askPaths?: { flag: string; prompt: string }[]
    capture?: NonNullable<PaneSpec["capture"]>
    addsYes?: true
    newAgent?: string
    renames?: { address: string; name: string }[]
    noVault?: true
    renews?: string
  }
}

export const FACTOR_ARGV: readonly string[] = ["vault", "status", "--unlock", "--json"]
export const PANE_NOTE = "Runs in a terminal pane the agent can't see. You answer the CLI's own prompts there."

/** Capitalizes the first letter of a short prompt/outcome clause for card display. */
export const asSentence = (words: string): string => (words ? words[0]!.toUpperCase() + words.slice(1) : words)
