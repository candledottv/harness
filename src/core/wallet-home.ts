// The wallet home's data, built for `wallet.home` (shared/wallet-home.ts holds the answer's shape): the
// embedded wallet, the agent wallets with what each key may still spend, the vault, a total, and the one
// worst-case line. Each piece is read where it already lives: the last portfolio read, each agent's limits and
// Candle's caps on its key, the vault keys the person last listed in the prompt pane, and `candle vault status
// --json`.
//
// The vault is read with no unlock, ever: the one command is fixed here, so no path through this file prompts
// for a factor, and its answer is taken field by field into the shape below, so nothing else it might carry
// reaches a view, the journal or a log.
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { chmod, rename, writeFile } from "node:fs/promises"
import { addressKey, chainOf, type ChainSlug, requestChain } from "../shared/chains"
import { terminalText } from "../shared/terminal-text"
import {
  AGENT_WALLETS_GROUP,
  type AgentKey,
  type AgentsCanSpend,
  CANDLE_SIGNS,
  EMBEDDED_WALLET_GROUP,
  CAPPED_KEYS,
  hasPerpsAccount,
  type HomeKind,
  type HomeWallet,
  type KeyCap,
  type Machine,
  NO_VAULT_ON_WINDOWS,
  type PerpsAccount,
  ONLY_YOU_SIGN,
  receiveFor,
  vaultGroupLabel,
  type VaultState,
  type WalletHome,
  type WayIn,
} from "../shared/wallet-home"
import { type PortfolioView, viewName, type WalletView } from "../shared/wallets-view"
import { short } from "../shared/wallet-names"
import type { ChainBalance } from "./chain-balance"
import { nextWindowStart } from "./limits"

/** The one vault read: no `--unlock`, so the CLI asks nothing and opens nothing. */
export const VAULT_STATUS_ARGS: readonly string[] = ["vault", "status"]

/** How long a vault read stands before the next home reads it again. */
export const VAULT_READ_MS = 30_000
/** How long the vault keys' balances stand. */
export const VAULT_BALANCES_MS = 60_000

const rec = (value: unknown): Record<string, unknown> | undefined => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined)
const time = (value: unknown): number | null => {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN
  return Number.isFinite(at) ? at : null
}

function wayIn(envelope: Record<string, unknown>): WayIn {
  const factor: WayIn["factor"] =
    envelope.factor === "passphrase"
      ? "passphrase"
      : envelope.factor === "secure-enclave"
        ? "Touch ID"
        : envelope.factor === "passkey-prf"
          ? envelope.transport === "ctap2"
            ? "security key"
            : "passkey"
          : "another factor"
  const label = typeof envelope.label === "string" ? terminalText(envelope.label, { maxLength: 40 }) : ""
  const id = typeof envelope.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(envelope.id) ? envelope.id : undefined
  return { factor, label, available: envelope.availability === "available", ...(id ? { id } : {}) }
}

const BACKUP_WHERE: Readonly<Record<string, string>> = {
  "local-disk": "a disk on this machine",
  "removable-media": "a removable drive",
  "icloud-drive": "iCloud",
  "other-cloud": "a cloud drive",
  unknown: "a place the CLI didn't recognize",
}

/**
 * `vault status --json` as the home shows it. Exit 0 with `ok`: there's a vault, its ways in and its
 * backups. `VAULT_MISSING`: none. Anything else: unreadable, with the CLI's code. Only these fields are
 * taken; anything else the answer holds stays behind.
 */
