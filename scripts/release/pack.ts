// Packs deterministic .tar.gz archives, .deb packages, and .rpm packages from compiled release binaries.
// Compiled Bun binaries embed their JS bundle in the executable trailer, so both .deb and .rpm preserve
// the binary byte-for-byte without stripping.
import { spawnSync } from "node:child_process"
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  binaryName,
  debName,
  LINUX_DEB_ARCHES,
  LINUX_RPM_ARCHES,
  PLATFORMS,
  rpmName,
  tarballName,
  type DebArch,
  type RpmArch,
} from "../release-files"

const VERSION_RE = /^\d+\.\d+\.\d+$/

function assertPlainVersion(version: string): void {
  if (!VERSION_RE.test(version)) throw new Error(`version must be <major>.<minor>.<patch>, not ${JSON.stringify(version)}`)
}

let cachedGnuTar: boolean | undefined
function isGnuTar(): boolean {
  if (cachedGnuTar !== undefined) return cachedGnuTar
  const probe = spawnSync("tar", ["--version"], { encoding: "utf8" })
  cachedGnuTar = probe.status === 0 && probe.stdout.includes("GNU tar")
  return cachedGnuTar
}

/** Creates a deterministic .tar.gz archive from `entries` inside `cwd` (zero mtime, root owner, gzip -n). */
export function createDeterministicTarGz(cwd: string, entries: readonly string[]): Uint8Array {
  const tarArgs = isGnuTar()
    ? ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-cf", "-", "-C", cwd, ...entries]
    : ["-cf", "-", "-C", cwd, ...entries]
  const tar = spawnSync("tar", tarArgs, { maxBuffer: 512 * 1024 * 1024 })
  if (tar.status !== 0) {
    throw new Error(`tar failed (exit ${tar.status}): ${tar.stderr.toString("utf8").trim()}`)
  }
  const gzip = spawnSync("gzip", ["-n", "-c"], { input: tar.stdout, maxBuffer: 512 * 1024 * 1024 })
  if (gzip.status !== 0) {
    throw new Error(`gzip failed (exit ${gzip.status}): ${gzip.stderr.toString("utf8").trim()}`)
  }
  return new Uint8Array(gzip.stdout)
}

