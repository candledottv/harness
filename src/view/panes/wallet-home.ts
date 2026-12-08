// The Wallet tab's two panes, from the core's one wallet home (`wallet.home`): every wallet by who signs for it, with
// the total and the most the agents could still spend today; and beside it the picked wallet in full, its deposit
// (the address whole, the chain in words, what may be sent, a QR drawn here), or the vault card. Move and withdraw
// put today's `candle …` line on the input line; nothing here signs or unlocks.
import { type AgentKey, canSpendWords, capWords, EMBEDDED_SPENDS, HOME_KIND_WORDS, homeWallets, type HomeWallet, keyWords, perpsWords, resetWords, VAULT_SPENDS, type VaultState, type WalletHome, type WayIn } from "../../shared/wallet-home"
import type { HistoryRow } from "../../shared/ceremony"
import { chainOf, sameAddress } from "../../shared/chains"
import { depositWords } from "../../shared/wallet-topic"
import { IN_THE_TERMINAL, VAULT_FLOWS, type VaultFlowId, vaultTodos } from "../../shared/vault-flows"
import { encodeQr, halfBlocks } from "../qr"
import { amount, shortAddress, wrap } from "../format"
import { C, fit } from "../theme"
import { chip, line, type Line, type Seg } from "./lines"

/** The built-in tab after the person's own, shown while signed in. */
export const WALLET_TAB = "Wallet"

/** The vault's row on the list, which opens its card. */
export const VAULT_ROW = "vault"

/** What the view holds of the home: the last answer, or why the last ask failed; and the deposits heard since it opened. */
export interface WalletHomeHeld {
  home?: WalletHome
  failed?: string
  /** Each confirmed transfer in, as the `wallet` topic said it, newest last. */
  deposits?: HistoryRow[]
}

/** The deposits the view keeps: enough for the Deposit screen to say what landed. */
export const DEPOSITS_KEPT = 20

/** The wallet the detail pane shows: the highlighted row, else the first embedded wallet; the vault's row is its card. */
export function pickedOf(home: WalletHome | undefined, id: string | undefined): HomeWallet | typeof VAULT_ROW | undefined {
  if (!home) return undefined
  if (id === VAULT_ROW) return VAULT_ROW
  const all = homeWallets(home)
  return all.find((w) => w.address === id) ?? all[0]
}

/** Whole dollars, as the home's figures are said: $4,363. */
export const dollars = (usd: number): string => `$${Math.round(usd).toLocaleString("en-US")}`

/** The status bar's balance chip: the total, ≈ where part of it wasn't read or priced. */
export const balanceChipWords = (home: WalletHome | undefined): string | undefined => (home ? `${home.total.partial ? "≈" : ""}${dollars(home.total.usd)}` : undefined)

export function walletHomeTitle(held: WalletHomeHeld | undefined): string {
  const home = held?.home
  return home ? `Wallet · ${balanceChipWords(home)}` : "Wallet"
}

