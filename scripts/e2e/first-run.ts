// The first-run script: the shipped binary driven through install and setup against real Candle, step by step,
// checking each screen for the words the code draws (screens.ts). It stops at the first step whose screen doesn't
// come, with the screen kept, so a build is run end to end before a person tries it.
//
//   bun scripts/e2e/first-run.ts start --route install|main [--release <folder>] [--size 120x34] [--account <address>]
//   first-run start --route mac --surface <ref> --release <folder> --out <folder> [--account <address>]   (the compiled binary, on the Mac)
//   bun scripts/e2e/first-run.ts resume --run <folder> [--at <step>]
//   first-run probe --surface <ref>   (cmux's words and keys, before anything is installed)
//
// Routes:
//   install  (tmux, Linux) a new Linux user with nothing: install.sh from the release folder, the CLI on a
//            yes, the PATH line as printed, then setup up to its engine step, where the harness isn't installed;
//            it's installed while setup is open and must be found within 3 s.
//   main     (tmux, Linux) this user's own Claude Code, signed in, with a fresh Candle Harness home and CLI profile
//            folder: all of setup, then the Candle Harness.
//   mac      (cmux, a Mac) a fresh macOS user's terminal: both of the above in one, with the harness's
//            real installer and its own sign-in a person's step. scripts/e2e/mac/ starts it: see its go.sh.
//
// A person's step (a device code to approve, the Agent Console, a deposit) ends the run with exit 3 and says what
// to do, in the terminal and in the run's pause.md; `resume` carries on from the next step once it's done. Every run
// writes run.md (each step, its time, pass or fail) and each step's screen beside it, in the run's folder under
// test/fixtures/raw/e2e/ (git-ignored: it holds an account's addresses).
import { spawnSync } from "node:child_process"
import { randomBytes } from "node:crypto"
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { MIN_CANDLE_CLI } from "../../src/setup/doctor"
import { testRelease } from "../install-switch"
import { PICKS, SCREENS } from "./screens"
import { CmuxTerm, type KeyName, type Term, TmuxTerm } from "./term"

type Route = "install" | "main" | "mac"

interface RunState {
  route: Route
  via: "tmux" | "cmux"
  /** The tmux target or cmux surface the Candle Harness runs in. */
  target: string
  /** A second terminal for side commands, on the tmux routes. */
  side?: string
  release?: string
  /** The new Linux user, on the install route. */
  user?: string
  /** Where the Candle Harness's home and the CLI's profiles are, on the main route. */
  home?: string
  next: number
  /** What steps read off the screen for later ones: a device code, a key prefix, an address. */
  data: Record<string, string>
  startedAt: string
}

class Paused extends Error {}
class StepFailed extends Error {}

const APP = resolve(import.meta.dir, "../..")
const PROMPT = "e2e$ "
/** How this script is started again: the compiled binary on the Mac (no Bun or repo there), else from the repo. */
const SELF = import.meta.path.startsWith("/$bunfs") ? process.execPath : "bun scripts/e2e/first-run.ts"

function sh(cmd: string[], opts: { input?: string; allowFail?: boolean } = {}): string {
  const r = spawnSync(cmd[0]!, cmd.slice(1), { input: opts.input, encoding: "utf8" })
  if (r.status !== 0 && !opts.allowFail) throw new Error(`${cmd.join(" ")} failed (${r.status}): ${(r.stderr || r.stdout || "").trim()}`)
  return r.stdout
}

/** The step's working context: the terminal, the run's folder, and the checks a step is made of. */
class Ctx {
  constructor(
    readonly term: Term,
    readonly dir: string,
    readonly state: RunState,
    readonly stepId: string,
  ) {}

  get data(): Record<string, string> {
    return this.state.data
  }
  type(text: string): void {
    this.term.type(text)
  }
  key(name: KeyName, times = 1): void {
    this.term.key(name, times)
  }
  /** A shell line, typed and sent. */
  line(text: string): void {
    this.term.type(text)
    this.term.key("enter")
  }
  screen(): string {
    return this.term.screen()
  }
  keep(suffix: string, screen = this.screen()): string {
    const file = join(this.dir, `${String(this.state.next).padStart(2, "0")}-${this.stepId}${suffix ? `-${suffix}` : ""}.txt`)
    writeFileSync(file, screen)
    return file
  }

