// Every CLI command with its rule, checked against what was read from the CLI's own source.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { allowedFlags, CLI_ROWS, FORBIDDEN_FLAGS, LP_AGENT_SCOPES, PANE_RULES, PROMPT_CHANNEL_FLAGS, repeats, rowFor, runsInPane, SOURCE, sourceFor, unlocksFor } from "./cli-table"
import { resolveCall } from "./cli-tool"
import { OWNER_STOPS } from "./owner-rows"

const baseOf = (path: string) => {
  const [command, sub] = path.split(" ")
  return sub !== undefined && sourceFor(command!, sub) ? sourceFor(command!, sub) : sourceFor(command!, null)
}

describe("the table and the source", () => {
  test("it was read from the pinned CLI source", () => {
    expect(SOURCE.source).toMatchObject({ repo: "candledottv/candle-monorepo", commit: "8b6e3d0006af6a5ef9c2ba3f92404541483ce075", cliVersion: "0.13.79" })
    expect(SOURCE.commands.length).toBe(222)
    expect((SOURCE as { unread?: string[] }).unread).toEqual([])
  })

  test("the table was read at the CLI the installer pins: moving the pin means reading the table again", () => {
    // scripts/pin-cli.ts moves install.sh's pin; scripts/read-cli-source.ts at that tag's commit writes cli-source.json.
    const pinned = /^CLI_TAG='cli-v([0-9.]+)'$/m.exec(readFileSync(join(import.meta.dir, "../../install.sh"), "utf8"))?.[1]
    expect(SOURCE.source.cliVersion).toBe(pinned!)
  })

  test("every command the CLI routes resolves to exactly one row, and no row is invented", () => {
    for (const c of SOURCE.commands) {
      const path = c.subcommand ? `${c.command} ${c.subcommand}` : c.command
      expect(`${path}: ${CLI_ROWS.filter((r) => r.path === path).length}`).toBe(`${path}: 1`)
    }
    for (const row of CLI_ROWS) expect(`${row.path}: ${baseOf(row.path) !== undefined}`).toBe(`${row.path}: true`)
  })

  test("every row's identity matches the source where the source says one; transfer is an agent-key command", () => {
    // Reviewed by hand: vault restore reads with an API key, and it's the profile's own, since an
    // agent key scoped `selected` may not see every linked wallet. tee sweep signs
    // from this machine's vault, and reads the wallet's state with the profile's own key, which Candle
    // answers for a wallet bound to another key: the owner's step.
    // A plan is bought, renewed and read for the person's own profile, whose state file the CLI keeps
    // per profile (and auto-renew with it), though the CLI would take any key.
    const differs = new Set(["vault restore", "tee sweep", "plan buy", "plan renew", "plan status"])
    for (const row of CLI_ROWS) {
      const parts = row.path.split(" ")
      const source = parts.length === 3 ? sourceFor(parts[0]!, parts[1]!) : baseOf(row.path)
      if ((source?.identity === "agent" || source?.identity === "owner") && !differs.has(row.path)) {
        expect(`${row.path}: ${row.identity}`).toBe(`${row.path}: ${source.identity}`)
      }
    }
    expect(rowFor("vault restore")!.identity).toBe("owner")
    expect(rowFor("tee sweep")!.identity).toBe("owner")
    expect(CLI_ROWS.find((r) => r.path === "transfer")!.identity).toBe("agent")
  })

  test("the rows the source can't decide (both, or neither) state their identity; this list is reviewed by hand", () => {
    const explicit = CLI_ROWS.filter((row) => {
      const parts = row.path.split(" ")
      const source = parts.length === 3 ? sourceFor(parts[0]!, parts[1]!) : baseOf(row.path)
      return source?.identity === "both" || source?.identity === "none"
    }).map((row) => `${row.path}=${row.identity}`)
    // auth status was decided by the source at 0.13.28 (owner), so it left this list.
    expect(explicit).toContain("doctor=owner")
    expect(explicit).toContain("keys access=owner")
    expect(explicit).toContain("portfolio=agent")
    // tee enable binds the wallet to the key it runs with.
    expect(explicit).toContain("tee enable=agent")
    // 0.13.5: keyless reads run as the agent, so no profile of the person's is touched; the CLI's own spend limits are the person's.
    for (const p of ["scan=agent", "token clusters=agent", "token history=agent", "spend limit=owner", "spend max-per-call=owner", "spend pause=owner", "spend resume=owner"]) expect(explicit).toContain(p)
    // 0.13.9: keyless reads as the agent; auto-renew is a flag in the person's own profile. (0.13.18 drops the staging tool accounts create.)
    for (const p of ["agent positions=agent", "token comments=agent", "plan auto-renew=owner", "plan auto-renew on=owner", "plan auto-renew off=owner"]) expect(explicit).toContain(p)
    // 0.13.11: a signer's state reads by --key, as its siblings run.
    expect(explicit).toContain("tee signer status=agent")
    expect(explicit).toContain("agent round=agent")
    expect(explicit).toContain("agent record=agent")
    // 0.13.39 (BE-3775): the bare word's handler, `agent <profile-id|slug> --perps`, a keyless read.
    expect(explicit).toContain("agent=agent")
    // 0.13.78: transfer moves the embedded wallet with a Withdraw key or, without one, the owner's sign-in. The
    // agent's row is its key's, and held; the owner's form is the Move form's ceremony.
    expect(explicit).toContain("transfer=agent")
    expect(explicit).toContain("transfer status=agent")
    // 0.13.79: hacc's commands take the key in hacc-support.ts, a file away from the handler; updates is keyless.
    const hacc = SOURCE.commands.filter((c) => ["slices", "groups", "pit", "data", "preflight", "intel", "updates"].includes(c.command) || (c.command === "signals" && !["scorecard", "records", "record"].includes(c.subcommand!)) || (c.command === "lab" && c.subcommand === "export"))
    expect(hacc.length).toBe(44)
    for (const c of hacc) expect(explicit).toContain(`${c.subcommand ? `${c.command} ${c.subcommand}` : c.command}=agent`)
    expect(explicit.length).toBe(117)
  })

  test("the CLI route lets the agent read and narrow access only", () => {
    for (const row of CLI_ROWS.filter((r) => r.route === "cli")) {
      expect(`${row.path}: ${["read", "less-access", "mcp"].includes(row.rule)}`).toBe(`${row.path}: true`)
    }
  })

  test("no row ever takes a forbidden flag, an --accept- flag or a path flag from the agent", () => {
    for (const entry of SOURCE.commands) {
      const allowed = allowedFlags(entry)
      for (const flag of [...allowed.value, ...allowed.boolean]) {
        expect(FORBIDDEN_FLAGS.has(flag)).toBe(false)
        expect(flag.startsWith("--accept-")).toBe(false)
        expect(entry.flags?.path ?? []).not.toContain(flag)
      }
    }
  })
})

