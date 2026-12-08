// The wallet home, asked of the core once on signing in and fresh (the vault's status read again) as the Wallet tab
// opens. Every change after that comes on the `wallet` topic (wallet-topic.ts), so nothing here reads it on a timer.
// The status bar's balance chip and the Wallet tab read what came back.
import { useEffect, useRef } from "react"
import { WALLET_HOME_METHOD, type WalletHome } from "../shared/wallet-home"

/** An answer that holds a home: an older core's, or a stand-in's, that doesn't is said as a failure. */
export const isWalletHome = (r: unknown): r is WalletHome =>
  typeof r === "object" && r !== null && typeof (r as WalletHome).total?.usd === "number" && Array.isArray((r as WalletHome).embedded?.wallets) && Array.isArray((r as WalletHome).agents?.keys) && typeof (r as WalletHome).vault?.vault === "object"

export function useWalletHome(
  session: { request<T>(method: string, params?: Record<string, unknown>): Promise<T> },
  on: boolean,
  opened: boolean,
  got: (home: WalletHome | undefined, failed?: string) => void,
): void {
  const wasOpen = useRef(false)
  useEffect(() => {
    const before = wasOpen.current
    wasOpen.current = opened
    const fresh = opened && !before
    // Leaving the tab reads nothing: the topic keeps the home.
    if (!on || (before && !opened)) return
    let live = true
    session.request<unknown>(WALLET_HOME_METHOD, fresh ? { fresh: true } : {}).then(
      (r) => {
        if (live) got(isWalletHome(r) ? r : undefined, isWalletHome(r) ? undefined : "the core answered without a wallet home")
      },
      (error) => {
        if (live) got(undefined, error instanceof Error ? error.message : String(error))
      },
    )
    return () => {
      live = false
    }
    // `got` is the frame's own, stable for its life.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, on, opened])
}