/** Packs one platform binary + LICENSE into a deterministic `candle-harness-<version>-<platform>.tar.gz`. */
export function packTarball(opts: { binaryPath: string; licensePath: string; outPath: string }): void {
  const stage = mkdtempSync(join(tmpdir(), "chrn-tar-"))
  try {
    const bin = join(stage, "candle-harness")
    const lic = join(stage, "LICENSE")
    copyFileSync(opts.binaryPath, bin)
    chmodSync(bin, 0o755)
    copyFileSync(opts.licensePath, lic)
    chmodSync(lic, 0o644)
    writeFileSync(opts.outPath, createDeterministicTarGz(stage, ["candle-harness", "LICENSE"]))
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/** Debian `control` metadata for `candle-harness`. */
export function renderDebControl(opts: { version: string; arch: DebArch; installedSizeKb: number }): string {
  assertPlainVersion(opts.version)
  if (opts.arch !== "amd64" && opts.arch !== "arm64") {
    throw new Error(`unsupported Debian architecture: ${String(opts.arch)}`)
  }
  if (!Number.isInteger(opts.installedSizeKb) || opts.installedSizeKb < 1) {
    throw new Error(`installedSizeKb must be a positive integer, got ${opts.installedSizeKb}`)
  }
  return [
    "Package: candle-harness",
    `Version: ${opts.version}`,
    "Section: utils",
    "Priority: optional",
    `Architecture: ${opts.arch}`,
    "Maintainer: Candle <support@candle.tv>",
    "Homepage: https://candle.tv",
    `Installed-Size: ${opts.installedSizeKb}`,
    "Recommends: candle",
    "Description: Trading terminal for Candle with your coding agent built in",
    " Candle Harness is a terminal UI and local core daemon for Candle,",
    " bringing your coding agent together with live market feeds, trade cards,",
    " triggers, and bots.",
    "",
  ].join("\n")
}

/** Encodes a deterministic GNU `ar` archive (used as the outer container for Debian .deb packages). */
export function buildArArchive(entries: readonly { name: string; data: Uint8Array; mode?: number }[]): Uint8Array {
  const magic = Buffer.from("!<arch>\n", "ascii")
  const chunks: Uint8Array[] = [magic]
  const pad = (value: string, width: number) => {
    if (value.length > width) throw new Error(`ar header field ${JSON.stringify(value)} exceeds ${width} bytes`)
    return value.padEnd(width, " ")
  }
  for (const entry of entries) {
    const mode = (entry.mode ?? 0o100644).toString(8)
    const header =
      pad(entry.name, 16) +
      pad("0", 12) +
      pad("0", 6) +
      pad("0", 6) +
      pad(mode, 8) +
      pad(String(entry.data.byteLength), 10) +
      "`\n"
    chunks.push(Buffer.from(header, "ascii"))
    chunks.push(entry.data)
    if (entry.data.byteLength % 2 === 1) chunks.push(Buffer.from("\n", "ascii"))
  }
  return new Uint8Array(Buffer.concat(chunks))
}

/**
 * Packs a deterministic Debian `.deb` installing `/usr/bin/candle-harness` and copyright metadata.
 * Uses GNU `ar` + deterministic tar.gz archives so builds work identically across Linux/macOS and
 * never strip the compiled Bun binary.
 */
export function packDeb(opts: { binaryPath: string; licensePath: string; version: string; arch: DebArch; outPath: string }): void {
  assertPlainVersion(opts.version)
  const stage = mkdtempSync(join(tmpdir(), "chrn-deb-"))
  try {
    const controlDir = join(stage, "control")
    const dataDir = join(stage, "data")
    mkdirSync(controlDir, { recursive: true })
    mkdirSync(join(dataDir, "usr", "bin"), { recursive: true })
    mkdirSync(join(dataDir, "usr", "share", "doc", "candle-harness"), { recursive: true })

    const binDest = join(dataDir, "usr", "bin", "candle-harness")
    const licDest = join(dataDir, "usr", "share", "doc", "candle-harness", "copyright")
    copyFileSync(opts.binaryPath, binDest)
    chmodSync(binDest, 0o755)
    copyFileSync(opts.licensePath, licDest)
    chmodSync(licDest, 0o644)

    const installedSizeKb = Math.max(1, Math.ceil((statSync(binDest).size + statSync(licDest).size) / 1024))
    const controlFile = join(controlDir, "control")
    writeFileSync(controlFile, renderDebControl({ version: opts.version, arch: opts.arch, installedSizeKb }))
    chmodSync(controlFile, 0o644)

    const controlTarGz = createDeterministicTarGz(controlDir, ["./control"])
    const dataTarGz = createDeterministicTarGz(dataDir, ["./usr"])
    const deb = buildArArchive([
      { name: "debian-binary", data: Buffer.from("2.0\n", "ascii") },
      { name: "control.tar.gz", data: controlTarGz },
      { name: "data.tar.gz", data: dataTarGz },
    ])
    writeFileSync(opts.outPath, deb)
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

/**
 * RPM `.spec` file for `candle-harness`.
 * Disables binary stripping, debuginfo extraction, and ELF auto-requires so cross-arch builds
 * preserve the compiled Bun executable's embedded bundle intact.
 */
export function renderRpmSpec(opts: { version: string }): string {
  assertPlainVersion(opts.version)
  return [
    "%define _build_id_links none",
    "%define debug_package %{nil}",
    "%define __strip /bin/true",
    "%define __os_install_post %{nil}",
    "%define source_date_epoch_from_changelog 0",
    "%define clamp_mtime_to_source_date_epoch 1",
    "%define use_source_date_epoch_as_buildtime 1",
    "",
    "Name:           candle-harness",
    `Version:        ${opts.version}`,
    "Release:        1",
    "Summary:        Trading terminal for Candle with your coding agent built in",
    "License:        MIT",
    "URL:            https://candle.tv",
    "AutoReqProv:    no",
    "",
    "%description",
    "Candle Harness is a terminal UI and local core daemon for Candle,",
    "bringing your coding agent together with live market feeds, trade cards,",
    "triggers, and bots.",
    "",
    "%install",
    'install -D -m 0755 "%{binary_path}" "%{buildroot}/usr/bin/candle-harness"',
    'install -D -m 0644 "%{license_path}" "%{buildroot}/usr/share/licenses/candle-harness/LICENSE"',
    "",
    "%files",
    "%attr(0755, root, root) /usr/bin/candle-harness",
    "%license /usr/share/licenses/candle-harness/LICENSE",
    "",
  ].join("\n")
}

/** Packs an RPM package for `x86_64` or `aarch64` via `rpmbuild`. */
export function packRpm(opts: {
  binaryPath: string
  licensePath: string
  version: string
  arch: RpmArch
  outPath: string
  rpmbuildBin?: string
}): void {
  assertPlainVersion(opts.version)
  if (opts.arch !== "x86_64" && opts.arch !== "aarch64") {
    throw new Error(`unsupported RPM architecture: ${String(opts.arch)}`)
  }
  const rpmbuild = opts.rpmbuildBin ?? "rpmbuild"
  const topdir = mkdtempSync(join(tmpdir(), "chrn-rpm-"))
  try {
    for (const sub of ["BUILD", "BUILDROOT", "RPMS", "SOURCES", "SPECS", "SRPMS"]) {
      mkdirSync(join(topdir, sub), { recursive: true })
    }
    const specPath = join(topdir, "SPECS", "candle-harness.spec")
    writeFileSync(specPath, renderRpmSpec({ version: opts.version }))
    const expectedName = rpmName(opts.version, opts.arch)
    const result = spawnSync(
      rpmbuild,
      [
        "-bb",
        "--target",
        `${opts.arch}-linux`,
        "--define",
        `_topdir ${topdir}`,
        "--define",
        `binary_path ${resolve(opts.binaryPath)}`,
        "--define",
        `license_path ${resolve(opts.licensePath)}`,
        "--define",
        "_rpmfilename %%{NAME}-%%{VERSION}-%%{RELEASE}.%%{ARCH}.rpm",
        specPath,
      ],
      {
        encoding: "utf8",
        env: { ...process.env, SOURCE_DATE_EPOCH: "0" },
      },
    )
    if (result.status !== 0) {
      const detail = `${result.stdout}${result.stderr}`.trim()
      throw new Error(`${rpmbuild} failed for ${opts.arch} (exit ${result.status ?? "unknown"}): ${detail}`)
    }
    copyFileSync(join(topdir, "RPMS", expectedName), opts.outPath)
  } finally {
    rmSync(topdir, { recursive: true, force: true })
  }
}

/** Packs all deterministic .tar.gz, .deb, and .rpm release artifacts into `dir`. */
export function packReleasePackages(dir: string, version: string, opts: { licensePath: string; rpmbuildBin?: string }): void {
  assertPlainVersion(version)
  for (const platform of PLATFORMS) {
    packTarball({
      binaryPath: join(dir, binaryName(platform)),
      licensePath: opts.licensePath,
      outPath: join(dir, tarballName(version, platform)),
    })
  }
  for (const { platform, debArch } of LINUX_DEB_ARCHES) {
    packDeb({
      binaryPath: join(dir, binaryName(platform)),
      licensePath: opts.licensePath,
      version,
      arch: debArch,
      outPath: join(dir, debName(version, debArch)),
    })
  }
  for (const { platform, rpmArch } of LINUX_RPM_ARCHES) {
    packRpm({
      binaryPath: join(dir, binaryName(platform)),
      licensePath: opts.licensePath,
      version,
      arch: rpmArch,
      outPath: join(dir, rpmName(version, rpmArch)),
      ...(opts.rpmbuildBin ? { rpmbuildBin: opts.rpmbuildBin } : {}),
    })
  }
}
