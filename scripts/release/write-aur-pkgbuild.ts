// Generates Arch Linux AUR PKGBUILD and .SRCINFO files for `candle-harness-bin` from a release's
// SHA256SUMS. Installs /usr/bin/candle-harness from the signed release archive with options=('!strip')
// so makepkg preserves the embedded Bun bundle intact.
//
// Usage:
//   bun scripts/release/write-aur-pkgbuild.ts <version> <dist dir with SHA256SUMS> <out dir> [release repository]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tarballName } from "../release-files"

const VERSION_RE = /^\d+\.\d+\.\d+$/
const SHA256_RE = /^[0-9a-f]{64}$/
const REPO_RE = /^candledottv\/[a-z0-9-]+$/

export interface AurRenderInput {
  version: string
  repository: string
  sha256X64: string
  sha256Arm64: string
}

function validateInput(input: AurRenderInput): void {
  if (!VERSION_RE.test(input.version)) {
    throw new Error(`version must be <major>.<minor>.<patch>, not ${JSON.stringify(input.version)}`)
  }
  if (!REPO_RE.test(input.repository)) {
    throw new Error(`repository must match candledottv/<name>, got ${JSON.stringify(input.repository)}`)
  }
  if (!SHA256_RE.test(input.sha256X64)) {
    throw new Error(`invalid x86_64 SHA-256 checksum: ${JSON.stringify(input.sha256X64)}`)
  }
  if (!SHA256_RE.test(input.sha256Arm64)) {
    throw new Error(`invalid aarch64 SHA-256 checksum: ${JSON.stringify(input.sha256Arm64)}`)
  }
}

/** Extracts Linux x64 and arm64 tarball SHA-256 sums from a release's SHA256SUMS text. */
export function readLinuxTarballSums(sumsText: string, version: string): { sha256X64: string; sha256Arm64: string } {
  if (!VERSION_RE.test(version)) {
    throw new Error(`version must be <major>.<minor>.<patch>, not ${JSON.stringify(version)}`)
  }
  const byName = new Map<string, string>()
  for (const rawLine of sumsText.split("\n")) {
    const line = rawLine.trim()
    if (!line) continue
    const match = /^([0-9a-f]{64})\s+(\S+)$/.exec(line)
    if (match?.[1] && match[2]) byName.set(match[2], match[1])
  }
  const x64Asset = tarballName(version, "linux-x64")
  const arm64Asset = tarballName(version, "linux-arm64")
  const sha256X64 = byName.get(x64Asset)
  const sha256Arm64 = byName.get(arm64Asset)
  if (!sha256X64) throw new Error(`missing SHA-256 for ${x64Asset} in SHA256SUMS`)
  if (!sha256Arm64) throw new Error(`missing SHA-256 for ${arm64Asset} in SHA256SUMS`)
  return { sha256X64, sha256Arm64 }
}

/** Renders the AUR `PKGBUILD` for `candle-harness-bin`. */
export function renderAurPkgbuild(input: AurRenderInput): string {
  validateInput(input)
  return [
    "# Maintainer: Candle <support@candle.tv>",
    "pkgname=candle-harness-bin",
    `pkgver=${input.version}`,
    "pkgrel=1",
    'pkgdesc="Trading terminal for Candle with your coding agent built in"',
    "arch=('x86_64' 'aarch64')",
    'url="https://candle.tv"',
    "license=('MIT')",
    "provides=('candle-harness')",
    "conflicts=('candle-harness')",
    "options=('!strip')",
    `source_x86_64=("https://github.com/${input.repository}/releases/download/v\${pkgver}/candle-harness-\${pkgver}-linux-x64.tar.gz")`,
    `source_aarch64=("https://github.com/${input.repository}/releases/download/v\${pkgver}/candle-harness-\${pkgver}-linux-arm64.tar.gz")`,
    `sha256sums_x86_64=('${input.sha256X64}')`,
    `sha256sums_aarch64=('${input.sha256Arm64}')`,
    "",
    "package() {",
    '  install -Dm755 "${srcdir}/candle-harness" "${pkgdir}/usr/bin/candle-harness"',
    '  install -Dm644 "${srcdir}/LICENSE" "${pkgdir}/usr/share/licenses/${pkgname}/LICENSE"',
    "}",
    "",
  ].join("\n")
}

/** Renders `.SRCINFO` matching `makepkg --printsrcinfo` for `candle-harness-bin`. */
export function renderAurSrcinfo(input: AurRenderInput): string {
  validateInput(input)
  const x64Url = `https://github.com/${input.repository}/releases/download/v${input.version}/${tarballName(input.version, "linux-x64")}`
  const arm64Url = `https://github.com/${input.repository}/releases/download/v${input.version}/${tarballName(input.version, "linux-arm64")}`
  return [
    "pkgbase = candle-harness-bin",
    "\tpkgdesc = Trading terminal for Candle with your coding agent built in",
    `\tpkgver = ${input.version}`,
    "\tpkgrel = 1",
    "\turl = https://candle.tv",
    "\tarch = x86_64",
    "\tarch = aarch64",
    "\tlicense = MIT",
    "\tprovides = candle-harness",
    "\tconflicts = candle-harness",
    "\toptions = !strip",
    `\tsource_x86_64 = ${x64Url}`,
    `\tsha256sums_x86_64 = ${input.sha256X64}`,
    `\tsource_aarch64 = ${arm64Url}`,
    `\tsha256sums_aarch64 = ${input.sha256Arm64}`,
    "",
    "pkgname = candle-harness-bin",
    "",
  ].join("\n")
}

/** Reads `SHA256SUMS` from `distDir` and writes `PKGBUILD` and `.SRCINFO` into `outDir`. */
export function writeAurFiles(opts: { version: string; distDir: string; outDir: string; repository?: string }): {
  pkgbuild: string
  srcinfo: string
} {
  const repository = opts.repository ?? "candledottv/harness"
  const sumsText = readFileSync(join(opts.distDir, "SHA256SUMS"), "utf8")
  const { sha256X64, sha256Arm64 } = readLinuxTarballSums(sumsText, opts.version)
  const input: AurRenderInput = { version: opts.version, repository, sha256X64, sha256Arm64 }
  const pkgbuild = renderAurPkgbuild(input)
  const srcinfo = renderAurSrcinfo(input)
  mkdirSync(opts.outDir, { recursive: true })
  writeFileSync(join(opts.outDir, "PKGBUILD"), pkgbuild)
  writeFileSync(join(opts.outDir, ".SRCINFO"), srcinfo)
  return { pkgbuild, srcinfo }
}

if (import.meta.main) {
  const [version, distDir, outDir, repository = "candledottv/harness"] = process.argv.slice(2)
  if (!version || !distDir || !outDir) {
    console.error("usage: bun scripts/release/write-aur-pkgbuild.ts <version> <dist dir> <out dir> [release repository]")
    process.exit(2)
  }
  writeAurFiles({ version, distDir, outDir, repository })
  console.log(`wrote PKGBUILD and .SRCINFO for candle-harness-bin ${version} into ${outDir}`)
}
