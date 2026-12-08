// The Move form on screen: m opens it on the picked wallet, w on a new address; the destination picker's groups; the
// rail's limits stated before Review; a new address clicked through, never entered; the CLI's steps drawn in place in
// its own words, a secret drawn as hidden and sent only to the core; an older CLI said plainly with today's line for
// the prompt pane; Windows's missing vault rails said why. Kept as frames.
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { act } from "react"
import { drawScene, EMBEDDED, TEE } from "../../test/frame-scenes"
import { fullHome, VAULT_KEY } from "../../test/wallet-home-scene"
import { CoreClientError } from "../core/client"
import { type CeremonyEvent, CLI_NO_CHANNEL, updateTheCli } from "../shared/ceremony"
import { NO_VAULT_ON_WINDOWS, type WalletHome } from "../shared/wallet-home"

process.env.TZ = "UTC"
const DIR = join(import.meta.dir, "../../test/fixtures/frames")
const UPDATE = process.env.UPDATE_FRAMES === "1"
const SECRET = "frame-sentinel-passphrase"
const NEW = "NewP1aceXq7mWvT3nJ5kR8sY2uZ4cB6dF9gH1jK3mN5"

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
      else if (k === "esc") {
        s.mockInput.pressEscape()
        await Bun.sleep(30)
      } else if (k === "backspace") s.mockInput.pressBackspace()
      else s.mockInput.typeText(k)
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

const lineOf = (s: Drawn["setup"]) => s.captureCharFrame().split("\n").find((r) => r.startsWith("›"))?.trim() ?? ""
const push = (drawn: Drawn, e: CeremonyEvent) => act(async () => drawn.session.push("ceremony", e))

for (const [width, height] of [
  [120, 30],
  [80, 24],
] as const) {
  test(`m opens the Move form on the picked wallet, the rail's limits said before Review, at ${width}×${height}`, async () => {
    const drawn = await walletTab(width, height)
    await click(drawn.setup, "treasury")
    await keys(drawn.setup, "m")
    expect(drawn.setup.captureCharFrame()).toContain("treasury · vault key · Solana")
    await keys(drawn.setup, "enter")
    const picker = drawn.setup.captureCharFrame()
    for (const group of ["YOUR WALLETS", "SAVED", "NEW ADDRESS"]) expect(picker).toContain(group)
    expect(picker).toContain("scout-1 · agent wallet · Solana  Your vault to an agent wallet")
    await compare(`move-picker-${width}x${height}`, drawn.setup)
    await keys(drawn.setup, "down", "enter", "right", "down", "0", ".", "5")
    const form = drawn.setup.captureCharFrame()
    expect(form).toContain("candle vault fund")
    expect(form).toContain("Minimum")
    expect(form).toContain("in scout-1,")
    await compare(`move-form-${width}x${height}`, drawn.setup)
  })
}

test("a new address: w opens the picker on it, Review says the limits, and only a click sends to it", async () => {
  const drawn = await walletTab(120, 30)
  await click(drawn.setup, "treasury")
  drawn.session.moveAnswer = (params) =>
    params.newAddress === NEW ? { state: "started", ceremonyId: "move-1", rail: "vault-transfer", command: `candle vault transfer ${NEW} --amount 0.5 --asset SOL --from treasury`, notes: ["Sends 0.5 SOL from treasury to a new address."] } : { state: "new-address", address: NEW, grouped: "NewP 1ace Xq7m WvT3 nJ5k R8sY 2uZ4 cB6d F9gH 1jK3 mN5", notes: [] }
  await keys(drawn.setup, "w", NEW, "enter", "down", "0.5", "enter", "enter")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.start").map((r) => r.params)).toEqual([{ rail: "vault-transfer", from: VAULT_KEY, to: NEW, asset: "SOL", amount: "0.5" }])
  expect(drawn.setup.captureCharFrame()).toContain("A NEW ADDRESS")
  await compare("move-new-address-120x30", drawn.setup)
  await keys(drawn.setup, "enter")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.start")).toHaveLength(1)
  await click(drawn.setup, "send to this new address")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.start").at(-1)?.params).toMatchObject({ newAddress: NEW })
  expect(drawn.setup.captureCharFrame()).toContain(`candle vault transfer ${NEW}`)
})

