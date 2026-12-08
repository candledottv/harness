// The `wallet` topic's two halves (shared/wallet-topic.ts): the home, sent when it changed; and a deposit, sent when a
// confirmed transfer in first appears in a wallet's history. A holding that rose is only the cue to read that
// wallet's history again, now and twice more as the chain finalizes it: the rise itself is never said as a deposit.
import { addressKey, chainOf } from "../shared/chains"
import type { WalletHome } from "../shared/wallet-home"
import type { PortfolioView } from "../shared/wallets-view"
import type { ChainTransfer, HistoryRead } from "./wallet-history"

/** The home, less when it was read: two homes with the same key say the same. */
export const homeKey = (home: WalletHome): string => JSON.stringify(home, (key, value) => (key === "readAt" ? undefined : value))

/** The transfers in that a read shows and the read before it didn't. The first good read only sets where to start. */
export function depositsLanded(before: HistoryRead | undefined, after: HistoryRead): ChainTransfer[] {
  if (!before || "error" in before || "error" in after) return []
  const seen = new Set(before.transfers.map((t) => `${t.signature}|${t.asset}|${t.direction}`))
  const oldest = before.transfers.reduce((min, t) => Math.min(min, t.at), Number.POSITIVE_INFINITY)
  // A transfer older than everything the last read held is one that fell off its window, not a new one.
  return after.transfers.filter((t) => t.direction === "in" && !seen.has(`${t.signature}|${t.asset}|${t.direction}`) && (before.transfers.length === 0 || t.at >= oldest))
}

/** The Solana wallets with a holding that rose since the last portfolio read: native or any token, by amount alone. */
export function holdingsRose(before: PortfolioView | undefined, after: PortfolioView): string[] {
  if (!before?.readAt) return []
  const held = (w: PortfolioView["wallets"][number]) => new Map<string, number>([["native", w.native?.amount ?? 0], ...(w.tokens ?? []).map((t): [string, number] => [t.mint, t.amount])])
  const was = new Map(before.wallets.map((w) => [addressKey(w.address), held(w)]))
  const rose: string[] = []
  for (const w of after.wallets) {
    if (chainOf(w.chain).family !== "solana") continue
    const prior = was.get(addressKey(w.address))
    if (!prior) continue
    if ([...held(w)].some(([what, amount]) => amount > (prior.get(what) ?? 0))) rose.push(w.address)
  }
  return rose
}

/** When the history of a wallet whose holding rose is read: at once, then again as the chain finalizes it. */
export const DEPOSIT_READS_MS: readonly number[] = [0, 20_000, 60_000]
/** A wallet's history is read at most this often on a cue. */
export const DEPOSIT_READ_GAP_MS = 15_000

export class DepositWatch {
  private readonly lastRead = new Map<string, number>()

  constructor(
    private readonly deps: {
      /** Reads one wallet's history, says each new transfer in, and keeps the read. */
      read: (address: string) => Promise<void>
      now: () => number
      /** Whether any view hears the topic: with none, nothing is read. */
      heard: () => boolean
    },
  ) {}

  cue(addresses: readonly string[]): void {
    if (!this.deps.heard()) return
    for (const address of addresses) {
      for (const ms of DEPOSIT_READS_MS) {
        const t = setTimeout(() => void this.readOnce(address), ms)
        t.unref?.()
      }
    }
  }

  private async readOnce(address: string): Promise<void> {
    const key = addressKey(address)
    const at = this.deps.now()
    if (!this.deps.heard() || at - (this.lastRead.get(key) ?? Number.NEGATIVE_INFINITY) < DEPOSIT_READ_GAP_MS) return
    this.lastRead.set(key, at)
    await this.deps.read(address).catch(() => {})
  }
}
