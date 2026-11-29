// Canonical SHA-256 hash binding a rules bot's approved definition and run settings.
import { createHash } from "node:crypto"
import { canonicalJson } from "../shared/canonical-json"
import type { BotRunSettings, Definition } from "../shared/definition"

/**
 * The hash a bot is approved as: canonical JSON of the definition and its run settings. A field written in
 * another order, or a number written another way, hashes the same; anything that changes what the bot does
 * doesn't. Its name isn't in it: renaming a bot changes nothing it does.
 */
export function botHash(d: Definition, run: BotRunSettings): string {
  return createHash("sha256")
    .update(canonicalJson({ definition: d, agent: run.agent, wallet: run.wallet, maxSlippageBps: run.maxSlippageBps ?? null }), "utf8")
    .digest("hex")
}