test("the CLI's steps drawn in place: a secret drawn hidden and sent only to the core, a typed confirm typed by the person, how it ended", async () => {
  const drawn = await walletTab(120, 30)
  drawn.session.moveAnswer = () => ({ state: "started", ceremonyId: "move-1", rail: "vault-fund", command: `candle vault fund ${TEE} --amount 1 --asset SOL`, notes: [] })
  const id = "move-1"
  await click(drawn.setup, "treasury")
  expect(drawn.session.wanted.at(-1)).not.toContain("ceremony")
  await keys(drawn.setup, "m", "enter", "down", "enter", "down", "1", "enter", "enter")
  expect(drawn.session.wanted.at(-1)).toContain("ceremony")
  await push(drawn, { ceremonyId: id, type: "hello", cli: "0.13.74" })
  await push(drawn, { ceremonyId: id, type: "step", step: { v: 1, type: "step", id: 1, kind: "secret", text: "Vault passphrase (input hidden): ", secret: true } })
  await settle(drawn.setup)
  await keys(drawn.setup, SECRET)
  expect(drawn.setup.captureCharFrame()).not.toContain(SECRET)
  expect(lineOf(drawn.setup)).not.toContain(SECRET)
  await compare("move-secret-120x30", drawn.setup)
  await keys(drawn.setup, "enter")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.answer").map((r) => r.params)).toEqual([{ ceremonyId: id, step: 1, text: SECRET }])
  await push(drawn, { ceremonyId: id, type: "step", step: { v: 1, type: "step", id: 2, kind: "show", stream: "stdout", text: `to   ${TEE.match(/.{1,4}/g)!.join(" ")}\n`, secret: false } })
  await push(drawn, { ceremonyId: id, type: "step", step: { v: 1, type: "step", id: 3, kind: "confirm", word: "confirm", text: `Type confirm to send 1 SOL to ${TEE}: `, secret: false } })
  await settle(drawn.setup)
  await keys(drawn.setup, "confirm")
  expect(drawn.setup.captureCharFrame()).toContain(`to   ${TEE.match(/.{1,4}/g)!.join(" ")}`)
  expect(drawn.setup.captureCharFrame()).toContain("confirm▏")
  await compare("move-confirm-120x30", drawn.setup)
  await keys(drawn.setup, "enter")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.answer").at(-1)?.params).toEqual({ ceremonyId: id, step: 3, text: "confirm" })
  await push(drawn, { ceremonyId: id, type: "step", step: { v: 1, type: "step", id: 5, kind: "show", stream: "stdout", text: "Sent: FakeSig1111\n", secret: false } })
  await push(drawn, { ceremonyId: id, type: "ended", outcome: { kind: "finished", exitCode: 0, words: "Done: your vault to an agent wallet finished." } })
  await settle(drawn.setup)
  const frame = drawn.setup.captureCharFrame()
  expect(frame).toContain("Vault passphrase (input hidden): (answered)")
  expect(frame).toContain("Sent: FakeSig1111")
  expect(frame).toContain("Done: your vault to an agent wallet finished.")
  await compare("move-ended-120x30", drawn.setup)
  await keys(drawn.setup, "esc")
  expect(drawn.session.wanted.at(-1)).not.toContain("ceremony")
  for (const r of drawn.session.requests.filter((x) => x.method !== "ceremony.answer")) expect(JSON.stringify(r)).not.toContain(SECRET)
})

