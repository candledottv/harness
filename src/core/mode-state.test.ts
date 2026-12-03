import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { saveAgent, startingAgent } from "./mode-state"
import { TMP } from "../../test/tmp"
import { modeOf } from "../../test/mode"

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})
const file = () => {
  const dir = mkdtempSync(join(TMP, "chrn-mode-"))
  dirs.push(dir)
  return join(dir, "mode.json")
}

test("the agent last made active survives a restart; one no longer configured, or none, is config.toml's", async () => {
  const path = file()
  expect(startingAgent(path, "agent-a", ["agent-a", "agent-b"])).toBe("agent-a")
  await saveAgent(path, "agent-b", Date.now())
  expect(startingAgent(path, "agent-a", ["agent-a", "agent-b"])).toBe("agent-b")
  expect(modeOf(path)).toBe(0o600)
  expect(startingAgent(path, "agent-a", ["agent-a"])).toBe("agent-a")
  writeFileSync(path, "{not json")
  expect(startingAgent(path, "agent-a", ["agent-a", "agent-b"])).toBe("agent-a")
})
