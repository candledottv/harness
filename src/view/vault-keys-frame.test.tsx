// The vault's guided steps and agent access on screen: the vault card says what to do next from its status alone and
// offers each step the CLI asks here, with what stays in the terminal and its command; a flow's steps are drawn in place
// in the CLI's own words, a secret typed hidden, and what a phrase-showing flow showed is gone once the CLI clears it,
// only its closing note kept when it ends; "new agent wallet" goes on from promote to funding it; k shows every key with its level, caps, wallets
// and state, a narrowing runs at once and anything else as the CLI's steps; on Windows the vault's steps are absent
// with the decided sentence, and keys still work; the Deposit screen waits, then says what landed. Kept as frames.
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { CLOCK, drawScene, EMBEDDED } from "../../test/frame-scenes"
import { fullHome, VAULT_KEY } from "../../test/wallet-home-scene"
import type { CeremonyEvent } from "../shared/ceremony"
import { RESTORE_COUNT_MAX, vaultTodos } from "../shared/vault-flows"
import { NO_VAULT_ON_WINDOWS, type VaultState, vaultGroupLabel, type WalletHome } from "../shared/wallet-home"
import { WALLET_TOPIC } from "../shared/wallet-topic"

process.env.TZ = "UTC"
const DIR = join(import.meta.dir, "../../test/fixtures/frames")
const UPDATE = process.env.UPDATE_FRAMES === "1"
const SECRET = "frame-sentinel-vault-passphrase"
const WORDS = Array.from({ length: 24 }, (_, i) => `framephrase${i + 1}`)

type Drawn = Awaited<ReturnType<typeof drawScene>>
let setup: Drawn["setup"] | undefined
afterEach(async () => {
  const s = setup
  setup = undefined
  if (s) await act(async () => s.dispose())
})

async function compare(name: string, s: Drawn["setup"]): Promise<void> {
  const chars = s.captureCharFrame()
  const runs = s
    .captureSpans()
    .lines.map((l, y) => `${y}: ${l.spans.map((sp) => `${[sp.fg.r, sp.fg.g, sp.fg.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}/${[sp.bg.r, sp.bg.g, sp.bg.b].map((v) => Math.round(v * 255).toString(16).padStart(2, "0")).join("")}${sp.attributes ? `+${sp.attributes}` : ""}×${sp.width}`).join(" ")}`)
    .join("\n")
  const got = `${chars}\n--- colours ---\n${runs}\n`
  const file = join(DIR, `${name}.txt`)
  if (UPDATE || !existsSync(file)) {
    if (!UPDATE) throw new Error(`No frame kept for ${name}: run with UPDATE_FRAMES=1 to keep this one.\n${got}`)
    mkdirSync(DIR, { recursive: true })
    writeFileSync(file, got)
    return
  }
  expect(got).toBe(readFileSync(file, "utf8"))
}

const settle = async (s: Drawn["setup"]) => {
  for (let i = 0; i < 3; i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 5)))
    await s.renderOnce()
  }
}

async function keys(s: Drawn["setup"], ...pressed: string[]) {
  for (const k of pressed) {
    await act(async () => {
      if (k === "up" || k === "down" || k === "left" || k === "right") s.mockInput.pressArrow(k)
      else if (k === "enter") s.mockInput.pressEnter()
      else if (k === "backspace") s.mockInput.pressBackspace()
      else if (k === "esc") {
        s.mockInput.pressEscape()
        await Bun.sleep(30)
      } else s.mockInput.typeText(k)
    })
    await s.renderOnce()
  }
  await settle(s)
}

async function click(s: Drawn["setup"], label: string) {
  const rows = s.captureCharFrame().split("\n")
  const y = rows.findIndex((r) => r.includes(` ${label} `))
  expect({ label, found: y >= 0 }).toEqual({ label, found: true })
  await act(async () => s.mockMouse.click(rows[y]!.indexOf(` ${label} `) + 1, y))
  await settle(s)
}

async function walletTab(width: number, height: number, home?: WalletHome) {
  const drawn = await drawScene("trending", width, height, "trade")
  setup = drawn.setup
  if (home) drawn.session.home = home
  await settle(drawn.setup)
  await click(drawn.setup, "$1,964")
  return drawn
}

const flat = (s: Drawn["setup"]) => s.captureCharFrame().replace(/[│╭╮╰╯─\s]+/g, " ")
const push = (drawn: Drawn, e: CeremonyEvent) => act(async () => drawn.session.push("ceremony", e))
const step = (id: number, kind: "show" | "secret" | "confirm" | "line" | "clear", text: string, more: Record<string, unknown> = {}) =>
  ({ v: 1, type: "step", id, kind, text, secret: kind === "secret", ...(kind === "show" ? { stream: "stdout" } : {}), ...(kind === "line" ? { choices: [] } : {}), ...more }) as never