// The embedded wallet out with no Withdraw key on the profile, in CLI 0.13.78's words and order, from candle-monorepo
// 51db76b38 (packages/cli/src/commands/transfer.ts embeddedTransfer, owner-confirm.ts cliOwnerConfirmHooks, client.ts
// apiRequest, and transfer.test.ts's owner suite): what moves and its client id, Candle's browser confirm with the link
// and the code, the line to approve only what you ran, the wait, then one of its endings. Nothing is asked here.
const CLIENT = "transfer-6f1c2a9e-4b7d-4e2a-9c3f-1d2e3f4a5b6c"
const OWNER_MOVE = [
  { stream: "stdout", text: `Transfer 0.1 SOL from your embedded wallet (solana) to ${VAULT_KEY}\n` },
  { stream: "stdout", text: `Client id: ${CLIENT} (if the answer is lost, run this command again with --client-id ${CLIENT}: Candle answers with that transfer and never sends it twice)\n` },
  { stream: "stdout", text: "This profile has no Withdraw key, so Candle asks you to approve this exact transfer in the browser. Nothing moves until you do.\n" },
] as const
const OWNER_CONFIRM = `This needs your approval in the browser as Economic-Brown-Mollusk (Acct…1111): Send 0.1 SOL on Solana from your embedded wallet to one of your own wallets\nTo: ${VAULT_KEY}\nOpen https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD\nCode: KQ7M-3XPD\nThe browser must be signed in as Economic-Brown-Mollusk (Acct…1111).\nOnly approve if you just ran this command.\nWaiting for approval (expires in 5 minutes)...\n`
const OWNER_ENDS = {
  approved: { said: [{ stream: "stderr", text: "Approved. Sending the request again.\n" }, { stream: "stdout", text: `${JSON.stringify({ success: true, chain: "solana", destinationClass: "own", signature: "OwnerSig1", asset: "SOL", amountRaw: "100000000", to: VAULT_KEY, clientTransferId: CLIENT }, null, 2)}\n` }], outcome: { kind: "finished", exitCode: 0, words: "Done: embedded wallet out finished." } },
  denied: { said: [{ stream: "stderr", text: "Denied in the browser; nothing changed.\n" }], outcome: { kind: "didnt_finish", exitCode: 1, words: "It didn't finish (exit 1): refused, answered no, or failed partway. Check the wallet before sending again." } },
  expired: { said: [{ stream: "stderr", text: "The confirmation expired; nothing changed. Run the command again.\n" }], outcome: { kind: "didnt_finish", exitCode: 1, words: "It didn't finish (exit 1): refused, answered no, or failed partway. Check the wallet before sending again." } },
} as const
const UNAVAILABLE = "This Candle API does not take the owner's transfer from the embedded wallet yet. Nothing was sent. Move it with a Withdraw key (candle keys create --access withdraw --embedded-wallet allow), or from candle.tv.\n"

async function ownerMove(said: readonly { stream: string; text: string }[]): Promise<Drawn> {
  const drawn = await walletTab(120, 30)
  drawn.session.moveAnswer = () => ({ state: "started", ceremonyId: "move-1", rail: "transfer", command: `candle transfer --to ${VAULT_KEY} --asset SOL --amount 0.1 --wallet embedded`, notes: [] })
  await click(drawn.setup, "embedded")
  await keys(drawn.setup, "m", "enter", "down", "down", "enter", "down", "right", "down", "0.1", "enter", "enter")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.start").map((r) => r.params)).toEqual([{ rail: "transfer", from: EMBEDDED, to: VAULT_KEY, asset: "SOL", amount: "0.1" }])
  await push(drawn, { ceremonyId: "move-1", type: "hello", cli: "0.13.78" })
  let id = 1
  for (const s of said) await push(drawn, { ceremonyId: "move-1", type: "step", step: { v: 1, type: "step", id: id++, kind: "show", stream: s.stream as "stdout" | "stderr", text: s.text, secret: false } })
  await settle(drawn.setup)
  return drawn
}

