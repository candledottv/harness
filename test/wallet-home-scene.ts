// Wallet homes for frame and pane checks, as the core's `wallet.home` answers them: a fresh account's, and one with
// an agent wallet, a vault and its keys; and the account's keys as `wallet.keys` answers them. Every address here is made up.
import type { AgentAccess } from "../src/shared/agent-access"
import { AGENT_WALLETS_GROUP, CANDLE_SIGNS, CAPPED_KEYS, EMBEDDED_WALLET_GROUP, type HomeWallet, ONLY_YOU_SIGN, receiveFor, type VaultState, vaultGroupLabel, type WalletHome } from "../src/shared/wallet-home"
import { CLOCK, EMBEDDED, TEE } from "./frame-scenes"

export const VAULT_KEY = "TreasuryKey11111111111111111111111111111111"
export const HOOD_EMBEDDED = "0x00000000000000000000000000000000000Fa4e1"

const wallet = (w: Partial<HomeWallet> & Pick<HomeWallet, "kind" | "address" | "name">): HomeWallet => ({
  chain: "solana",
  receive: receiveFor(w.address, w.chain ?? "solana"),
  native: { symbol: "SOL", amount: 0 },
  tokens: 0,
  usd: 0,
  agents: [],
  ...w,
})

/** A fresh account: its Candle wallet, empty, and no vault. */
export const freshHome = (): WalletHome => ({
  readAt: CLOCK,
  embedded: { label: EMBEDDED_WALLET_GROUP, signs: CANDLE_SIGNS, wallets: [wallet({ kind: "embedded", address: EMBEDDED, name: "embedded", agents: ["agent-a"] })] },
  agents: { label: AGENT_WALLETS_GROUP, signs: CAPPED_KEYS, wallets: [], keys: [{ agent: "agent-a", caps: [{ by: "Harness", usd: 50, usedUsd: 0, window: "day", resetsAt: CLOCK + 3_600_000 }], state: "capped", canSpendUsd: 50 }] },
  vault: { label: vaultGroupLabel("linux"), signs: ONLY_YOU_SIGN, vault: { state: "missing", readAt: CLOCK }, keys: [], balances: false },
  total: { usd: 0, partial: false, vault: false },
  agentsCanSpend: { kind: "capped", usd: 50 },
})

const vaultPresent = (): VaultState => ({
  state: "present",
  waysIn: [
    { factor: "passphrase", label: "main", available: true },
    { factor: "security key", label: "yubikey-a", available: true },
  ],
  lastVerifiedBackupAt: CLOCK - 12 * 86_400_000,
  lastBackupAt: CLOCK - 12 * 86_400_000,
  lastBackupWhere: "iCloud",
  readAt: CLOCK,
})

/** Two Candle wallets, an agent wallet two agents spend from, one with no cap, and a vault with a key listed. */
export const fullHome = (o: { balances?: boolean; vault?: VaultState } = {}): WalletHome => ({
  readAt: CLOCK,
  embedded: {
    label: EMBEDDED_WALLET_GROUP,
    signs: CANDLE_SIGNS,
    wallets: [
      wallet({ kind: "embedded", address: EMBEDDED, name: "embedded", native: { symbol: "SOL", amount: 4.21 }, usd: 612.4, agents: ["momentum", "swing"] }),
      wallet({ kind: "embedded", address: HOOD_EMBEDDED, chain: "hood", name: "embedded Hood", native: { symbol: "ETH", amount: 0.3 }, usd: 1020.15, agents: [] }),
    ],
  },
  agents: {
    label: AGENT_WALLETS_GROUP,
    signs: CAPPED_KEYS,
    wallets: [wallet({ kind: "agent", address: TEE, name: "scout-1", label: "scout-1", native: { symbol: "SOL", amount: 2 }, tokens: 3, usd: 331, agents: ["momentum"] })],
    keys: [
      {
        agent: "momentum",
        caps: [
          { by: "Harness", usd: 50, usedUsd: 12, window: "day", resetsAt: CLOCK + 3_600_000 },
          { by: "Candle", usd: 300, usedUsd: null, window: "week", resetsAt: CLOCK + 3 * 86_400_000 },
        ],
        state: "capped",
        canSpendUsd: 38,
      },
      { agent: "swing", caps: [], state: "no-cap", canSpendUsd: null },
    ],
  },
  vault: {
    label: vaultGroupLabel("linux"),
    signs: ONLY_YOU_SIGN,
    vault: o.vault ?? vaultPresent(),
    keys: [wallet({ kind: "vault", address: VAULT_KEY, name: "treasury", label: "treasury", native: { symbol: "SOL", amount: o.balances ? 3 : null }, tokens: o.balances ? 0 : null, usd: o.balances ? 600 : null })],
    balances: o.balances === true,
  },
  total: { usd: 1963.55 + (o.balances ? 600 : 0), partial: false, vault: o.balances === true },
  agentsCanSpend: { kind: "no-cap", agents: ["swing"] },
})

/** Every key on the account: momentum's, held here and kept to scout-1; swing's, with no cap from Candle; a laptop key the Candle Harness doesn't hold, stopped. */
export const accessScene = (SCOUT = { address: TEE, name: "scout-1", chain: "solana" }): AgentAccess => ({
  readAt: CLOCK,
  keys: [
    {
      prefix: "Momentum",
      label: "momentum",
      agent: "momentum",
      level: "Write",
      caps: [
        { by: "Candle", usd: 300, usedUsd: 40, window: "week", resetsAt: CLOCK + 3 * 86_400_000 },
        { by: "Harness", usd: 50, usedUsd: 12, window: "day", resetsAt: CLOCK + 3_600_000 },
      ],
      wallets: { scope: "selected", embedded: "allowed", selected: [SCOUT], bound: [SCOUT] },
      state: "active",
      stateWords: "active",
      changes: {
        stop: { way: "at-once" },
        rotate: { way: "steps" },
        revoke: { way: "at-once" },
        cap: { way: "steps" },
        level: { way: "at-once" },
        embedded: { way: "at-once" },
        wallets: { way: "at-once" },
        scope: { way: "not-here", why: "Widening a key to every wallet is yours in Candle's agent console." },
        "approve-signer": { way: "steps" },
      },
    },
    {
      prefix: "Swingkey",
      label: "swing",
      agent: "swing",
      level: "Write",
      caps: [],
      wallets: { scope: "all", embedded: "allowed", selected: null, bound: [] },
      state: "active",
      stateWords: "active",
      changes: { stop: { way: "at-once" }, rotate: { way: "steps" }, revoke: { way: "at-once" }, cap: { way: "steps" }, level: { way: "at-once" }, embedded: { way: "at-once" }, scope: { way: "at-once" } },
    },
    {
      prefix: "Laptop01",
      label: "laptop",
      level: "Read",
      caps: [],
      wallets: { scope: "all", embedded: "denied", selected: null, bound: [] },
      state: "stopped",
      stateWords: "stopped",
      changes: { resume: { way: "steps" }, rotate: { way: "not-here", why: "The Candle Harness keeps only its own agents' keys: rotate it in your terminal with candle keys rotate Laptop01." }, revoke: { way: "at-once" } },
    },
  ],
})
