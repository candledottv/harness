import { afterEach, describe, expect, test } from "bun:test"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { installCheck, runDoctor } from "./doctor"
import { detectInstallChannel, upgradeCommand, upgradeHint } from "./install-channel"

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("install channel detection", () => {
  test("recognizes Homebrew Cellar, Apple Silicon Homebrew, and Linuxbrew without recommending install.sh", () => {
    const cases = [
      ["/opt/homebrew/bin/candle-harness", "/opt/homebrew/Cellar/candle-harness/0.7.2/bin/candle-harness"],
      ["/usr/local/bin/candle-harness", "/usr/local/Cellar/candle-harness/0.7.2/bin/candle-harness"],
      ["/home/linuxbrew/.linuxbrew/bin/candle-harness", "/home/linuxbrew/.linuxbrew/Cellar/candle-harness/0.7.2/bin/candle-harness"], // scrub-ok: Homebrew on Linux installs there
    ] as const
    for (const [execPath, resolved] of cases) {
      const info = detectInstallChannel(execPath, { realpath: () => resolved })
      expect(info).toEqual({ channel: "homebrew", path: resolved })
      expect(upgradeCommand("candle-harness", info)).toBe("brew upgrade candledottv/tap/candle-harness")
      expect(upgradeHint("candle-harness", info)).toBe("Run `brew upgrade candledottv/tap/candle-harness`.")
      expect(upgradeHint("candle-harness", info)).not.toContain("install.sh")
      expect(upgradeHint("candle", info)).toBe("Run `brew upgrade candledottv/tap/candle`.")
    }
  })

  test("recognizes /usr/bin installs for apt, dnf, pacman, and unknown system package managers", () => {
    const apt = detectInstallChannel("/usr/bin/candle-harness", {
      realpath: (p) => p,
      fileExists: (p) => p === "/var/lib/dpkg/status",
      which: () => null,
    })
    expect(apt).toEqual({ channel: "system", path: "/usr/bin/candle-harness", packageManager: "apt" })
    expect(upgradeHint("candle-harness", apt)).toBe("Managed by your system package manager; run `sudo apt update && sudo apt upgrade candle-harness`.")
    expect(upgradeHint("candle-harness", apt)).not.toContain("install.sh")

    const dnf = detectInstallChannel("/usr/bin/candle-harness", {
      realpath: (p) => p,
      fileExists: (p) => p === "/var/lib/rpm",
      which: () => null,
    })
    expect(dnf).toEqual({ channel: "system", path: "/usr/bin/candle-harness", packageManager: "dnf" })
    expect(upgradeHint("candle-harness", dnf)).toBe("Managed by your system package manager; run `sudo dnf upgrade candle-harness`.")

    const pacman = detectInstallChannel("/usr/bin/candle-harness", {
      realpath: (p) => p,
      fileExists: (p) => p === "/var/lib/pacman/local",
      which: () => null,
    })
    expect(pacman).toEqual({ channel: "system", path: "/usr/bin/candle-harness", packageManager: "pacman" })
    expect(upgradeHint("candle-harness", pacman)).toBe("Managed by your system package manager; run `yay -Syu candle-harness-bin`.")

    const unknown = detectInstallChannel("/usr/bin/candle-harness", {
      realpath: (p) => p,
      fileExists: () => false,
      which: () => null,
    })
    expect(unknown).toEqual({ channel: "system", path: "/usr/bin/candle-harness", packageManager: "unknown" })
    expect(upgradeHint("candle-harness", unknown)).toContain("system package manager")
    expect(upgradeHint("candle-harness", unknown)).not.toContain("install.sh")
  })

  test("treats ~/.local/bin and custom paths as standalone script installs", () => {
    const info = detectInstallChannel("/tmp/local/bin/candle-harness", { realpath: (p) => p })
    expect(info).toEqual({ channel: "script", path: "/tmp/local/bin/candle-harness" })
    expect(upgradeHint("candle-harness", info)).toContain("install.sh")
    expect(upgradeHint("candle", info)).toBe("Run `candle update`.")
  })
})

describe("doctor install-channel hints", () => {
  test("installCheck reports Homebrew and /usr/bin upgrade commands without mentioning install.sh", () => {
    const brew = installCheck("/opt/homebrew/bin/candle-harness", { realpath: () => "/opt/homebrew/Cellar/candle-harness/0.7.2/bin/candle-harness" })
    expect(brew).toMatchObject({ area: "paths", state: "ok" })
    expect(brew.text).toContain("brew upgrade candledottv/tap/candle-harness")
    expect(brew.text).not.toContain("install.sh")

    const deb = installCheck("/usr/bin/candle-harness", {
      realpath: (p) => p,
      fileExists: (p) => p === "/var/lib/dpkg/status",
      which: () => null,
    })
    expect(deb).toMatchObject({ area: "paths", state: "ok" })
    expect(deb.text).toContain("sudo apt update && sudo apt upgrade candle-harness")
    expect(deb.text).not.toContain("install.sh")
  })

  test("doctor advises brew upgrade when candle CLI is outdated in Homebrew Cellar", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chrn-doc-chan-"))
    dirs.push(dir)
    const home = join(dir, "home")
    const cellarBin = join(dir, "Cellar", "candle", "0.13.5", "bin")
    mkdirSync(home, { recursive: true })
    mkdirSync(cellarBin, { recursive: true })
    const fakeCandle = join(cellarBin, "candle")
    writeFileSync(fakeCandle, '#!/bin/sh\necho "0.13.5"\n')
    chmodSync(fakeCandle, 0o755)

    const checks = await runDoctor({
      env: { ...process.env, HOME: home, CANDLE_HARNESS_HOME: join(home, ".candle-harness"), PATH: `${cellarBin}:/usr/bin:/bin` },
      online: false,
      execPath: "/opt/homebrew/Cellar/candle-harness/0.7.2/bin/candle-harness",
    })
    const cliCheck = checks.find((c) => c.area === "candle" && c.text.includes("0.13.5"))
    expect(cliCheck).toMatchObject({ state: "fail", fix: "Run `brew upgrade candledottv/tap/candle`." })
    const harnessCheck = checks.find((c) => c.area === "paths" && c.text.includes("candle-harness is installed via Homebrew"))
    expect(harnessCheck?.text).toContain("brew upgrade candledottv/tap/candle-harness")
    expect(harnessCheck?.text).not.toContain("install.sh")
  })
})