/** The commands the CLI routes at 0.13.79 that it didn't at 0.13.47. */
const NEW_AT_79 = [
  "lab export",
  ...["health", "list", "risk", "scores", "trade-calls", "catalog", "stream"].map((s) => `signals ${s}`),
  ...["create", "count", "list", "get", "coverage", "score", "backtest", "live", "stream", "delete"].map((s) => `slices ${s}`),
  ...["list", "get", "mine"].map((s) => `groups ${s}`),
  ...["attributes", "wallet", "first-buyers"].map((s) => `pit ${s}`),
  "data list",
  "data pull",
  "preflight",
  ...["prices", "tokens", "dev-trades", "risk", "trade-fee", "clusters", "leaderboard", "token-pnl", "regime", "meta-clusters", "hood-equities", "hood-flows", "hood-venues", "hood-payer-bursts", "launch-marks", "holder-quality"].map((s) => `intel ${s}`),
  "updates",
]

/** A row's path as candle_cli takes it: the command, its subcommand where the CLI routes one, and the rest as args. */
const callOf = (path: string, args: string[], lifts: readonly string[] = []) => {
  const [command, second, ...rest] = path.split(" ")
  const routed = second !== undefined && sourceFor(command!, second) !== undefined
  const words = routed ? rest : [second, ...rest].filter((w): w is string => w !== undefined)
  return resolveCall({ command, ...(routed ? { subcommand: second } : {}), args: [...words, ...args] }, { defaultAgent: "momentum", agents: new Set(["momentum"]), lifts })
}