/** "12 days ago", "3 h ago", "just now". */
export function agoWords(at: number, now: number): string {
  const s = Math.max(0, Math.round((now - at) / 1000))
  if (s < 60) return "just now"
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 48 * 3600) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86_400)} days ago`
}

/** A wallet's holdings: "2 SOL · 3 tokens" (the tokens left off where it's narrow), or why they weren't read. */
function holdings(w: HomeWallet, balances = true, tokensToo = true): string {
  if (!balances) return "balance off"
  if (w.unread !== undefined || w.native.amount === null) return "balance not read"
  const tokens = tokensToo && w.tokens ? ` · ${w.tokens} token${w.tokens === 1 ? "" : "s"}` : ""
  return `${amount(w.native.amount)} ${w.native.symbol}${tokens}`
}

const usdOf = (w: HomeWallet, balances = true): string => (!balances || w.usd === null ? "" : `≈${dollars(w.usd)}`)

/** A group's heading: its label in capitals, and who signs, dim, at the right; under it where both don't fit. */
const heading = (group: string, signs: string, width: number): Line[] => {
  const label = group.toUpperCase()
  const gap = width - label.length - signs.length
  if (gap < 2) return [{ segs: [{ text: label, fg: C.head, bold: true }] }, line(`  ${signs}`, C.dim)]
  return [{ segs: [{ text: label, fg: C.head, bold: true }, { text: `${" ".repeat(gap)}${signs}`, fg: C.dim }] }]
}

/**
 * A wallet's row: the mark on the picked one, its name, whose it is, what it holds and its dollars. Where it's narrow,
 * whose it is goes first, then the token count; the detail pane beside it says both.
 */
function walletRow(w: HomeWallet, o: { width: number; picked: boolean; nameWidth: number; balances?: boolean }): Line {
  const stopped = w.stopped ? "  stopped" : ""
  const name = fit(w.name, o.nameWidth).padEnd(o.nameWidth)
  const usd = usdOf(w, o.balances)
  const fits = (who: string, held: string) => `${o.picked ? "▸ " : "  "}${name}${who}${stopped}`.length + 2 + held.length + (usd ? usd.length + 2 : 0) <= o.width
  const whoAll = w.kind === "agent" && w.agents.length ? `  ${w.agents.join(", ")}` : ""
  const tokensToo = fits("", holdings(w, o.balances))
  const held = holdings(w, o.balances, tokensToo)
  const who = fits(whoAll, held) ? whoAll : ""
  const left = `${o.picked ? "▸ " : "  "}${name}${who}${stopped}`
  const right = `${held}${usd ? `  ${usd}` : ""}`
  const gap = Math.max(2, o.width - left.length - right.length)
  return {
    segs: [
      { text: left, fg: o.picked ? C.hi : C.ink },
      { text: " ".repeat(gap), fg: C.ink },
      { text: held, fg: held === "balance not read" || held === "balance off" ? C.dim : C.ink },
      ...(usd ? [{ text: `  ${usd}`, fg: C.dim }] : []),
    ],
    pick: { id: w.address, mint: "" },
  }
}

/** The vault's state in one line, for the list. */
export function vaultLine(vault: VaultState, now: number): { text: string; fg: string } {
  if (vault.state === "unsupported") return { text: vault.why, fg: C.dim }
  if (vault.state === "missing") return { text: "Add a vault: keys only you can sign with", fg: C.dim }
  if (vault.state === "unreadable") return { text: `couldn't read the vault: ${vault.why}`, fg: C.look }
  const ways = `${vault.waysIn.length} way${vault.waysIn.length === 1 ? "" : "s"} in`
  const backup = vault.lastVerifiedBackupAt !== null ? `backup verified ${agoWords(vault.lastVerifiedBackupAt, now)}` : vault.lastBackupAt !== null ? `backed up ${agoWords(vault.lastBackupAt, now)}, not verified` : "never backed up"
  return { text: `${ways} · ${backup}`, fg: vault.lastVerifiedBackupAt !== null && vault.waysIn.length > 1 ? C.dim : C.look }
}

/** The key strip: deposit, move, withdraw and the vault, each a chip, as their keys do. */
export const KEY_STRIP: readonly { key: string; does: string }[] = [
  { key: "d", does: "deposit" },
  { key: "m", does: "move" },
  { key: "w", does: "withdraw" },
  { key: "v", does: "vault" },
  { key: "k", does: "keys" },
  { key: "h", does: "history" },
]

function keyStrip(width: number): Line[] {
  const items = KEY_STRIP.map((k): Seg[] => [{ text: k.key, fg: C.dim }, { ...chip(k.does, "wallet"), ref: k.does }])
  const cells = (segs: readonly Seg[]) => segs.reduce((n, s) => n + s.text.length, 0)
  const rows: Seg[][] = [[]]
  for (const item of items) {
    const row = rows.at(-1)!
    const gap: Seg[] = row.length ? [{ text: " ", fg: C.dim }] : []
    if (row.length && cells(row) + cells(gap) + cells(item) > width) rows.push([...item])
    else row.push(...gap, ...item)
  }
  return rows.map((segs) => ({ segs }))
}

