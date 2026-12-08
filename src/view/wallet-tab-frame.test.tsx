// The Wallet tab on screen: the status bar's balance chip on every tab opens it; the list groups every wallet by who
// signs, with the total and the agents' worst case; d shows the picked wallet's deposit with its QR drawn here, v the
// vault card; m and w open the Move form (move-form-frame.test.tsx). Signed out, there's no tab and no
// chip. Kept as frames, as frames.test.tsx keeps the Trade tab's.
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { drawScene, EMBEDDED } from "../../test/frame-scenes"
import { fullHome } from "../../test/wallet-home-scene"
import { NO_VAULT_ON_WINDOWS, vaultGroupLabel } from "../shared/wallet-home"

process.env.TZ = "UTC"
const DIR = join(import.meta.dir, "../../test/fixtures/frames")
const UPDATE = process.env.UPDATE_FRAMES === "1"

type Drawn = Awaited<ReturnType<typeof drawScene>>
let setup: Drawn["setup"] | undefined
afterEach(async () => {
  const s = setup
  setup = undefined
  if (s) await act(async () => s.dispose())
})

const SIZES = [
  [160, 45],
  [120, 30],
  [80, 24],
] as const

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

async function press(s: Drawn["setup"], key: string) {
  await act(async () => s.mockInput.pressKey(key))
  await s.renderOnce()
}

/** Clicks the chip whose text is `label`, on the first row that holds it. */
async function click(s: Drawn["setup"], label: string) {
  const rows = s.captureCharFrame().split("\n")
  const y = rows.findIndex((r) => r.includes(` ${label} `))
  expect({ label, found: y >= 0 }).toEqual({ label, found: true })
  await act(async () => s.mockMouse.click(rows[y]!.indexOf(` ${label} `) + 1, y))
  await settle(s)
}


for (const [width, height] of SIZES) {
  test(`the balance chip on another tab, then the Wallet tab, at ${width}×${height}`, async () => {
    const drawn = await drawScene("trending", width, height, "trade")
    setup = drawn.setup
    await settle(drawn.setup)
    const top = () => drawn.setup.captureCharFrame().split("\n")[0]!
    const tabs = () => drawn.setup.captureCharFrame().split("\n")[1]!
    expect(top()).toContain("$1,964")
    expect(tabs()).toMatch(/\d Wal|Wallet/)
    await click(drawn.setup, "$1,964")
    const frame = drawn.setup.captureCharFrame()
    expect(frame).toContain("Wallet · $1,964")
    expect(frame).toContain("EMBEDDED WALLET")
    expect(frame).toContain("Candle signs")
    expect(frame).toContain("AGENT WALLETS")
    expect(frame).toContain("capped keys")
    expect(frame).toContain(vaultGroupLabel("linux").toUpperCase())
    expect(frame).toContain("only you sign")
    expect(frame).toContain("no cap set: swing can spend without a")
    await compare(`wallet-tab-${width}x${height}`, drawn.setup)
  })

  test(`d shows the picked wallet's deposit, its QR drawn here, at ${width}×${height}`, async () => {
    const drawn = await drawScene("trending", width, height, "trade")
    setup = drawn.setup
    await settle(drawn.setup)
    await click(drawn.setup, "$1,964")
    const before = drawn.session.requests.length
    await press(drawn.setup, "d")
    await settle(drawn.setup)
    const frame = drawn.setup.captureCharFrame()
    expect(frame).toContain("Deposit · embedded")
    expect(frame).toContain("SOL and Solana tokens only")
    expect(frame).toContain(EMBEDDED.slice(0, 24))
    // Drawn here: nothing asked of the core, or anyone, to draw it.
    expect(drawn.session.requests.slice(before).map((r) => r.method)).toEqual([])
    if (width >= 120) expect(frame).toMatch(/[▀▄█]{7}/)
    await compare(`wallet-tab-deposit-${width}x${height}`, drawn.setup)
  })

  test(`v opens the vault card, read without an unlock, at ${width}×${height}`, async () => {
    const drawn = await drawScene("trending", width, height, "trade")
    setup = drawn.setup
    await settle(drawn.setup)
    await click(drawn.setup, "$1,964")
    await press(drawn.setup, "v")
    await settle(drawn.setup)
    const frame = drawn.setup.captureCharFrame()
    expect(frame).toContain("Opens with")
    expect(frame).toContain('passphrase "main"')
    expect(frame).toContain("verified 12 days ago")
    await compare(`wallet-tab-vault-${width}x${height}`, drawn.setup)
  })
}