  /** Waits until the screen holds every word (and none of `absent`), or fails with the screen kept. */
  async expect(words: readonly string[], opts: { timeout?: number; absent?: readonly string[]; what?: string } = {}): Promise<string> {
    const until = Date.now() + (opts.timeout ?? 20_000)
    let screen = ""
    while (Date.now() < until) {
      screen = this.screen()
      if (words.every((w) => screen.includes(w)) && !(opts.absent ?? []).some((w) => screen.includes(w))) return screen
      await Bun.sleep(250)
    }
    const missing = words.filter((w) => !screen.includes(w))
    const present = (opts.absent ?? []).filter((w) => screen.includes(w))
    throw new StepFailed(`${opts.what ?? "the screen"} didn't come in ${((opts.timeout ?? 20_000) / 1000).toFixed(0)} s: ${missing.length ? `missing ${missing.map((w) => JSON.stringify(w)).join(", ")}` : ""}${present.length ? `${missing.length ? "; " : ""}still showing ${present.map((w) => JSON.stringify(w)).join(", ")}` : ""}`)
  }

  /** Waits for a pattern, and returns its first group (or the match). */
  async match(re: RegExp, opts: { timeout?: number; what?: string } = {}): Promise<string> {
    const until = Date.now() + (opts.timeout ?? 20_000)
    while (Date.now() < until) {
      const m = re.exec(this.screen())
      if (m) return m[1] ?? m[0]
      await Bun.sleep(250)
    }
    throw new StepFailed(`${opts.what ?? String(re)} didn't show in ${((opts.timeout ?? 20_000) / 1000).toFixed(0)} s`)
  }

  /**
   * Picks a menu row by its words: ↓ until the highlighted row ("▸ " then the words) is it, then ⏎. The Setup
   * rail marks its step with ▸ too, so on a wide screen only the step box (from column 30) counts.
   */
  async pick(label: string, opts: { enter?: boolean } = {}): Promise<void> {
    let missingSince: number | undefined
    for (let i = 0; i < 60; i++) {
      const screen = this.screen()
      const wide = screen.split("\n").some((l) => [...l].length >= 100)
      const on = screen.split("\n").some((l) => {
        const at = [...l].join("").indexOf(`▸ ${label}`)
        return at >= 0 && (!wide || [...l.slice(0, at)].length >= 29)
      })
      if (on) {
        if (opts.enter !== false) this.key("enter")
        return
      }
      // Rows still landing (a model list being read) can hide the one wanted for a moment.
      if (!screen.includes(label)) {
        missingSince ??= Date.now()
        if (Date.now() - missingSince > 5_000) throw new StepFailed(`no row "${label}" to pick`)
        await Bun.sleep(250)
        continue
      }
      missingSince = undefined
      this.key("down")
      await Bun.sleep(150)
    }
    throw new StepFailed(`the highlight never reached "${label}"`)
  }

  /** A person's step: said here and in pause.md, then the run stops (exit 3) until `resume`. */
  pause(words: string): never {
    writeFileSync(join(this.dir, "pause.md"), `# Waiting for a person\n\n${words}\n\nThen: ${SELF} resume --run ${this.dir}\n`)
    throw new Paused(words)
  }

  /** The core's journal, read from its file: what really went through, whatever the screen says. */
  journal(): Record<string, unknown>[] {
    const file = join(this.state.home ? join(this.state.home, "harness") : join(homedir(), ".config/candle/harness"), "state/journal.jsonl")
    return readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>)
  }

  /** A shell command run beside the Candle Harness, as the user under test. */
  side(cmd: string): string {
    if (this.state.user) return sh(["sudo", "-u", this.state.user, "-i", "bash", "-c", cmd])
    return sh(["bash", "-lc", cmd])
  }
}

interface Step {
  id: string
  title: string
  run: (c: Ctx) => Promise<void>
}