/** The list: the worst case, then each group with who signs, its wallets, and the vault. */
export function walletHomeLines(held: WalletHomeHeld | undefined, o: { width: number; now: number; pick?: string }): Line[] {
  const home = held?.home
  const width = Math.max(20, o.width)
  if (!home) return held?.failed ? wrap(`Couldn't read your wallets: ${held.failed}`, width).map((t) => line(t, C.look)) : [line("Reading your wallets…", C.dim)]
  const picked = pickedOf(home, o.pick)
  const pickedId = picked === VAULT_ROW ? VAULT_ROW : picked?.address
  const can = home.agentsCanSpend
  const worst = canSpendWords(can, dollars)
  const out: Line[] = can.kind === "capped" ? [{ segs: [{ text: "agents can spend ", fg: C.dim }, { text: dollars(can.usd), fg: C.hi }, { text: " more today", fg: C.dim }] }] : wrap(worst, width).map((t) => line(t, can.kind === "no-cap" ? C.look : C.dim))
  if (home.total.partial) out.push(line("part of it isn't read or priced yet: the total is what is", C.dim))
  if (home.total.vault) out.push(line("the total counts the vault keys", C.dim))
  if (home.failed) out.push(...wrap(`Couldn't read your wallets: ${home.failed}`, width).map((t) => line(t, C.look)))
  const nameWidth = Math.min(16, Math.max(8, ...homeWallets(home).map((w) => w.name.length)))
  out.push(line(""), ...heading(home.embedded.label, home.embedded.signs, width))
  for (const w of home.embedded.wallets) out.push(walletRow(w, { width, picked: w.address === pickedId, nameWidth }))
  if (home.embedded.wallets.length === 0) out.push(line("  not read yet", C.dim))
  if (home.agents.wallets.length > 0) {
    out.push(...heading(home.agents.label, home.agents.signs, width))
    for (const w of home.agents.wallets) out.push(walletRow(w, { width, picked: w.address === pickedId, nameWidth }))
  }
  out.push(...heading(home.vault.label, home.vault.signs, width))
  const v = vaultLine(home.vault.vault, o.now)
  out.push(...wrap(v.text, width - 4).map((t, i) => ({ segs: [{ text: `${i === 0 && pickedId === VAULT_ROW ? "▸ " : "  "}${t}`, fg: pickedId === VAULT_ROW && i === 0 ? C.hi : v.fg }], pick: { id: VAULT_ROW, mint: "" } })))
  for (const w of home.vault.keys) out.push(walletRow(w, { width, picked: w.address === pickedId, nameWidth, balances: home.vault.balances }))
  out.push(line(""), ...keyStrip(width))
  return out
}

const KEY_FG: Readonly<Record<AgentKey["state"], string>> = { capped: C.ink, "no-cap": C.look, held: C.look, unread: C.dim }

const wayWords = (w: WayIn): string => `${w.factor}${w.label && w.label !== w.factor ? ` "${w.label}"` : ""}${w.available ? "" : " (not here now)"}`

/** Chips in rows that fit the width. */
function chipRows(items: readonly Seg[][], width: number, indent = ""): Line[] {
  const cells = (segs: readonly Seg[]) => segs.reduce((n, s) => n + s.text.length, 0)
  const rows: Seg[][] = [[]]
  for (const item of items) {
    const row = rows.at(-1)!
    const gap: Seg[] = row.length ? [{ text: " ", fg: C.dim }] : indent ? [{ text: indent, fg: C.dim }] : []
    if (row.length && cells(row) + cells(gap) + cells(item) > width) rows.push([...(indent ? [{ text: indent, fg: C.dim }] : []), ...item])
    else row.push(...gap, ...item)
  }
  return rows.filter((r) => r.length).map((segs) => ({ segs }))
}

