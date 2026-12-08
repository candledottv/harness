// The wallet home's pieces: what each key may still spend and the one worst-case line, the total that leaves the
// vault out until its balances are on, the vault read with no unlock and nothing but its own fields, and the words
// each group and machine gets.
import { describe, expect, test } from "bun:test"
import { accessFor, METHOD_ROLES } from "./server"
import { agentKey, agentsCanSpend, HYPERLIQUID_INFO_URL, parseVaultStatus, PerpsAccounts, perpsAccountOf, readPerpsAccount, VAULT_STATUS_ARGS, VaultStatusReader, walletHome, type HomeInput } from "./wallet-home"
import { canSpendWords, capWords, HOME_KIND_WORDS, keyWords, machineOf, NO_VAULT_ON_WINDOWS, type PerpsAccount, perpsWords, receiveFor, vaultGroupLabel, type VaultState, WALLET_METHODS } from "../shared/wallet-home"
import type { PortfolioView, WalletView } from "../shared/wallets-view"
import type { Role } from "./tokens"

const NOW = Date.UTC(2026, 11, 7, 18, 0, 0)
const SOL = "So11111111111111111111111111111111111111112"
const EMBEDDED = "WalletFake111111111111111111111111111111111"
const EVM = "0x00000000000000000000000000000000000Fa4e1"
const TEE = "TeeFake111111111111111111111111111111111111"
const VAULT_KEY = "TreasuryKey11111111111111111111111111111111"

const wallet = (over: Partial<WalletView>): WalletView => ({ address: EMBEDDED, chain: "solana", kind: "embedded", agents: ["momentum"], nativeSymbol: "SOL", native: { amount: 2, usd: 300 }, tokens: [], ...over })
const portfolio = (wallets: WalletView[]): PortfolioView => ({ readAt: NOW, wallets, readOnly: [] })
const input = (over: Partial<HomeInput> = {}): HomeInput => ({
  now: NOW,
  machine: "mac",
  portfolio: portfolio([wallet({}), wallet({ address: TEE, kind: "tee", label: "scout-1", agents: ["scout"], native: { amount: 1, usd: 150 }, tokens: [{ mint: "Moon", amount: 5, usd: 30, buyers: [] }] })]),
  keys: [],
  vault: { state: "missing", readAt: NOW },
  vaultKeys: [],
  vaultBalances: { on: false, read: () => undefined },
  priceOf: (key) => (key === SOL ? 150 : undefined),
  ...over,
})

