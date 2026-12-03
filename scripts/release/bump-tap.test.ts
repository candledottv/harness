import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { PLATFORMS, tarballName } from "../release-files"

const SCRIPT = join(import.meta.dir, "bump-tap.sh")
const VERSION = "0.7.2"
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** Distinct 64-hex checksum per platform so a swapped placeholder fails immediately. */
const sumFor = (platform: string) =>
  Buffer.from(platform)
    .toString("hex")
    .padEnd(64, "0")
    .slice(0, 64)

function makeDist(omit?: string): string {
  const dist = mkdtempSync(join(tmpdir(), "chrn-tap-dist-"))
  dirs.push(dist)
  const lines = PLATFORMS.filter((p) => p !== omit).map((p) => `${sumFor(p)}  ${tarballName(VERSION, p)}`)
  writeFileSync(join(dist, "SHA256SUMS"), `${lines.join("\n")}\n`)
  return dist
}

function makeTap(): string {
  const tap = mkdtempSync(join(tmpdir(), "chrn-tap-"))
  dirs.push(tap)
  const git = (...args: string[]) => spawnSync("git", args, { cwd: tap, encoding: "utf8" })
  git("init", "-q", "-b", "main")
  git("config", "user.email", "test@example.invalid")
  git("config", "user.name", "test")
  writeFileSync(join(tap, "README.md"), "tap\n")
  git("add", "README.md")
  git("commit", "-qm", "init")
  return tap
}

function runBump(dist: string, tap: string, repository: string | null = "candledottv/harness") {
  const args = [SCRIPT, VERSION, dist, tap, ...(repository === null ? [] : [repository])]
  return spawnSync("bash", args, { encoding: "utf8" })
}

test("writes Formula/candle-harness.rb with on_macos + on_linux checksums and commits it", () => {
  const dist = makeDist()
  const tap = makeTap()
  runBump(dist, tap)

  const formula = readFileSync(join(tap, "Formula", "candle-harness.rb"), "utf8")
  expect(formula).not.toContain("__SHA_")
  expect(formula).not.toContain("__VERSION__")
  expect(formula).not.toContain("__RELEASE_REPOSITORY__")
  expect(formula).toContain("class CandleHarness < Formula")
  expect(formula).toContain(`version "${VERSION}"`)
  expect(formula).toContain("on_macos do")
  expect(formula).toContain("depends_on macos: :ventura")
  expect(formula).toContain("on_linux do")
  expect(formula).toContain('bin.install "candle-harness"')
  for (const platform of PLATFORMS) {
    expect(formula).toContain(
      `url "https://github.com/candledottv/harness/releases/download/v${VERSION}/${tarballName(VERSION, platform)}"\n      sha256 "${sumFor(platform)}"`,
    )
  }

  const log = spawnSync("git", ["log", "-1", "--pretty=%s"], { cwd: tap, encoding: "utf8" })
  expect(log.stdout.trim()).toBe(`candle-harness ${VERSION}`)
  const named = spawnSync("git", ["show", "--stat", "--pretty=", "HEAD"], { cwd: tap, encoding: "utf8" })
  expect(named.stdout).toContain("Formula/candle-harness.rb")

  // Re-running with the same version exits 0 cleanly without pushing or duplicating commits.
  const second = runBump(dist, tap)
  expect(second.status).toBe(0)
  expect(second.stdout).toContain(`formula already at ${VERSION}`)
})

test("a tarball missing from SHA256SUMS exits 1 and writes no formula", () => {
  const dist = makeDist("linux-arm64")
  const tap = makeTap()
  mkdirSync(join(tap, "Formula"), { recursive: true })
  const res = runBump(dist, tap)
  expect(res.status).toBe(1)
  expect(res.stderr).toContain(tarballName(VERSION, "linux-arm64"))
  expect(existsSync(join(tap, "Formula", "candle-harness.rb"))).toBe(false)
  const log = spawnSync("git", ["log", "-1", "--pretty=%s"], { cwd: tap, encoding: "utf8" })
  expect(log.stdout.trim()).toBe("init")
})

test("a missing or foreign release repository exits 1 and writes no formula", () => {
  for (const repository of [null, "", "someone/harness", "candledottv/harness|x"]) {
    const dist = makeDist()
    const tap = makeTap()
    const res = runBump(dist, tap, repository)
    expect(res.status).toBe(1)
    expect(existsSync(join(tap, "Formula", "candle-harness.rb"))).toBe(false)
  }
})