/**
 * How the Candle Harness is started. `candle tui` is the shipped line, but the CLI builds its environment from empty and proxy
 * settings aren't among what it keeps (commands/tui.ts PASSED). Behind a proxy the sign-in works only through the
 * proxy, and a Claude Code turn without it wipes the login, so the main route starts `candle-harness` itself. The install
 * route sends no model turn, and the Mac has no proxy, so both keep the shipped line.
 */
const startLine = (state: RunState): string => (state.route === "main" ? "candle-harness" : "candle tui")

// --- The steps -------------------------------------------------------------------------------------------------

/** An account as setup's rail shortens it, from a full address or `ABCD…WXYZ` (or `...`). */
export function shortAccount(a: string): string {
  const s = a.trim().replace("...", "…")
  return s.includes("…") ? s : `${s.slice(0, 4)}…${s.slice(-4)}`
}

/** The account setup's rail says it signed in as: `Made…Wxyz · candle-harness` under "Sign in to Candle". */
export function signedInAs(screen: string): string | undefined {
  const m = /\b([1-9A-HJ-NP-Za-km-z]{4})…([1-9A-HJ-NP-Za-km-z]{4}) · /.exec(screen)
  return m ? `${m[1]}…${m[2]}` : undefined
}

/** The line install.sh prints: `export PATH=…` for bash, `path=(…)` for zsh, the Mac's shell. */
export const PATH_LINE = /^echo '(export PATH=|path=\().*' >> ~\/\.(bashrc|zshrc)/

const installSteps: Step[] = [
  {
    id: "install",
    title: "install.sh from the release folder, the CLI on a yes",
    async run(c) {
      const rel = c.state.release!
      c.line(`CANDLE_HARNESS_INSTALL_UNSIGNED_FOR_TESTING=1 bash ${rel}/install.sh --from ${rel}`)
      await c.expect(["This can install Candle's CLI"], { timeout: 60_000, what: "the offer to install the CLI" })
      c.keep("offer")
      c.line("y")
      await c.expect(["isn't on your PATH. Add it with:"], { timeout: 180_000, what: "the PATH line" })
    },
  },
  {
    id: "path-line",
    title: "the PATH line run exactly as printed",
    async run(c) {
      const printed = c.screen().split("\n").map((l) => l.trim()).find((l) => PATH_LINE.test(l))
      if (!printed) throw new StepFailed("no PATH line to copy on the screen")
      c.data.pathLine = printed
      c.line(printed)
      // Between markers the typed line doesn't hold, so text left from the install can't pass for the answer.
      c.line(`clear; export PS1='${PROMPT}'; echo "E2E""-A"; candle-harness version; candle --version; echo "E2E""-B"`)
      // 60 s: macOS scans a new binary the first time it runs.
      const between = await c.match(/^E2E-A$([\s\S]*?)^E2E-B$/m, { timeout: 60_000, what: "the two versions" })
      c.data.versions = between.trim().replace(/\s*\n\s*/g, " · ")
      if (!/candle-harness/.test(between) || !between.includes(MIN_CANDLE_CLI)) throw new StepFailed(`expected candle-harness's version and candle ${MIN_CANDLE_CLI}, got: ${c.data.versions}`)
    },
  },
]

const launch: Step = {
  id: "launch",
  title: "candle tui opens Connect Candle",
  async run(c) {
    c.line(`clear; ${startLine(c.state)}`)
    await c.expect(SCREENS.connect, { timeout: 60_000 })
  },
}

const expandHarnesses: Step = {
  id: "expand-harnesses",
  title: "expand BYO coding agents on Connect Candle",
  async run(c) {
    await c.pick(PICKS.byoHarnesses)
    await c.expect(SCREENS.byoHarnesses, { timeout: 10_000 })
  },
}

