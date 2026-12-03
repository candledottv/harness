import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { binaryName, debName, pacmanName, PLATFORMS, rpmName, tarballName } from "../release-files"
import {
  packDeb,
  packPacman,
  packReleasePackages,
  packRpm,
  packTarball,
  renderDebControl,
  renderPacmanMtree,
  renderPacmanPkginfo,
  renderRpmSpec,
} from "./pack"

const ROOT = join(import.meta.dir, "..", "..")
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

/** Parses members of a GNU `ar` archive (`!<arch>\n` + 60-byte ASCII headers). */
function parseAr(bytes: Uint8Array): Map<string, Uint8Array> {
  const magic = Buffer.from(bytes.subarray(0, 8)).toString("ascii")
  expect(magic).toBe("!<arch>\n")
  const out = new Map<string, Uint8Array>()
  let offset = 8
  while (offset < bytes.byteLength) {
    const header = Buffer.from(bytes.subarray(offset, offset + 60)).toString("ascii")
    expect(header.slice(58, 60)).toBe("`\n")
    const name = header.slice(0, 16).trim()
    const size = Number(header.slice(48, 58).trim())
    offset += 60
    out.set(name, bytes.subarray(offset, offset + size))
    offset += size + (size % 2)
  }
  return out
}

describe("deterministic .tar.gz archives", () => {
  test("packs candle-harness (0755) and LICENSE with byte-for-byte identical output across runs", () => {
    const dir = tempDir("chrn-pack-tar-")
    const bin = join(dir, "candle-harness-linux-x64")
    writeFileSync(bin, "#!/bin/sh\necho candle-harness 1.2.3\n", { mode: 0o755 })
    const first = join(dir, "first.tar.gz")
    const second = join(dir, "second.tar.gz")

    packTarball({ binaryPath: bin, licensePath: LICENSE, outPath: first })
    packTarball({ binaryPath: bin, licensePath: LICENSE, outPath: second })

    expect(sha256(first)).toBe(sha256(second))
    const list = spawnSync("tar", ["-tzf", first], { encoding: "utf8" })
    expect(list.status).toBe(0)
    expect(list.stdout.trim().split("\n").sort()).toEqual(["LICENSE", "candle-harness"])
    const verbose = spawnSync("tar", ["-tvzf", first], { encoding: "utf8" })
    expect(verbose.status).toBe(0)
    expect(verbose.stdout).toMatch(/-rwxr-xr-x.*candle-harness/)
  })
})

