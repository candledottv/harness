// The drift check: a tool Candle adds fails this until someone decides what it is. The same check runs
// against the real server's tools/list when the core starts (unclassifiedTools).
import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { canonicalJson } from "../shared/canonical-json"
import npmRelease from "../../test/fixtures/candle-cli-release/cli-v0.13.28-npm.json"
import fixture from "../../test/fixtures/candle-tools.json"
import releasedSource from "../../test/fixtures/candle-cli-release/source-mcp-0.10.33-tools.json"
import released from "../../test/fixtures/candle-cli-release/cli-v0.13.24-tools.json"
import releaseManifest from "../../test/fixtures/candle-cli-release/cli-v0.13.24-latest.json"
import { MIN_CANDLE_CLI } from "./cli-table"
import { MIN_CANDLE_MCP, versionAtLeast } from "./candle-mcp"
import { DESCRIPTION_BASIS, GET_OPERATION_DESCRIPTION, withReason } from "./tool-face"
import { argumentDrift, CARD_TOOL_ARGS, classificationDrift, classify, HARNESS_TOOL_ARGS, TOOL_CLASSES, unclassifiedTools, unknownArgument } from "./classify"

const names = fixture.tools.map((t) => t.name)

test("the recorded tool list and the table agree", () => {
  expect(classificationDrift(names)).toEqual([])
})

test("the check fails when Candle's list gains a tool, or the table names one Candle doesn't have", () => {
  expect(classificationDrift([...names, "candle_new_tool"])).toEqual(["unclassified: candle_new_tool"])
  expect(classificationDrift(names.filter((n) => n !== "candle_get_feed"))).toEqual(["not a Candle tool: candle_get_feed"])
})

test("every card tool's argument list equals its recorded schema, so a new argument fails here as a new tool does", () => {
  expect(argumentDrift(fixture.tools)).toEqual([])
})

test("the argument check fails when Candle adds an argument, drops one, or a card tool has no list", () => {
  const grown = fixture.tools.map((t) => (t.name === "candle_trade" ? { ...t, inputSchema: { ...t.inputSchema, properties: { ...t.inputSchema.properties, payer: { type: "string" } } } } : t))
  expect(argumentDrift(grown)).toEqual(["unlisted argument: candle_trade.payer"])
  expect(argumentDrift(fixture.tools, { ...CARD_TOOL_ARGS, candle_swap: [...CARD_TOOL_ARGS.candle_swap!, "gone"] })).toEqual(["not an argument of candle_swap: gone"])
  const { candle_create_post: _dropped, ...missing } = CARD_TOOL_ARGS
  expect(argumentDrift(fixture.tools, missing)).toEqual(["no argument list: candle_create_post"])
})

test("the Candle Harness's own arguments never shadow one of Candle's, and an unlisted one is named", () => {
  for (const [tool, own] of Object.entries(HARNESS_TOOL_ARGS)) for (const arg of own) expect(CARD_TOOL_ARGS[tool]).not.toContain(arg)
  expect(unknownArgument("candle_trade", { mint: "x", side: "buy", amountUsd: "5", wallet: "embedded" })).toBeUndefined()
  expect(unknownArgument("candle_trade", { mint: "x", payer: "linked" })).toBe("payer")
  expect(unknownArgument("harness_bots", { anything: 1 })).toBeUndefined()
})

test("at core start, the tools the server lists that the table doesn't know are named", () => {
  expect(unclassifiedTools([...names, "candle_new_tool", "candle_other_new"])).toEqual(["candle_new_tool", "candle_other_new"])
  expect(unclassifiedTools(names)).toEqual([])
})

test("server 0.10.25's new tools: the token card and events are reads, the profile image a public card", () => {
  for (const tool of ["candle_token_card", "candle_token_events"]) {
    expect(names).toContain(tool)
    expect(classify(tool, { mint: "x" })).toEqual({ class: "read" })
  }
  expect(names).toContain("candle_upload_profile_image")
  expect(classify("candle_upload_profile_image", { kind: "avatar", imageUrl: "https://example.com/a.png" })).toEqual({ class: "card", kind: "public", idKey: "coreOpId" })
})

test("server 0.10.28's new tools: keyless reads, the token edit a public card, token pages' scoped calls and the lab hidden", () => {
  for (const tool of ["candle_get_agent_positions", "candle_token_clusters", "candle_token_history", "candle_token_page_about", "candle_token_page_burns", "candle_token_page_history", "candle_token_page_comments", "candle_token_page_updates"]) {
    expect(names).toContain(tool)
    expect(classify(tool, {})).toEqual({ class: "read" })
  }
  expect(classify("candle_token_edit", { chain: "solana", mint: "x", description: "y" })).toEqual({ class: "card", kind: "public", idKey: "coreOpId" })
  const hidden = names.filter((n) => /^candle_(token_page_(capabilities|seen|creator_challenge|claim|section_set|section_restore|update|post_delete|comment|mark_seen|flag)$|lab_)/.test(n))
  expect(hidden).toHaveLength(16)
  for (const tool of hidden) {
    const verdict = classify(tool, {})
    expect(verdict).toMatchObject({ class: "refused", listed: false, code: tool.startsWith("candle_lab_") ? "USE_HACC_LAB" : "NEEDS_TOKEN_PAGES_SCOPE" })
  }
})