describe("what each key may still spend", () => {
  test("the least left under any cap: the Candle Harness's day with its use, Candle's key cap with its use unread", () => {
    const k = agentKey({ agent: "scout", harness: { perDayUsd: 50 }, spentTodayUsd: 12, candle: { read: true, keyLimit: { usd: 100, reset: "daily" } } }, NOW)
    expect(k.state).toBe("capped")
    expect(k.canSpendUsd).toBe(38)
    expect(k.binding).toMatchObject({ by: "Harness", usd: 50, usedUsd: 12, window: "day" })
    expect(k.caps.find((c) => c.by === "Candle")).toEqual({ by: "Candle", usd: 100, usedUsd: null, window: "day", resetsAt: Date.UTC(2026, 11, 8) })
    expect(k.binding!.resetsAt).toBeGreaterThan(NOW)
  })

  test("a smaller Candle cap binds; a weekly or lifetime cap bounds the day too", () => {
    expect(agentKey({ agent: "a", harness: { perDayUsd: 50 }, spentTodayUsd: 0, candle: { read: true, keyLimit: { usd: 20, reset: "weekly" } } }, NOW)).toMatchObject({ canSpendUsd: 20, binding: { by: "Candle", window: "week" } })
    expect(agentKey({ agent: "a", spentTodayUsd: 0, candle: { read: true, keyLimit: { usd: 5, reset: "never" } } }, NOW)).toMatchObject({ canSpendUsd: 5, binding: { window: "life", resetsAt: null } })
  })

  test("spent past its cap is nothing left, never less", () => {
    expect(agentKey({ agent: "a", harness: { perDayUsd: 10 }, spentTodayUsd: 14, candle: { read: true } }, NOW).canSpendUsd).toBe(0)
  })

  test("no cap anywhere is no-cap; Candle's caps unread with nothing else is unread, never no-cap", () => {
    expect(agentKey({ agent: "a", spentTodayUsd: 0, candle: { read: true } }, NOW)).toMatchObject({ state: "no-cap", canSpendUsd: null })
    expect(agentKey({ agent: "a", spentTodayUsd: 0, candle: { read: false } }, NOW)).toMatchObject({ state: "unread", canSpendUsd: null })
  })

  test("a key Candle refused at its cap, or stopped, spends nothing until that lifts", () => {
    for (const why of ["window", "lifetime", "stopped"]) expect(agentKey({ agent: "a", spentTodayUsd: 0, candle: { read: true }, held: { until: null, why } }, NOW)).toMatchObject({ state: "held", canSpendUsd: 0 })
    expect(agentKey({ agent: "a", spentTodayUsd: 0, candle: { read: true }, held: { until: NOW + 30_000, why: "unavailable" } }, NOW).state).toBe("no-cap")
  })

  test("together: the sum, unless a key has no cap, which names it; unread names its keys", () => {
    const capped = agentKey({ agent: "a", harness: { perDayUsd: 50 }, spentTodayUsd: 12, candle: { read: true } }, NOW)
    const other = agentKey({ agent: "b", harness: { perDayUsd: 50 }, spentTodayUsd: 0, candle: { read: true } }, NOW)
    const open = agentKey({ agent: "c", spentTodayUsd: 0, candle: { read: true } }, NOW)
    const unread = agentKey({ agent: "d", spentTodayUsd: 0, candle: { read: false } }, NOW)
    expect(agentsCanSpend([capped, other])).toEqual({ kind: "capped", usd: 88 })
    expect(agentsCanSpend([capped, open, unread])).toEqual({ kind: "no-cap", agents: ["c"] })
    expect(agentsCanSpend([capped, unread])).toEqual({ kind: "unread", agents: ["d"] })
    expect(agentsCanSpend([])).toEqual({ kind: "none" })
    const money = (n: number) => `$${n}`
    expect(canSpendWords({ kind: "capped", usd: 88 }, money)).toBe("agents can spend $88 more today")
    expect(canSpendWords({ kind: "no-cap", agents: ["c"] }, money)).toBe("no cap set: c can spend without a limit")
  })
})

