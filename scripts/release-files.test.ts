import { afterEach, describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pin, withPins } from "./pin-cli"
import {
  BUILD_PLATFORMS,
  BUN_VERSION,
  binaryName,
  debName,
  LINUX_DEB_ARCHES,
  LINUX_PACMAN_ARCHES,
  LINUX_RPM_ARCHES,
  pacmanName,
  PLATFORMS,
  releaseAssets,
  releaseVersion,
  rpmName,
  tarballName,
  writeReleaseFiles,
} from "./release-files"

const ROOT = join(import.meta.dir, "..")
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function folder(version = "1.2.3"): string {
  const dir = mkdtempSync(join(tmpdir(), "chrn-release-"))
  dirs.push(dir)
  for (const name of releaseAssets(version)) writeFileSync(join(dir, name), `${name}\n`)
  return dir
}

test("the Bun a contributor needs is the Bun the release is built with", () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { engines: { bun: string } }
  expect(pkg.engines.bun).toBe(`>=${BUN_VERSION}`)
  expect(readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8")).toContain(`[Bun](https://bun.sh) ${BUN_VERSION} or later`)
})

test("a release tag is v and three numbers, and nothing else", () => {
  expect(releaseVersion("v1.2.3")).toBe("1.2.3")
  for (const bad of ["1.2.3", "v1.2", "v1.2.3-rc1", "cli-v1.2.3", "v1.2.3 ", "V1.2.3"]) expect(() => releaseVersion(bad)).toThrow()
})

test("SHA256SUMS checks with sha256sum, and latest.json names the version, the tag, each binary, tarball, deb, rpm, and pacman pkg", () => {
  const dir = folder("1.2.3")
  writeReleaseFiles(dir, "1.2.3")
  const check = spawnSync("sha256sum", ["-c", "SHA256SUMS"], { cwd: dir, encoding: "utf8" })
  expect(check.status).toBe(0)
  expect(check.stdout.trim().split("\n")).toHaveLength(releaseAssets("1.2.3").length)
  const latest = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8"))
  const sums = readFileSync(join(dir, "SHA256SUMS"), "utf8")
  expect(latest.version).toBe("1.2.3")
  expect(latest.tag).toBe("v1.2.3")
  for (const platform of BUILD_PLATFORMS) {
    expect(latest.assets[platform].name).toBe(binaryName(platform))
    expect(sums).toContain(`${latest.assets[platform].sha256}  ${binaryName(platform)}\n`)
  }
  expect(latest.assets["windows-x64"].name).toBe("candle-harness-windows-x64.exe")
  expect(Object.keys(latest.tarballs).sort()).toEqual([...PLATFORMS].sort())
  for (const platform of PLATFORMS) {
    expect(latest.tarballs[platform].name).toBe(tarballName("1.2.3", platform))
    expect(sums).toContain(`${latest.tarballs[platform].sha256}  ${tarballName("1.2.3", platform)}\n`)
  }
  for (const { debArch } of LINUX_DEB_ARCHES) {
    expect(latest.packages.deb[debArch].name).toBe(debName("1.2.3", debArch))
    expect(sums).toContain(`${latest.packages.deb[debArch].sha256}  ${debName("1.2.3", debArch)}\n`)
  }
  for (const { rpmArch } of LINUX_RPM_ARCHES) {
    expect(latest.packages.rpm[rpmArch].name).toBe(rpmName("1.2.3", rpmArch))
    expect(sums).toContain(`${latest.packages.rpm[rpmArch].sha256}  ${rpmName("1.2.3", rpmArch)}\n`)
  }
  for (const { pacmanArch } of LINUX_PACMAN_ARCHES) {
    expect(latest.packages.pacman[pacmanArch].name).toBe(pacmanName("1.2.3", pacmanArch))
    expect(sums).toContain(`${latest.packages.pacman[pacmanArch].sha256}  ${pacmanName("1.2.3", pacmanArch)}\n`)
  }
})