test("each description the Candle Harness answers still says what the answer was written against", () => {
  for (const [name, phrases] of Object.entries(DESCRIPTION_BASIS)) {
    const recorded = fixture.tools.find((t) => t.name === name)?.description ?? ""
    for (const phrase of phrases) expect([name, phrase, recorded.includes(phrase)]).toEqual([name, phrase, true])
  }
})

test("the agent is offered Candle's trade tool without the arguments the Candle Harness sets or refuses, and the read in its own states", () => {
  const offered = withReason(fixture.tools as never) as { name: string; description?: string; inputSchema: { properties?: Record<string, unknown> } }[]
  const trade = offered.find((t) => t.name === "candle_trade")!
  expect(Object.keys(trade.inputSchema.properties!)).not.toContain("paper")
  expect(Object.keys(trade.inputSchema.properties!)).not.toContain("deferExecution")
  expect(Object.keys(trade.inputSchema.properties!)).toEqual(expect.arrayContaining(["mint", "side", "amount", "percent", "amountUsd", "wallet", "reason"]))
  expect(trade.description).toContain("In the Candle Harness, where this differs from the above")
  expect(trade.description).toContain("there is no `paper` mode")
  // Candle's own paragraph on rehearsing with paper: true is left out, since the core refuses one (PAPER_REMOVED).
  expect(trade.description).not.toContain("paper: true")
  expect(trade.description).not.toContain("paper buy")
  expect(trade.description).toContain("Plans: every plan can buy and sell")
  expect(trade.description).toContain("After the call:")
  const read = offered.find((t) => t.name === "candle_get_operation")!
  expect(read.description).toBe(GET_OPERATION_DESCRIPTION)
  for (const word of ["awaiting_approval", "APPROVAL_REQUIRED", "OPERATION_PENDING", "CARD_REJECTED", "OUTCOME_UNKNOWN", "OPERATION_NOT_HELD"]) expect(read.description).toContain(word)
  expect(read.description).not.toContain("job.outcome")
  expect(offered.find((t) => t.name === "candle_swap")!.description).toContain("kind: swap")
  // A tool with nothing to add keeps Candle's words.
  expect(offered.find((t) => t.name === "candle_stake")!.description).toBe(fixture.tools.find((t) => t.name === "candle_stake")!.description!)
})


test("the signed native bootstrap is authentic but below the current CLI minimum; its public subset remains classified", () => {
  expect(versionAtLeast(released.cliVersion, MIN_CANDLE_CLI)).toBe(false)
  expect(released.cliTag).toBe(`cli-v${releaseManifest.version}`)
  expect(released.binary.sha256).toBe(releaseManifest.assets["linux-x64"].sha256)
  expect(released.argv).toEqual(["mcp", "--read-only"])
  expect(versionAtLeast(released.serverInfo.version, MIN_CANDLE_MCP)).toBe(true)
  expect(unclassifiedTools(released.toolNames)).toEqual([])
  for (const name of released.toolNames) expect(classify(name, {})).toEqual({ class: "read" })
})


test("the published npm CLI meets the minimum and its recorded public definitions match the source it was built from", () => {
  expect(npmRelease.cliVersion).toBe(MIN_CANDLE_CLI)
  expect(npmRelease.package.version).toBe(MIN_CANDLE_CLI)
  expect(npmRelease.package.name).toBe("@candledottv/cli")
  expect(npmRelease.serverInfo.version).toBe(releasedSource.serverInfo.version)
  expect(npmRelease.argv).toEqual(["mcp", "--read-only"])
  expect(unclassifiedTools(npmRelease.toolNames)).toEqual([])
  for (const name of npmRelease.toolNames) {
    const tool = releasedSource.tools.find((t) => t.name === name)
    expect(tool).toBeDefined()
    expect(createHash("sha256").update(canonicalJson(tool)).digest("hex")).toBe(npmRelease.toolSha256[name as keyof typeof npmRelease.toolSha256])
  }
})

test("the three perp position page reads (BE-3756) are reads in the table and in the source list, and not yet in the released CLI's", () => {
  const names = ["candle_get_agent_perp_round", "candle_get_agent_open_orders", "candle_get_perp_candles"]
  for (const name of names) {
    expect(TOOL_CLASSES[name]).toEqual({ class: "read" })
    expect(fixture.tools.some((t) => t.name === name)).toBe(true)
    expect(npmRelease.toolNames).not.toContain(name)
  }
})