describe("the home", () => {
  test("the groups by who signs, each wallet's dollars, and a total of what Candle can read", () => {
    const home = walletHome(input({ keys: [{ agent: "scout", harness: { perDayUsd: 50 }, spentTodayUsd: 12, candle: { read: true } }] }))
    expect(home.embedded).toMatchObject({ label: "Embedded wallet", signs: "Candle signs" })
    expect(home.agents).toMatchObject({ label: "Agent wallets", signs: "capped keys" })
    expect(home.vault).toMatchObject({ label: "Your vault · keys on this Mac", signs: "only you sign", balances: false })
    expect(home.embedded.wallets.map((w) => [w.kind, w.name, w.usd])).toEqual([["embedded", "embedded", 300]])
    expect(home.agents.wallets.map((w) => [w.kind, w.name, w.usd, w.tokens, w.agents])).toEqual([["agent", "scout-1", 180, 1, ["scout"]]])
    expect(home.total).toEqual({ usd: 480, partial: false, vault: false })
    expect(home.agentsCanSpend).toEqual({ kind: "capped", usd: 38 })
    expect(home.embedded.wallets[0]!.receive).toEqual({ address: EMBEDDED, chain: "solana", chainWords: "Solana", accepts: "SOL and Solana tokens only" })
  })

  test("an unpriced holding is left out of the dollars and marks the total partial; an unread wallet says why", () => {
    const home = walletHome(input({ portfolio: portfolio([wallet({ tokens: [{ mint: "X", amount: 1, usd: null, buyers: [] }] }), wallet({ address: EVM, chain: "hood", nativeSymbol: "ETH", native: null, tokens: null, balanceError: "Hood didn't answer" })]) }))
    expect(home.embedded.wallets.map((w) => [w.usd, w.unpriced, w.unread])).toEqual([
      [300, 1, undefined],
      [null, undefined, "Hood didn't answer"],
    ])
    expect(home.total).toMatchObject({ usd: 300, partial: true })
    expect(home.embedded.wallets[1]!.receive).toMatchObject({ chainWords: "Robinhood Chain", accepts: "ETH and Robinhood Chain tokens (ERC-20) only" })
  })

  test("the vault is left out of the total until its balances are switched on; then its keys are read and counted", () => {
    const vault: VaultState = { state: "present", waysIn: [], lastVerifiedBackupAt: null, lastBackupAt: null, lastBackupWhere: null, readAt: NOW }
    const off = walletHome(input({ vault, vaultKeys: [{ address: VAULT_KEY, label: "treasury" }], vaultBalances: { on: false, read: () => ({ lamports: 4_000_000_000n, tokens: 0, readAt: NOW }) } }))
    expect(off.vault.keys.map((k) => [k.name, k.usd, k.native.amount])).toEqual([["treasury", null, null]])
    expect(off.total).toEqual({ usd: 480, partial: false, vault: false })
    const on = walletHome(input({ vault, vaultKeys: [{ address: VAULT_KEY, label: "treasury" }], vaultBalances: { on: true, read: () => ({ lamports: 4_000_000_000n, tokens: 0, readAt: NOW }) } }))
    expect(on.vault.keys.map((k) => [k.kind, k.name, k.usd, k.native.amount])).toEqual([["vault", "treasury", 600, 4]])
    expect(on.total).toEqual({ usd: 1080, partial: false, vault: true })
    expect(on.vault.balances).toBe(true)
  })

  test("vault keys show only while there's a vault, and a key that's an agent wallet now shows there once", () => {
    const vault: VaultState = { state: "present", waysIn: [], lastVerifiedBackupAt: null, lastBackupAt: null, lastBackupWhere: null, readAt: NOW }
    expect(walletHome(input({ vaultKeys: [{ address: VAULT_KEY }] })).vault.keys).toEqual([])
    expect(walletHome(input({ vault, vaultKeys: [{ address: TEE }, { address: VAULT_KEY }, { address: VAULT_KEY }] })).vault.keys.map((k) => k.address)).toEqual([VAULT_KEY])
  })
})

describe("each wallet's Hyperliquid account", () => {
  const STATE = { marginSummary: { accountValue: "1250.5", totalMarginUsed: "300", totalNtlPos: "900", totalRawUsd: "950" }, withdrawable: "880.25", assetPositions: [{ position: { coin: "ETH" } }, { position: { coin: "BTC" } }] }

  test("Hyperliquid's own withdrawable, never one worked out here; an answer that isn't an account says so", () => {
    expect(perpsAccountOf(STATE, NOW)).toEqual({ read: true, accountUsd: 1250.5, marginUsedUsd: 300, withdrawableUsd: 880.25, positions: 2, readAt: NOW })
    expect(perpsAccountOf({ marginSummary: { accountValue: "10", totalMarginUsed: "0" } }, NOW)).toEqual({ read: false, why: "Hyperliquid's answer wasn't an account" })
    expect(perpsAccountOf(null, NOW).read).toBe(false)
  })

  test("one keyless POST to Hyperliquid's /info for the wallet; a failure says why and never throws", async () => {
    const asked: { url: string; body: unknown }[] = []
    const ok = (async (url: string, init: RequestInit) => {
      asked.push({ url, body: JSON.parse(String(init.body)) })
      return new Response(JSON.stringify(STATE))
    }) as unknown as typeof fetch
    expect(await readPerpsAccount(EVM, { now: NOW, fetch: ok })).toMatchObject({ read: true, withdrawableUsd: 880.25 })
    expect(asked).toEqual([{ url: HYPERLIQUID_INFO_URL, body: { type: "clearinghouseState", user: EVM } }])
    expect(await readPerpsAccount(EVM, { now: NOW, fetch: (async () => new Response("", { status: 429 })) as unknown as typeof fetch })).toEqual({ read: false, why: "Hyperliquid answered 429" })
    expect(await readPerpsAccount(EVM, { now: NOW, fetch: (async () => { throw new Error("offline") }) as unknown as typeof fetch })).toEqual({ read: false, why: "Hyperliquid didn't answer" })
  })

  test("on an EVM wallet that isn't a vault key only; a Solana wallet has none", () => {
    const account: PerpsAccount = { read: true, accountUsd: 10, marginUsedUsd: 0, withdrawableUsd: 10, positions: 0, readAt: NOW }
    const home = walletHome(input({ portfolio: portfolio([wallet({}), wallet({ address: EVM, chain: "hood", kind: "tee", label: "hood-1", nativeSymbol: "ETH" })]), perps: () => account }))
    expect(home.agents.wallets.map((w) => w.perps)).toEqual([account])
    expect(home.embedded.wallets.map((w) => w.perps)).toEqual([undefined])
  })

  test("read again once a minute old, or when the person asks for a fresh home", async () => {
    let clock = NOW
    const reads: string[] = []
    const accounts = new PerpsAccounts({ now: () => clock, read: async (address) => (reads.push(address), { read: false, why: "x" }) })
    await accounts.refresh([EVM], false)
    await accounts.refresh([EVM], false)
    expect(reads).toHaveLength(1)
    await accounts.refresh([EVM], true)
    clock += 60_000
    await accounts.refresh([EVM], false)
    expect(reads).toHaveLength(3)
    expect(accounts.get(EVM.toLowerCase())).toEqual({ read: false, why: "x" })
  })
})

