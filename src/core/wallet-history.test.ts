// wallet.history: only transfers count (a swap is left out), each wallet's in and out, newest first, the other side
// named where it's one of the person's wallets, Hood wallets said as not read, and the CSV a spreadsheet can't run.
import { afterAll, afterEach, describe, expect, test } from "bun:test"
import { historyCsv, type WalletHistory } from "../shared/ceremony"
import { cleanupHomes, prefixedKey, startTestCore, type TestCore, until } from "../../test/core-fixture"
import type { WalletHome } from "../shared/wallet-home"
import { type HistoryRead, transfersOf } from "./wallet-history"

afterAll(() => cleanupHomes())
const cores: TestCore[] = []
afterEach(async () => {
  for (const c of cores.splice(0)) await c.close()
})

const SYSTEM = "11111111111111111111111111111111"
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
const STRANGER = "StrangerXq7mWvT3nJ5kR8sY2uZ4cB6dF9gH1jK3mN5"

const tx = (blockTime: number, instructions: unknown[], meta: Record<string, unknown> = {}) => ({ blockTime, meta: { err: null, preTokenBalances: [], postTokenBalances: [], ...meta }, transaction: { message: { instructions } } })
const sol = (source: string, destination: string, lamports: number) => ({ programId: SYSTEM, parsed: { type: "transfer", info: { source, destination, lamports } } })

describe("the wallet history", () => {
  test("a transaction counts only when every instruction is a transfer: SOL by its instruction, a token by its owners' balances", () => {
    const me = "MeWa11etXq7mWvT3nJ5kR8sY2uZ4cB6dF9gH1jK3mN5"
    expect(transfersOf(tx(100, [sol(me, STRANGER, 2_500_000_000)]), me, "s1")).toEqual([{ signature: "s1", at: 100_000, direction: "out", counterparty: STRANGER, asset: "SOL", amount: 2.5 }])
    const usdcIn = tx(200, [{ programId: TOKEN, parsed: { type: "transferChecked", info: {} } }], {
      preTokenBalances: [{ owner: STRANGER, mint: USDC, uiTokenAmount: { uiAmountString: "10" } }, { owner: me, mint: USDC, uiTokenAmount: { uiAmountString: "1" } }],
      postTokenBalances: [{ owner: STRANGER, mint: USDC, uiTokenAmount: { uiAmountString: "6" } }, { owner: me, mint: USDC, uiTokenAmount: { uiAmountString: "5" } }],
    })
    expect(transfersOf(usdcIn, me, "s2")).toEqual([{ signature: "s2", at: 200_000, direction: "in", counterparty: STRANGER, asset: USDC, amount: 4 }])
    const swap = tx(300, [sol(me, STRANGER, 1_000_000), { programId: "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", parsed: { type: "route" } }])
    expect(transfersOf(swap, me, "s3")).toEqual([])
    expect(transfersOf({ ...tx(400, [sol(me, STRANGER, 1)]), meta: { err: { InstructionError: [0, "x"] } } }, me, "s4")).toEqual([])
  })

  test("through a running core: every wallet's transfers, newest first, a view's only; the CSV leaves no cell a spreadsheet would run", async () => {
    let reads = 0
    const t = await startTestCore(
      {
        chainHistory: async (address): Promise<HistoryRead> => {
          reads++
          return { transfers: [{ signature: `sig-${address.slice(0, 4)}-old`, at: 1_000, direction: "in", counterparty: STRANGER, asset: "SOL", amount: 1 }, { signature: `sig-${address.slice(0, 4)}-new`, at: 5_000, direction: "out", counterparty: "=HYPERLINK(\"x\")", asset: USDC, amount: 2 }], readAt: Date.now() }
        },
      },
      { keys: { momentum: prefixedKey("Momentum") } },
    )
    cores.push(t)
    const view = await t.view()
    await view.request("subscribe", { topics: ["portfolio"] })
    await until(() => view.events.some((e) => e.topic === "portfolio" && (e.data as { readAt?: unknown } | null)?.readAt != null), 15_000)
    const home = (await view.request("wallet.home", {})).result as WalletHome
    const history = (await view.request("wallet.history", { fresh: true })).result as WalletHistory
    const solanaWallets = [...home.embedded.wallets, ...home.agents.wallets].filter((w) => w.chain === "solana")
    expect(history.rows.length).toBe(solanaWallets.length * 2)
    expect(history.rows.map((r) => r.at)).toEqual([...history.rows.map((r) => r.at)].sort((a, b) => b - a))
    expect(history.rows.find((r) => r.direction === "out")).toMatchObject({ asset: "USDC", amount: 2 })
    expect(history.unread.every((u) => u.why.includes("aren't read here yet"))).toBe(true)
    const before = reads
    await view.request("wallet.history", {})
    expect(reads).toBe(before)
    const csv = historyCsv(history)
    expect(csv.split("\n")[0]).toBe("time,direction,wallet,wallet_address,chain,asset,amount,counterparty,counterparty_address,signature")
    expect(csv).not.toMatch(/(^|,)=/m)
    expect(csv).toContain(`"'=HYPERLINK(""x"")"`)
    const { client: harness } = await t.harness(view)
    expect((await harness.request("wallet.history", {})).error).toBeDefined()
  }, 60_000)
})