describe(".deb packaging", () => {
  test("renders Debian control metadata and rejects invalid version or arch", () => {
    const control = renderDebControl({ version: "1.2.3", arch: "amd64", installedSizeKb: 42 })
    expect(control).toContain("Package: candle-harness\n")
    expect(control).toContain("Version: 1.2.3\n")
    expect(control).toContain("Architecture: amd64\n")
    expect(control).toContain("Installed-Size: 42\n")
    expect(control).toContain("Recommends: candle\n")
    expect(() => renderDebControl({ version: "v1.2.3", arch: "amd64", installedSizeKb: 10 })).toThrow()
    expect(() => renderDebControl({ version: "1.2.3", arch: "amd64", installedSizeKb: 0 })).toThrow()
  })

  test("packs a deterministic .deb installing /usr/bin/candle-harness and copyright, verified by dpkg-deb when present", () => {
    const dir = tempDir("chrn-pack-deb-")
    const bin = join(dir, "candle-harness-linux-x64")
    const payload = "#!/bin/sh\necho candle-harness 1.2.3\n"
    writeFileSync(bin, payload, { mode: 0o755 })
    const first = join(dir, debName("1.2.3", "amd64"))
    const second = join(dir, "second.deb")

    packDeb({ binaryPath: bin, licensePath: LICENSE, version: "1.2.3", arch: "amd64", outPath: first })
    packDeb({ binaryPath: bin, licensePath: LICENSE, version: "1.2.3", arch: "amd64", outPath: second })

    expect(sha256(first)).toBe(sha256(second))

    const members = parseAr(readFileSync(first))
    expect([...members.keys()]).toEqual(["debian-binary", "control.tar.gz", "data.tar.gz"])
    expect(Buffer.from(members.get("debian-binary")!).toString("ascii")).toBe("2.0\n")

    const controlTar = join(dir, "control.tar.gz")
    const dataTar = join(dir, "data.tar.gz")
    writeFileSync(controlTar, members.get("control.tar.gz")!)
    writeFileSync(dataTar, members.get("data.tar.gz")!)

    const controlText = spawnSync("tar", ["-xOzf", controlTar, "./control"], { encoding: "utf8" })
    expect(controlText.status).toBe(0)
    expect(controlText.stdout).toContain("Package: candle-harness\nVersion: 1.2.3\n")
    expect(controlText.stdout).toContain("Architecture: amd64\n")

    const dataList = spawnSync("tar", ["-tzf", dataTar], { encoding: "utf8" })
    expect(dataList.status).toBe(0)
    expect(dataList.stdout).toContain("./usr/bin/candle-harness")
    expect(dataList.stdout).toContain("./usr/share/doc/candle-harness/copyright")
    const extractedBin = spawnSync("tar", ["-xOzf", dataTar, "./usr/bin/candle-harness"], { encoding: "utf8" })
    expect(extractedBin.status).toBe(0)
    expect(extractedBin.stdout).toBe(payload)

    if (Bun.which("dpkg-deb")) {
      const info = spawnSync("dpkg-deb", ["--info", first], { encoding: "utf8" })
      expect(info.status).toBe(0)
      expect(info.stdout).toContain("Package: candle-harness")
      expect(info.stdout).toContain("Version: 1.2.3")
      expect(info.stdout).toContain("Architecture: amd64")
      const contents = spawnSync("dpkg-deb", ["--contents", first], { encoding: "utf8" })
      expect(contents.status).toBe(0)
      expect(contents.stdout).toContain("./usr/bin/candle-harness")
    }
  })
})

