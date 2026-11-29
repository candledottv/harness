// Track 1 OAuth device-code flow: single-consent sign-in via POST /device/code + POST /device/token
// to provision a live agent key (cndl_live_...) in-process without spawning a CLI PTY.
import { spawn } from "node:child_process"
import { PRODUCTION_API } from "../setup/candle-profile"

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
  userCode?: string
  verificationUri: string
  verificationUriComplete?: string
  expiresIn: number
  interval: number
}

export type OAuthPollResult =
  | { status: "authorized"; apiKey: string; agent?: string; keyPrefix?: string }
  | { status: "pending"; slowDown?: true }
  | { status: "expired" | "denied"; message: string }

function cleanUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const s = value.trim()
  if (/^https:\/\/[^\s]+$/i.test(s) || /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?(?:\/[^\s]*)?$/i.test(s)) return s
  return undefined
}

export function openBrowserUrl(url: string, platform: NodeJS.Platform = process.platform): boolean {
  const safe = cleanUrl(url)
  if (!safe) return false
  try {
    const bin = platform === "darwin" ? "open" : "xdg-open"
    const child = spawn(bin, [safe], { stdio: "ignore", detached: true })
    child.unref()
    return true
  } catch {
    return false
  }
}

export async function startOAuthDeviceFlow(opts: {
  apiUrl?: string
  clientName?: string
  agent?: string
  fetchFn?: typeof fetch
}): Promise<OAuthDeviceStart> {
  const base = (opts.apiUrl ?? PRODUCTION_API).replace(/\/+$/, "")
  const fetchFn = opts.fetchFn ?? fetch
  const res = await fetchFn(`${base}/device/code`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      singleConsent: true,
      client: "candle-harness",
      ...(opts.clientName ? { clientName: opts.clientName } : {}),
      ...(opts.agent ? { agent: opts.agent, label: opts.agent } : {}),
    }),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    throw new OAuthError(
      typeof body.code === "string" ? body.code : "OAUTH_START_FAILED",
      typeof body.message === "string" ? body.message : `Candle OAuth could not start (${res.status}).`,
    )
  }
  const deviceCode = String(body.device_code ?? body.deviceCode ?? "").trim()
  const verificationUri = cleanUrl(body.verification_uri ?? body.verificationUri ?? body.verification_url ?? body.verificationUrl) ?? ""
  const verificationUriComplete = cleanUrl(body.verification_uri_complete ?? body.verificationUriComplete)
  const userCodeRaw = body.user_code ?? body.userCode
  const userCode = typeof userCodeRaw === "string" && userCodeRaw.trim() ? userCodeRaw.trim() : undefined
  if (!deviceCode || (!verificationUri && !verificationUriComplete)) {
    throw new OAuthError("OAUTH_INVALID_RESPONSE", "Candle OAuth returned an incomplete device code response.")
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : typeof body.expiresIn === "number" ? body.expiresIn : 600
  const interval = typeof body.interval === "number" && body.interval > 0 ? body.interval : 2
  return {
    deviceCode,
    ...(userCode ? { userCode } : {}),
    verificationUri: verificationUri || verificationUriComplete!,
    ...(verificationUriComplete ? { verificationUriComplete } : {}),
    expiresIn,
    interval,
  }
}

export async function pollOAuthDeviceToken(opts: {
  apiUrl?: string
  deviceCode: string
  fetchFn?: typeof fetch
}): Promise<OAuthPollResult> {
  const base = (opts.apiUrl ?? PRODUCTION_API).replace(/\/+$/, "")
  const fetchFn = opts.fetchFn ?? fetch
  const res = await fetchFn(`${base}/device/token`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      device_code: opts.deviceCode,
      deviceCode: opts.deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
  })
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>
  const rawKey = body.apiKey ?? body.api_key ?? body.key
  if (res.ok && typeof rawKey === "string" && rawKey.trim()) {
    const agent = typeof body.agent === "string" ? body.agent : typeof body.label === "string" ? body.label : undefined
    const keyPrefix = typeof body.keyPrefix === "string" ? body.keyPrefix : typeof body.prefix === "string" ? body.prefix : undefined
    return {
      status: "authorized",
      apiKey: rawKey.trim(),
      ...(agent ? { agent } : {}),
      ...(keyPrefix ? { keyPrefix } : {}),
    }
  }
  const err = typeof body.error === "string" ? body.error : typeof body.status === "string" ? body.status : ""
  if (res.status === 202 || err === "authorization_pending" || err === "pending") return { status: "pending" }
  if (err === "slow_down") return { status: "pending", slowDown: true }
  if (err === "expired_token" || err === "expired") {
    return { status: "expired", message: "That sign-in code expired. Start Sign in with Candle again." }
  }
  if (err === "access_denied" || err === "denied") {
    return { status: "denied", message: "Sign-in was declined in your browser." }
  }
  throw new OAuthError(
    typeof body.code === "string" ? body.code : "OAUTH_POLL_FAILED",
    typeof body.error_description === "string"
      ? body.error_description
      : typeof body.message === "string"
        ? body.message
        : `Candle OAuth failed (${res.status}).`,
  )
}
