import { afterAll, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { candleHost, STAND_IN_DIRS, takeReached, wouldOpen } from "./no-outside"

const dir = mkdtempSync(join(STAND_IN_DIRS[0]!, "chrn-opener-"))
afterAll(() => rmSync(dir, { recursive: true, force: true }))

test("an opener is refused when it would run from anywhere but a temporary folder: a stand-in, or one that's missing, never is", () => {
  const opener = join(dir, process.platform === "win32" ? "rundll32.exe" : "xdg-open")
  const PATH = dir
  expect(wouldOpen("xdg-open", { PATH })).toBeUndefined()
  writeFileSync(opener, "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  chmodSync(opener, 0o755)
  expect(wouldOpen(opener, { PATH })).toBeUndefined()
  expect(wouldOpen(opener, { PATH }, [])).toBe(opener)
  if (process.platform !== "win32") expect(wouldOpen("xdg-open", { PATH }, [])).toBe(opener)
  expect(wouldOpen(join(dir, "candle"), { PATH }, [])).toBeUndefined()
})

test("Candle's hosts are refused, by request and by socket, and named; any other host isn't", async () => {
  expect(candleHost("https://api.alpha.candle.tv/api/v1/agent/device/code")).toBe("api.alpha.candle.tv")
  expect(candleHost(new URL("wss://ws.candle.tv/v2/bridge"))).toBe("ws.candle.tv")
  expect(candleHost("https://candle.tv/install.sh")).toBe("candle.tv")
  expect(candleHost("https://oauth.candle.test")).toBeUndefined()
  expect(candleHost("https://notcandle.tv")).toBeUndefined()
  await expect(fetch("https://api.alpha.candle.tv/api/v1/agent/device/code", { method: "POST" })).rejects.toThrow("Tests never reach Candle")
  expect(() => new WebSocket("wss://ws.candle.tv/v2/bridge")).toThrow("Tests never reach Candle")
  expect(takeReached()).toEqual(["a request to api.alpha.candle.tv", "a socket to ws.candle.tv"])
})

test("every way to start a program passes through the opener check", () => {
  expect(spawnSync(process.execPath, ["--version"]).status).toBe(0)
  expect(Bun.spawnSync([process.execPath, "--version"]).exitCode).toBe(0)
  expect(takeReached()).toEqual([])
})
