// The vault flows' words (shared/vault-flows.ts holds the table): a flow and the view's fields to the candle command
// that does it, each field checked here, never a command line. Nothing here runs: core-main starts the words over the
// CLI's prompt channel, as it does a Move form rail.
import { flowProblem, RESTORE_COUNTS, type RestoreCount, VAULT_FLOWS, type VaultFlowId, type VaultFlowRequest } from "../shared/vault-flows"
import type { WayIn } from "../shared/wallet-home"

export type FlowWords = { ok: true; words: string[]; withRpcUrl: boolean } | { ok: false; code: string; message: string }

export function flowWords(
  req: VaultFlowRequest,
  ctx: {
    mac: boolean
    /** The ways in `vault status` lists. */
    ways: readonly WayIn[]
    /** The vault keys the person last listed, by label. */
    vaultLabels: readonly string[]
    /** An agent's key prefix, where the Candle Harness holds its key. */
    prefixOf: (agent: string) => string | undefined
  },
): FlowWords {
  const no = (code: string, message: string): FlowWords => ({ ok: false, code, message })
  if (typeof req.flow !== "string" || !Object.hasOwn(VAULT_FLOWS, req.flow)) return no("NOT_A_FLOW", "That isn't one of the vault's steps.")
  const problem = flowProblem(req, ctx.mac)
  if (problem) return no("BAD_FIELD", problem)
  const flow = req.flow as VaultFlowId
  switch (flow) {
    case "setup":
      return { ok: true, words: ["vault", "init"], withRpcUrl: false }
    case "factor-add":
      return { ok: true, words: ["vault", "factor", "add", req.factor!], withRpcUrl: false }
    case "factor-remove":
      if (!ctx.ways.some((w) => w.id === req.envelope)) return no("NOT_A_WAY_IN", "That isn't one of this vault's ways in.")
      if (ctx.ways.length < 2) return no("LAST_WAY_IN", "It's the vault's only way in: add another first.")
      return { ok: true, words: ["vault", "factor", "remove", req.envelope!], withRpcUrl: false }
    case "backup":
      return { ok: true, words: ["vault", "backup", "--to", req.path!], withRpcUrl: false }
    case "verify-backup":
      return { ok: true, words: ["vault", "verify-backup", req.path!], withRpcUrl: false }
    case "phrase-show":
      return { ok: true, words: ["vault", "phrase", "show"], withRpcUrl: false }
    case "restore": {
      const counts = (Object.keys(RESTORE_COUNTS) as RestoreCount[]).flatMap((k) => (req.counts?.[k] === undefined ? [] : [RESTORE_COUNTS[k].flag, String(req.counts[k])]))
      return { ok: true, words: ["vault", "restore", "--phrase", ...counts], withRpcUrl: true }
    }
    case "new-key":
      if (ctx.vaultLabels.some((l) => l.toLowerCase() === req.label!.toLowerCase())) return no("LABEL_TAKEN", `The vault already has a key called ${req.label}.`)
      return { ok: true, words: ["vault", "new-key", "--chain", req.chain!, "--label", req.label!], withRpcUrl: false }
    case "promote": {
      if (!ctx.vaultLabels.includes(req.from!)) return no("NOT_A_VAULT_KEY", "It sweeps home to one of your vault keys: unlock to list them, then pick one.")
      const prefix = ctx.prefixOf(req.agent!)
      if (!prefix) return no("NO_AGENT_KEY", `${req.agent} has no key in the Candle Harness to bind it to.`)
      return { ok: true, words: ["vault", "promote", "--from", req.from!, "--label", req.label!, "--to-key", prefix], withRpcUrl: false }
    }
  }
  return no("NOT_A_FLOW", "That isn't one of the vault's steps.")
}