const asked = (drawn: Drawn, method: string) => drawn.session.requests.filter((r) => r.method === method).map((r) => r.params)

const oneWayIn = (): VaultState => ({ state: "present", waysIn: [{ factor: "passphrase", label: "main", available: true }], lastVerifiedBackupAt: null, lastBackupAt: CLOCK - 30 * 86_400_000, lastBackupWhere: "file", lastChangedAt: CLOCK - 2 * 86_400_000, readAt: CLOCK })

test("the vault card says what's next from its status alone, offers each step here, and names what stays in the terminal", async () => {
  const home = fullHome({ vault: oneWayIn() })
  const drawn = await walletTab(120, 30, home)
  await keys(drawn.setup, "v")
  const frame = flat(drawn.setup)
  const todos = vaultTodos(home.vault.vault)
  expect(todos.map((t) => t.id)).toEqual(["second-way", "backup"])
  for (const t of todos) expect(frame).toContain(t.words)
  expect(frame).not.toContain("remove a way in")
  await compare("wallet-tab-vault-todos-120x30", drawn.setup)
  // A verified backup older than the vault's last change.
  const twoWays: VaultState = { state: "present", waysIn: [{ factor: "passphrase", label: "main", available: true }, { factor: "security key", label: "yubikey-a", available: true }], lastVerifiedBackupAt: CLOCK - 9 * 86_400_000, lastBackupAt: CLOCK - 9 * 86_400_000, lastBackupWhere: "iCloud", lastChangedAt: CLOCK - 86_400_000, readAt: CLOCK }
  const stale = await walletTab(120, 30, fullHome({ vault: twoWays }))
  await keys(stale.setup, "v")
  expect(flat(stale.setup)).toContain("back up again")
  expect(flat(stale.setup)).toContain("The vault changed after its last backup")
  // With no vault: set it up, or restore one from the 24 words.
  const none = await walletTab(120, 30, fullHome({ vault: { state: "missing", readAt: CLOCK } }))
  await keys(none.setup, "v")
  expect(flat(none.setup)).toContain(vaultTodos({ state: "missing", readAt: CLOCK })[0]!.act)
  expect(flat(none.setup)).toContain("restore from your 24 words")
})

test("restore: how many of each the person had, typed; one left empty goes as the CLI's own default, one past its bound never goes", async () => {
  const none = await walletTab(120, 30, fullHome({ vault: { state: "missing", readAt: CLOCK } }))
  none.session.flowAnswer = (params) => ({ state: "started", ceremonyId: "flow-3", flow: params.flow, command: "candle vault restore --phrase --count 3 --tee-count 2 --evm-count 1", notes: [], sensitive: true })
  await keys(none.setup, "v")
  await click(none.setup, "restore from your 24 words")
  expect(flat(none.setup)).toContain("so a larger number is safe")
  await keys(none.setup, "9999", "enter", "enter", "enter", "enter")
  expect(flat(none.setup)).toContain(`Each count is a whole number from 0 to ${RESTORE_COUNT_MAX}, or empty.`)
  expect(asked(none, "vault.flow")).toEqual([])
  await keys(none.setup, "up", "up", "up", "backspace", "backspace", "backspace", "3", "enter", "2", "enter", "enter")
  await compare("vault-flow-restore-120x30", none.setup)
  await keys(none.setup, "1", "enter")
  expect(asked(none, "vault.flow")).toEqual([{ flow: "restore", counts: { vault: 3, tee: 2, evm: 1 } }])
})

