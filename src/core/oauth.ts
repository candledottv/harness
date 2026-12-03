// Sign in with Candle: the single-consent device sign-in (RFC 8628) on Candle's API, which answers the code
// request in camelCase and the token request with `apiKey: { key, keyPrefix }`, or `apiKey: null` and `apiKeyError`
// when it approved the sign-in and made no key. The answer's `deviceToken` is never read.
import { spawn } from "node:child_process"
import { join } from "node:path"
import { PRODUCTION_API } from "../setup/candle-profile"

export const DEVICE_CODE_PATH = "/api/v1/agent/device/code"
export const DEVICE_TOKEN_PATH = "/api/v1/agent/device/token"

export class OAuthError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = "OAuthError"
  }
}

export interface OAuthDeviceStart {
  deviceCode: string
  userCode: string
  verificationUri: string
  verificationUriComplete?: string
  expiresIn: number
  interval: number
}

export type OAuthPollResult =
  | { status: "authorized"; apiKey: string; keyPrefix: string }
  | { status: "pending"; slowDown?: true }
  | { status: "expired" | "denied"; message: string }

type Json = Record<string, unknown>

const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "")
const object = (value: unknown): Json => (value !== null && typeof value === "object" ? (value as Json) : {})

function cleanUrl(value: unknown): string | undefined {
  const s = text(value)
  if (/^https:\/\/[^\s]+$/i.test(s) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s]*)?$/i.test(s)) return s
  return undefined
}

/** Opens a link in the default browser: whether the opener started. One that's missing or can't run is false, never an error the core dies of. */
export function openBrowserUrl(url: string, env: Record<string, string | undefined> = process.env, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  const safe = cleanUrl(url)
  if (!safe) return Promise.resolve(false)
  return new Promise((resolve) => {
    try {
      const [opener, ...args] = platform === "darwin" ? ["open"] : platform === "win32" ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), "url.dll,FileProtocolHandler"] : ["xdg-open"]
      const child = spawn(opener!, [...args, safe], { stdio: "ignore", detached: true, env: env as NodeJS.ProcessEnv })
      child.on("spawn", () => resolve(true))
      child.on("error", () => resolve(false))
      child.unref()
    } catch {
      resolve(false)
    }
  })
}

async function post(path: string, body: Json, opts: { apiUrl?: string; fetchFn?: typeof fetch }): Promise<{ res: Response; body: Json }> {
  const base = (opts.apiUrl ?? PRODUCTION_API).replace(/\/+$/, "")
  const res = await (opts.fetchFn ?? fetch)(`${base}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  })
  return { res, body: object(await res.json().catch(() => ({}))) }
}

export async function startOAuthDeviceFlow(opts: { apiUrl?: string; clientName?: string; fetchFn?: typeof fetch }): Promise<OAuthDeviceStart> {
  const { res, body } = await post(DEVICE_CODE_PATH, { singleConsent: true, ...(opts.clientName ? { clientName: opts.clientName } : {}) }, opts)
  if (!res.ok) {
    const error = object(body.error)
    throw new OAuthError(text(error.code) || text(body.code) || "OAUTH_START_FAILED", text(error.message) || text(body.error) || `Candle OAuth could not start (${res.status}).`)
  }
  const deviceCode = text(body.deviceCode)
  const userCode = text(body.userCode)
  const verificationUri = cleanUrl(body.verificationUri)
  if (!deviceCode || !userCode || !verificationUri) throw new OAuthError("OAUTH_INVALID_RESPONSE", "Candle OAuth returned an incomplete device code response.")
  const verificationUriComplete = cleanUrl(body.verificationUriComplete)
  return {
    deviceCode,
    userCode,
    verificationUri,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    expiresIn: typeof body.expiresIn === "number" ? body.expiresIn : 600,
    interval: typeof body.interval === "number" && body.interval > 0 ? body.interval : 5,
  }
}

export async function pollOAuthDeviceToken(opts: { apiUrl?: string; deviceCode: string; fetchFn?: typeof fetch }): Promise<OAuthPollResult> {
  const { res, body } = await post(DEVICE_TOKEN_PATH, { deviceCode: opts.deviceCode }, opts)
  if (res.ok) {
    // Candle has used up the approval by now: an answer with no key in it ends the sign-in, and is never polled again.
    const issued = object(body.apiKey)
    const apiKey = text(issued.key)
    if (apiKey) return { status: "authorized", apiKey, keyPrefix: text(issued.keyPrefix) }
    return { status: "denied", message: text(body.apiKeyError) || "Candle approved the sign-in but issued no key. Start Sign in with Candle again." }
  }
  switch (body.error) {
    case "authorization_pending":
      return { status: "pending" }
    case "slow_down":
      return { status: "pending", slowDown: true }
    case "expired_token":
      return { status: "expired", message: "That sign-in code expired. Start Sign in with Candle again." }
    case "invalid_grant":
      return { status: "expired", message: "That sign-in code is unknown or already used. Start Sign in with Candle again." }
    case "access_denied":
      return { status: "denied", message: "Sign-in was declined in your browser." }
  }
  throw new OAuthError("OAUTH_POLL_FAILED", `Candle OAuth failed (${text(body.error) || res.status}).`)
}