const flowChip = (id: VaultFlowId, label: string = VAULT_FLOWS[id].label.toLowerCase()): Seg[] => [{ ...chip(label, "wallet"), ref: `flow:${id}` }]

/** What to do next, from `vault status` alone: each with the step that does it. */
function todoLines(v: VaultState, width: number): Line[] {
  return vaultTodos(v).flatMap((todo) => {
    const words = wrap(todo.words, Math.max(10, width - 2))
    return [...words.map((t, i) => ({ segs: [{ text: i === 0 ? "! " : "  ", fg: C.look }, { text: t, fg: C.look }] })), { segs: [{ text: "  ", fg: C.ink }, ...flowChip(todo.flow, todo.act)] }]
  })
}

/** What stays in the terminal, each with its command: a click puts it on the input line. */
function terminalLines(width: number): Line[] {
  return [
    line("In the terminal", C.head),
    ...IN_THE_TERMINAL.flatMap((t): Line[] => {
      const cmd = t.line.trim()
      return cmd.length + t.does.length + 6 <= width ? [{ segs: [{ text: `  ${t.does}  `, fg: C.dim }, chip(cmd, "fill")], ref: t.line }] : [line(`  ${t.does}`, C.dim), { segs: [{ text: "    ", fg: C.dim }, chip(cmd, "fill")], ref: t.line }]
    }),
  ]
}

/** The vault card: what `vault status` says, with no unlock; what to do next; and each step, run here as the CLI's own. */
function vaultCard(home: WalletHome, width: number, now: number): Line[] {
  const v = home.vault.vault
  const out: Line[] = wrap("Only you sign: the candle CLI holds these keys, on this machine.", width).map((t) => line(t, C.dim))
  if (v.state === "unsupported") return [...wrap(v.why, width).map((t) => line(t, C.ink))]
  if (v.state === "unreadable") return [...out, ...wrap(`Couldn't read the vault: ${v.why}. It's read again when you come back to this tab.`, width).map((t) => line(t, C.look))]
  if (v.state === "missing") {
    return [
      ...wrap("No vault on this machine yet. A vault keeps keys only you can sign with, behind a passphrase, a security key or a passkey; the candle CLI makes it and holds it.", width).map((t) => line(t, C.ink)),
      line(""),
      ...todoLines(v, width),
      ...chipRows([flowChip("restore", "restore from your 24 words")], width, "  "),
    ]
  }
  const mark = (ok: boolean): Seg => ({ text: ok ? "✓ " : "! ", fg: ok ? C.good : C.look })
  const row = (ok: boolean | undefined, label: string, text: string, fg: string = C.ink): Line[] =>
    wrap(text, Math.max(10, width - 15)).map((part, i) => ({ segs: [i > 0 || ok === undefined ? { text: "  ", fg: C.ink } : mark(ok), { text: (i ? "" : label).padEnd(13), fg: C.dim }, { text: part, fg }] }))
  const ways = v.waysIn.map(wayWords).join(" · ") || "none read"
  out.push(line(""), ...row(v.waysIn.length > 1, "Opens with", ways))
  out.push(...row(v.lastVerifiedBackupAt !== null, "Backup", v.lastVerifiedBackupAt !== null ? `verified ${agoWords(v.lastVerifiedBackupAt, now)}` : "never verified", v.lastVerifiedBackupAt !== null ? C.ink : C.look))
  out.push(...row(undefined, "Last backup", v.lastBackupAt !== null ? `${agoWords(v.lastBackupAt, now)}${v.lastBackupWhere ? ` · ${v.lastBackupWhere}` : ""}` : "never", v.lastBackupAt !== null ? C.ink : C.look))
  const keys = home.vault.keys.length
  out.push(...row(undefined, "Keys", keys ? `${keys} listed when you last unlocked it` : "unlock to list them"))
  const on = home.vault.balances
  out.push({ segs: [{ text: "  ", fg: C.ink }, { text: "Balances".padEnd(13), fg: C.dim }, { text: on ? "read over your RPC  " : "off  ", fg: C.ink }, { ...chip(on ? "hide balances" : "show balances", "wallet"), ref: on ? "balancesOff" : "balancesOn" }] })
  if (!on) out.push(...wrap("Reading a vault key's balance asks your RPC about its address, which ties it to you there. Off until you show them.", width - 2).map((t) => line(`  ${t}`, C.dim)))
  const todos = todoLines(v, width)
  if (todos.length) out.push(line(""), line("Next", C.head), ...todos)
  out.push(line(""), line("Steps, here as the CLI asks them", C.head))
  out.push(
    ...chipRows(
      [
        flowChip("factor-add"),
        ...(v.waysIn.length > 1 ? [flowChip("factor-remove")] : []),
        flowChip("backup", "back up"),
        flowChip("verify-backup"),
        flowChip("phrase-show"),
        flowChip("new-key"),
        flowChip("promote", "new agent wallet"),
        [{ ...chip("unlock to list", "fill"), ref: "candle vault list" }],
      ],
      width,
      "  ",
    ),
  )
  out.push(line(""), ...terminalLines(width))
  return out
}