test("the embedded wallet out, approved in the browser: CLI 0.13.78's words in place, the link whole, nothing to type, then sent", async () => {
  const drawn = await ownerMove([...OWNER_MOVE, { stream: "stderr", text: OWNER_CONFIRM }])
  const waiting = drawn.setup.captureCharFrame()
  for (const l of ["Open https://candle.tv/dev/agent/confirm?code=KQ7M-3XPD", "Code: KQ7M-3XPD", "Only approve if you just ran this command.", "Waiting for approval (expires in 5 minutes)...", "the CLI is working: it says how it ends"]) expect(waiting).toContain(l)
  await compare("move-owner-confirm-120x30", drawn.setup)
  await keys(drawn.setup, "y", "enter")
  expect(drawn.session.requests.filter((r) => r.method === "ceremony.answer")).toEqual([])
  let id = 100
  for (const s of OWNER_ENDS.approved.said) await push(drawn, { ceremonyId: "move-1", type: "step", step: { v: 1, type: "step", id: id++, kind: "show", stream: s.stream, text: s.text, secret: false } })
  await push(drawn, { ceremonyId: "move-1", type: "ended", outcome: OWNER_ENDS.approved.outcome })
  await settle(drawn.setup)
  const frame = drawn.setup.captureCharFrame()
  expect(frame).toContain("Approved. Sending the request again.")
  expect(frame).toContain("Done: embedded wallet out finished.")
  await compare("move-owner-sent-120x30", drawn.setup)
})

test("the embedded wallet out, declined, expired, or not offered by Candle's API: each ending in the CLI's words, then the core's", async () => {
  for (const end of ["denied", "expired"] as const) {
    const drawn = await ownerMove([...OWNER_MOVE, { stream: "stderr", text: OWNER_CONFIRM }])
    for (const s of OWNER_ENDS[end].said) await push(drawn, { ceremonyId: "move-1", type: "step", step: { v: 1, type: "step", id: 50, kind: "show", stream: s.stream, text: s.text, secret: false } })
    await push(drawn, { ceremonyId: "move-1", type: "ended", outcome: OWNER_ENDS[end].outcome })
    await settle(drawn.setup)
    const frame = drawn.setup.captureCharFrame().replace(/[│\s]+/g, " ")
    expect(frame).toContain(OWNER_ENDS[end].said[0]!.text.trim())
    expect(frame).toContain("It didn't finish (exit 1)")
    await act(async () => setup?.dispose())
    setup = undefined
  }
  const drawn = await ownerMove([...OWNER_MOVE, { stream: "stderr", text: UNAVAILABLE }])
  await push(drawn, { ceremonyId: "move-1", type: "ended", outcome: OWNER_ENDS.denied.outcome })
  await settle(drawn.setup)
  const frame = drawn.setup.captureCharFrame().replace(/[│\s]+/g, " ")
  expect(frame).toContain("This Candle API does not take the owner's transfer from the embedded wallet yet. Nothing was sent.")
  expect(frame).not.toContain("Open https://")
})

test("an older CLI: the form says update, and offers today's line for the prompt pane; nothing fails silently", async () => {
  const drawn = await walletTab(120, 30)
  await click(drawn.setup, "treasury")
  const line = `candle vault fund ${TEE} --amount 1 --asset SOL`
  drawn.session.moveAnswer = () => new CoreClientError(CLI_NO_CHANNEL, updateTheCli("0.13.60"), { line, found: "0.13.60" })
  await keys(drawn.setup, "m", "enter", "down", "enter", "down", "1", "enter", "enter")
  expect(drawn.setup.captureCharFrame()).toContain("needs candle 0.13.74 or later")
  // The core's words are every surface's; the prompt pane is the TUI's own to name.
  expect(updateTheCli("0.13.60")).not.toContain("pane")
  expect(drawn.setup.captureCharFrame().replace(/[│\s]+/g, " ")).toContain("Until then it runs in the prompt pane: candle vault fund")
  await compare("move-older-cli-120x30", drawn.setup)
  await keys(drawn.setup, "enter")
  expect(lineOf(drawn.setup)).toContain(line)
})

test("on Windows the vault rails are absent, and the form says why", async () => {
  const home = fullHome()
  const drawn = await walletTab(120, 30, { ...home, vault: { ...home.vault, vault: { state: "unsupported", why: NO_VAULT_ON_WINDOWS }, keys: [] } })
  await click(drawn.setup, "embedded")
  await keys(drawn.setup, "m")
  await settle(drawn.setup)
  const frame = drawn.setup.captureCharFrame()
  expect(frame).toContain("No vault rails here")
  expect(frame).not.toContain("vault key ·")
})