// The rows 0.13.48 to 0.13.79 add or change.
describe("the read at 0.13.79", () => {
  test("every new row has its class, on purpose: hacc's reads at once, what saves or deletes the account's data held, a download never", () => {
    const classes = Object.fromEntries(NEW_AT_79.map((p) => [p, `${rowFor(p)!.rule} ${rowFor(p)!.route} ${rowFor(p)!.identity}`]))
    // The 178 commands routed at 0.13.47, and these.
    expect(SOURCE.commands.length - NEW_AT_79.length).toBe(178)
    expect(classes).toEqual({
      "lab export": "read cli agent",
      "signals health": "read cli agent",
      "signals list": "read cli agent",
      "signals risk": "read cli agent",
      "signals scores": "read cli agent",
      "signals trade-calls": "read cli agent",
      "signals catalog": "read cli agent",
      "signals stream": "read cli agent",
      "slices create": "card later agent",
      "slices count": "read cli agent",
      "slices list": "read cli agent",
      "slices get": "read cli agent",
      "slices coverage": "read cli agent",
      "slices score": "read cli agent",
      "slices backtest": "read later agent",
      "slices live": "card later agent",
      "slices stream": "read cli agent",
      "slices delete": "card later agent",
      "groups list": "read cli agent",
      "groups get": "read cli agent",
      "groups mine": "read cli agent",
      "pit attributes": "read cli agent",
      "pit wallet": "read cli agent",
      "pit first-buyers": "read cli agent",
      "data list": "read cli agent",
      "data pull": "never later agent",
      preflight: "read cli agent",
      "intel prices": "read cli agent",
      "intel tokens": "read cli agent",
      "intel dev-trades": "read cli agent",
      "intel risk": "read cli agent",
      "intel trade-fee": "read cli agent",
      "intel clusters": "read cli agent",
      "intel leaderboard": "read cli agent",
      "intel token-pnl": "read cli agent",
      "intel regime": "read cli agent",
      "intel meta-clusters": "read cli agent",
      "intel hood-equities": "read cli agent",
      "intel hood-flows": "read cli agent",
      "intel hood-venues": "read cli agent",
      "intel hood-payer-bursts": "read cli agent",
      "intel launch-marks": "read cli agent",
      "intel holder-quality": "read cli agent",
      updates: "read cli agent",
    })
    // None of them reaches a vault unlock, a terminal check or the owner's sign-in.
    for (const p of NEW_AT_79) expect(`${p}: ${baseOf(p)!.unlocks} ${baseOf(p)!.tty.length} ${baseOf(p)!.identity}`).toBe(`${p}: never 0 none`)
    for (const p of ["slices create", "slices live", "slices delete", "slices backtest"]) expect(rowFor(p)!.held).toContain("Run it in your own terminal")
  })

  test("what may name a file or a destination is never the agent's: lab export's --out, slices' --wallets-file, preflight's --batch, a launch's --team-recipient", () => {
    expect(sourceFor("preflight", null)!.flags!.path).toEqual(["--batch"])
    expect(allowedFlags(sourceFor("preflight", null)!).value.has("--batch")).toBe(false)
    expect(callOf("preflight", ["--batch", "/etc/hosts"])).toMatchObject({ ok: false, code: "FLAG_NOT_ALLOWED" })
    expect(callOf("preflight", ["solana", "So11111111111111111111111111111111111111112", "--usd", "50"])).toMatchObject({ ok: true })
    expect(callOf("lab export", ["--out", "/tmp/x"])).toMatchObject({ ok: false, code: "FLAG_NOT_ALLOWED" })
    expect(callOf("slices count", ["--chain", "solana", "--wallets-file", "/tmp/w"])).toMatchObject({ ok: false, code: "FLAG_NOT_ALLOWED" })
    expect(callOf("data pull", ["--dataset", "ledger"])).toMatchObject({ ok: true, call: { rule: "never" } })
    expect(sourceFor("launch", null)!.flags!.value).toContain("--team-recipient")
    expect(FORBIDDEN_FLAGS.has("--team-recipient")).toBe(true)
    expect(callOf("launch", ["--check", "--team-recipient", "0x000000000000000000000000000000000000dEaD"])).toMatchObject({ ok: false, code: "FLAG_NOT_ALLOWED" })
    // --pay x402 asks hacc for an offer past a cap, which the CLI prints and never pays (commands/hacc-support.ts).
    expect(callOf("lab export", ["--pay", "x402"])).toMatchObject({ ok: true, call: { rule: "read" } })
  })

  test("the changed rows: transfer's owner form stays the Move form's, scorecard's cube is a read, keys signer's dry run stays the owner's", () => {
    expect(sourceFor("transfer", null)!.identity).toBe("both")
    expect(rowFor("transfer")).toMatchObject({ rule: "funds-out", route: "later", identity: "agent" })
    expect(rowFor("transfer")!.held).toContain("Move form")
    expect(callOf("signals scorecard", ["--daily"])).toMatchObject({ ok: true, call: { rule: "read" } })
    expect(sourceFor("keys", "signer")!.flags!.boolean).toEqual(expect.arrayContaining(["--dry-run", "--strict"]))
    expect(callOf("keys signer", ["--dry-run"])).toMatchObject({ ok: true, call: { rule: "owner", route: "pane" } })
  })
})