describe(".rpm packaging", () => {
  test("renders RPM spec with stripping disabled and /usr/bin/candle-harness installed", () => {
    const spec = renderRpmSpec({ version: "1.2.3" })
    expect(spec).toContain("%define __strip /bin/true\n")
    expect(spec).toContain("%define __os_install_post %{nil}\n")
    expect(spec).toContain("%define debug_package %{nil}\n")
    expect(spec).toContain("AutoReqProv:    no\n")
    expect(spec).toContain("Version:        1.2.3\n")
    expect(spec).toContain('install -D -m 0755 "%{binary_path}" "%{buildroot}/usr/bin/candle-harness"')
    expect(spec).toContain("%attr(0755, root, root) /usr/bin/candle-harness")
    expect(() => renderRpmSpec({ version: "bad" })).toThrow()
  })

  test("invokes rpmbuild with target architecture, SOURCE_DATE_EPOCH=0, and copies the built rpm", () => {
    const dir = tempDir("chrn-pack-rpm-")
    const bin = join(dir, "candle-harness-linux-arm64")
    writeFileSync(bin, "#!/bin/sh\necho ok\n", { mode: 0o755 })
    const log = join(dir, "rpmbuild.log")
    const fakeRpmbuild = join(dir, "fake-rpmbuild")
    writeFileSync(
      fakeRpmbuild,
      `#!/usr/bin/env bash
set -euo pipefail
echo "EPOCH=\${SOURCE_DATE_EPOCH:-}" >> "${log}"
echo "ARGS=$*" >> "${log}"
topdir=""
target=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target="$2"; shift 2 ;;
    --define)
      case "$2" in _topdir\\ *) topdir="\${2#_topdir }" ;; esac
      shift 2 ;;
    *) shift ;;
  esac
done
arch="\${target%-linux}"
printf 'rpm-payload-%s' "$arch" > "\${topdir}/RPMS/candle-harness-1.2.3-1.\${arch}.rpm"
`,
      { mode: 0o755 },
    )
    chmodSync(fakeRpmbuild, 0o755)
    const out = join(dir, rpmName("1.2.3", "aarch64"))
    packRpm({ binaryPath: bin, licensePath: LICENSE, version: "1.2.3", arch: "aarch64", outPath: out, rpmbuildBin: fakeRpmbuild })

    expect(readFileSync(out, "utf8")).toBe("rpm-payload-aarch64")
    const recorded = readFileSync(log, "utf8")
    expect(recorded).toContain("EPOCH=0")
    expect(recorded).toContain("--target aarch64-linux")

    if (Bun.which("rpmbuild") && Bun.which("rpm")) {
      const realOut = join(dir, "real.rpm")
      packRpm({ binaryPath: bin, licensePath: LICENSE, version: "1.2.3", arch: "x86_64", outPath: realOut })
      const files = spawnSync("rpm", ["-qpl", realOut], { encoding: "utf8" })
      expect(files.status).toBe(0)
      expect(files.stdout).toContain("/usr/bin/candle-harness")
    }
  })

  test("packReleasePackages produces all four tarballs, two debs, two rpms, and two pacman pkgs", () => {
    const dir = tempDir("chrn-pack-all-")
    for (const platform of PLATFORMS) {
      writeFileSync(join(dir, binaryName(platform)), `#!/bin/sh\necho ${platform}\n`, { mode: 0o755 })
    }
    const fakeRpmbuild = join(dir, "fake-rpmbuild")
    writeFileSync(
      fakeRpmbuild,
      `#!/usr/bin/env bash
set -euo pipefail
topdir=""; target=""
while [ $# -gt 0 ]; do
  case "$1" in
    --target) target="$2"; shift 2 ;;
    --define) case "$2" in _topdir\\ *) topdir="\${2#_topdir }" ;; esac; shift 2 ;;
    *) shift ;;
  esac
done
arch="\${target%-linux}"
printf 'rpm-%s' "$arch" > "\${topdir}/RPMS/candle-harness-2.3.4-1.\${arch}.rpm"
`,
      { mode: 0o755 },
    )
    packReleasePackages(dir, "2.3.4", { licensePath: LICENSE, rpmbuildBin: fakeRpmbuild })
    for (const platform of PLATFORMS) expect(existsSync(join(dir, tarballName("2.3.4", platform)))).toBe(true)
    expect(existsSync(join(dir, debName("2.3.4", "amd64")))).toBe(true)
    expect(existsSync(join(dir, debName("2.3.4", "arm64")))).toBe(true)
    expect(existsSync(join(dir, rpmName("2.3.4", "x86_64")))).toBe(true)
    expect(existsSync(join(dir, rpmName("2.3.4", "aarch64")))).toBe(true)
    expect(existsSync(join(dir, pacmanName("2.3.4", "x86_64")))).toBe(true)
    expect(existsSync(join(dir, pacmanName("2.3.4", "aarch64")))).toBe(true)
  })
})

