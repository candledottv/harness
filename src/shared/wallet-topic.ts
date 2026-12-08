// The `wallet` topic: the wallet home, sent to every view subscribed whenever it changes, so no view reads it again on
// a timer; and each deposit as it lands. A deposit has landed when a confirmed transfer into one of the account's
// wallets appears in its history (a `wallet.history` row with direction `in`), never when a balance rises: a balance
// rising is only the core's cue to read the history again. View only: no agent or harness connection subscribes.
import type { HistoryRow } from "./ceremony"
import type { WalletHome } from "./wallet-home"

export const WALLET_TOPIC = "wallet"

export type WalletTopicEvent =
  /** The home as it is now: the snapshot on subscribing, then each change. */
  | { type: "home"; home: WalletHome }
  /** A confirmed transfer into one of the account's wallets, seen for the first time. */
  | { type: "deposit"; row: HistoryRow }

/** What the Deposit screen says under the address: waiting, or what came. */
export function depositWords(landed: HistoryRow | undefined, money: (amount: number) => string): string {
  if (!landed) return "waiting for your deposit"
  return `received ${money(landed.amount)} ${landed.asset}${landed.counterparty.name ? ` from ${landed.counterparty.name}` : ""}`
}