test("release.yaml sign, verify, and publish steps stay consistent with releaseAssets", () => {
  const workflow = Bun.YAML.parse(readFileSync(join(ROOT, ".github", "workflows", "release.yaml"), "utf8")) as {
    jobs: Record<string, { steps: { name?: string; run?: string }[] }>
  }
  const version = "1.2.3"
  const cOrder = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
  const expectedAll = [...releaseAssets(version), "SHA256SUMS", "latest.json"].sort(cOrder)

  const signSteps = workflow.jobs.sign?.steps ?? []
  const checkStep = signSteps.find((s) => s.name === "Check the folder is the build's, whole")?.run ?? ""
  const expectedMatch = /expected="([^"]+)"/.exec(checkStep)
  expect(expectedMatch?.[1]).toBeDefined()
  const workflowExpected = expectedMatch![1]!.replaceAll("${VERSION}", version).split(" ")
  expect(workflowExpected).toEqual(expectedAll)

  const signStep = signSteps.find((s) => s.name === "Sign every file (keyless)")?.run ?? ""
  const signMatch = /for f in ([^;]+); do/.exec(signStep)
  expect(signMatch?.[1]).toBeDefined()
  expect(signMatch![1]!.replaceAll("${VERSION}", version).split(" ").sort(cOrder)).toEqual(expectedAll)

  const cosignStep = signSteps.find((s) => s.name === "Verify with cosign")?.run ?? ""
  const cosignMatch = /files="([^"]+)"/.exec(cosignStep)
  expect(cosignMatch?.[1]).toBeDefined()
  expect(cosignMatch![1]!.replaceAll("${VERSION}", version).split(" ").sort(cOrder)).toEqual(expectedAll)

  const verifyStep = (workflow.jobs.verify?.steps ?? []).find((s) => s.name === "Verify with Candle's candle verify")?.run ?? ""
  const verifyMatch = /files="([^"]+)"/.exec(verifyStep)
  expect(verifyMatch?.[1]).toBeDefined()
  expect(verifyMatch![1]!.replaceAll("${VERSION}", version).split(" ").sort(cOrder)).toEqual(expectedAll)

  const publishSteps = workflow.jobs.publish?.steps ?? []
  const repoIdx = publishSteps.findIndex((s) => s.name === "Publish static APT, RPM, and Arch pacman repositories")
  const aurIdx = publishSteps.findIndex((s) => s.name === "Publish AUR candle-harness-bin")
  expect(repoIdx).toBeGreaterThanOrEqual(0)
  expect(aurIdx).toBeGreaterThan(repoIdx)
})

test("a folder holding anything but the release's assets is refused, since every file in it is published", () => {
  const stray = folder()
  writeFileSync(join(stray, "notes.txt"), "")
  expect(() => writeReleaseFiles(stray, "1.2.3")).toThrow("must hold exactly")
  const missing = folder()
  rmSync(join(missing, "install.sh"))
  expect(() => writeReleaseFiles(missing, "1.2.3")).toThrow("must hold exactly")
  const empty = mkdtempSync(join(tmpdir(), "chrn-release-"))
  dirs.push(empty)
  mkdirSync(join(empty, "sub"))
  expect(() => writeReleaseFiles(empty, "1.2.3")).toThrow()
})

test("the release workflow checks, signs and verifies exactly the folder's files: none ships unsigned", () => {
  const workflow = readFileSync(join(ROOT, ".github", "workflows", "release.yaml"), "utf8")
  const folder = [...releaseAssets("1.2.3"), "SHA256SUMS", "latest.json"].map((name) => name.replace("1.2.3", "${VERSION}")).sort()
  const lists = workflow.split("\n").flatMap((line) => {
    const list = /^\s*(?:expected="|files="|for f in )([A-Za-z][^"$]*(?:\$\{VERSION\}[^"$]*)*)(?:"|; do)$/.exec(line)?.[1]
    return list ? [list.split(" ").sort()] : []
  })
  // The sign job's check of the folder, its signing loop, its cosign check, and the candle verify job's.
  expect(lists).toHaveLength(4)
  for (const list of lists) expect(list).toEqual(folder)
})

test("pin-cli rewrites install.sh's pins from Candle's latest.json, and the shipped pins are exactly that", () => {
  const script = readFileSync(join(ROOT, "install.sh"), "utf8")
  const latest = JSON.parse(readFileSync(join(ROOT, "test", "fixtures", "candle-cli-release", "cli-v0.13.47-latest.json"), "utf8"))
  expect(withPins(script, latest)).toBe(script)
  const moved = withPins(script, { ...latest, version: "0.13.10", tag: "cli-v0.13.10" })
  expect(moved).toContain("CLI_TAG='cli-v0.13.10'")
  expect(moved).toContain("refs/tags/cli-v0.13.10'")
  expect(() => withPins(script, { ...latest, helpers: {} })).toThrow("no checksum")
})

