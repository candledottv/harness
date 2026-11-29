// Which wallets the Wallets and Positions panes show, so inactive wallets needn't crowd them, and the agent
// can be asked to show the active ones. It only changes what's shown: paying, limits and refusals read every
// wallet as before.
//
// - "active" (the default): wallets a Candle Harness agent can pay from. That's the embedded wallet when
//   an agent here is allowed it, and each TEE wallet bound to a configured agent's key, unless Candle has
//   stopped it. Wallets of keys outside the Candle Harness, and stopped ones, are hidden.
// - "all": every wallet on the account.
// - a list: the wallets named, by "embedded", a TEE wallet's label, or an address.
// - "group:<name>": the wallets in one of the person's groups (wallet-groups.ts).
//
// config.toml's `[wallets] show` is where a fresh install starts; the choice last made (a click, or the
// agent's harness_show_wallets) is kept in `state/wallets-shown.json`, as the mode is.
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { chmod, rename, writeFile } from "node:fs/promises"
import {
  isActive,
  parseShown,
  shownGroup,
  type ShownGroup,
  type ShownWallet,
  shownWallets,
  unknownNames,
  type WalletsShown,
} from "../shared/wallets-view"

export { isActive, parseShown, shownGroup, type ShownGroup, type ShownWallet, shownWallets, unknownNames, type WalletsShown }

export function readSavedShown(path: string): WalletsShown | undefined {
  try {
    const parsed = parseShown((JSON.parse(readFileSync(path, "utf8")) as { show?: unknown }).show)
    return parsed.ok ? parsed.shown : undefined
  } catch {
    return undefined
  }
}

export async function saveShown(path: string, shown: WalletsShown, now: number): Promise<void> {
  const temp = `${path}.tmp-${randomBytes(6).toString("base64url")}`
  await writeFile(temp, `${JSON.stringify({ show: shown, at: new Date(now).toISOString() })}\n`, { mode: 0o600, flag: "wx" })
  await chmod(temp, 0o600)
  await rename(temp, path)
}
