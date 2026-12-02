// `bun scripts/device-paths-check.ts`: Candle's API routes the paths Sign in with Candle posts to, or it exits 1.
// Each request's body is one the route refuses before it creates anything, so no device code is ever made.
import { DEVICE_CODE_PATH, DEVICE_TOKEN_PATH } from "../src/core/oauth"
import { PRODUCTION_API } from "../src/setup/candle-profile"

interface Probe {
  path: string
  body: Record<string, unknown>
  refusal: string
  got: (answer: Record<string, unknown>) => unknown
}

const PROBES: readonly Probe[] = [
  { path: DEVICE_CODE_PATH, body: { singleConsent: "x" }, refusal: "VALIDATION_FAILED", got: (a) => (a.error as { code?: unknown } | undefined)?.code },
  { path: DEVICE_TOKEN_PATH, body: {}, refusal: "invalid_request", got: (a) => a.error },
]

/** What's wrong with the device paths on `api`, a line each; none when both are routed. Only a busy or unreachable API is asked again. */
export async function devicePathProblems(api: string, waitMs = 20_000, tries = 3): Promise<string[]> {
  const problems: string[] = []
  for (const { path, body, refusal, got } of PROBES) {
    for (let n = 1; ; n++) {
      const { status, answer, words } = await fetch(`${api}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) })
        .then(async (res) => ({ status: res.status, answer: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown>, words: String(res.status) }))
        .catch((error: unknown) => ({ status: 0, answer: {} as Record<string, unknown>, words: String(error) }))
      if (status === 400 && got(answer) === refusal) break
      const busy = status === 0 || status === 429 || status >= 500 || answer.error === "slow_down"
      if (busy && n < tries) {
        await Bun.sleep(waitMs)
        continue
      }
      problems.push(`POST ${path} ${JSON.stringify(body)}: expected 400 ${refusal}, got ${words} ${String(got(answer) ?? "")}`.trimEnd())
      break
    }
  }
  return problems
}

if (import.meta.main) {
  const problems = await devicePathProblems(PRODUCTION_API)
  for (const line of problems) console.error(line)
  if (problems.length === 0) console.log(`${PRODUCTION_API} routes ${DEVICE_CODE_PATH} and ${DEVICE_TOKEN_PATH}`)
  process.exit(problems.length === 0 ? 0 : 1)
}