/** Who can spend from a wallet, under which caps. */
function whoCanSpend(w: HomeWallet, home: WalletHome, width: number, now: number): Line[] {
  if (w.kind === "vault") return wrap(VAULT_SPENDS, width).map((t) => line(t, C.dim))
  const out: Line[] = [line("Who can spend", C.head)]
  if (w.agents.length === 0) out.push(line(w.kind === "embedded" ? "  no agent pays from it yet" : "  no agent's key is bound to it", C.dim))
  for (const agent of w.agents) {
    const key = home.agents.keys.find((k) => k.agent === agent)
    const said = key ? { text: keyWords(key, now, dollars), fg: KEY_FG[key.state] } : { text: "its key isn't read", fg: C.dim }
    out.push(...wrap(`${agent} · ${said.text}`, Math.max(10, width - 2)).map((t, i) => (i === 0 ? { segs: [{ text: `  ${agent} · `, fg: C.ink }, { text: t.slice(agent.length + 3), fg: said.fg }] } : line(`  ${t}`, said.fg))))
    for (const cap of key?.caps ?? []) out.push(...wrap(capWords(cap, now, dollars), width - 4).map((t) => line(`    ${t}`, C.dim)))
  }
  if (w.kind === "embedded") out.push(...wrap(EMBEDDED_SPENDS, width).map((t) => line(t, C.dim)))
  return out
}

/** The detail pane's title: the wallet and what it is, its deposit, or the vault. */
export function walletDetailTitle(held: WalletHomeHeld | undefined, pick: string | undefined, deposit: boolean, width: number): string {
  const home = held?.home
  const picked = pickedOf(home, pick)
  if (!home || !picked) return "Wallet"
  if (picked === VAULT_ROW) return home.vault.label.length + 4 <= width ? home.vault.label : "Your vault"
  if (deposit) return `Deposit · ${picked.name}`
  // "embedded · embedded wallet" says it twice: the kind and the chain instead.
  const kind = HOME_KIND_WORDS[picked.kind]
  if (picked.name.toLowerCase().startsWith(kind.split(" ")[0]!)) return `${kind[0]!.toUpperCase()}${kind.slice(1)} · ${picked.receive.chainWords}`
  return `${picked.name} · ${kind}`
}

/** The QR as lines: dark modules on a light ground whatever the theme, so a phone reads it; never cut, so too narrow says so. */
export function qrLines(text: string, width: number): Line[] {
  const code = encodeQr(text)
  if (!code) return []
  const rows = halfBlocks(code)
  if (rows[0]!.length > width) return wrap(`Its QR needs ${rows[0]!.length} columns: widen the window to scan it, or copy the address.`, width).map((t) => line(t, C.dim))
  return rows.map((row) => ({ segs: [{ text: row, fg: "#000000", bg: "#ffffff" }] }))
}

