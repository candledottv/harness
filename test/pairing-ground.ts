// Where the real candle CLI may run its vault, key and send commands for a test: only on a GitHub-hosted runner, as the
// runner's own throwaway account, in a home the test makes under the runner's temp folder. The OS keychain belongs to
// an account, not to a home folder, and a person's machine holds real accounts and a real vault, so no HOME makes any
// other machine safe for it.
import { statSync } from "node:fs"
import { userInfo } from "node:os"
import { isAbsolute } from "node:path"

export interface Machine {
  env: Record<string, string | undefined>
  user: string
  platform: NodeJS.Platform
}

export const thisMachine = (): Machine => ({ env: process.env, user: userInfo().username, platform: process.platform })

/** The runner's temp folder, where the throwaway home goes, or why this machine isn't one the pairing runs on. */
export function pairingGround(m: Machine): { ok: true; temp: string } | { ok: false; why: string } {
  if (m.env.GITHUB_ACTIONS !== "true" || m.env.CI !== "true") return { ok: false, why: "this isn't a GitHub Actions runner" }
  if (m.env.RUNNER_ENVIRONMENT !== "github-hosted") return { ok: false, why: "this runner isn't GitHub-hosted, so it may be someone's own machine" }
  if (m.user !== "runner") return { ok: false, why: `this account is ${m.user}, not the hosted runner's throwaway one` }
  if (m.platform !== "linux" && m.platform !== "darwin") return { ok: false, why: `the CLI keeps no vault on ${m.platform}` }
  const temp = m.env.RUNNER_TEMP
  const isDir = (path: string) => statSync(path, { throwIfNoEntry: false })?.isDirectory() === true
  if (temp === undefined || !isAbsolute(temp) || !isDir(temp)) return { ok: false, why: "the runner names no temp folder to make a throwaway home in" }
  return { ok: true, temp }
}
