import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { debName, pacmanName, rpmName, type PacmanArch } from "../release-files"
import { createDeterministicTarZst, packDeb, packPacman } from "./pack"

const ROOT = join(import.meta.dir, "..", "..")
const SCRIPT = join(ROOT, "scripts", "release", "publish-linux-repo.sh")
const LICENSE = join(ROOT, "LICENSE")
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

const sha256 = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex")

/** Builds a minimal valid Arch `.pkg.tar.zst` for a sibling product (e.g. `candle`, `candle-desktop`). */
function makeSiblingPacmanPkg(opts: {
  pkgname: string
  version: string
  arch: PacmanArch
  binName: string
  outPath: string
}): void {
  const stage = tempDir("chrn-sibling-pkg-")
  mkdirSync(join(stage, "usr", "bin"), { recursive: true })
  const binPath = join(stage, "usr", "bin", opts.binName)
  const payload = `#!/bin/sh\necho ${opts.pkgname} ${opts.version}\n`
  writeFileSync(binPath, payload, { mode: 0o755 })
  const pkginfo = [
    `pkgname = ${opts.pkgname}`,
    `pkgbase = ${opts.pkgname}`,
    `pkgver = ${opts.version}-1`,
    `pkgdesc = ${opts.pkgname} sibling package`,
    "url = https://candle.tv",
    "builddate = 0",
    "packager = Candle <support@candle.tv>",
    `size = ${Buffer.byteLength(payload)}`,
    `arch = ${opts.arch}`,
    "license = MIT",
    "",
  ].join("\n")
  writeFileSync(join(stage, ".PKGINFO"), pkginfo, { mode: 0o644 })
  writeFileSync(opts.outPath, createDeterministicTarZst(stage, [".PKGINFO", "usr"]))
}

/** Builds a release dist folder containing all 6 candle-harness Linux packages for `version`. */
function makeHarnessDist(version: string): string {
  const dist = tempDir("chrn-publish-dist-")
  const binX64 = join(dist, "bin-x64")
  const binArm64 = join(dist, "bin-arm64")
  writeFileSync(binX64, `#!/bin/sh\necho candle-harness ${version} x64\n`, { mode: 0o755 })
  writeFileSync(binArm64, `#!/bin/sh\necho candle-harness ${version} arm64\n`, { mode: 0o755 })

  packDeb({ binaryPath: binX64, licensePath: LICENSE, version, arch: "amd64", outPath: join(dist, debName(version, "amd64")) })
  packDeb({ binaryPath: binArm64, licensePath: LICENSE, version, arch: "arm64", outPath: join(dist, debName(version, "arm64")) })
  writeFileSync(join(dist, rpmName(version, "x86_64")), `rpm-x86_64-${version}\n`)
  writeFileSync(join(dist, rpmName(version, "aarch64")), `rpm-aarch64-${version}\n`)
  packPacman({
    binaryPath: binX64,
    licensePath: LICENSE,
    version,
    arch: "x86_64",
    outPath: join(dist, pacmanName(version, "x86_64")),
  })
  packPacman({
    binaryPath: binArm64,
    licensePath: LICENSE,
    version,
    arch: "aarch64",
    outPath: join(dist, pacmanName(version, "aarch64")),
  })
  return dist
}

