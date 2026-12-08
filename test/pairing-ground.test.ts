// The real-CLI pairing refuses every machine but a GitHub-hosted runner's throwaway account, and refuses before it
// installs or runs anything: what the OS keychain and a vault hold belongs to an account, which no HOME changes.
import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { dirname, join } from "node:path"
import { type Machine, pairingGround } from "./pairing-ground"
import { TMP } from "./tmp"

const ROOT = join(import.meta.dir, "..")
const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

const temp = mkdtempSync(join(TMP, "chrn-runner-temp-"))
dirs.push(temp)
const hosted: Machine = { env: { GITHUB_ACTIONS: "true", CI: "true", RUNNER_ENVIRONMENT: "github-hosted", RUNNER_TEMP: temp }, user: "runner", platform: "linux" }

test("only a GitHub-hosted runner's own account, on macOS or Linux, with a temp folder for the home", () => {
  expect(pairingGround(hosted)).toEqual({ ok: true, temp })
  expect(pairingGround({ ...hosted, platform: "darwin" })).toEqual({ ok: true, temp })
  const refused = (m: Machine) => pairingGround(m).ok
  expect(refused({ env: {}, user: "a", platform: "linux" })).toBe(false)
  expect(refused({ ...hosted, env: { ...hosted.env, GITHUB_ACTIONS: undefined } })).toBe(false)
  expect(refused({ ...hosted, env: { ...hosted.env, CI: undefined } })).toBe(false)
  expect(refused({ ...hosted, env: { ...hosted.env, RUNNER_ENVIRONMENT: "self-hosted" } })).toBe(false)
  expect(refused({ ...hosted, user: "a" })).toBe(false)
  expect(refused({ ...hosted, platform: "win32" })).toBe(false)
  expect(refused({ ...hosted, env: { ...hosted.env, RUNNER_TEMP: undefined } })).toBe(false)
  expect(refused({ ...hosted, env: { ...hosted.env, RUNNER_TEMP: "runner-temp" } })).toBe(false)
  expect(refused({ ...hosted, env: { ...hosted.env, RUNNER_TEMP: join(temp, "missing") } })).toBe(false)
})

test("off a runner the pairing fails at once, saying why, with nothing installed or run", () => {
  const home = mkdtempSync(join(TMP, "chrn-not-a-runner-"))
  dirs.push(home)
  mkdirSync(join(home, "bin"))
  const run = Bun.spawnSync(["bun", "test", "--path-ignore-patterns=node_modules/**", "./test/real-cli.live.test.ts"], {
    cwd: ROOT,
    env: { HOME: home, PATH: `${join(home, "bin")}:${dirname(process.execPath)}` },
    stdout: "pipe",
    stderr: "pipe",
  })
  const said = `${run.stdout.toString()}${run.stderr.toString()}`
  expect(run.exitCode).not.toBe(0)
  expect(said).toContain("Refused before anything ran: this isn't a GitHub Actions runner")
  expect(said).toContain("1 fail")
  // Bun's own cache may appear; no CLI, vault, config or harness home does.
  expect(readdirSync(home).filter((n) => n !== ".bun" && n !== ".cache")).toEqual(["bin"])
  expect(readdirSync(join(home, "bin"))).toEqual([])
})