describe("pin-cli verifies Candle's signature on every file before it pins anything", () => {
  const TAG = "cli-v9.9.9"
  const IDENTITY = `https://github.com/candledottv/cli/.github/workflows/release.yaml@refs/tags/${TAG}`
  const names = [...PLATFORMS.map((p) => `candle-${p}`), ...PLATFORMS.map((p) => `candle-fido2-${p}`)]
  const bytes = (name: string) => new TextEncoder().encode(`${name} as released\n`)
  const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")
  const latest = {
    version: "9.9.9",
    tag: TAG,
    assets: Object.fromEntries(PLATFORMS.map((p) => [p, { name: `candle-${p}`, sha256: sha(bytes(`candle-${p}`)) }])),
    helpers: Object.fromEntries(PLATFORMS.map((p) => [p, { name: `candle-fido2-${p}`, sha256: sha(bytes(`candle-fido2-${p}`)) }])),
  }

  function scene(opts: { served?: (name: string) => Uint8Array; signedAs?: (name: string) => string } = {}) {
    const root = mkdtempSync(join(tmpdir(), "chrn-pin-"))
    dirs.push(root)
    mkdirSync(join(root, "test", "fixtures", "candle-cli-release"), { recursive: true })
    const script = readFileSync(join(ROOT, "install.sh"), "utf8")
    writeFileSync(join(root, "install.sh"), script)
    const verified: string[] = []
    const run = () =>
      pin(TAG, root, {
        latestJson: async () => JSON.stringify(latest),
        download: async (name) => (name.endsWith(".sigstore.json") ? new TextEncoder().encode(`bundle for ${name}`) : (opts.served ?? bytes)(name)),
        // A stand-in for cosign: the file and its bundle are on disk, and it's asked for Candle's identity.
        cosign: (args) => {
          const file = args.at(-1) ?? ""
          const name = file.split("/").at(-1) ?? ""
          expect(args.slice(0, 2)).toEqual(["verify-blob", "--new-bundle-format"])
          expect(readFileSync(args[args.indexOf("--bundle") + 1] ?? "", "utf8")).toBe(`bundle for ${name}.sigstore.json`)
          expect(args[args.indexOf("--certificate-oidc-issuer") + 1]).toBe("https://token.actions.githubusercontent.com")
          expect(sha(readFileSync(file))).toBe(sha(bytes(name)))
          const asked = args[args.indexOf("--certificate-identity") + 1]
          const ok = asked === IDENTITY && (opts.signedAs?.(name) ?? IDENTITY) === asked
          if (ok) verified.push(name)
          return ok
        },
      })
    const unchanged = () => {
      expect(readFileSync(join(root, "install.sh"), "utf8")).toBe(script)
      expect(existsSync(join(root, "test", "fixtures", "candle-cli-release", `${TAG}-latest.json`))).toBe(false)
    }
    return { root, run, verified, unchanged }
  }

  test("every pinned file verified as Candle's release on that tag, then the pins written", async () => {
    const s = scene()
    await s.run()
    expect(s.verified.sort()).toEqual(names.sort())
    expect(readFileSync(join(s.root, "install.sh"), "utf8")).toContain(`CLI_TAG='${TAG}'`)
  })

  test("a file whose bytes aren't latest.json's writes nothing", async () => {
    const s = scene({ served: (name) => (name === "candle-linux-x64" ? new TextEncoder().encode("swapped\n") : bytes(name)) })
    await expect(s.run()).rejects.toThrow("candle-linux-x64's SHA-256")
    s.unchanged()
  })

  test("a file cosign won't verify as Candle's release writes nothing", async () => {
    const s = scene({ signedAs: (name) => (name === "candle-fido2-darwin-arm64" ? "https://github.com/someone/else/.github/workflows/release.yaml@refs/tags/cli-v9.9.9" : IDENTITY) })
    await expect(s.run()).rejects.toThrow("candle-fido2-darwin-arm64 isn't signed")
    s.unchanged()
  })
})