describe("Arch .pkg.tar.zst packaging", () => {
  test("renders .PKGINFO metadata and rejects invalid version, arch, or size", () => {
    const pkginfo = renderPacmanPkginfo({ version: "1.2.3", arch: "x86_64", installedSizeBytes: 8192 })
    expect(pkginfo).toContain("pkgname = candle-harness\n")
    expect(pkginfo).toContain("pkgbase = candle-harness\n")
    expect(pkginfo).toContain("pkgver = 1.2.3-1\n")
    expect(pkginfo).toContain("arch = x86_64\n")
    expect(pkginfo).toContain("size = 8192\n")
    expect(pkginfo).toContain("license = MIT\n")
    expect(pkginfo).toContain("url = https://candle.tv\n")
    expect(pkginfo).toContain("packager = Candle <support@candle.tv>\n")
    expect(() => renderPacmanPkginfo({ version: "v1.2.3", arch: "x86_64", installedSizeBytes: 10 })).toThrow()
    expect(() => renderPacmanPkginfo({ version: "1.2.3", arch: "x86_64", installedSizeBytes: 0 })).toThrow()
  })

  test("renders .MTREE with accurate sizes and sha256 digests", () => {
    const pkginfo = new TextEncoder().encode("pkgname = candle-harness\n")
    const binary = new TextEncoder().encode("#!/bin/sh\necho hi\n")
    const license = new TextEncoder().encode("MIT\n")
    const mtree = renderPacmanMtree({ pkginfo, binary, license })
    expect(mtree.startsWith("#mtree\n")).toBe(true)
    expect(mtree).toContain(`./.PKGINFO time=0.0 size=${pkginfo.byteLength} sha256digest=${createHash("sha256").update(pkginfo).digest("hex")}\n`)
    expect(mtree).toContain(`./usr/bin/candle-harness time=0.0 size=${binary.byteLength} sha256digest=${createHash("sha256").update(binary).digest("hex")}\n`)
    expect(mtree).toContain(
      `./usr/share/licenses/candle-harness/LICENSE time=0.0 size=${license.byteLength} sha256digest=${createHash("sha256").update(license).digest("hex")}\n`,
    )
  })

  test("packs a deterministic .pkg.tar.zst preserving binary bytes intact, verified by pacman when present", () => {
    const dir = tempDir("chrn-pack-pacman-")
    const bin = join(dir, "candle-harness-linux-x64")
    // Include an unstripped-style trailer to verify zero stripping occurs.
    const payload = "#!/bin/sh\necho candle-harness 1.2.3\n# BUN_TRAILER_SENTINEL_BYTES\n"
    writeFileSync(bin, payload, { mode: 0o755 })
    const first = join(dir, pacmanName("1.2.3", "x86_64"))
    const second = join(dir, "second.pkg.tar.zst")

    packPacman({ binaryPath: bin, licensePath: LICENSE, version: "1.2.3", arch: "x86_64", outPath: first })
    packPacman({ binaryPath: bin, licensePath: LICENSE, version: "1.2.3", arch: "x86_64", outPath: second })

    expect(sha256(first)).toBe(sha256(second))

    const list = spawnSync("tar", ["--zstd", "-tf", first], { encoding: "utf8" })
    expect(list.status).toBe(0)
    const entries = list.stdout.trim().split("\n")
    expect(entries).toContain(".PKGINFO")
    expect(entries).toContain(".MTREE")
    expect(entries).toContain("usr/bin/candle-harness")
    expect(entries).toContain("usr/share/licenses/candle-harness/LICENSE")

    const extractedBin = spawnSync("tar", ["--zstd", "-xOf", first, "usr/bin/candle-harness"], { encoding: "utf8" })
    expect(extractedBin.status).toBe(0)
    expect(extractedBin.stdout).toBe(payload)

    const pkginfo = spawnSync("tar", ["--zstd", "-xOf", first, ".PKGINFO"], { encoding: "utf8" })
    expect(pkginfo.status).toBe(0)
    expect(pkginfo.stdout).toContain("pkgname = candle-harness\n")
    expect(pkginfo.stdout).toContain("pkgver = 1.2.3-1\n")
    expect(pkginfo.stdout).toContain("arch = x86_64\n")

    const mtreeGz = spawnSync("tar", ["--zstd", "-xOf", first, ".MTREE"])
    expect(mtreeGz.status).toBe(0)
    const mtree = spawnSync("gzip", ["-dc"], { input: mtreeGz.stdout, encoding: "utf8" })
    expect(mtree.status).toBe(0)
    expect(mtree.stdout.startsWith("#mtree\n")).toBe(true)
    expect(mtree.stdout).toContain("./usr/bin/candle-harness ")
    expect(mtree.stdout).toContain("./usr/share/licenses/candle-harness/LICENSE ")

    if (Bun.which("pacman")) {
      const info = spawnSync("pacman", ["-Qpi", first], { encoding: "utf8" })
      expect(info.status).toBe(0)
      expect(info.stdout).toContain("Name            : candle-harness")
      expect(info.stdout).toContain("Version         : 1.2.3-1")
      expect(info.stdout).toContain("Architecture    : x86_64")
      const files = spawnSync("pacman", ["-Qpl", first], { encoding: "utf8" })
      expect(files.status).toBe(0)
      expect(files.stdout).toContain("candle-harness /usr/bin/candle-harness")
      expect(files.stdout).toContain("candle-harness /usr/share/licenses/candle-harness/LICENSE")
    }
  })
})