const oauthSteps: Step[] = [
  {
    id: "oauth-start",
    title: "1-click Candle OAuth in browser",
    async run(c) {
      await c.pick(PICKS.oauth)
      await c.expect(SCREENS.oauthPending, { timeout: 30_000 })
      const code = /[A-Z0-9]{4}-[A-Z0-9]{4,6}/.exec(c.screen())?.[0]
      const url = /(https:\/\/\S+)/.exec(c.screen())?.[1]
      if (code) c.data.code = code
      if (url) c.data.codeUrl = url.replace(/[│|]+$/, "")
    },
  },
  {
    id: "approve-oauth",
    title: "[person] approve Candle OAuth",
    async run(c) {
      const account = c.state.data.account ? ` (${c.state.data.account}): check it's that account before you approve` : ""
      c.pause(`Approve Candle access${c.data.code ? ` (**${c.data.code}**)` : ""}${c.data.codeUrl ? ` at ${c.data.codeUrl}` : ""} in the browser window signed in to the account this run uses${account}.`)
    },
  },
  {
    id: "connected",
    title: "connected directly into 1 Research / 2 Build / 3 Live",
    async run(c) {
      await c.expect(SCREENS.tabs, { absent: SCREENS.setupBar, timeout: 60_000 })
    },
  },
]

const harnessMissing: Step[] = [
  {
    id: "harness-missing",
    title: "Claude Code not installed",
    async run(c) {
      await c.expect(["Claude Code · not installed"], { timeout: 20_000 })
    },
  },
  {
    id: "harness-installed",
    title: "Claude Code installed while setup is open, found within 3 s",
    async run(c) {
      if (c.state.via === "tmux") {
        const bin = sh(["readlink", "-f", join(homedir(), ".local/bin/claude")]).trim()
        const stage = join("/tmp", `e2e-claude-${process.pid}`)
        cpSync(bin, stage)
        chmodSync(stage, 0o755)
        sh(["sudo", "install", "-o", c.state.user!, "-m", "0755", stage, `/home/${c.state.user}/.local/bin/claude`])
      } else {
        c.side(process.env.E2E_HARNESS_INSTALL ?? "curl -fsSL https://claude.ai/install.sh | bash")
      }
      const t0 = Date.now()
      await c.expect(["Claude Code "], { timeout: 10_000, absent: ["Claude Code · not installed"], what: "Claude Code found" })
      c.data.foundMs = String(Date.now() - t0)
      if (Date.now() - t0 > 3_500) throw new StepFailed(`found in ${Date.now() - t0} ms, not within 3 s`)
    },
  },
]

const harnessSignIn: Step[] = [
  {
    id: "harness-signin",
    title: "Claude Code's own sign-in, in the pane",
    async run(c) {
      await c.expect(SCREENS.harnessRow, { timeout: 30_000, what: "Claude Code's row, not signed in" })
      await c.pick(PICKS.claudeCode)
      await c.expect(SCREENS.harnessPane, { timeout: 30_000 })
    },
  },
  {
    id: "harness-person",
    title: "[person] sign in to Claude Code",
    async run(c) {
      c.pause("Sign in to Claude Code with your own subscription, in the browser that opened. If it gives you a code, paste it into the pane in the top split. The pane closes by itself when it's done.")
    },
  },
  {
    id: "harness-signed-in",
    title: "Claude Code signed in, and the pane closed",
    async run(c) {
      const until = Date.now() + 5 * 60_000
      while (Date.now() < until) {
        const screen = c.screen()
        if (/Claude Code \S+ · ready/.test(screen) && !screen.includes(SCREENS.harnessPane[0])) return
        if (screen.includes("⏎ or Esc closes")) c.key("enter")
        await Bun.sleep(500)
      }
      throw new StepFailed("Claude Code wasn't signed in after 5 minutes")
    },
  },
]

const quitSetup: Step = {
  id: "quit",
  title: "ctrl-c twice leaves setup",
  async run(c) {
    c.key("ctrl-c")
    await Bun.sleep(300)
    c.key("ctrl-c")
    await c.expect([PROMPT.trim()], { absent: SCREENS.setupBar, timeout: 10_000, what: "the shell" })
  },
}

const JUP = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN"

/** A trade typed on the input line, its card approved by Enter, and Candle's answer read from the journal. */
function liveTrade(id: string, title: string, line: string, headline: string): Step {
  return {
    id,
    title,
    async run(c) {
      const seen = c.journal().length
      c.line(line)
      await c.expect([headline, ...SCREENS.cardWaiting], { timeout: 30_000, what: "the card" })
      await Bun.sleep(500)
      c.key("enter")
      const until = Date.now() + 60_000
      while (Date.now() < until) {
        const rows = c.journal().slice(seen)
        if (rows.some((r) => r.type === "operation.succeeded")) return
        const ended = rows.find((r) => r.type === "operation.failed" || r.type === "operation.refused" || r.type === "card.expired")
        if (ended) throw new StepFailed(`the trade ${String(ended.type).split(".")[1]}: ${JSON.stringify(ended).slice(0, 300)}`)
        await Bun.sleep(500)
      }
      throw new StepFailed("no fill in 60 s")
    },
  }
}