describe("the vault, read with no unlock", () => {
  const status = {
    ok: true,
    path: "~/.config/candle/vault.enc",
    version: 2,
    generation: 7,
    updatedAt: "2026-11-26T08:00:00.000Z",
    envelopes: [
      { id: "e1", factor: "passphrase", domain: "human-memory", label: "main", availability: "available" },
      { id: "e2", factor: "passkey-prf", transport: "ctap2", domain: "hardware-token", label: "yubikey-a", availability: "available" },
      { id: "e3", factor: "secure-enclave", domain: "this-device", label: "", availability: "unavailable-on-this-device" },
      { id: "e4", factor: "passkey-prf", transport: "platform-macos", domain: "apple-account", label: "icloud", availability: "available" },
    ],
    sidecar: { lastVerifiedBackupAt: "2026-11-25T10:00:00.000Z", lastBackupAt: "2026-11-25T09:59:00.000Z", lastBackupDomain: "icloud-drive" },
    // Fields a read with an unlock would add, and anything else: none passes.
    unlocked: { entries: [{ address: VAULT_KEY, label: "treasury" }], rootExported: false },
    phrase: "made up words that must never travel",
  }

  test("the ways in, the backups and the vault's last change; nothing else of the answer", () => {
    const got = parseVaultStatus({ exitCode: 0, json: status }, NOW)
    expect(got).toEqual({
      state: "present",
      waysIn: [
        { factor: "passphrase", label: "main", available: true, id: "e1" },
        { factor: "security key", label: "yubikey-a", available: true, id: "e2" },
        { factor: "Touch ID", label: "", available: false, id: "e3" },
        { factor: "passkey", label: "icloud", available: true, id: "e4" },
      ],
      lastVerifiedBackupAt: Date.parse("2026-11-25T10:00:00.000Z"),
      lastBackupAt: Date.parse("2026-11-25T09:59:00.000Z"),
      lastBackupWhere: "iCloud",
      lastChangedAt: Date.parse("2026-11-26T08:00:00.000Z"),
      readAt: NOW,
    })
    expect(JSON.stringify(got)).not.toContain("made up words")
    expect(JSON.stringify(got)).not.toContain(VAULT_KEY)
  })

  test("none, an older vault with no backup record, and an answer it can't read", () => {
    expect(parseVaultStatus({ exitCode: 1, json: { ok: false, code: "VAULT_MISSING", message: "No vault on this machine." } }, NOW)).toEqual({ state: "missing", readAt: NOW })
    expect(parseVaultStatus({ exitCode: 0, json: { ok: true, envelopes: [{ factor: "passphrase" }], sidecar: null } }, NOW)).toMatchObject({ state: "present", lastVerifiedBackupAt: null, lastBackupAt: null, lastBackupWhere: null })
    expect(parseVaultStatus({ exitCode: 1, json: { ok: false, code: "VAULT_CORRUPT", message: "a secret-looking line" } }, NOW)).toEqual({ state: "unreadable", why: "candle vault status answered VAULT_CORRUPT", readAt: NOW })
    expect(parseVaultStatus(undefined, NOW)).toMatchObject({ state: "unreadable", why: "candle vault status didn't run" })
  })

  test("the one command has no unlock; a read stands 30 s, one at a time, and fresh reads again", async () => {
    expect(VAULT_STATUS_ARGS).toEqual(["vault", "status"])
    let clock = NOW
    const runs: (readonly string[])[] = []
    let seen = 0
    const reader = new VaultStatusReader({ machine: "linux", now: () => clock, seen: () => seen++, run: async (args) => (runs.push(args), { exitCode: 0, json: status }) })
    await Promise.all([reader.read(), reader.read()])
    expect(runs).toEqual([["vault", "status"]])
    clock += 29_000
    await reader.read()
    expect(runs.length).toBe(1)
    await reader.read(true)
    expect(runs.length).toBe(2)
    expect(seen).toBe(2)
    expect(runs.flat()).not.toContain("--unlock")
  })

  test("on Windows nothing runs, and the group says why", async () => {
    const reader = new VaultStatusReader({ machine: "windows", now: () => NOW, run: async () => { throw new Error("ran") } })
    expect(await reader.read(true)).toEqual({ state: "unsupported", why: NO_VAULT_ON_WINDOWS })
  })
})