export function parseVaultStatus(run: { exitCode: number; json?: unknown } | undefined, now: number): VaultState {
  const body = rec(run?.json)
  if (run?.exitCode === 0 && body?.ok === true) {
    const envelopes = Array.isArray(body.envelopes) ? body.envelopes.map(rec).filter((e) => e !== undefined) : []
    const sidecar = rec(body.sidecar)
    const where = typeof sidecar?.lastBackupDomain === "string" ? (BACKUP_WHERE[sidecar.lastBackupDomain] ?? BACKUP_WHERE.unknown!) : null
    return {
      state: "present",
      waysIn: envelopes.map(wayIn),
      lastVerifiedBackupAt: time(sidecar?.lastVerifiedBackupAt),
      lastBackupAt: time(sidecar?.lastBackupAt),
      lastBackupWhere: where,
      // Every write to the vault sets `updatedAt`; a backup writes only the sidecar, so it never moves it.
      lastChangedAt: time(body.updatedAt),
      readAt: now,
    }
  }
  if (body?.code === "VAULT_MISSING") return { state: "missing", readAt: now }
  const code = typeof body?.code === "string" && /^[A-Z_]{1,40}$/.test(body.code) ? body.code : undefined
  return { state: "unreadable", why: code ? `candle vault status answered ${code}` : run ? `candle vault status exited ${run.exitCode}` : "candle vault status didn't run", readAt: now }
}

/**
 * The vault's state, read at most every VAULT_READ_MS (or at once when asked fresh), one read at a time.
 * Where the CLI keeps no vault (Windows) nothing runs, and the group says why.
 */
export class VaultStatusReader {
  private last?: VaultState
  private inFlight?: Promise<VaultState>

  constructor(
    private readonly deps: {
      machine: Machine
      /** Runs the CLI with exactly these words, as JSON. */
      run: (args: readonly string[]) => Promise<{ exitCode: number; json?: unknown } | undefined>
      now: () => number
      /** A vault seen: the core keeps its mark (vault-mark.ts). */
      seen?: () => void
    },
  ) {}

  async read(fresh = false): Promise<VaultState> {
    if (this.deps.machine === "windows") return { state: "unsupported", why: NO_VAULT_ON_WINDOWS }
    const last = this.last
    if (!fresh && last && "readAt" in last && this.deps.now() - last.readAt < VAULT_READ_MS) return last
    this.inFlight ??= this.deps
      .run(VAULT_STATUS_ARGS)
      .catch(() => undefined)
      .then((run) => {
        const state = parseVaultStatus(run, this.deps.now())
        if (state.state === "present") this.deps.seen?.()
        this.last = state
        return state
      })
      .finally(() => {
        this.inFlight = undefined
      })
    return this.inFlight
  }
}

export interface AgentKeyInput {
  agent: string
  /** The Candle Harness's own day limit on the agent. */
  harness?: { perDayUsd: number }
  spentTodayUsd: number
  /** Candle's caps on the key: read or not, and the volume cap if it has one. */
  candle: { read: boolean; keyLimit?: { usd: number; reset: string } }
  /** Candle refused the key at its cap, or stopped it. */
  held?: { until: number | null; why: string }
}

const WINDOWS: Readonly<Record<string, KeyCap["window"]>> = { daily: "day", weekly: "week", monthly: "month" }

function nextLocalMidnight(now: number): number {
  const d = new Date(now)
  d.setHours(24, 0, 0, 0)
  return d.getTime()
}

/** One key's caps, and what it may still spend today under the tightest. */
export function agentKey(input: AgentKeyInput, now: number): AgentKey {
  const caps: KeyCap[] = []
  if (input.harness) caps.push({ by: "Harness", usd: input.harness.perDayUsd, usedUsd: input.spentTodayUsd, window: "day", resetsAt: nextLocalMidnight(now) })
  const limit = input.candle.keyLimit
  if (limit) caps.push({ by: "Candle", usd: limit.usd, usedUsd: null, window: WINDOWS[limit.reset] ?? "life", resetsAt: nextWindowStart(limit.reset, now) })
  const left = (cap: KeyCap) => Math.max(0, cap.usd - (cap.usedUsd ?? 0))
  const binding = caps.reduce<KeyCap | undefined>((a, c) => (a === undefined || left(c) < left(a) ? c : a), undefined)
  const base = { agent: input.agent, caps, ...(binding ? { binding } : {}) }
  if (input.held && (input.held.why === "window" || input.held.why === "lifetime" || input.held.why === "stopped")) return { ...base, state: "held", canSpendUsd: 0, held: { until: input.held.until } }
  if (binding) return { ...base, state: "capped", canSpendUsd: left(binding) }
  return { ...base, state: input.candle.read ? "no-cap" : "unread", canSpendUsd: null }
}