describe("the prompt channel is the core's alone", () => {
  test("the CLI names --prompt-fd among its global flags, and it is forbidden and never lifted", () => {
    expect(SOURCE.globalFlags).toEqual(expect.arrayContaining([...PROMPT_CHANNEL_FLAGS]))
    for (const f of PROMPT_CHANNEL_FLAGS) expect(FORBIDDEN_FLAGS.has(f)).toBe(true)
    for (const entry of SOURCE.commands) {
      for (const action of [undefined, ...Object.keys(entry.flags?.byAction ?? {})]) {
        const allowed = allowedFlags(entry, action, [...PROMPT_CHANNEL_FLAGS, "--to", "--from"])
        for (const f of PROMPT_CHANNEL_FLAGS) expect(allowed.value.has(f) || allowed.boolean.has(f)).toBe(false)
      }
    }
  })

  test("no row takes it from the agent, in any form, wherever it's put, even with the Move form's lifts", () => {
    const lifts = [...PROMPT_CHANNEL_FLAGS, "--to", "--from"]
    for (const row of CLI_ROWS) {
      for (const f of PROMPT_CHANNEL_FLAGS) {
        for (const args of [[f, "3"], [`${f}=3`], ["--", f, "3"], ["word", f, "3"]]) {
          for (const lifted of [[], lifts]) {
            const r = callOf(row.path, args, lifted)
            expect(`${row.path} ${args.join(" ")}: ${r.ok ? "ok" : r.code}`).toBe(`${row.path} ${args.join(" ")}: FLAG_NOT_ALLOWED`)
          }
        }
        // As a value flag's value, it's refused for starting with "-".
        const [command, second, third] = row.path.split(" ")
        const action = second !== undefined && sourceFor(command!, second) ? third : second
        for (const flag of allowedFlags(baseOf(row.path)!, action, row.pane?.lifts).value) {
          const r = callOf(row.path, [flag, f, "3"])
          expect(`${row.path} ${flag} ${f}: ${r.ok ? "ok" : r.code}`).toBe(`${row.path} ${flag} ${f}: BAD_ARGS`)
        }
      }
    }
  })

  test("every flag the CLI takes before it routes is forbidden, or reviewed as one that changes no one's step", () => {
    // Output's look and help; the browser confirm's own two, which only an owner step in the pane meets.
    const reviewed = new Set(["--plain", "--no-color", "--full", "--help", "-h", "--version", "-v", "--open", "--no-wait"])
    for (const f of SOURCE.globalFlags) expect(`${f}: ${FORBIDDEN_FLAGS.has(f) || reviewed.has(f)}`).toBe(`${f}: true`)
  })
})

// The rows 0.13.19 and 0.13.20 add or change.
describe("the read at 0.13.20", () => {
  test("tee check is a read as the agent's key; transfer takes a --client-id", () => {
    expect(`${rowFor("tee check")!.rule} ${rowFor("tee check")!.route} ${rowFor("tee check")!.identity}`).toBe("read cli agent")
    expect(sourceFor("tee", "check")!.flags!.boolean).toContain("--sign")
    expect(sourceFor("transfer", null)!.flags!.value).toContain("--client-id")
  })
})

// The rows 0.13.18 adds or changes (0.13.15 to 0.13.18).
describe("the read at 0.13.18", () => {
  test("every new row has its rule, from the source, and accounts create is gone", () => {
    const paths = ["keys limits", "keys stop", "keys resume", "keys rotate", "quant ask", "wallets allowlist", "wallets authorize"]
    expect(Object.fromEntries(paths.map((p) => [p, `${rowFor(p)!.rule} ${rowFor(p)!.route} ${rowFor(p)!.identity}`]))).toEqual({
      "keys limits": "less-access cli agent",
      "keys stop": "less-access cli owner",
      "keys resume": "owner pane owner",
      "keys rotate": "owner later owner",
      "quant ask": "read cli agent",
      "wallets allowlist": "read cli agent",
      "wallets authorize": "ceremony pane agent",
    })
    expect(CLI_ROWS.some((r) => r.path === "accounts create")).toBe(false)
    expect(rowFor("keys rotate")!.held).toContain("from the wallet's agent access")
    expect(rowFor("keys resume")!.pane!.factorFirst).toBe(true)
    expect(rowFor("wallets authorize")!.pane!.factorFirst).toBe(false)
  })

  test("the changed flags: keys create --no-store, close-empty --preview, portfolio --no-vault, launch's allowlist", () => {
    expect(sourceFor("keys", "create")!.flags!.boolean).toContain("--no-store")
    expect(sourceFor("wallets", "close-empty")!.flags!.boolean).toContain("--preview")
    expect(sourceFor("portfolio", null)!.flags!.boolean).toContain("--no-vault")
    expect(sourceFor("launch", null)!.flags!.path).toContain("--allowlist")
  })
})

