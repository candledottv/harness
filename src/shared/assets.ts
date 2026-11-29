import { addressKey, type ChainSlug, chainOf, enabledChains, maybeChain, spentAssetAt } from "./chains"

export type BaseAsset = "SOL" | "USDC" | "CNDL" | "ETH" | "USDG"

const usdg = chainOf("hood").stablecoins.find((a) => a.symbol === "USDG")!

export const BASE_ASSETS: Readonly<Record<BaseAsset, { chain: ChainSlug; priceKey: string | undefined; decimals: number; address?: string }>> = {
  SOL: { chain: "solana", priceKey: "So11111111111111111111111111111111111111112", decimals: 9 },
  USDC: { chain: "solana", priceKey: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6 },
  CNDL: { chain: "solana", priceKey: "9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL", decimals: 6 },
  ETH: { chain: "hood", priceKey: "hood:native", decimals: 18 },
  USDG: { chain: "hood", priceKey: usdg.priceKey, decimals: usdg.decimals, address: usdg.address },
}

export function isBaseAsset(value: unknown): value is BaseAsset {
  return typeof value === "string" && Object.hasOwn(BASE_ASSETS, value)
}

export function baseAssetForMint(mint: unknown): BaseAsset | undefined {
  if (typeof mint !== "string") return undefined
  for (const [asset, info] of Object.entries(BASE_ASSETS)) {
    if (info.priceKey === mint || (info.address !== undefined && addressKey(info.address) === addressKey(mint))) return asset as BaseAsset
  }
  return undefined
}

export function spentSymbol(mint: unknown, chain?: ChainSlug): string | undefined {
  if (typeof mint !== "string") return undefined
  const on = (slug: ChainSlug) => chain === undefined || chain === slug
  const base = baseAssetForMint(mint)
  if (base !== undefined && base !== "CNDL" && on(BASE_ASSETS[base].chain)) return base
  for (const c of chain === undefined ? enabledChains() : [maybeChain(chain)].flatMap((c) => (c ? [c] : []))) {
    const asset = spentAssetAt(c, mint)
    if (asset && asset.symbol !== "CNDL" && !isBaseAsset(asset.symbol)) return asset.symbol
  }
  return undefined
}

export function followable(mint: unknown): boolean {
  return spentSymbol(mint) === undefined
}

export function notATradeToken(mint: unknown, chain?: ChainSlug): string | undefined {
  const spent = spentSymbol(mint, chain)
  if (spent === undefined) return undefined
  if (!isBaseAsset(spent)) {
    const entry = enabledChains().find((c) => c.wrappedNative?.symbol === spent)
    return `${spent} is wrapped ${entry?.native.symbol ?? "native"}, which trades on ${entry?.name ?? "its chain"} spend as ${entry?.native.symbol ?? "the native asset"}: it isn't a token to buy or sell. Nothing was sent.`
  }
  return `${spent} is what trades spend, not a token to buy or sell: convert it with a swap (candle_swap). Nothing was sent.`
}

export function quoteAssetOf(value: unknown): BaseAsset | undefined {
  if (value === undefined) return "SOL"
  const upper = typeof value === "string" ? value.toUpperCase() : ""
  return isBaseAsset(upper) ? upper : undefined
}

export function toRaw(amount: string, decimals: number): bigint | undefined {
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim())
  if (!match) return undefined
  const [, whole, frac = ""] = match
  if (frac.length > decimals) return undefined
  return BigInt(whole!) * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0")
}

export function fromRaw(raw: bigint, decimals: number): string {
  const scale = 10n ** BigInt(decimals)
  const whole = raw / scale
  const frac = (raw % scale).toString().padStart(decimals, "0").replace(/0+$/, "")
  return frac ? `${whole}.${frac}` : `${whole}`
}

export function settlementAsset(
  market: { chain: ChainSlug; candleLaunched: boolean; quoteMint?: string },
  quoteAsset: unknown,
): { asset: BaseAsset | undefined } | { invalid: string } {
  if (market.candleLaunched) return { asset: baseAssetForMint(market.quoteMint) }
  const chainAssets = (Object.keys(BASE_ASSETS) as BaseAsset[]).filter((a) => BASE_ASSETS[a].chain === market.chain)
  if (quoteAsset === undefined) return { asset: market.chain === "hood" ? "ETH" : "SOL" }
  const asset = typeof quoteAsset === "string" ? quoteAsset.toUpperCase() : ""
  if (isBaseAsset(asset) && BASE_ASSETS[asset].chain === market.chain) return { asset }
  return { invalid: `quoteAsset is ${chainAssets.map((a) => `"${a.toLowerCase()}"`).join(", ").replace(/, ([^,]*)$/, " or $1")} for a token on ${market.chain === "hood" ? "Hood" : "Solana"}.` }
}

export function priceText(usd: number): string {
  if (usd >= 1) return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
  return `$${Number(usd.toPrecision(4))}`
}

export function amountText(n: number): string {
  if (n >= 1000) return Math.round(n).toLocaleString("en-US")
  return String(Number(n.toPrecision(4)))
}
