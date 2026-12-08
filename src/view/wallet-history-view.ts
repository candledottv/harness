// The Wallet tab's history (h): every transfer in and out of the account's wallets, newest first, read from the
// core's `wallet.history`, with the wallets it couldn't read and why; ⏎ saves it as CSV (historyCsv) in a new file.
import { writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { WalletHistory } from "../shared/ceremony"
import { shortAddress } from "../shared/chains"

export interface HistoryOverlay {
  kind: "history"
  history?: WalletHistory
  failed?: string
  scroll?: number
}

const when = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`
const figure = (n: number) => (Math.abs(n) >= 1 ? n.toLocaleString("en-US", { maximumFractionDigits: 4 }) : n.toPrecision(4).replace(/0+$/, "").replace(/\.$/, ""))

export function historyLines(o: HistoryOverlay): string[] {
  if (o.failed) return [`The history wasn't read: ${o.failed}`]
  const h = o.history
  if (!h) return ["Reading the transfers in and out of your wallets…"]
  const rows = h.rows.map((r) => {
    const other = r.counterparty.name ?? shortAddress(r.counterparty.address)
    return `${when(r.at)}  ${r.direction === "in" ? "in " : "out"}  ${figure(r.amount)} ${r.asset}  ${r.wallet.name} ${r.direction === "in" ? "from" : "to"} ${other}`
  })
  const unread = h.unread.map((u) => `Not read: ${u.name}, ${u.why}.`)
  return [...(rows.length ? rows : ["No transfers in or out of your wallets yet."]), ...(unread.length ? ["", ...unread] : [])]
}

/** The file an export is saved as: the date and time it was read, so two never share a name. */
export const historyFileName = (h: WalletHistory): string => `candle-wallet-history-${new Date(h.readAt).toISOString().slice(0, 19).replace(/[:T]/g, "-")}.csv`

/** An export written as a new file in the home folder, readable by the person alone: never over one that's there. */
export async function saveToHome(name: string, text: string): Promise<string> {
  const path = join(homedir(), name)
  await writeFile(path, text, { mode: 0o600, flag: "wx" })
  return path
}