/** Every live key together: their sum, unless a key has no cap (or none read), which says so instead. */
export function agentsCanSpend(keys: readonly AgentKey[]): AgentsCanSpend {
  if (keys.length === 0) return { kind: "none" }
  const open = keys.filter((k) => k.state === "no-cap").map((k) => k.agent)
  if (open.length) return { kind: "no-cap", agents: open }
  const unread = keys.filter((k) => k.state === "unread").map((k) => k.agent)
  if (unread.length) return { kind: "unread", agents: unread }
  return { kind: "capped", usd: keys.reduce((sum, k) => sum + (k.canSpendUsd ?? 0), 0) }
}

/** A label that goes on a command line as one word: what `--from` is filled with. */
const CLI_LABEL = /^[A-Za-z0-9._-]{1,64}$/
const cliLabel = (label: string | undefined): { label?: string } => (label !== undefined && CLI_LABEL.test(label) ? { label } : {})

function fromView(w: WalletView, kind: HomeKind): HomeWallet {
  const priced = w.tokens?.filter((t) => t.usd !== null) ?? []
  const unpriced = (w.tokens?.length ?? 0) - priced.length + (w.native && w.native.usd === null ? 1 : 0)
  const usd = w.native === null ? null : (w.native.usd ?? 0) + priced.reduce((sum, t) => sum + (t.usd ?? 0), 0)
  const nothingPriced = w.native?.usd === null && priced.length === 0
  return {
    kind,
    address: w.address,
    chain: w.chain,
    name: viewName(w),
    ...cliLabel(w.label),
    receive: receiveFor(w.address, w.chain),
    native: { symbol: w.nativeSymbol, amount: w.native?.amount ?? null },
    tokens: w.tokens ? w.tokens.length : (w.heldTokens ?? null),
    usd: nothingPriced ? null : usd,
    ...(unpriced > 0 ? { unpriced } : {}),
    agents: [...w.agents],
    ...(w.stopped ? { stopped: true as const } : {}),
    ...(w.native === null ? { unread: w.balanceError ?? "its balance wasn't read" } : {}),
  }
}

/** A vault key the person listed, with its balance when they switched balances on. */
function vaultKey(key: { address: string; label?: string }, balance: ChainBalance | undefined, priceOf: (key: string | undefined) => number | undefined): HomeWallet | undefined {
  const slug = requestChain(key.address)
  if (!slug) return undefined
  const chain = chainOf(slug)
  const held = balance && "lamports" in balance ? Number(balance.lamports) / 10 ** chain.native.decimals : null
  const price = priceOf(chain.native.priceKey)
  return {
    kind: "vault",
    address: key.address,
    chain: slug,
    name: key.label ? terminalText(key.label, { maxLength: 40 }) : short(key.address),
    ...cliLabel(key.label),
    receive: receiveFor(key.address, slug),
    native: { symbol: chain.native.symbol, amount: held },
    tokens: balance && "lamports" in balance ? balance.tokens : null,
    usd: held === null || price === undefined ? null : held * price,
    ...(held !== null && price === undefined ? { unpriced: 1 } : {}),
    agents: [],
    ...(balance && "error" in balance ? { unread: balance.error } : {}),
  }
}

export interface HomeInput {
  now: number
  machine: Machine
  portfolio: PortfolioView
  keys: readonly AgentKeyInput[]
  vault: VaultState
  /** The vault keys from the person's last `candle vault list`. */
  vaultKeys: readonly { address: string; label?: string }[]
  /** On: each vault key's balance, read over the person's RPC. */
  vaultBalances: { on: boolean; read: (address: string) => ChainBalance | undefined }
  priceOf: (key: string | undefined) => number | undefined
  /** An agent wallet's pinned vault key, from the owner's wallets read. */
  pinnedVault?: (address: string) => string | undefined
  /** Trusted linked wallets, from the same read: the Move form's saved destinations. */
  saved?: readonly { address: string; label?: string }[]
  /** Each wallet's Hyperliquid account as last read (PerpsAccounts). */
  perps?: (address: string) => PerpsAccount | undefined
}