// The rows 0.13.9 adds or changes.
describe("the read at 0.13.9", () => {
  test("every new row has its rule, from the source", () => {
    const paths = ["agent positions", "lab edges", "lab replay", "lab runners", "lab status", "plan auto-renew", "plan auto-renew off", "plan auto-renew on", "plan buy", "plan renew", "plan status", "tee signer remove", "token comment", "token comments", "token edit", "token post", "token post delete", "token update"]
    expect(Object.fromEntries(paths.map((p) => [p, `${rowFor(p)!.rule} ${rowFor(p)!.route}`]))).toEqual({
      "agent positions": "mcp cli",
      "lab edges": "mcp cli",
      "lab replay": "mcp cli",
      "lab runners": "mcp cli",
      "lab status": "mcp cli",
      "plan auto-renew": "owner pane",
      "plan auto-renew off": "less-access cli",
      "plan auto-renew on": "owner pane",
      "plan buy": "owner pane",
      "plan renew": "owner pane",
      "plan status": "read cli",
      "tee signer remove": "owner pane",
      "token comment": "card later",
      "token comments": "read cli",
      "token edit": "card card",
      "token post": "card later",
      "token post delete": "card later",
      "token update": "card later",
    })
    // The lab is hacc_lab's, and the token edit Candle's own card.
    for (const p of ["lab edges", "lab replay", "lab runners", "lab status"]) expect(rowFor(p)!.mcpTool).toBe("hacc_lab")
    expect(rowFor("agent positions")!.mcpTool).toBe("candle_get_agent_positions")
    expect(rowFor("token edit")!.via).toBe("candle_token_edit")
  })

  test("a plan payment unlocks the vault and needs a terminal, so the CLI asks for the factor; paying or turning auto-renew on stops when paused", () => {
    for (const p of ["plan buy", "plan renew"]) {
      expect(unlocksFor(p)).toBe("always")
      expect(sourceFor("plan", p.split(" ")[1]!)!.tty).toEqual(["stdin", "stdout"])
      expect(rowFor(p)!.pane!.factorFirst).toBe(false)
      expect(OWNER_STOPS.has(p)).toBe(true)
    }
    expect(OWNER_STOPS.has("plan auto-renew on")).toBe(true)
    expect(OWNER_STOPS.has("plan auto-renew off")).toBe(false)
    // --signer-out names a file: never the agent's.
    expect(allowedFlags(sourceFor("plan", "buy")!).value.has("--signer-out")).toBe(false)
  })

  test("the reader's new reads: token edit's links, lab's flags by report kind, launch's fee wallet", () => {
    expect(sourceFor("token", "edit")!.flags!.value).toEqual(["--chain", "--clear", "--description", "--discord", "--idempotency-key", "--telegram", "--website", "--x"])
    expect(sourceFor("lab", "runners")!.flags!.value).toEqual(["--hours", "--min-wallets"])
    expect(sourceFor("lab", "edges")!.flags!.value).toEqual(["--days", "--min-n"])
    expect(sourceFor("launch", null)!.flags!.value).toContain("--fee-wallet")
  })
})

