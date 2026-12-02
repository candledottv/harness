// A release can't ship a sign-in whose paths Candle doesn't route: the check fails on a 404 or any other answer, sends
// only bodies that create nothing, and the release workflow runs it before anything is signed.
import { afterEach, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { devicePathProblems } from "./device-paths-check"

const servers: ReturnType<typeof Bun.serve>[] = []
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true)
})

function api(routes: Record<string, (asked: number) => Response>) {
  const asked: { path: string; body: unknown }[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname
      asked.push({ path, body: await req.json() })
      return req.method === "POST" && routes[path] ? routes[path](asked.filter((a) => a.path === path).length) : new Response("404 Not Found", { status: 404 })
    },
  })
  servers.push(server)
  return { url: `http://127.0.0.1:${server.port}`, asked }
}

const CODE = "/api/v1/agent/device/code"
const TOKEN = "/api/v1/agent/device/token"
const routed = {
  [CODE]: () => Response.json({ success: false, error: { code: "VALIDATION_FAILED", message: "singleConsent must be a boolean", field: "singleConsent" } }, { status: 400 }),
  [TOKEN]: () => Response.json({ error: "invalid_request" }, { status: 400 }),
}

test("both paths routed passes, having sent only the two bodies Candle refuses", async () => {
  const { url, asked } = api(routed)
  expect(await devicePathProblems(url, 0)).toEqual([])
  expect(asked).toEqual([
    { path: CODE, body: { singleConsent: "x" } },
    { path: TOKEN, body: {} },
  ])
})

test("a path that isn't routed, or answers anything but its refusal, fails without being asked again", async () => {
  const none = api({})
  expect(await devicePathProblems(none.url, 0)).toEqual([
    `POST ${CODE} {"singleConsent":"x"}: expected 400 VALIDATION_FAILED, got 404`,
    `POST ${TOKEN} {}: expected 400 invalid_request, got 404`,
  ])
  expect(none.asked).toHaveLength(2)
  const made = api({ ...routed, [CODE]: () => Response.json({ deviceCode: "made" }) })
  expect(await devicePathProblems(made.url, 0)).toEqual([`POST ${CODE} {"singleConsent":"x"}: expected 400 VALIDATION_FAILED, got 200`])
  expect(made.asked).toHaveLength(2)
})

test("a busy API is asked again, and one that stays busy fails", async () => {
  const brief = api({ ...routed, [TOKEN]: (n) => (n === 1 ? Response.json({ error: "slow_down" }, { status: 400 }) : routed[TOKEN]()) })
  expect(await devicePathProblems(brief.url, 0)).toEqual([])
  const down = api({ ...routed, [CODE]: () => new Response("", { status: 503 }) })
  expect(await devicePathProblems(down.url, 0)).toEqual([`POST ${CODE} {"singleConsent":"x"}: expected 400 VALIDATION_FAILED, got 503`])
})

test("the release workflow runs the check in the build job, which signing and publishing need", () => {
  const workflow = Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", ".github", "workflows", "release.yaml"), "utf8")) as {
    jobs: Record<string, { needs?: string[]; steps: { run?: string; if?: string; "continue-on-error"?: boolean }[] }>
  }
  expect(workflow.jobs.build!.steps.filter((s) => s.run === "bun scripts/device-paths-check.ts" && !s.if && !s["continue-on-error"])).toHaveLength(1)
  expect(workflow.jobs.sign!.needs).toContain("build")
  expect(workflow.jobs.publish!.needs).toContain("build")
})