test("show the recovery phrase: the CLI's steps in place, the passphrase typed hidden, the words gone when the CLI clears them and when it ends", async () => {
  const drawn = await walletTab(120, 30)
  drawn.session.flowAnswer = (params) => ({ state: "started", ceremonyId: "flow-1", flow: params.flow, command: "candle vault phrase show", notes: [], sensitive: true })
  await keys(drawn.setup, "v")
  await click(drawn.setup, "show the recovery phrase")
  expect(flat(drawn.setup)).toContain("Shows your 24 words once")
  await compare("vault-flow-intro-120x30", drawn.setup)
  await keys(drawn.setup, "enter")
  expect(asked(drawn, "vault.flow")).toEqual([{ flow: "phrase-show" }])
  const id = "flow-1"
  await push(drawn, { ceremonyId: id, type: "hello", cli: "0.13.74" })
  await push(drawn, { ceremonyId: id, type: "step", step: step(1, "secret", "Vault passphrase (input hidden): "), sensitive: true })
  await settle(drawn.setup)
  await keys(drawn.setup, SECRET)
  expect(drawn.setup.captureCharFrame()).not.toContain(SECRET)
  await keys(drawn.setup, "enter")
  expect(asked(drawn, "ceremony.answer")).toEqual([{ ceremonyId: id, step: 1, text: SECRET }])
  await push(drawn, { ceremonyId: id, type: "step", step: step(2, "confirm", "Type understood to continue, or anything else to stop: ", { word: "understood" }), sensitive: true })
  await settle(drawn.setup)
  await keys(drawn.setup, "understood", "enter")
  // As commands/vault-phrase.ts draws them: four to a row, each number right-aligned.
  const rows = Array.from({ length: 6 }, (_, r) => `    ${WORDS.slice(r * 4, r * 4 + 4).map((w, i) => `${String(r * 4 + i + 1).padStart(2)}. ${w.padEnd(9)}`).join("  ").trimEnd()}\n`).join("")
  await push(drawn, { ceremonyId: id, type: "step", step: step(3, "show", rows), sensitive: true })
  await push(drawn, { ceremonyId: id, type: "step", step: step(4, "line", "Press Enter when you have saved the 24 words offline; the screen will clear for the check: ", { enter: true }), sensitive: true })
  await settle(drawn.setup)
  for (const w of WORDS.slice(0, 8)) expect(drawn.setup.captureCharFrame()).toContain(w)
  expect(flat(drawn.setup)).toContain("may show a secret")
  await compare("vault-flow-phrase-120x30", drawn.setup)
  await keys(drawn.setup, "enter")
  await push(drawn, { ceremonyId: id, type: "step", step: step(5, "clear", ""), sensitive: true })
  await push(drawn, { ceremonyId: id, type: "step", step: step(6, "line", "Type word 3: "), sensitive: true })
  await settle(drawn.setup)
  for (const w of WORDS) expect(drawn.setup.captureCharFrame()).not.toContain(w)
  expect(flat(drawn.setup)).toContain("the CLI cleared its screen")
  await keys(drawn.setup, WORDS[2]!, "enter")
  // What it says after the last answer is its closing note, and stays; the words it showed before don't.
  await push(drawn, { ceremonyId: id, type: "step", step: step(7, "show", "Read-back matched.\n"), sensitive: true })
  await push(drawn, { ceremonyId: id, type: "ended", outcome: { kind: "finished", exitCode: 0, words: "Done: show the recovery phrase finished." } })
  await settle(drawn.setup)
  const ended = drawn.setup.captureCharFrame()
  for (const w of WORDS) expect(ended).not.toContain(w)
  expect(flat(drawn.setup)).toContain("What it showed up to its last question or clear is gone from this window.")
  expect(flat(drawn.setup)).toContain("Read-back matched.")
  await compare("vault-flow-ended-120x30", drawn.setup)
  for (const r of drawn.session.requests.filter((x) => x.method !== "ceremony.answer")) expect(JSON.stringify(r)).not.toContain(SECRET)
})

test("new agent wallet: promote with the vault key it sweeps home to, then fund it from the Move form", async () => {
  const drawn = await walletTab(120, 30)
  drawn.session.flowAnswer = (params) => ({ state: "started", ceremonyId: "flow-2", flow: params.flow, command: "candle vault promote", notes: [], sensitive: false })
  await keys(drawn.setup, "v")
  await click(drawn.setup, "new agent wallet")
  expect(flat(drawn.setup)).toContain("treasury")
  await compare("vault-flow-promote-120x30", drawn.setup)
  await keys(drawn.setup, "enter", "enter", "enter")
  expect(asked(drawn, "vault.flow")).toEqual([{ flow: "promote", from: "treasury", agent: "momentum", label: "momentum-tee" }])
  await push(drawn, { ceremonyId: "flow-2", type: "hello", cli: "0.13.74" })
  await push(drawn, { ceremonyId: "flow-2", type: "step", step: step(1, "confirm", `Type confirm to promote a new TEE wallet with pinned vault ${VAULT_KEY}: `, { word: "confirm" }) })
  await settle(drawn.setup)
  await keys(drawn.setup, "confirm", "enter")
  expect(asked(drawn, "ceremony.answer").at(-1)).toEqual({ ceremonyId: "flow-2", step: 1, text: "confirm" })
  await push(drawn, { ceremonyId: "flow-2", type: "ended", outcome: { kind: "finished", exitCode: 0, words: "Done: new agent wallet finished." } })
  await settle(drawn.setup)
  expect(flat(drawn.setup)).toContain("next: fund it")
  await keys(drawn.setup, "enter")
  expect(flat(drawn.setup)).toContain("fund it")
  await keys(drawn.setup, "enter")
  expect(flat(drawn.setup)).toContain("From treasury · vault key · Solana")
  expect(flat(drawn.setup)).toContain("To (⏎ picks where it goes)")
})

