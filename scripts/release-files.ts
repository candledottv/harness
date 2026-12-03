// What a release holds besides its binaries: deterministic tarballs, .deb/.rpm/.pkg.tar.zst packages,
// SHA256SUMS and latest.json, written over exactly the release's assets. install.sh reads SHA256SUMS
// and latest.json, and the release workflow signs every file.
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"

/** The platforms a release carries, as install.sh names them from `uname`. */
export const PLATFORMS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const
export type Platform = (typeof PLATFORMS)[number]

/** The Windows binaries a release carries beside them: the desktop app's sidecar, a bare `.exe` install.sh never installs. */
export const WINDOWS_PLATFORMS = ["windows-x64"] as const
/** Every platform a release builds a binary for. */
export const BUILD_PLATFORMS = [...PLATFORMS, ...WINDOWS_PLATFORMS] as const
export type BuildPlatform = (typeof BUILD_PLATFORMS)[number]

/** Linux .deb architecture names paired with their platform binary. */
export const LINUX_DEB_ARCHES = [
  { platform: "linux-x64", debArch: "amd64" },
  { platform: "linux-arm64", debArch: "arm64" },
] as const
export type DebArch = (typeof LINUX_DEB_ARCHES)[number]["debArch"]

/** Linux .rpm architecture names paired with their platform binary. */
export const LINUX_RPM_ARCHES = [
  { platform: "linux-x64", rpmArch: "x86_64" },
  { platform: "linux-arm64", rpmArch: "aarch64" },
] as const
export type RpmArch = (typeof LINUX_RPM_ARCHES)[number]["rpmArch"]

/** Linux Arch pacman architecture names paired with their platform binary. */
export const LINUX_PACMAN_ARCHES = [
  { platform: "linux-x64", pacmanArch: "x86_64" },
  { platform: "linux-arm64", pacmanArch: "aarch64" },
] as const
export type PacmanArch = (typeof LINUX_PACMAN_ARCHES)[number]["pacmanArch"]

export const binaryName = (platform: string) => `candle-harness-${platform}${platform.startsWith("windows-") ? ".exe" : ""}`
export const tarballName = (version: string, platform: string) => `candle-harness-${version}-${platform}.tar.gz`
export const debName = (version: string, debArch: string) => `candle-harness_${version}_${debArch}.deb`
export const rpmName = (version: string, rpmArch: string) => `candle-harness-${version}-1.${rpmArch}.rpm`
export const pacmanName = (version: string, pacmanArch: string) => `candle-harness-${version}-1-${pacmanArch}.pkg.tar.zst`

/**
 * The Bun every release is built with. `bun build --compile` embeds a Bun runtime in each binary, fetched
 * for a cross-compiled target and the compiler itself for the host's, and nothing upstream pins either.
 * So each target's runtime is checked against its SHA-256 here before it's embedded (scripts/runtimes.ts),
 * and the release workflow checks its own bun against the linux-x64 one before running it. Each is the
 * `bin/bun` (`bin/bun.exe` for Windows) of @oven/bun-<os>-<arch>@BUN_VERSION on npm, which is the same file
 * as Oven's GitHub release. The workflow reads these lines with sed: keep each on one line, as written.
 */
export const BUN_VERSION = "1.4.4"
export const BUN_RUNTIMES: Record<BuildPlatform, string> = {
  "darwin-arm64": "0a2237cdcfa0d16ef501d9acca9f0026309ef348bea7393a64e8d1e3609565cc",
  "darwin-x64": "c35307c7d45d65c5a385a58c4a6cb0bb9499e4e626abdee207c177a77ba666ab",
  "linux-arm64": "354c2b049c716aca07b2e5cddb887928ac58950675d1258bb6312083917793b6",
  "linux-x64": "10702245766b225e70bbf6235fd6b47214fd94b4760d00ffaed8ab0df57ac235",
  "windows-x64": "cb1d8e6564e655e49d30cead359750a1cbbd12f42651caa4b62244d7bd93c244",
}

