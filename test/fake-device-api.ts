// Candle's device sign-in routes, answering as candle-monorepo's apps/api/src/routes/agent-device.ts does: the
// same paths, statuses, camelCase fields and error shapes, and an approval that is answered once.
import { DEVICE_CODE_PATH, DEVICE_TOKEN_PATH } from "../src/core/oauth"

export const DEVICE_API = "https://oauth.candle.test"
export const DEVICE_VERIFICATION_URI = "https://alpha.candle.tv/dev/agent/device"
export const DEVICE_USER_CODE = "WXYZ-4821"
/** What the exchange hands back beside the key, and the code it was made with: neither may be seen anywhere. */
export const DEVICE_TOKEN = `${["cndl", "dvc", ""].join("_")}${"t".repeat(43)}`
export const DEVICE_CODE = `DeviceCode${"c".repeat(33)}`

export type DeviceAnswer = "authorization_pending" | "slow_down" | "access_denied" | "expired_token" | { key: string } | { apiKeyError: string }

export interface FakeDeviceApi {
  fetch: typeof fetch
  calls: { url: string; body: Record<string, unknown> }[]
  /** Held before a token answer is sent, when a test sets it: an exchange slower than the poll interval. */
  gate?: Promise<void>
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const invalid = (message: string, field: string) => json({ success: false, error: { code: "VALIDATION_FAILED", message, field } }, 400)

/** `answers` are the token route's, in order, each used once; with none left the code is used up. */
export function fakeDeviceApi(answers: DeviceAnswer[]): FakeDeviceApi {
  const left = [...answers]
  const code = (body: Record<string, unknown>) => {
    if (body.singleConsent !== undefined && typeof body.singleConsent !== "boolean") return invalid("singleConsent must be a boolean", "singleConsent")
    if (typeof body.clientName === "string" && /candle/i.test(body.clientName)) return invalid('clientName may not contain "candle"; choose a name that describes your own tool', "clientName")
    return json({ deviceCode: DEVICE_CODE, userCode: DEVICE_USER_CODE, verificationUri: DEVICE_VERIFICATION_URI, verificationUriComplete: DEVICE_VERIFICATION_URI, expiresIn: 600, interval: 5 })
  }
  const token = (body: Record<string, unknown>) => {
    if (typeof body.deviceCode !== "string" || body.deviceCode.length === 0) return json({ error: "invalid_request" }, 400)
    const answer = body.deviceCode === DEVICE_CODE ? left.shift() : undefined
    if (answer === undefined) return json({ error: "invalid_grant" }, 400)
    if (typeof answer === "string") return json({ error: answer }, 400)
    const exchanged = { deviceToken: DEVICE_TOKEN, tokenPrefix: "tttttttt" }
    if ("apiKeyError" in answer) return json({ ...exchanged, apiKey: null, apiKeyError: answer.apiKeyError })
    const scopes = ["launch:write", "launch:read", "account:read", "activity:write", "swap:write"]
    return json({ ...exchanged, apiKey: { key: answer.key, keyPrefix: answer.key.split("_")[2]!.slice(0, 8), scopes, embeddedWallet: "allowed", profileSelfEdit: "allowed" } })
  }
  const api: FakeDeviceApi = {
    calls: [],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>
      api.calls.push({ url, body })
      if (init?.method === "POST" && url === `${DEVICE_API}${DEVICE_CODE_PATH}`) return code(body)
      if (init?.method === "POST" && url === `${DEVICE_API}${DEVICE_TOKEN_PATH}`) {
        const answer = token(body)
        await api.gate
        return answer
      }
      return new Response("404 Not Found", { status: 404 })
    }) as typeof fetch,
  }
  return api
}