for (const [width, height] of [
  [120, 30],
  [80, 24],
] as const) {
  test(`k shows every key: its level, caps and what's used, wallets and state, and how each change runs, at ${width}×${height}`, async () => {
    const drawn = await walletTab(width, height)
    await keys(drawn.setup, "k")
    expect(asked(drawn, "wallet.keys")).toEqual([{ fresh: true }])
    const frame = flat(drawn.setup)
    for (const words of ["Momentum", "Swingkey", "Laptop01", "stopped", "scout-1"]) expect(frame).toContain(words)
    expect(frame).not.toContain("cndl_")
    await compare(`wallet-keys-${width}x${height}`, drawn.setup)
  })
}

test("a narrowing runs at once and the keys are read again; a widening runs as the CLI's steps; a change not here says why and runs nothing", async () => {
  const drawn = await walletTab(120, 30)
  await keys(drawn.setup, "k")
  await keys(drawn.setup, "l")
  expect(asked(drawn, "wallet.keyChange")).toEqual([{ change: "level", key: "Momentum", level: "read" }])
  expect(asked(drawn, "wallet.keys")).toEqual([{ fresh: true }, { fresh: true }])
  await keys(drawn.setup, "o")
  expect(asked(drawn, "wallet.keyChange")).toHaveLength(1)
  expect(flat(drawn.setup)).toContain("Widening a key to every wallet is yours in Candle's agent console.")
  drawn.session.keyChangeAnswer = (params) => ({ state: "started", ceremonyId: "key-1", change: params.change, command: "candle keys rotate Momentum", notes: [] })
  await keys(drawn.setup, "r")
  expect(asked(drawn, "wallet.keyChange").at(-1)).toEqual({ change: "rotate", key: "Momentum" })
  await push(drawn, { ceremonyId: "key-1", type: "hello", cli: "0.13.74" })
  await push(drawn, { ceremonyId: "key-1", type: "step", step: step(1, "confirm", "Rotate Momentum? The old secret keeps working for 15 minutes. Type the prefix to confirm: ", { word: "Momentum" }) })
  await settle(drawn.setup)
  await keys(drawn.setup, "Momentum", "enter")
  expect(asked(drawn, "ceremony.answer").at(-1)).toEqual({ ceremonyId: "key-1", step: 1, text: "Momentum" })
  await push(drawn, { ceremonyId: "key-1", type: "ended", outcome: { kind: "finished", exitCode: 0, words: "Done: rotate a key finished. The new secret is where the Candle Harness keeps momentum's key, never shown." } })
  await settle(drawn.setup)
  expect(flat(drawn.setup)).toContain("never shown")
  await compare("wallet-keys-rotated-120x30", drawn.setup)
  await keys(drawn.setup, "esc")
  expect(asked(drawn, "wallet.keys").at(-1)).toEqual({ fresh: true })
})

test("on Windows the vault's steps are absent with the decided sentence, and the keys still open", async () => {
  const unsupported: VaultState = { state: "unsupported", why: NO_VAULT_ON_WINDOWS }
  const home = { ...fullHome({ vault: unsupported }), vault: { ...fullHome().vault, label: vaultGroupLabel("windows"), vault: unsupported, keys: [] } }
  const drawn = await walletTab(120, 30, home)
  await keys(drawn.setup, "v")
  const frame = flat(drawn.setup)
  expect(frame).toContain("Not on Windows yet.")
  for (const chip of ["show the recovery phrase", "new agent wallet", "back up", "add a way in"]) expect(frame).not.toContain(chip)
  await keys(drawn.setup, "k")
  expect(asked(drawn, "wallet.keys")).toEqual([{ fresh: true }])
  expect(flat(drawn.setup)).toContain("Momentum")
})

test("the Deposit screen waits for your deposit, then says what landed once a transfer in is in the history", async () => {
  const drawn = await walletTab(120, 30)
  await keys(drawn.setup, "d")
  expect(flat(drawn.setup)).toContain("waiting for your deposit")
  // A balance that rose says nothing: only the history's transfer in does.
  await act(async () => drawn.session.push(WALLET_TOPIC, { type: "home", home: fullHome({ balances: true }) }))
  await settle(drawn.setup)
  expect(flat(drawn.setup)).toContain("waiting for your deposit")
  const row = { at: Math.max(Date.now(), CLOCK), direction: "in", wallet: { address: EMBEDDED, name: "embedded", kind: "embedded" }, chain: "solana", counterparty: { address: "Sender1111111111111111111111111111111111111", name: "my exchange" }, asset: "SOL", amount: 1.5, signature: "DepositSig1" }
  await act(async () => drawn.session.push(WALLET_TOPIC, { type: "deposit", row }))
  await settle(drawn.setup)
  expect(flat(drawn.setup)).toContain("received 1.5 SOL from my exchange")
  await compare("wallet-tab-deposit-landed-120x30", drawn.setup)
})
