import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { UNIX_ONLY, WINDOWS_SCOPE, windowsTests } from "./test-windows"

const root = join(import.meta.dir, "..")

test("the Windows job's tests: every Unix-only file is a test in its scope, said why, and the DST runs", () => {
  for (const [file, why] of Object.entries(UNIX_ONLY)) {
    expect({ file, exists: existsSync(join(root, file)), inScope: WINDOWS_SCOPE.some((s) => file.startsWith(`${s}/`)), why: why.length > 0 }).toEqual({ file, exists: true, inScope: true, why: true })
  }
  const run = windowsTests(root)
  expect(run).toContain("src/core/cloud-core.dst.test.ts")
  expect(run).toContain("src/core/ws-decoupled.test.ts")
  expect(run).toContain("src/core/oauth-keys.test.ts")
  expect(run.filter((f) => f in UNIX_ONLY)).toEqual([])
})