const afterSteps: Step[] = [
  {
    id: "live-at-once",
    title: "connect ends live with no PAPER badge",
    async run(c) {
      await c.expect(SCREENS.tabs, { absent: ["PAPER"], timeout: 10_000, what: "the status bar in live mode" })
    },
  },
  liveTrade("live-buy", "a live $1 JUP buy on a card", `buy $1 ${JUP}`, "BUY $1.00 of JUP"),
  {
    id: "restart",
    title: "quit and started again: the token still named, live",
    async run(c) {
      c.key("ctrl-c")
      await Bun.sleep(300)
      c.key("ctrl-c")
      await c.expect([PROMPT.trim()], { timeout: 10_000, what: "the shell" })
      c.line(`clear; ${startLine(c.state)}`)
      await c.expect(["agent-a", "JUP", "3 Live"], { absent: ["PAPER"], timeout: 30_000, what: "the Candle Harness, naming the bought token" })
    },
  },
  liveTrade("live-sell", "the JUP sold on a card", `sell 100% ${JUP}`, "SELL 100%"),
  liveTrade("live-swap", "a live swap on a card", "swap 0.002 SOL USDC", "SWAP"),
]

const ROUTES: Record<Route, Step[]> = {
  install: [...installSteps, launch, expandHarnesses, ...harnessMissing, quitSetup],
  main: [launch, ...oauthSteps, ...afterSteps],
  mac: [...installSteps, launch, expandHarnesses, ...harnessMissing, ...harnessSignIn, ...oauthSteps, ...afterSteps],
}

// --- Set-up of each route's terminal --------------------------------------------------------------------------

const E2E_USER = "chrn-e2e"

function setUpTmux(state: RunState, size: string): void {
  const [x, y] = size.split("x")
  const session = state.target.split(":")[0]!
  sh(["tmux", "kill-session", "-t", session], { allowFail: true })
  if (state.route === "install") {
    // A core left from a run before still runs as the user, and userdel won't remove a user with processes.
    sh(["sudo", "pkill", "-KILL", "-u", E2E_USER], { allowFail: true })
    Bun.sleepSync(500)
    sh(["sudo", "userdel", "-r", E2E_USER], { allowFail: true })
    sh(["sudo", "useradd", "-m", "-s", "/bin/bash", E2E_USER])
    // The proxy's settings carried in, as this machine's own shell has them; nothing else of this user's.
    const keep = ["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS", "NODE_USE_ENV_PROXY"].join(",")
    sh(["tmux", "new-session", "-d", "-s", session, "-x", x!, "-y", y!, `sudo --preserve-env=${keep} -u ${E2E_USER} -i`])
    state.user = E2E_USER
  } else {
    const home = state.home!
    mkdirSync(join(home, "harness"), { recursive: true })
    mkdirSync(join(home, "candle"), { recursive: true })
    mkdirSync(join(home, "bin"), { recursive: true })
    // The Candle Harness and the CLI, from the same release, into this run's own bin folder: never on this machine's PATH.
    const env = { ...process.env, CANDLE_HARNESS_INSTALL_UNSIGNED_FOR_TESTING: "1" }
    const r = spawnSync("bash", [join(state.release!, "install.sh"), "--from", state.release!, "--bin-dir", join(home, "bin"), "--yes"], { env, encoding: "utf8" })
    if (r.status !== 0) throw new Error(`install.sh into ${home}/bin failed: ${r.stderr || r.stdout}`)
    sh([
      "tmux", "new-session", "-d", "-s", session, "-x", x!, "-y", y!,
      "-e", `CANDLE_KEYRING_PASSPHRASE=${state.data.keyring}`,
      "-e", `CANDLE_HARNESS_HOME=${join(home, "harness")}`, "-e", `CANDLE_CONFIG_DIR=${join(home, "candle")}`, "-e", `PATH=${join(home, "bin")}:${process.env.PATH}`,
      "bash --noprofile --norc",
    ])
  }
}