describe("words", () => {
  test("the vault's group names the machine", () => {
    expect([machineOf("darwin"), machineOf("linux"), machineOf("win32")].map(vaultGroupLabel)).toEqual(["Your vault · keys on this Mac", "Your vault · keys on this computer", "Your vault · keys on this PC"])
  })

  test("one copy for every surface: each kind's name, a key's day and its caps, a Hyperliquid account", () => {
    const money = (usd: number) => `$${usd}`
    expect(HOME_KIND_WORDS).toEqual({ embedded: "embedded wallet", agent: "agent wallet", vault: "vault key" })
    const k = agentKey({ agent: "scout", harness: { perDayUsd: 50 }, spentTodayUsd: 12, candle: { read: false } }, NOW)
    expect(keyWords(k, NOW, money)).toBe("can spend $38 more today")
    expect(capWords(k.caps[0]!, NOW, money)).toMatch(/^\$50 a day, the Candle Harness's · \$12 used · resets \d\d:\d\d$/)
    expect(perpsWords({ read: true, accountUsd: 1200, marginUsedUsd: 300, withdrawableUsd: 900, positions: 2, readAt: NOW }, money)).toBe("$1200 · $900 can leave · $300 margin used · 2 positions")
    expect(NO_VAULT_ON_WINDOWS).toBe("Not on Windows yet. Your vault stays on your Mac or Linux machine, and every agent wallet can still come home to it from there.")
  })

  test("what may be sent, by chain", () => {
    expect(receiveFor(EMBEDDED, "solana").accepts).toBe("SOL and Solana tokens only")
    expect(receiveFor(EVM, "hood").accepts).toBe("ETH and Robinhood Chain tokens (ERC-20) only")
  })
})

describe("who may call it", () => {
  test("a view only: every other role is refused both methods", () => {
    const roles: Role[] = ["harness", "pane", "bot", "build"]
    for (const method of WALLET_METHODS) {
      expect(METHOD_ROLES[method]).toEqual({ view: "yes", harness: "no" })
      expect(accessFor(method, "view")).toBe("yes")
      for (const role of roles) expect(`${method} ${role}: ${accessFor(method, role)}`).toBe(`${method} ${role}: no`)
    }
  })
})