describe("publish-linux-repo.sh", () => {
  test("passes bash syntax check", () => {
    const check = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" })
    expect(check.status).toBe(0)
  })

  test("exits 0 with notice when PKG_R2_BUCKET or PKG_GPG_PRIVATE_KEY is unset", () => {
    const dist = makeHarnessDist("0.7.10")
    const env = { ...process.env }
    delete env.PKG_R2_BUCKET
    delete env.PKG_GPG_PRIVATE_KEY
    delete env.PKG_R2_ENDPOINT
    const res = spawnSync("bash", [SCRIPT, "0.7.10", dist], { encoding: "utf8", env })
    expect(res.status).toBe(0)
    expect(res.stdout).toContain("skipping static APT/RPM/Arch repo publish")
  })

  test("rejects invalid versions and missing packages", () => {
    const dist = tempDir("chrn-empty-dist-")
    const badVer = spawnSync("bash", [SCRIPT, "v0.7.10", dist, "--stage-only", tempDir("chrn-stage-")], { encoding: "utf8" })
    expect(badVer.status).not.toBe(0)
    expect(badVer.stderr).toContain("version must be X.Y.Z")

    const missing = spawnSync("bash", [SCRIPT, "0.7.10", dist, "--stage-only", tempDir("chrn-stage-")], { encoding: "utf8" })
    expect(missing.status).not.toBe(0)
    expect(missing.stderr).toContain("missing package")
  })

  test("--stage-only stages candle-harness packages, setup scripts, and merged Arch DBs without wiping sibling packages", () => {
    const version = "0.7.10"
    const dist = makeHarnessDist(version)
    const stage = tempDir("chrn-stage-merged-")

    // Pre-populate sibling packages from candledottv/cli and candledottv/candle-desktop,
    // plus an older candle-harness version (0.7.2) to verify multi-product preservation and version selection.
    mkdirSync(join(stage, "apt", "pool", "main", "c", "candle"), { recursive: true })
    mkdirSync(join(stage, "apt", "pool", "main", "c", "candle-desktop"), { recursive: true })
    mkdirSync(join(stage, "rpm", "x86_64"), { recursive: true })
    mkdirSync(join(stage, "rpm", "aarch64"), { recursive: true })
    mkdirSync(join(stage, "arch", "x86_64"), { recursive: true })
    mkdirSync(join(stage, "arch", "aarch64"), { recursive: true })

    const siblingDebCli = join(stage, "apt", "pool", "main", "c", "candle", "candle-0.13.62-amd64.deb")
    const siblingDebDesktop = join(stage, "apt", "pool", "main", "c", "candle-desktop", "candle-desktop_0.1.5_amd64.deb")
    const siblingRpmCli = join(stage, "rpm", "x86_64", "candle-0.13.62-x86_64.rpm")
    const siblingRpmDesktop = join(stage, "rpm", "x86_64", "candle-desktop-0.1.5-1.x86_64.rpm")
    writeFileSync(siblingDebCli, "cli-deb-bytes\n")
    writeFileSync(siblingDebDesktop, "desktop-deb-bytes\n")
    writeFileSync(siblingRpmCli, "cli-rpm-bytes\n")
    writeFileSync(siblingRpmDesktop, "desktop-rpm-bytes\n")

    const siblingArchCliX64 = join(stage, "arch", "x86_64", "candle-0.13.62-1-x86_64.pkg.tar.zst")
    const siblingArchDesktopX64 = join(stage, "arch", "x86_64", "candle-desktop-0.1.5-1-x86_64.pkg.tar.zst")
    const olderHarnessX64 = join(stage, "arch", "x86_64", "candle-harness-0.7.2-1-x86_64.pkg.tar.zst")
    const siblingArchCliArm64 = join(stage, "arch", "aarch64", "candle-0.13.62-1-aarch64.pkg.tar.zst")

    makeSiblingPacmanPkg({ pkgname: "candle", version: "0.13.62", arch: "x86_64", binName: "candle", outPath: siblingArchCliX64 })
    makeSiblingPacmanPkg({
      pkgname: "candle-desktop",
      version: "0.1.5",
      arch: "x86_64",
      binName: "candle-desktop",
      outPath: siblingArchDesktopX64,
    })
    makeSiblingPacmanPkg({
      pkgname: "candle-harness",
      version: "0.7.2",
      arch: "x86_64",
      binName: "candle-harness",
      outPath: olderHarnessX64,
    })
    makeSiblingPacmanPkg({ pkgname: "candle", version: "0.13.62", arch: "aarch64", binName: "candle", outPath: siblingArchCliArm64 })

    // Simulate an existing binary detached .sig on the sibling candle package to verify %PGPSIG% embedding.
    const fakeSigBytes = Buffer.from([0x89, 0x01, 0x02, 0x03, 0x04, 0x05])
    writeFileSync(`${siblingArchCliX64}.sig`, fakeSigBytes)

    const run = spawnSync("bash", [SCRIPT, version, dist, "--stage-only", stage], { encoding: "utf8" })
    expect(run.status).toBe(0)
    expect(run.stdout).toContain(`staged APT, RPM, and Arch repository assets for candle-harness ${version}`)

    // All pre-existing sibling packages remain untouched.
    expect(readFileSync(siblingDebCli, "utf8")).toBe("cli-deb-bytes\n")
    expect(readFileSync(siblingDebDesktop, "utf8")).toBe("desktop-deb-bytes\n")
    expect(readFileSync(siblingRpmCli, "utf8")).toBe("cli-rpm-bytes\n")
    expect(readFileSync(siblingRpmDesktop, "utf8")).toBe("desktop-rpm-bytes\n")
    expect(existsSync(siblingArchCliX64)).toBe(true)
    expect(existsSync(siblingArchDesktopX64)).toBe(true)
    expect(existsSync(olderHarnessX64)).toBe(true)
    expect(existsSync(siblingArchCliArm64)).toBe(true)

    // New candle-harness packages are staged in the shared repository layout.
    const stagedDebAmd64 = join(stage, "apt", "pool", "main", "c", "candle-harness", debName(version, "amd64"))
    const stagedDebArm64 = join(stage, "apt", "pool", "main", "c", "candle-harness", debName(version, "arm64"))
    const stagedRpmX64 = join(stage, "rpm", "x86_64", rpmName(version, "x86_64"))
    const stagedRpmArm64 = join(stage, "rpm", "aarch64", rpmName(version, "aarch64"))
    const stagedArchX64 = join(stage, "arch", "x86_64", pacmanName(version, "x86_64"))
    const stagedArchArm64 = join(stage, "arch", "aarch64", pacmanName(version, "aarch64"))
    for (const p of [stagedDebAmd64, stagedDebArm64, stagedRpmX64, stagedRpmArm64, stagedArchX64, stagedArchArm64]) {
      expect(existsSync(p)).toBe(true)
    }

    // Setup scripts and repo configs are written with expected shared URLs and permissions.
    const aptSetup = readFileSync(join(stage, "apt", "setup.sh"), "utf8")
    expect(aptSetup).toContain("https://pkg.candle.tv/apt/candle-archive-keyring.gpg")
    expect(statSync(join(stage, "apt", "setup.sh")).mode & 0o111).not.toBe(0)

    const rpmRepo = readFileSync(join(stage, "rpm", "candle.repo"), "utf8")
    expect(rpmRepo).toContain("[candle]\n")
    expect(rpmRepo).toContain("baseurl=https://pkg.candle.tv/rpm/$basearch\n")
    expect(rpmRepo).toContain("gpgkey=https://pkg.candle.tv/rpm/RPM-GPG-KEY-candle\n")

    const archSetup = readFileSync(join(stage, "arch", "setup.sh"), "utf8")
    expect(archSetup).toContain("https://pkg.candle.tv/arch/candle-repo.asc")
    expect(archSetup).toContain("pacman-key --add")
    expect(archSetup).toContain("pacman-key --lsign-key")
    expect(archSetup).toContain("[candle]")
    expect(archSetup).toContain("SigLevel = Required DatabaseOptional")
    expect(archSetup).toContain("Server = https://pkg.candle.tv/arch/$arch")
    expect(statSync(join(stage, "arch", "setup.sh")).mode & 0o111).not.toBe(0)
    for (const scriptPath of [join(stage, "apt", "setup.sh"), join(stage, "rpm", "setup.sh"), join(stage, "arch", "setup.sh")]) {
      expect(spawnSync("bash", ["-n", scriptPath], { encoding: "utf8" }).status).toBe(0)
    }

    // Verify merged Arch x86_64 pacman DBs contain all 3 products and pick 0.7.10 over 0.7.2.
    const dbTarGzX64 = join(stage, "arch", "x86_64", "candle.db.tar.gz")
    const dbX64 = join(stage, "arch", "x86_64", "candle.db")
    const filesTarGzX64 = join(stage, "arch", "x86_64", "candle.files.tar.gz")
    const filesX64 = join(stage, "arch", "x86_64", "candle.files")
    expect(sha256(dbX64)).toBe(sha256(dbTarGzX64))
    expect(sha256(filesX64)).toBe(sha256(filesTarGzX64))

    const dbListX64 = spawnSync("tar", ["-tzf", dbTarGzX64], { encoding: "utf8" })
    expect(dbListX64.status).toBe(0)
    const dbEntriesX64 = dbListX64.stdout.trim().split("\n")
    for (const e of dbEntriesX64) expect(e.startsWith("./")).toBe(false)
    expect(dbEntriesX64).toContain("candle-0.13.62-1/desc")
    expect(dbEntriesX64).toContain("candle-desktop-0.1.5-1/desc")
    expect(dbEntriesX64).toContain(`candle-harness-${version}-1/desc`)
    expect(dbEntriesX64).not.toContain("candle-harness-0.7.2-1/desc")

    const harnessDesc = spawnSync("tar", ["-xOzf", dbTarGzX64, `candle-harness-${version}-1/desc`], { encoding: "utf8" })
    expect(harnessDesc.status).toBe(0)
    expect(harnessDesc.stdout).toContain(`%FILENAME%\n${pacmanName(version, "x86_64")}\n`)
    expect(harnessDesc.stdout).toContain("%NAME%\ncandle-harness\n")
    expect(harnessDesc.stdout).toContain(`%VERSION%\n${version}-1\n`)
    expect(harnessDesc.stdout).toContain(`%CSIZE%\n${statSync(stagedArchX64).size}\n`)
    expect(harnessDesc.stdout).toContain(`%SHA256SUM%\n${sha256(stagedArchX64)}\n`)
    expect(harnessDesc.stdout).toContain("%ARCH%\nx86_64\n")

    const cliDesc = spawnSync("tar", ["-xOzf", dbTarGzX64, "candle-0.13.62-1/desc"], { encoding: "utf8" })
    expect(cliDesc.status).toBe(0)
    expect(cliDesc.stdout).toContain(`%PGPSIG%\n${fakeSigBytes.toString("base64")}\n`)

    const harnessFiles = spawnSync("tar", ["-xOzf", filesTarGzX64, `candle-harness-${version}-1/files`], { encoding: "utf8" })
    expect(harnessFiles.status).toBe(0)
    expect(harnessFiles.stdout.startsWith("%FILES%\n")).toBe(true)
    expect(harnessFiles.stdout).toContain("usr/bin/candle-harness\n")
    expect(harnessFiles.stdout).toContain("usr/share/licenses/candle-harness/LICENSE\n")
    expect(harnessFiles.stdout).not.toContain(".PKGINFO")
    expect(harnessFiles.stdout).not.toContain(".MTREE")

    // Verify aarch64 DB also preserves sibling candle alongside candle-harness.
    const dbListArm64 = spawnSync("tar", ["-tzf", join(stage, "arch", "aarch64", "candle.db.tar.gz")], { encoding: "utf8" })
    expect(dbListArm64.status).toBe(0)
    const dbEntriesArm64 = dbListArm64.stdout.trim().split("\n")
    expect(dbEntriesArm64).toContain("candle-0.13.62-1/desc")
    expect(dbEntriesArm64).toContain(`candle-harness-${version}-1/desc`)

    // When real pacman/libalpm is installed, verify it parses the merged candle.db cleanly.
    if (Bun.which("pacman")) {
      const dbpath = tempDir("chrn-pacman-db-")
      mkdirSync(join(dbpath, "sync"), { recursive: true })
      mkdirSync(join(dbpath, "local"), { recursive: true })
      copyFileSync(dbX64, join(dbpath, "sync", "candle.db"))
      const conf = join(dbpath, "pacman.conf")
      writeFileSync(
        conf,
        `[options]\nArchitecture = x86_64\nDBPath = ${dbpath}\nSigLevel = Never\n[candle]\nSigLevel = Never\nServer = file://${stage}/arch/x86_64\n`,
      )
      const sl = spawnSync("pacman", ["--config", conf, "-Sl", "candle"], { encoding: "utf8" })
      expect(sl.status).toBe(0)
      expect(sl.stdout).toContain("candle candle 0.13.62-1")
      expect(sl.stdout).toContain("candle candle-desktop 0.1.5-1")
      expect(sl.stdout).toContain(`candle candle-harness ${version}-1`)
      const si = spawnSync("pacman", ["--config", conf, "-Si", "candle-harness"], { encoding: "utf8" })
      expect(si.status).toBe(0)
      expect(si.stdout).toContain(`Version         : ${version}-1`)
      expect(si.stdout).toContain("Architecture    : x86_64")
    }
  })
})
