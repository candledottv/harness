// The wallet home through a running core: a view reads it and switches the vault balances; an agent's harness
// is refused both; the vault is read with `vault status --json` and nothing else, and no word of its answer
// beyond its own fields reaches the result or the journal; Windows has no vault and runs nothing.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, until } from "../../test/core-fixture"
import { modeOf } from "../../test/mode"
import type { CoreOptions } from "./core-main"
import type { Machine, WalletHome } from "../shared/wallet-home"

afterAll(() => cleanupHomes())

const TREASURY = "TreasuryKey11111111111111111111111111111111"
const CANARY = "canary-words-that-never-travel"
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

async function setup(opts: { machine?: Machine } = {}) {
  const cliDir = mkdtempSync(join(tmpdir(), "chrn-home-cli-"))
  const status = {
    ok: true,
    envelopes: [{ id: "e1", factor: "passphrase", domain: "human-memory", label: "main", availability: "available" }],
    sidecar: { lastVerifiedBackupAt: "2026-11-25T10:00:00.000Z", lastBackupAt: "2026-11-25T10:00:00.000Z", lastBackupDomain: "removable-media" },
    unlocked: { entries: [{ address: TREASURY, label: CANARY }] },
    passphrase: CANARY,
  }
  writeFileSync(join(cliDir, "fake-cli.json"), JSON.stringify({ vault: { passphrase: CANARY, status }, authKeyPrefix: "Ownerkey" }))
  const core: Partial<CoreOptions> = {
    env: { ...process.env, CANDLE_CONFIG_DIR: cliDir },
    chainBalance: async (address) => ({ lamports: address === TREASURY ? 3_000_000_000n : 0n, tokens: 0, readAt: Date.now() }),
    ...(opts.machine ? { machine: opts.machine } : {}),
  }
  const t = await startTestCore(core, {
    keys: { momentum: prefixedKey("Momentum") },
    before: (p) => writeFileSync(p.destinations, `${JSON.stringify({ vaultList: [{ address: TREASURY, label: "treasury", kind: "vault-key" }] })}\n`, { mode: 0o600 }),
  })
  cores.push(t)
  const view = await t.view()
  await view.request("subscribe", { topics: ["portfolio"] })
  await until(() => view.events.some((e) => e.topic === "portfolio" && (e.data as { readAt?: unknown } | null)?.readAt != null), 15_000)
  const runs = () => (existsSync(join(cliDir, "fake-cli-runs.jsonl")) ? readFileSync(join(cliDir, "fake-cli-runs.jsonl"), "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { argv: string[] }).argv) : [])
  const home = async (params: Record<string, unknown> = {}) => (await view.request("wallet.home", params)).result as WalletHome
  return { t, view, runs, home }
}

describe("the wallet home through a running core", () => {
  test("a view reads every group, the vault with no unlock, and the worst case; the answer holds no word beyond the vault's own fields", async () => {
    const s = await setup({ machine: "linux" })
    const home = await s.home({ fresh: true })
    expect(home.embedded.label).toBe("Embedded wallet")
    expect(home.embedded.wallets.length).toBeGreaterThan(0)
    expect(home.embedded.wallets.every((w) => w.receive.address === w.address)).toBe(true)
    expect(home.vault.label).toBe("Your vault · keys on this computer")
    expect(home.vault.vault).toMatchObject({ state: "present", waysIn: [{ factor: "passphrase", label: "main", available: true }], lastBackupWhere: "a removable drive" })
    expect(home.vault.keys.map((k) => [k.name, k.usd])).toEqual([["treasury", null]])
    expect(home.total.vault).toBe(false)
    expect(home.agents.keys.map((k) => [k.agent, k.state, k.canSpendUsd])).toEqual([["momentum", "capped", 50], ["swing", "capped", 50]])
    expect(home.agentsCanSpend).toEqual({ kind: "capped", usd: 100 })
    const vaultRuns = s.runs().filter((argv) => argv.includes("vault"))
    expect(vaultRuns.length).toBeGreaterThan(0)
    for (const argv of vaultRuns) expect(argv.filter((w) => !w.startsWith("--") || w === "--unlock").slice(0, 3)).toEqual(["vault", "status"])
    expect(JSON.stringify(home)).not.toContain(CANARY)
    expect(JSON.stringify(s.t.core.journal.rows())).not.toContain(CANARY)
  }, 30_000)

  test("the vault balances: the person's switch, kept 0600 and journalled; on, the vault keys are read and counted in the total", async () => {
    const s = await setup({ machine: "linux" })
    const before = await s.home()
    const on = (await s.view.request("wallet.vaultBalances", { on: true })).result as WalletHome
    expect(on.vault.balances).toBe(true)
    expect(on.vault.keys.map((k) => [k.name, k.native.amount])).toEqual([["treasury", 3]])
    expect(on.total.vault).toBe(true)
    expect(on.total.usd).toBeGreaterThanOrEqual(before.total.usd)
    expect(JSON.parse(readFileSync(s.t.p.vaultBalances, "utf8")).on).toBe(true)
    expect(modeOf(s.t.p.vaultBalances)).toBe(0o600)
    expect(s.t.core.journal.rows().filter((r) => r.type === "vault.balances").map((r) => r.on)).toEqual([true])
    expect((await s.view.request("wallet.vaultBalances", { on: "yes" })).error).toBeDefined()
    const off = (await s.view.request("wallet.vaultBalances", { on: false })).result as WalletHome
    expect(off.total.vault).toBe(false)
  }, 30_000)

  test("an agent's harness can call neither method, and each refusal is journalled", async () => {
    const s = await setup()
    const { client } = await s.t.harness(s.view)
    for (const method of ["wallet.home", "wallet.vaultBalances"]) {
      const answer = await client.request(method, { on: true })
      expect(answer.error?.message).toBe(`A harness may not call ${method}.`)
    }
    expect(s.t.core.journal.rows().filter((r) => r.type === "call.forbidden" && String(r.method).startsWith("wallet.")).map((r) => r.method)).toEqual(["wallet.home", "wallet.vaultBalances"])
    expect(existsSync(s.t.p.vaultBalances)).toBe(false)
  }, 30_000)

  test("on Windows the vault group says why there's none, and no vault read runs", async () => {
    const s = await setup({ machine: "windows" })
    const home = await s.home({ fresh: true })
    expect(home.vault.label).toBe("Your vault · keys on this PC")
    expect(home.vault.vault.state).toBe("unsupported")
    expect(home.vault.keys).toEqual([])
    expect(s.runs().filter((argv) => argv[0] === "vault" || argv.includes("vault"))).toEqual([])
  }, 30_000)

  test("when the candle CLI cannot start, wallet.home surfaces CANDLE_MCP_DOWN in failed instead of silent $0", async () => {
    const t = await startTestCore(
      {},
      {
        keys: { momentum: prefixedKey("DownTest") },
        config: {
          agents: { momentum: { name: "momentum", limits: { perTradeUsd: 10, perDayUsd: 50 } } },
          activeAgent: "momentum",
          candle: { mcp: { route: "cli", path: "candle-mcp" }, cliPath: "/no/such/candle-binary", rpcUrl: undefined, profile: undefined },
        },
      },
    )
    cores.push(t)
    const view = await t.view()
    await view.request("subscribe", { topics: ["portfolio", "wallet"] })
    await until(() => t.core.pool.agents().includes("momentum") && t.core.pool.for("momentum").status().state === "down", 10_000)
    await until(() => {
      const p = [...view.events].reverse().find((e) => e.topic === "portfolio")?.data as { failed?: string } | undefined
      return typeof p?.failed === "string" && p.failed.includes("Candle isn't connected for momentum")
    }, 10_000)
    const home = (await view.request("wallet.home", {})).result as WalletHome
    expect(home.failed).toContain("Candle isn't connected for momentum")
  }, 30_000)
})