/**
 * What landed since the Deposit screen opened: a confirmed transfer in, as its history says it, never a balance that
 * rose. A chain whose history isn't read here says so instead of waiting.
 */
function landedLines(w: HomeWallet, deposits: readonly HistoryRow[], since: number, width: number): Line[] {
  if (chainOf(w.chain).family !== "solana") return wrap(`${w.receive.chainWords} transfers aren't read here yet: a deposit shows in the balance once it's read.`, width).map((t) => line(t, C.dim))
  const landed = deposits.findLast((d) => d.direction === "in" && sameAddress(d.wallet.address, w.address) && d.at >= since - 60_000)
  return wrap(depositWords(landed, amount), width).map((t) => line(t, landed ? C.good : C.dim))
}

/** A deposit: the chain in words with what may be sent, the address whole with ⧉, its QR, and whether it landed. */
function depositLines(w: HomeWallet, width: number, deposits: readonly HistoryRow[], since: number): Line[] {
  const r = w.receive
  return [
    { segs: [{ text: r.chainWords, fg: C.hi, bold: true }, { text: ` · ${r.accepts}`, fg: C.ink }] },
    line(""),
    ...wrap(r.address, Math.max(10, width - 4)).map((part, i, all): Line => (i === all.length - 1 ? { segs: [{ text: part, fg: C.hi }, { text: " ", fg: C.ink }, chip("⧉", "copy")], ref: r.address } : line(part, C.hi))),
    line(""),
    ...landedLines(w, deposits, since, width),
    line(""),
    ...qrLines(r.address, width),
    line(""),
    ...wrap(`Send only ${r.accepts.replace(/ only$/, "")} to this address: anything else sent here is lost.`, width).map((t) => line(t, C.dim)),
    { segs: [{ ...chip("back", "wallet"), ref: "back" }] },
  ]
}

/** The picked wallet in full, its deposit, or the vault card. */
export function walletDetailLines(held: WalletHomeHeld | undefined, o: { width: number; now: number; pick?: string; depositSince?: number }): Line[] {
  const home = held?.home
  const width = Math.max(20, o.width)
  if (!home) return held?.failed ? wrap(`Couldn't read your wallets: ${held.failed}`, width).map((t) => line(t, C.look)) : [line("Reading your wallets…", C.dim)]
  const picked = pickedOf(home, o.pick)
  if (!picked) return [line("No wallet read yet.", C.dim)]
  if (picked === VAULT_ROW) return vaultCard(home, width, o.now)
  if (o.depositSince !== undefined) return depositLines(picked, width, held?.deposits ?? [], o.depositSince)
  const usd = usdOf(picked, picked.kind !== "vault" || home.vault.balances)
  return [
    { segs: [{ text: shortAddress(picked.address), fg: C.hi }, { text: " ", fg: C.ink }, chip("⧉", "copy"), { text: `  ${picked.receive.chainWords}`, fg: C.ink }], ref: picked.address },
    line(`${holdings(picked, picked.kind !== "vault" || home.vault.balances)}${usd ? ` ${usd}` : ""}${picked.unpriced ? ` · ${picked.unpriced} not priced` : ""}`, C.ink),
    ...(picked.unread ? wrap(`not read: ${picked.unread}`, width).map((t) => line(t, C.look)) : []),
    ...(picked.stopped ? [line("its key is stopped: it trades no more, and its funds go home with a sweep", C.look)] : []),
    ...(picked.perps ? wrap(`Hyperliquid ${perpsWords(picked.perps, dollars)}`, width).map((t) => line(t, picked.perps?.read ? C.ink : C.dim)) : []),
    line(""),
    ...whoCanSpend(picked, home, width, o.now),
    line(""),
    { segs: [{ ...chip("deposit", "wallet"), ref: "deposit" }, { text: " ", fg: C.ink }, { ...chip("move", "wallet"), ref: "move" }, { text: " ", fg: C.ink }, { ...chip("withdraw", "wallet"), ref: "withdraw" }] },
  ]
}