export function walletHome(input: HomeInput): WalletHome {
  const withPerps = (w: HomeWallet): HomeWallet => {
    const perps = hasPerpsAccount(w) ? input.perps?.(w.address) : undefined
    return perps ? { ...w, perps } : w
  }
  const embedded = input.portfolio.wallets.filter((w) => w.kind === "embedded").map((w) => withPerps(fromView(w, "embedded")))
  const agents = input.portfolio.wallets
    .filter((w) => w.kind === "tee")
    .map((w) => {
      const home = withPerps(fromView(w, "agent"))
      const pinned = input.pinnedVault?.(w.address)
      return pinned ? { ...home, pinnedVault: pinned } : home
    })
  const saved = (input.saved ?? []).flatMap((s) => {
    const chain = requestChain(s.address)
    return chain ? [{ address: s.address, chain, name: s.label ? terminalText(s.label, { maxLength: 40 }) : short(s.address) }] : []
  })
  // A key the vault promoted is an agent wallet now, shown there once.
  const seen = new Set<string>([...embedded, ...agents].map((w) => addressKey(w.address)))
  const vaultKeys =
    input.vault.state === "present"
      ? input.vaultKeys.flatMap((k) => {
          const key = addressKey(k.address)
          if (seen.has(key)) return []
          seen.add(key)
          const w = vaultKey(k, input.vaultBalances.on ? input.vaultBalances.read(k.address) : undefined, input.priceOf)
          return w ? [w] : []
        })
      : []
  const keys = input.keys.map((k) => agentKey(k, input.now))
  const counted = [...embedded, ...agents, ...(input.vaultBalances.on ? vaultKeys : [])]
  return {
    readAt: input.now,
    embedded: { label: EMBEDDED_WALLET_GROUP, signs: CANDLE_SIGNS, wallets: embedded },
    agents: { label: AGENT_WALLETS_GROUP, signs: CAPPED_KEYS, wallets: agents, keys },
    vault: { label: vaultGroupLabel(input.machine), signs: ONLY_YOU_SIGN, vault: input.vault, keys: vaultKeys, balances: input.vaultBalances.on },
    total: {
      usd: counted.reduce((sum, w) => sum + (w.usd ?? 0), 0),
      partial: counted.some((w) => w.usd === null || (w.unpriced ?? 0) > 0),
      vault: input.vaultBalances.on && vaultKeys.length > 0,
    },
    agentsCanSpend: agentsCanSpend(keys),
    ...(saved.length ? { saved } : {}),
    ...(input.portfolio.readAt === null && input.portfolio.failed ? { failed: input.portfolio.failed } : {}),
  }
}

/** Hyperliquid's public `/info`, where an account is read with no key. */
export const HYPERLIQUID_INFO_URL = "https://api.hyperliquid.xyz/info"

const figure = (v: unknown): number | undefined => {
  const n = typeof v === "string" && v.trim() !== "" ? Number(v) : typeof v === "number" ? v : Number.NaN
  return Number.isFinite(n) ? n : undefined
}

/** A `clearinghouseState` answer as the home's account: Hyperliquid's own `withdrawable`, never one worked out here. */
export function perpsAccountOf(body: unknown, now: number): PerpsAccount {
  const b = body && typeof body === "object" ? (body as Record<string, unknown>) : undefined
  const m = b?.marginSummary && typeof b.marginSummary === "object" ? (b.marginSummary as Record<string, unknown>) : undefined
  const accountUsd = figure(m?.accountValue)
  const marginUsedUsd = figure(m?.totalMarginUsed)
  const withdrawableUsd = figure(b?.withdrawable)
  if (accountUsd === undefined || marginUsedUsd === undefined || withdrawableUsd === undefined) return { read: false, why: "Hyperliquid's answer wasn't an account" }
  return { read: true, accountUsd, marginUsedUsd, withdrawableUsd, positions: Array.isArray(b?.assetPositions) ? b.assetPositions.length : 0, readAt: now }
}

