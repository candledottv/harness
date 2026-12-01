// Each harness's own sign-in, run in the prompt pane from onboarding. The
// list is fixed here, one command per engine, and nothing else runs this way: no arguments are typed, and
// the agent can't start one. It runs as the person, with their own HOME and environment, so the sign-in
// lands in the harness's own store, the one each engine's private home copies or links for a turn. The
// Candle Harness never sees or stores a model key: the harness takes it, by its own command.
//
// The commands and their screens, as recorded from each harness:
//   - Claude Code: `claude auth login` opens the browser and prints the link, then "Paste code here if prompted >";
//   - Codex: `codex login --device-auth`, a link and a code that expires in 15 minutes. The browser form holds a
//     fixed local port (1455), so two at once would clash, and it needs a browser on this machine;
//   - Grok: `grok login`, which is already the device form;
//   - OpenCode: `opencode auth login`, a searchable list of providers. It takes no provider on its command line;
//   - Pi: no sign-in command. Pi starts with its tools and extensions off, so nothing but its own `/login` can run.
// OpenCode's and Pi's lists offer Claude, ChatGPT and Grok subscriptions, which the Candle Harness holds back, so their
// step says so before the pane opens, and names the harness to use for each.
import type { Config } from "../config"
import type { CodingEngineId } from "../shared/engines"
import { HARNESS_SIGN_INS, type HarnessSignIn, harnessSignInArgv, HELD_BACK, INSTALL_LINES } from "../shared/onboarding"

export { HARNESS_SIGN_INS, type HarnessSignIn, harnessSignInArgv, HELD_BACK, INSTALL_LINES }

/** The binary config.toml names for an engine (engine.<name>.path). */
export function enginePathOf(config: Pick<Config, "engine">, id: CodingEngineId): string {
  const key = ({ "claude-code": "claude", codex: "codex", grok: "grok", opencode: "opencode", pi: "pi" } as const)[id]
  return config.engine[key].path
}
