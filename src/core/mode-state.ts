// The agent last made active survives a restart. It's kept in `state/active.json` (0600),
// so a reopened view returns to the last active agent instead of resetting to config.toml's default.
import { randomBytes } from "node:crypto"
import { readFileSync } from "node:fs"
import { chmod, rename, writeFile } from "node:fs/promises"

/**
 * The agent last made active survives a restart (otherwise a reopened view comes up on config.toml's
 * agent, and the person's next turns go to it unnoticed). Kept in `state/active.json`; one no longer
 * configured falls back to config.toml's `activeAgent`.
 */
export function startingAgent(path: string, configured: string, agents: readonly string[]): string {
  try {
    const agent = (JSON.parse(readFileSync(path, "utf8")) as { agent?: unknown }).agent
    return typeof agent === "string" && agents.includes(agent) ? agent : configured
  } catch {
    return configured
  }
}

export async function saveAgent(path: string, agent: string, now: number): Promise<void> {
  const temp = `${path}.tmp-${randomBytes(6).toString("base64url")}`
  await writeFile(temp, `${JSON.stringify({ agent, at: new Date(now).toISOString() })}\n`, { mode: 0o600, flag: "wx" })
  await chmod(temp, 0o600)
  await rename(temp, path)
}