// The rows 0.13.5 adds or changes.
describe("the read at 0.13.5", () => {
  test("every new row has its rule, from the source", () => {
    const rules = Object.fromEntries(
      ["keys limit", "quant terms", "scan", "spend", "spend limit", "spend max-per-call", "spend pause", "spend resume", "token about", "token claim", "token clusters", "token events", "token flag", "token forensics", "token history", "token section", "token vamp-candidates"].map((p) => [p, `${rowFor(p)!.rule} ${rowFor(p)!.route}`]),
    )
    expect(rules).toEqual({
      "keys limit": "owner pane",
      "quant terms": "ceremony pane",
      scan: "mcp cli",
      spend: "never later",
      "spend limit": "never later",
      "spend max-per-call": "never later",
      "spend pause": "never later",
      "spend resume": "never later",
      "token about": "read cli",
      "token claim": "card later",
      "token clusters": "read cli",
      "token events": "mcp cli",
      "token flag": "card later",
      "token forensics": "mcp cli",
      "token history": "read cli",
      "token section": "card later",
      "token vamp-candidates": "mcp cli",
    })
    expect(rowFor("scan")!.mcpTool).toBe("candle_token_card")
    for (const p of ["token claim", "token section", "token flag"]) expect(rowFor(p)!.held).toContain("token-pages:write")
  })

  test("the paid reads unlock the vault to pay, so the core sends them to Candle's MCP tools, which don't pay", () => {
    for (const [p, tool] of [["token forensics", "candle_token_forensics"], ["token vamp-candidates", "candle_vamp_candidates"]] as const) {
      expect(unlocksFor(p)).toBe("always")
      expect(rowFor(p)).toMatchObject({ rule: "mcp", mcpTool: tool })
    }
  })

  test("keys limit takes the factor first and is withdrawn by the kill switch; quant terms is typed at the CLI's prompt", () => {
    expect(rowFor("keys limit")!.pane).toMatchObject({ factorFirst: true })
    expect(OWNER_STOPS.has("keys limit")).toBe(true)
    expect(rowFor("quant terms")!.pane).toMatchObject({ factorFirst: false, confirms: ["you'll type accept"] })
    expect(sourceFor("quant", "terms")!.tty).toEqual(["stdin"])
  })

  test("the changed rows: launch's whole flag list, --check a read, and the new terminal needs of auth login and setup", () => {
    const launch = sourceFor("launch", null)!
    expect(launch.flags!.value).toContain("--staker-allocation-bps")
    // 27 at 0.13.5, 0.13.9's three --fee-wallet flags, 0.13.18's six for an allowlisted launch's caps and window, 0.13.26's --quote,
    // and seven after 0.13.47 for a Hood launch's snipe fee and team vesting.
    expect(launch.flags!.value.length).toBe(44)
    expect(launch.flags!.value).toContain("--quote")
    // 0.13.11 adds --require-fee-wallet.
    expect(launch.flags!.boolean).toEqual(["--check", "--dry-run", "--hide", "--require-fee-wallet", "--yes"])
    expect(rowFor("launch")!.byFlags!(new Map([["--check", true]]))).toEqual({ rule: "read", route: "cli" })
    expect(rowFor("launch")!.byFlags!(new Map())).toBeUndefined()
    expect(sourceFor("auth", "login")!.tty).toEqual(["stdin", "stdout"])
    expect(sourceFor("setup", null)!.tty).toEqual(["stdin", "stdout"])
    // Paths, so never the agent's: an image goes up by image upload's card first.
    expect(sourceFor("agent", "profile")!.flags!.path).toEqual(["--avatar-file", "--banner-file"])
    expect(allowedFlags(sourceFor("agent", "profile")!).value.has("--avatar-file")).toBe(false)
  })

  test("0.13.19's words the handler finds itself: swap's --dry-run before its parse, transfer's status as its first argument", () => {
    expect(sourceFor("swap", null)!.flags!.boolean).toEqual(["--dry-run", "--hide", "--wait", "--wait-sent", "--yes"])
    expect(rowFor("swap")!.byFlags!(new Map([["--dry-run", true]]))).toEqual({ rule: "read", route: "cli" })
    expect(rowFor("swap")!.byFlags!(new Map())).toBeUndefined()
    expect(sourceFor("transfer", null)!.actions).toEqual({ status: { unlocks: "never", tty: [] } })
    expect(rowFor("transfer status")).toMatchObject({ rule: "read", route: "cli", identity: "agent", takes: 1 })
  })

  test("a Hood wallet's flags, read where tee sweep, tee disable and vault demote hand a 0x address on (tee-evm.ts)", () => {
    const sweep = allowedFlags(sourceFor("tee", "sweep")!)
    expect([...sweep.value].sort()).toEqual(["--from-block", "--token"])
    expect(repeats("tee sweep", "--token")).toBe(true)
    // The older copy's acceptance is the user's, never the agent's.
    expect(sourceFor("tee", "sweep")!.flags!.boolean).toContain("--accept-older-copy")
    expect(sweep.boolean.has("--accept-older-copy")).toBe(false)
    expect(allowedFlags(sourceFor("tee", "disable")!).boolean.has("--accept-older-copy")).toBe(false)
    expect(sourceFor("vault", "demote")!.flags!.value).toEqual(expect.arrayContaining(["--from-block", "--token"]))
    const HOOD = `0x${"ab".repeat(20)}`
    expect(resolveCall({ command: "tee", subcommand: "sweep", args: [HOOD, "--token", `0x${"cd".repeat(20)}`, "--token", `0x${"ef".repeat(20)}`, "--from-block", "123"] }, { defaultAgent: "a", agents: new Set(["a"]) })).toMatchObject({ ok: true })
  })
})