test("h shows every transfer in and out, newest first, with the wallets not read; ⏎ saves it as CSV", async () => {
  const drawn = await drawScene("trending", 120, 30, "trade")
  setup = drawn.setup
  await settle(drawn.setup)
  await click(drawn.setup, "$1,964")
  await press(drawn.setup, "h")
  await settle(drawn.setup)
  const frame = drawn.setup.captureCharFrame()
  expect(drawn.session.requests.filter((r) => r.method === "wallet.history").map((r) => r.params)).toEqual([{ fresh: true }])
  expect(frame.indexOf("out 1.5 SOL embedded to scout-1")).toBeLessThan(frame.indexOf("in 250 USDC embedded from Paye…1111"))
  expect(frame.indexOf("out 1.5 SOL")).toBeGreaterThan(0)
  expect(frame).toContain("Not read: embedded Hood, Hood transfers aren't read here yet.")
  await compare("wallet-tab-history-120x30", drawn.setup)
  await act(async () => drawn.setup.mockInput.pressEnter())
  await settle(drawn.setup)
  expect(drawn.session.saved.map((f) => f.name)).toEqual([`candle-wallet-history-${new Date(drawn.session.history.readAt).toISOString().slice(0, 19).replace(/[:T]/g, "-")}.csv`])
  expect(drawn.session.saved[0]!.text.split("\n")).toHaveLength(4)
  expect(drawn.setup.captureCharFrame()).toContain("Saved the wallet history as CSV: /exports/candle-wallet-history-")
})

test("the vault balances' switch is the person's, and the total counts the keys once it's on", async () => {
  const drawn = await drawScene("trending", 160, 45, "trade")
  setup = drawn.setup
  await settle(drawn.setup)
  await click(drawn.setup, "$1,964")
  await press(drawn.setup, "v")
  expect(drawn.setup.captureCharFrame()).toContain("Balances     off")
  expect(drawn.session.requests.some((r) => r.method === "wallet.vaultBalances")).toBe(false)
  await click(drawn.setup, "show balances")
  expect(drawn.session.requests.filter((r) => r.method === "wallet.vaultBalances").map((r) => r.params)).toEqual([{ on: true }])
  const frame = drawn.setup.captureCharFrame()
  expect(frame).toContain("Wallet · $2,564")
  expect(frame).toContain("the total counts the vault keys")
  expect(frame).toContain("hide balances")
  expect(frame).toMatch(/treasury +3 SOL +≈\$600/)
})

test("on Windows the vault's group says why there's no vault, and offers none", async () => {
  const drawn = await drawScene("trending", 120, 30, "trade")
  setup = drawn.setup
  drawn.session.home = { ...fullHome({ vault: { state: "unsupported", why: NO_VAULT_ON_WINDOWS } }), vault: { ...fullHome().vault, label: vaultGroupLabel("windows"), vault: { state: "unsupported", why: NO_VAULT_ON_WINDOWS }, keys: [] } }
  await click(drawn.setup, "$1,964")
  await press(drawn.setup, "v")
  await settle(drawn.setup)
  const frame = drawn.setup.captureCharFrame().replace(/[│\s]+/g, " ")
  expect(frame).toContain(vaultGroupLabel("windows").replace(/\s+/g, " "))
  expect(frame).toContain("Not on Windows yet. Your vault stays on your Mac or Linux machine")
  expect(frame).not.toContain("add a vault")
  expect(frame).not.toContain("unlock to list")
})

test("signed out, there's no Wallet tab and no balance chip", async () => {
  const drawn = await drawScene("trending", 120, 30, "trade")
  setup = drawn.setup
  await act(async () => drawn.session.push("status", { agents: [], activeAgent: "", paused: false }, true))
  await settle(drawn.setup)
  const [top, tabs] = drawn.setup.captureCharFrame().split("\n")
  expect(top).not.toContain("$1,964")
  expect(tabs).not.toContain("Wallet")
})