/** One wallet's Hyperliquid account on the main dex. Never throws: a failed read says why. */
export async function readPerpsAccount(address: string, o: { now: number; fetch?: typeof fetch; timeoutMs?: number }): Promise<PerpsAccount> {
  try {
    const res = await (o.fetch ?? fetch)(HYPERLIQUID_INFO_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "clearinghouseState", user: address }),
      signal: AbortSignal.timeout(o.timeoutMs ?? 8_000),
    })
    if (!res.ok) return { read: false, why: `Hyperliquid answered ${res.status}` }
    return perpsAccountOf(await res.json(), o.now)
  } catch {
    return { read: false, why: "Hyperliquid didn't answer" }
  }
}

/** Each wallet's Hyperliquid account, read again once a minute old, or when the person asks for a fresh home. */
export class PerpsAccounts {
  private readonly held = new Map<string, { account: PerpsAccount; at: number }>()

  constructor(private readonly deps: { read: (address: string) => Promise<PerpsAccount>; now: () => number; maxAgeMs?: number }) {}

  async refresh(addresses: readonly string[], fresh: boolean): Promise<void> {
    const maxAge = this.deps.maxAgeMs ?? 60_000
    await Promise.all(
      addresses.map(async (address) => {
        const key = addressKey(address)
        const was = this.held.get(key)
        if (!fresh && was && this.deps.now() - was.at < maxAge) return
        this.held.set(key, { account: await this.deps.read(address), at: this.deps.now() })
      }),
    )
  }

  get(address: string): PerpsAccount | undefined {
    return this.held.get(addressKey(address))?.account
  }
}

/** The chain a vault key's balance is read on: its address's family's chain. */
export const vaultKeyChain = (address: string): ChainSlug | undefined => requestChain(address)

/** The person's choice to read the vault keys' balances: off until they switch it on, kept across restarts (0600). */
export class VaultBalancesChoice {
  private value: boolean

  constructor(private readonly deps: { file: string; now: () => number }) {
    let on = false
    try {
      on = (JSON.parse(readFileSync(deps.file, "utf8")) as { on?: unknown }).on === true
    } catch {}
    this.value = on
  }

  on(): boolean {
    return this.value
  }

  /** True when it changed. */
  async set(on: boolean): Promise<boolean> {
    if (on === this.value) return false
    const temp = `${this.deps.file}.tmp-${randomBytes(6).toString("base64url")}`
    await writeFile(temp, `${JSON.stringify({ on, at: new Date(this.deps.now()).toISOString() })}\n`, { mode: 0o600, flag: "wx" })
    await chmod(temp, 0o600)
    await rename(temp, this.deps.file)
    this.value = on
    return true
  }
}

/** The vault keys' balances, read over the person's RPC at most every VAULT_BALANCES_MS, one round at a time. */
export class VaultBalances {
  private readonly read = new Map<string, ChainBalance>()
  private readAt = Number.NEGATIVE_INFINITY
  private readFor = ""
  private inFlight?: Promise<void>

  constructor(private readonly deps: { balance: (address: string, chain: ChainSlug) => Promise<ChainBalance>; now: () => number }) {}

  get(address: string): ChainBalance | undefined {
    return this.read.get(addressKey(address))
  }

  async refresh(addresses: readonly string[]): Promise<void> {
    const which = addresses.map(addressKey).sort().join(",")
    if (which === this.readFor && this.deps.now() - this.readAt < VAULT_BALANCES_MS) return
    this.inFlight ??= (async () => {
      for (const address of addresses) {
        const chain = vaultKeyChain(address)
        if (!chain) continue
        this.read.set(addressKey(address), await this.deps.balance(address, chain).catch((error: unknown) => ({ error: terminalText(String(error), { maxLength: 200 }), readAt: this.deps.now() })))
      }
      this.readAt = this.deps.now()
      this.readFor = which
    })().finally(() => {
      this.inFlight = undefined
    })
    return this.inFlight
  }
}