// The CLI read at 0.12.0 for the prompt pane, checked against a reading of the CLI's source by hand.
describe("the read at 0.12.0: the vault, the terminal and the presets", () => {
  test("rows that unlock the vault themselves, and rows that never do, as the CLI's source shows them", () => {
    const themselves = ["vault new-key", "vault rename", "vault reconcile-exposure", "vault promote", "vault promote-batch", "vault fund", "vault demote", "external new", "vault transfer", "tee sweep", "external sweep", "vault phrase", "vault factor add", "vault factor remove", "vault export-key", "sign", "sign message", "vault list", "vault backup", "vault verify-backup", "vault import-legacy", "vault retire-legacy", "external list"]
    const never = ["keys create", "keys access", "keys update", "keys signer approve", "keys signer move", "tee rebind", "wallets trust", "wallets allow-launch", "keys self", "keys wallets scope", "tee signer new", "tee new", "profile add", "profile use", "auth logout", "secrets set", "wallets import"]
    expect(themselves.filter((p) => unlocksFor(p) === "never" || unlocksFor(p) === undefined)).toEqual([])
    expect(never.filter((p) => unlocksFor(p) !== "never")).toEqual([])
    // Only when a vault exists, and for tee rename only when a wallet it names is a TEE wallet.
    expect(unlocksFor("tee enable")).toBe("if-vault")
    expect(unlocksFor("tee rename")).toBe("if-tee-and-vault")
    expect(unlocksFor("vault factor list")).toBe("never")
  })

  test("the three rows that take a piped stdout don't check it; keys create checks it only for its embedded-wallet confirm", () => {
    expect(sourceFor("vault", "status")!.tty).toEqual(["stdin", "stderr"])
    expect(sourceFor("vault", "list")!.tty).toEqual(["stdin", "stderr"])
    expect(sourceFor("keys", "create")!.tty).toContain("stdout")
    // Most owner rows check stdout, so their --json can't be captured.
    for (const p of ["keys access", "wallets trust", "tee rebind", "vault promote"]) expect(`${p}: ${baseOf(p)!.tty.includes("stdout")}`).toBe(`${p}: true`)
  })

  test("every row the core runs itself reaches no vault unlock, but behind a flag that sends it to the pane", () => {
    // Reviewed by hand: vault status unlocks only with --unlock, tee status only with --verify; perps
    // withdraw's status word returns before the withdrawal's unlock.
    const behindAFlag = new Set(["vault status", "tee status", "perps withdraw status"])
    const inCore = CLI_ROWS.filter((r) => ["read", "less-access", "card"].includes(r.rule) && r.route !== "later" && !runsInPane(r, r.rule))
    expect(inCore.filter((r) => unlocksFor(r.path) !== "never" && !behindAFlag.has(r.path)).map((r) => r.path)).toEqual([])
    expect(runsInPane(rowFor("vault status")!, "ceremony")).toBe(true)
    expect(runsInPane(rowFor("tee status")!, "owner")).toBe(true)
  })

  test("tee disable and tee fund find the wallet's key in the vault, so they run in the pane, though one narrows and one reads", () => {
    for (const p of ["tee disable", "tee fund"]) {
      expect(unlocksFor(p)).not.toBe("never")
      const row = rowFor(p)!
      expect(runsInPane(row, row.rule)).toBe(true)
      expect(row.pane).toMatchObject({ factorFirst: false })
      expect(row.pane!.needsPrompt).toContain("passphrase")
    }
    expect(rowFor("tee disable")!.rule).toBe("less-access")
  })

  test("the factor step comes first for exactly the owner rows the CLI runs without unlocking, and never twice", () => {
    const first = CLI_ROWS.filter((r) => r.pane?.factorFirst).map((r) => r.path)
    expect(first.sort()).toEqual(
      ["auth logout", "keys access", "keys create", "keys limit", "keys resume", "keys signer", "keys signer approve", "keys signer move", "keys update", "plan auto-renew", "plan auto-renew on", "profile add", "profile remove", "profile rename", "profile set", "profile use", "tee rebind", "tee rename", "tee signer", "tee signer new", "tee signer remove", "wallets allow-launch", "wallets trust"].sort(),
    )
    // tee rename unlocks only for a TEE wallet with a vault, where the core drops the step.
    for (const row of CLI_ROWS.filter((r) => r.pane?.factorFirst)) expect(`${row.path}: ${unlocksFor(row.path)}`).toBe(`${row.path}: ${row.path === "tee rename" ? "if-tee-and-vault" : "never"}`)
    // tee new asks for its own store's passphrase.
    expect(rowFor("tee new")!.pane!.factorFirst).toBe(false)
    // A browser, a signed release, a secret typed in the pane: no factor step.
    for (const p of ["auth login", "setup", "update", "vault init", "secrets set", "wallets import"]) expect(`${p}: ${rowFor(p)!.pane!.factorFirst}`).toBe(`${p}: false`)
  })

  test("every owner, ceremony and funds-out row the pane runs has a pane, and nothing later does", () => {
    for (const row of CLI_ROWS) {
      if (PANE_RULES.has(row.rule) && row.route === "pane") expect(`${row.path}: ${row.pane !== undefined}`).toBe(`${row.path}: true`)
      if (row.route === "later") expect(`${row.path}: ${row.pane}`).toBe(`${row.path}: undefined`)
    }
  })

  test("the pane's specs: three captures, --yes for profile remove only, and only the source's own paths asked for", () => {
    const captures = Object.fromEntries(CLI_ROWS.filter((r) => r.pane?.capture).map((r) => [r.path, r.pane!.capture]))
    expect(captures).toEqual({ "keys create": "new-key", "vault status": "code", "vault list": "addresses" })
    expect(CLI_ROWS.filter((r) => r.pane?.addsYes).map((r) => r.path)).toEqual(["profile remove"])
    for (const row of CLI_ROWS.filter((r) => r.pane?.askPaths)) {
      const flags = baseOf(row.path)!.flags!
      for (const ask of row.pane!.askPaths!) expect(`${row.path} ${ask.flag}: ${[...flags.path, ...flags.pathPositionals].includes(ask.flag)}`).toBe(`${row.path} ${ask.flag}: true`)
    }
  })

  test("the corrections at 0.12.0", () => {
    const of = (p: string) => rowFor(p)!
    // Not an owner row: the bare word prints its usage, and its one subcommand narrows.
    expect(of("keys self")).toMatchObject({ rule: "less-access", route: "cli" })
    expect(of("keys wallets scope")).toMatchObject({ rule: "never", identity: "agent" })
    expect(of("keys wallets scope").byFlags!(new Map([["--scope", "selected"]]))).toEqual({ rule: "less-access", route: "cli" })
    expect(of("tee enable")).toMatchObject({ rule: "owner", identity: "agent" })
    expect(of("tee signer new")).toMatchObject({ rule: "owner", identity: "agent" })
    for (const p of ["vault list", "vault factor remove", "vault backup", "vault verify-backup", "vault import-legacy", "vault retire-legacy", "external list", "profile add", "profile use", "profile rename", "profile set", "auth logout", "profile remove"]) {
      expect(`${p}: ${of(p).rule}`).toBe(`${p}: owner`)
    }
    expect(of("tee status").byFlags!(new Map([["--verify", true]]))).toEqual({ rule: "owner", route: "pane" })
    for (const p of ["auth login", "setup", "update"]) expect(`${p}: ${of(p).rule}`).toBe(`${p}: ceremony`)
    // Funds out go only by the owner's vault-signed routes: held, with why.
    expect(of("transfer")).toMatchObject({ rule: "funds-out", route: "later" })
    expect(of("transfer").held).toContain("Withdraw key")
  })

  test("the presets are read from the source: Write's exact scopes, and the LP agent's key is Write plus lp:write", () => {
    // docs.candle.tv/developers/agent-access, "Access levels".
    expect(SOURCE.presets.readwrite).toEqual({ label: "Write", scopes: ["launch:write", "launch:read", "activity:write", "swap:write", "account:read"] })
    expect(SOURCE.presets.read).toEqual({ label: "Read", scopes: ["account:read"] })
    expect(SOURCE.presets.readwritetransfer.scopes).toEqual([...SOURCE.presets.readwrite.scopes.slice(0, 4), "transfer:write", "account:read", "transfer:bound"])
    expect(LP_AGENT_SCOPES.join(",")).toBe("launch:write,launch:read,activity:write,swap:write,account:read,lp:write")
    // No preset holds lp:write, so the LP key is a custom list.
    for (const preset of Object.values(SOURCE.presets)) expect(preset.scopes).not.toContain("lp:write")
  })
})