/** The version a release tag names: `v1.2.3` and nothing else, since install.sh pins the signing identity to it. */
export function releaseVersion(tag: string): string {
  const match = /^v(\d+\.\d+\.\d+)$/.exec(tag)
  if (!match?.[1]) throw new Error(`a release tag is v<major>.<minor>.<patch>, not ${JSON.stringify(tag)}`)
  return match[1]
}

/** The core unversioned assets (raw binaries + install.sh). */
export const RELEASE_ASSETS: readonly string[] = [...PLATFORMS.map(binaryName), "install.sh"].sort()

/**
 * Whether a release folder carries the Windows binary. Only an Authenticode-signed one is published, so a
 * release made while the release workflow can't sign has none: not as a file, in SHA256SUMS or in latest.json.
 */
export type WindowsBinary = { windows: boolean }

const releasePlatforms = ({ windows }: WindowsBinary): readonly BuildPlatform[] => (windows ? BUILD_PLATFORMS : PLATFORMS)

/** Every asset a release folder holds for `version` before SHA256SUMS and latest.json are written beside them. */
export function releaseAssets(version: string, binaries: WindowsBinary): string[] {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(`a release version is <major>.<minor>.<patch>, not ${JSON.stringify(version)}`)
  return [
    ...releasePlatforms(binaries).map(binaryName),
    ...PLATFORMS.map((platform) => tarballName(version, platform)),
    ...LINUX_DEB_ARCHES.map(({ debArch }) => debName(version, debArch)),
    ...LINUX_RPM_ARCHES.map(({ rpmArch }) => rpmName(version, rpmArch)),
    ...LINUX_PACMAN_ARCHES.map(({ pacmanArch }) => pacmanName(version, pacmanArch)),
    "install.sh",
  ].sort()
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex")
}

function fileEntry(dir: string, name: string): { name: string; sha256: string; size: number } {
  const path = join(dir, name)
  return { name, sha256: sha256(path), size: statSync(path).size }
}

/**
 * Writes SHA256SUMS (sha256sum's own format) and latest.json into `dir`, which must hold exactly
 * `releaseAssets(version)`: a stray file would be summed, signed and published with the release.
 */
export function writeReleaseFiles(dir: string, version: string, binaries: WindowsBinary): { sums: string; latest: string } {
  const expected = releaseAssets(version, binaries)
  const present = readdirSync(dir).sort()
  if (present.join("\n") !== expected.join("\n")) {
    throw new Error(`${dir} must hold exactly ${expected.join(", ")}; it holds ${present.join(", ") || "nothing"}`)
  }
  const sums = `${expected.map((name) => `${sha256(join(dir, name))}  ${name}`).join("\n")}\n`
  const assets = Object.fromEntries(releasePlatforms(binaries).map((platform) => [platform, fileEntry(dir, binaryName(platform))]))
  const tarballs = Object.fromEntries(PLATFORMS.map((platform) => [platform, fileEntry(dir, tarballName(version, platform))]))
  const packages = {
    deb: Object.fromEntries(LINUX_DEB_ARCHES.map(({ debArch }) => [debArch, fileEntry(dir, debName(version, debArch))])),
    rpm: Object.fromEntries(LINUX_RPM_ARCHES.map(({ rpmArch }) => [rpmArch, fileEntry(dir, rpmName(version, rpmArch))])),
    pacman: Object.fromEntries(LINUX_PACMAN_ARCHES.map(({ pacmanArch }) => [pacmanArch, fileEntry(dir, pacmanName(version, pacmanArch))])),
  }
  const latest = `${JSON.stringify({ version, tag: `v${version}`, assets, tarballs, packages, installer: { name: "install.sh", sha256: sha256(join(dir, "install.sh")) } }, null, 2)}\n`
  writeFileSync(join(dir, "SHA256SUMS"), sums)
  writeFileSync(join(dir, "latest.json"), latest)
  return { sums, latest }
}

// The release workflow's last word on the folder, once it knows whether the Windows binary was signed.
if (import.meta.main) {
  const [dir, version] = process.argv.slice(2)
  if (!dir || !version) throw new Error("usage: bun scripts/release-files.ts <dir> <version> [--windows]")
  process.stdout.write(writeReleaseFiles(dir, version, { windows: process.argv.includes("--windows") }).sums)
}