// --- The runner ------------------------------------------------------------------------------------------------

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function newRunDir(route: Route): string {
  const base = flag("--out") ?? join(APP, "test/fixtures/raw/e2e")
  mkdirSync(base, { recursive: true })
  const day = new Date().toISOString().slice(0, 10)
  const n = readdirSync(base).filter((d) => d.startsWith(`${day}-${route}-`)).length + 1
  const dir = join(base, `${day}-${route}-${n}`)
  mkdirSync(dir)
  return dir
}

function save(dir: string, state: RunState): void {
  writeFileSync(join(dir, "state.json"), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

async function go(dir: string, state: RunState): Promise<number> {
  const term: Term = state.via === "cmux" ? new CmuxTerm(state.target) : new TmuxTerm(state.target)
  const steps = ROUTES[state.route]
  const md = join(dir, "run.md")
  if (!existsSync(md)) writeFileSync(md, `# First run: ${state.route}, by ${state.via}\n\nStarted ${state.startedAt}.\n\n| # | Step | Time | Result |\n|---|---|---|---|\n`)
  while (state.next < steps.length) {
    const step = steps[state.next]!
    const c = new Ctx(term, dir, state, step.id)
    const t0 = Date.now()
    process.stdout.write(`${String(state.next + 1).padStart(2)}/${steps.length} ${step.title} … `)
    try {
      await step.run(c)
      const s = ((Date.now() - t0) / 1000).toFixed(1)
      c.keep("")
      appendFileSync(md, `| ${state.next + 1} | ${step.title} | ${s} s | pass |\n`)
      console.log(`pass (${s} s)`)
      state.next++
      save(dir, state)
    } catch (error) {
      const s = ((Date.now() - t0) / 1000).toFixed(1)
      const file = c.keep(error instanceof Paused ? "paused" : "failed")
      if (error instanceof Paused) {
        appendFileSync(md, `| ${state.next + 1} | ${step.title} | | **waiting for a person** |\n`)
        console.log(`waiting for a person:\n\n${error.message}\n\nThen: ${SELF} resume --run ${dir}`)
        state.next++
        save(dir, state)
        return 3
      }
      const words = error instanceof Error ? error.message : String(error)
      appendFileSync(md, `| ${state.next + 1} | ${step.title} | ${s} s | **fail**: ${words.replace(/\|/g, "\\|")} |\n`)
      console.log(`FAIL (${s} s): ${words}\n  screen: ${file}`)
      save(dir, state)
      return 1
    }
  }
  appendFileSync(md, `\nFinished ${new Date().toISOString()}.\n`)
  console.log(`\nAll ${steps.length} steps passed. ${md}`)
  return 0
}

const MIN_COLS = 120
const MIN_ROWS = 30

/**
 * cmux's words and keys, on the idle shell the Candle Harness will run in, before a fresh user's install is spent on them: the
 * mac route has only ever run through this probe's stand-in. Then it waits for the split to be big enough, since a
 * narrower one wraps the words the steps read.
 */
async function probe(surface: string): Promise<number> {
  const term = new CmuxTerm(surface)
  const seen = async (re: RegExp, what: string): Promise<RegExpExecArray> => {
    const until = Date.now() + 10_000
    while (Date.now() < until) {
      const m = re.exec(term.screen())
      if (m) return m
      await Bun.sleep(200)
    }
    throw new StepFailed(`${what}. The screen:\n${term.screen()}`)
  }
  term.type(`clear; echo PROBE""-OK`)
  term.key("enter")
  await seen(/^PROBE-OK$/m, "typing, Enter and reading the screen didn't work")
  term.type("clear; cat -v")
  term.key("enter")
  await Bun.sleep(500)
  term.key("down")
  term.key("right")
  term.key("enter")
  await seen(/\^\[(\[|O)B\^\[(\[|O)C/, "the arrow keys didn't arrive")
  term.key("ctrl-c")
  await Bun.sleep(300)
  console.log("cmux types, presses keys and reads the screen.")
  let said = ""
  for (;;) {
    term.type("clear; stty size")
    term.key("enter")
    const m = await seen(/^(\d+) (\d+)$/m, "stty size didn't answer")
    const [rows, cols] = [Number(m[1]), Number(m[2])]
    if (cols >= MIN_COLS && rows >= MIN_ROWS) {
      term.type("clear")
      term.key("enter")
      console.log(`The top split is ${cols}×${rows}.`)
      return 0
    }
    const words = `The top split is ${cols}×${rows}, and the run needs at least ${MIN_COLS}×${MIN_ROWS}. Make the window bigger, or drag the divider down.`
    if (words !== said) console.log(words)
    said = words
    await Bun.sleep(2_000)
  }
}

export async function main(): Promise<number> {
  const cmd = process.argv[2]
  if (cmd === "probe") {
    const surface = flag("--surface")
    if (!surface) throw new Error("probe takes --surface <ref>")
    return probe(surface)
  }
  if (cmd === "resume") {
    const dir = flag("--run")
    if (!dir) throw new Error("resume takes --run <folder>")
    const state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as RunState
    // `--at <n>` runs again from step n (1-based), after a fix.
    // `--at` takes a step's number or its id; anything else is refused, never read as "nothing left to run".
    const at = flag("--at")
    if (at) {
      const steps = ROUTES[state.route]
      const byId = steps.findIndex((s) => s.id === at)
      const index = byId >= 0 ? byId : /^\d+$/.test(at) ? Number(at) - 1 : -1
      if (index < 0 || index >= steps.length) {
        console.error(`--at ${at}: not a step of the ${state.route} route (1 to ${steps.length}, or an id: ${steps.map((s) => s.id).join(", ")})`)
        return 2
      }
      state.next = index
    }
    return go(dir, state)
  }
  if (cmd !== "start") {
    console.error("first-run start --route install|main [--release <folder>] [--size 120x34] [--account <address>]\nfirst-run start --route mac --surface <ref> --release <folder> --out <folder> [--account <address>]\nfirst-run probe --surface <ref>\nfirst-run resume --run <folder> [--at <step>]")
    return 2
  }
  const route = flag("--route") as Route | undefined
  if (!route || !(route in ROUTES)) throw new Error("--route takes install, main or mac")
  const via = route === "mac" ? "cmux" : "tmux"
  const release = flag("--release") ? resolve(flag("--release")!) : undefined
  if (!release || !existsSync(join(release, "install.sh"))) throw new Error("--release takes a release folder holding install.sh (bun scripts/build.ts --release v<x>)")
  const dir = newRunDir(route)
  // The CLI's file-store passphrase for this run's Linux homes (no keychain on Linux); state.json is 0600.
  const keyring = randomBytes(18).toString("base64url")
  // `--account`: the account the device code must be approved on, checked once signed in.
  const account: Record<string, string> = flag("--account") ? { account: shortAccount(flag("--account")!) } : {}
  // The release's install.sh never installs an unsigned build; the run uses its test copy, beside links to the rest.
  const tested = testRelease(release, mkdtempSync(join(tmpdir(), "first-run-release-")))
  const state: RunState = { route, via, target: via === "cmux" ? flag("--surface")! : `e2e-${route}:0`, release: tested, next: 0, data: { keyring, ...account }, startedAt: new Date().toISOString() }
  if (via === "cmux" && !flag("--surface")) throw new Error("--route mac takes --surface <ref>, the terminal the Candle Harness runs in")
  if (via === "tmux") {
    if (route === "main") state.home = `/tmp/chrn-e2e-${dir.split("/").at(-1)!.slice(5).replace("main-", "")}`
    setUpTmux(state, flag("--size") ?? "120x34")
    await Bun.sleep(800)
    const term = new TmuxTerm(state.target)
    // A shell's start-up can set PATH over tmux's -e, so the run's bin folder goes first here.
    term.type(`export PS1='${PROMPT}'${state.home ? `; export PATH=${join(state.home, "bin")}:$PATH` : ""}; clear`)
    term.key("enter")
  }
  save(dir, state)
  console.log(`Run folder: ${dir}`)
  return go(dir, state)
}

if (import.meta.main) process.exit(await main())
