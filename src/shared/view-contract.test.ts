// What a view on another surface copies from here (Candle Desktop's scripts/vendor-harness.ts, and the wallet files
// it copies next) says only what every surface has: no string names the pane, where a refusal's command comes as its
// own `line` for each surface to offer in its own words; and the vault is never a bare "Vault", always yours.
import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { RAILS } from "./ceremony"

const VENDORED = ["shared/chains.ts", "shared/wallet-home.ts", "shared/ceremony.ts", "shared/prompt-channel-contract.ts", "view/qr.ts", "shared/vault-flows.ts", "shared/agent-access.ts", "shared/wallet-topic.ts", "shared/core-offers.ts"]

/** The file's string and template literals, its comments left out. */
function strings(file: string): string[] {
  const code = readFileSync(join(import.meta.dir, "..", file), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
  return code.match(/"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g) ?? []
}

test("no string a view on another surface copies names the pane, or says Vault bare", () => {
  for (const file of VENDORED) {
    const all = strings(file)
    expect({ file, pane: all.filter((s) => /\bpanes?\b/i.test(s)) }).toEqual({ file, pane: [] })
    expect({ file, bare: all.filter((s) => /^["`]Vault\b/.test(s)) }).toEqual({ file, bare: [] })
  }
  for (const rail of Object.values(RAILS)) expect(rail.label).not.toMatch(/^Vault\b/)
})
