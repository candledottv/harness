import { afterEach, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { tarballName } from "../release-files"
import { readLinuxTarballSums, renderAurPkgbuild, renderAurSrcinfo, writeAurFiles } from "./write-aur-pkgbuild"

const SCRIPT = join(import.meta.dir, "write-aur-pkgbuild.ts")
const SHA_X64 = "a".repeat(64)
const SHA_ARM64 = "b".repeat(64)
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

test("renders PKGBUILD and .SRCINFO with !strip, /usr/bin/candle-harness, and matching sha256sums", () => {
  const input = { version: "0.7.2", repository: "candledottv/harness", sha256X64: SHA_X64, sha256Arm64: SHA_ARM64 }
  const pkgbuild = renderAurPkgbuild(input)
  const srcinfo = renderAurSrcinfo(input)

  expect(pkgbuild).toContain("pkgname=candle-harness-bin\n")
  expect(pkgbuild).toContain("pkgver=0.7.2\n")
  expect(pkgbuild).toContain("options=('!strip')\n")
  expect(pkgbuild).toContain("provides=('candle-harness')\n")
  expect(pkgbuild).toContain("conflicts=('candle-harness')\n")
  expect(pkgbuild).toContain(`sha256sums_x86_64=('${SHA_X64}')`)
  expect(pkgbuild).toContain(`sha256sums_aarch64=('${SHA_ARM64}')`)
  expect(pkgbuild).toContain('install -Dm755 "${srcdir}/candle-harness" "${pkgdir}/usr/bin/candle-harness"')
  expect(pkgbuild).toContain('install -Dm644 "${srcdir}/LICENSE" "${pkgdir}/usr/share/licenses/${pkgname}/LICENSE"')

  expect(srcinfo).toContain("pkgbase = candle-harness-bin\n")
  expect(srcinfo).toContain("\tpkgver = 0.7.2\n")
  expect(srcinfo).toContain("\toptions = !strip\n")
  expect(srcinfo).toContain(`\tsource_x86_64 = https://github.com/candledottv/harness/releases/download/v0.7.2/${tarballName("0.7.2", "linux-x64")}\n`)
  expect(srcinfo).toContain(`\tsha256sums_x86_64 = ${SHA_X64}\n`)
  expect(srcinfo).toContain(`\tsource_aarch64 = https://github.com/candledottv/harness/releases/download/v0.7.2/${tarballName("0.7.2", "linux-arm64")}\n`)
  expect(srcinfo).toContain(`\tsha256sums_aarch64 = ${SHA_ARM64}\n`)

  if (Bun.which("makepkg")) {
    const dir = tempDir("chrn-aur-makepkg-")
    writeFileSync(join(dir, "PKGBUILD"), pkgbuild)
    const generated = spawnSync("makepkg", ["--printsrcinfo"], { cwd: dir, encoding: "utf8" })
    expect(generated.status).toBe(0)
    expect(srcinfo).toBe(generated.stdout)
  }
})

test("writes PKGBUILD and .SRCINFO from SHA256SUMS via helper and CLI", () => {
  const dist = tempDir("chrn-aur-dist-")
  const out = tempDir("chrn-aur-out-")
  writeFileSync(
    join(dist, "SHA256SUMS"),
    `${SHA_X64}  ${tarballName("1.4.0", "linux-x64")}\n${SHA_ARM64}  ${tarballName("1.4.0", "linux-arm64")}\n`,
  )
  const written = writeAurFiles({ version: "1.4.0", distDir: dist, outDir: out })
  expect(readFileSync(join(out, "PKGBUILD"), "utf8")).toBe(written.pkgbuild)
  expect(readFileSync(join(out, ".SRCINFO"), "utf8")).toBe(written.srcinfo)

  const cliOut = tempDir("chrn-aur-cli-")
  const run = spawnSync("bun", [SCRIPT, "1.4.0", dist, cliOut, "candledottv/harness"], { encoding: "utf8" })
  expect(run.status).toBe(0)
  expect(readFileSync(join(cliOut, "PKGBUILD"), "utf8")).toBe(written.pkgbuild)
  expect(readFileSync(join(cliOut, ".SRCINFO"), "utf8")).toBe(written.srcinfo)
})

test("refuses missing checksums, bad versions, or foreign repositories", () => {
  expect(() => readLinuxTarballSums(`${SHA_X64}  ${tarballName("1.4.0", "linux-x64")}\n`, "1.4.0")).toThrow("linux-arm64")
  expect(() => renderAurPkgbuild({ version: "v1.4.0", repository: "candledottv/harness", sha256X64: SHA_X64, sha256Arm64: SHA_ARM64 })).toThrow()
  expect(() => renderAurPkgbuild({ version: "1.4.0", repository: "someone/harness", sha256X64: SHA_X64, sha256Arm64: SHA_ARM64 })).toThrow()
  expect(() => renderAurPkgbuild({ version: "1.4.0", repository: "candledottv/harness", sha256X64: "short", sha256Arm64: SHA_ARM64 })).toThrow()
})
