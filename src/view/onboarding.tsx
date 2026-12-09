// Single-screen Connect Candle onboarding:
//   Option 1: Sign in with Candle (1-click Track 1 OAuth on Candle's device routes, core/oauth.ts)
//   Option 2: Inline 1-field paste of cndl_live_... (validated via key-add.ts, rejecting cndl_test_)
//   Zero-wall option: Explore 1 Research immediately without an API key
//   BYO coding agents: Connect Claude Code / Codex (optional; built-in Quant requires zero setup)
// Vault and TEE wallets are deferred to Pro / Settings once connected.
import { CODING_ENGINE_IDS, type CodingEngineId, type EngineId, isCodingEngineId } from "../shared/engines"
import { HARNESS_SIGN_INS, INSTALL_LINES, type OnboardingView, validateKeyPaste } from "../shared/onboarding"
import { Chip, usePointer } from "./chip"
import { wrap } from "./format"
import type { EngineTopic } from "./panes/engines"
import { canRun } from "./panes/engines"
import { C, fit } from "./theme"

export const SCREEN_STEPS: ReadonlySet<string> = new Set(["connect"])

export type FieldId = "liveKey"

export function fieldTakes(id: FieldId, value: string, ch: string): string | undefined {
  if (id === "liveKey") {
    const cleaned = ch.replace(/[\x00-\x1f\x7f\s]/g, "")
    if (!cleaned) return undefined
    const next = value + cleaned
    return next.length <= 120 ? next : next.slice(0, 120)
  }
  return undefined
}

export type ObAction =
  | { kind: "oauthStart" }
  | { kind: "field"; id: FieldId }
  | { kind: "pasteKey" }
  | { kind: "explore" }
  | { kind: "toggleHarness" }
  | { kind: "engine"; engine: EngineId; model?: string }
  | { kind: "harness"; engine: CodingEngineId }
  | { kind: "copy"; text: string; what: string }
  | { kind: "back" }

type Run = [text: string, fg: string]
export type ObRow =
  | { kind: "text"; runs: Run[] }
  | { kind: "item"; item: number; runs: Run[]; right?: Run }
  | { kind: "chips"; lead?: Run[]; chips: { label: string; action: ObAction }[] }
  | { kind: "field"; item: number; lead: Run[]; value: string; width: number; after?: Run }

export interface ObItem {
  action: ObAction
}

export interface ObOAuthState {
  flowId: string
  agent: string
  verificationUri: string
  verificationUriComplete?: string
  userCode?: string
  interval: number
  status: "pending" | "expired" | "denied" | "error"
  message?: string
}

export interface ObLocal {
  sel: number
  busy?: string
  said?: { text: string; level: "info" | "error" }
  code?: { code?: string; url?: string }
  paneFor?: CodingEngineId
  before?: CodingEngineId
  showHarnesses?: boolean
  oauth?: ObOAuthState
  fields?: Partial<Record<FieldId, string>>
  paneWords?: { line: string; wait: string }
  hold?: string
}

export interface ObContext {
  agents?: unknown[]
  autonomy?: unknown
  portfolio?: unknown
  start?: unknown
}

export const fieldValue = (local: ObLocal, id: FieldId, fallback = ""): string => local.fields?.[id] ?? fallback

/** Masks pasted live keys for display so full secrets never sit in screen captures or terminal scrollback. */
export function maskKeyDisplay(raw: string): string {
  const s = raw.trim()
  if (s.length <= 14) return s
  const head = s.slice(0, 14)
  const dots = "•".repeat(Math.min(18, Math.max(4, s.length - 14)))
  return `${head}${dots}`
}

export function codeFrom(screen: string): { code?: string; url?: string } {
  const plain = screen.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
  const code = /(?:Device code|one-time code[^\n]*\n|Confirm this code in your browser:)\s*([A-Z0-9]{4}-[A-Z0-9]{4,6})/.exec(plain)?.[1]
  const url = /(https:\/\/[^\s"'<>]{8,300})/.exec(plain.slice(plain.search(/Approve at|Open this link|open this URL|visit:/i) >= 0 ? plain.search(/Approve at|Open this link|open this URL|visit:/i) : 0))?.[1]
  return { ...(code ? { code } : {}), ...(url ? { url } : {}) }
}

export function stepRect(width: number, height: number): { x: number; y: number; w: number; h: number } {
  const maxW = Math.min(86, width - (width >= 100 ? 6 : 2))
  const x = Math.max(1, Math.floor((width - maxW) / 2))
  const top = 2
  const h = Math.max(12, height - top - 2)
  return { x, y: top, w: maxW, h }
}

export function obPaneRect(width: number, height: number): { x: number; y: number; w: number; h: number } {
  const s = stepRect(width, height)
  return { x: s.x + 2, y: s.y + 4, w: s.w - 4, h: Math.max(8, s.h - 9) }
}

const gap = (): ObRow => ({ kind: "text", runs: [] })
const text = (s: string, fg = C.ink): ObRow => ({ kind: "text", runs: [[s, fg]] })
const para = (s: string, w: number, fg = C.ink): ObRow[] => wrap(s, Math.max(10, w)).map((l) => text(l, fg))
const itemRow = (items: ObItem[], action: ObAction, runs: Run[], right?: Run): ObRow => {
  const item = items.length
  items.push({ action })
  return { kind: "item", item, runs, ...(right ? { right } : {}) }
}

export function stepRows(input: {
  view: OnboardingView
  engine?: EngineTopic
  local: ObLocal
  width: number
  paneOpen: boolean
  ctx?: ObContext
}): { rows: ObRow[]; items: ObItem[] } {
  const { local, width } = input
  const rows: ObRow[] = []
  const items: ObItem[] = []

  if (local.before) {
    const label = input.engine?.engines[local.before]?.label ?? local.before
    rows.push(text(`Connect ${label}`, C.hi), gap())
    const [first, held] = HARNESS_SIGN_INS[local.before].before!.split(/(?<=\.) (?=A ChatGPT)/)
    rows.push(...para(first!, width), gap())
    if (held) rows.push(...para(`! ${held}`, width, C.look), gap())
    rows.push(...para(`Signs in with ${label}'s own credentials. Candle Harness stores no model key.`, width, C.dim), gap())
    rows.push(itemRow(items, { kind: "harness", engine: local.before }, [[`Open ${label} sign-in`, C.ctl]]))
    rows.push(itemRow(items, { kind: "back" }, [["Back", C.ctl]]))
    return { rows, items }
  }

  rows.push({ kind: "text", runs: [["Connect Candle", C.hi], ["   built-in Quant ready", C.good]] }, gap())
  rows.push(...para("Quant runs directly on Candle with zero external setup. Sign in once or paste a live key to trade; or explore 1 Research right away.", width, C.ink), gap())

  // Option 1: 1-click Track 1 OAuth
  const oauth = local.oauth
  if (oauth?.status === "pending") {
    rows.push(
      itemRow(
        items,
        { kind: "oauthStart" },
        [["⠋ Waiting for Candle approval in browser…", C.look]],
        ["restart sign-in", C.dim],
      ),
    )
    const link = oauth.verificationUriComplete ?? oauth.verificationUri
    rows.push({
      kind: "chips",
      lead: [[`  ${fit(link, Math.max(16, width - 22))}  `, C.dim]],
      chips: [
        ...(oauth.userCode ? [{ label: `⧉ code ${oauth.userCode}`, action: { kind: "copy" as const, text: oauth.userCode, what: "the code" } }] : []),
        { label: "⧉ link", action: { kind: "copy" as const, text: link, what: "the link" } },
      ],
    })
  } else {
    const retryNote = oauth?.status === "expired" || oauth?.status === "denied" || oauth?.status === "error" ? oauth.message : undefined
    rows.push(
      itemRow(
        items,
        { kind: "oauthStart" },
        [["1. Sign in with Candle", C.ctl]],
        ["1-click browser OAuth · no spend cap", C.dim],
      ),
    )
    if (retryNote) rows.push(...para(`  ${retryNote}`, width, C.bad))
  }

  // Option 2: Inline 1-field paste of cndl_live_...
  const draft = fieldValue(local, "liveKey", "")
  const draftCheck = draft ? validateKeyPaste(draft) : undefined
  const fieldWidth = Math.min(36, Math.max(18, width - 24))
  const fieldItem = items.length
  items.push({ action: { kind: "field", id: "liveKey" } })
  rows.push({
    kind: "field",
    item: fieldItem,
    lead: [["2. Live key  ", C.ink]],
    value: maskKeyDisplay(draft),
    width: fieldWidth,
    after: draft
      ? [draftCheck?.ok ? "⏎ connect key" : draftCheck?.code === "TEST_KEY" ? "test key refused" : "paste cndl_live_…", draftCheck?.ok ? C.good : C.bad]
      : ["paste cndl_live_… · no spend cap", C.dim],
  })
  if (draft) {
    rows.push(itemRow(items, { kind: "pasteKey" }, [["   Connect pasted key", C.ctl]], draftCheck?.ok ? ["ready", C.good] : undefined))
  }

  rows.push(gap())

  // Zero-wall exploration into 1 Research
  rows.push(itemRow(items, { kind: "explore" }, [["3. Explore 1 Research", C.ctl]], ["Esc · browse signals first without a key", C.dim]))

  // Instant BYO coding agents option
  const byoArrow = local.showHarnesses ? "▾" : "▸"
  rows.push(
    itemRow(
      items,
      { kind: "toggleHarness" },
      [[`${byoArrow}  Connect Claude Code / Codex`, C.dim]],
      ["optional BYO coding agent", C.dim],
    ),
  )

  if (local.showHarnesses) {
    for (const id of CODING_ENGINE_IDS) {
      const info = input.engine?.engines[id]
      if (!info) continue
      const label = info.label
      const version = info.check?.version ? ` ${info.check.version}` : ""
      if (!info.check) {
        rows.push(text(`   ${label} · checking…`, C.dim))
        continue
      }
      const installed = info.check.ok || info.check.version !== undefined
      if (!installed && isCodingEngineId(id)) {
        rows.push(itemRow(items, { kind: "copy", text: INSTALL_LINES[id], what: `${label}'s install line` }, [[`   ${label} · not installed`, C.dim]], [`⧉ ${INSTALL_LINES[id]}`, C.ctl]))
        continue
      }
      if (!canRun(info) || (info.needsModel && info.signedIn === false)) {
        if (isCodingEngineId(id)) {
          rows.push(itemRow(items, { kind: "harness", engine: id }, [[`   ${label}${version} · not signed in`, C.dim]], ["sign in", C.ctl]))
        }
        continue
      }
      rows.push(itemRow(items, { kind: "engine", engine: id }, [[`   ${label}${version} · ready`, C.ink]], ["use agent", C.ctl]))
    }
  }

  if (local.busy) rows.push(gap(), text(local.busy, C.dim))
  if (local.said) rows.push(gap(), ...para(local.said.text, width, local.said.level === "error" ? C.bad : C.good))

  rows.push(gap(), ...para("A vault and TEE wallets are optional, later on the Wallet tab (TEE wallets: Pro or Max). Keys save 0600 locally.", width, C.dim))

  return { rows, items }
}

export function waitingWords(paneFor: ObLocal["paneFor"], owner?: ObLocal["paneWords"]): string {
  if (owner) return owner.wait
  if (paneFor === undefined) return "waiting for you in the prompt pane"
  return HARNESS_SIGN_INS[paneFor].typeThis ?? "finish signing in; the pane says if it needs a code"
}

function PaneFoot(p: { left: number; top: number; width: number; local: ObLocal; onAct: (a: ObAction) => void }) {
  const code = p.local.code
  return (
    <box position="absolute" left={p.left} top={p.top} width={p.width} height={1} flexDirection="row" backgroundColor={C.term}>
      <text fg={C.look}>{"⠋ "}</text>
      <text fg={C.ink}>{`${waitingWords(p.local.paneFor, p.local.paneWords)}   `}</text>
      {code?.code ? <Chip label="⧉ code" onClick={() => p.onAct({ kind: "copy", text: code.code!, what: "the code" })} /> : null}
      {code?.code && code.url ? <text> </text> : null}
      {code?.url ? <Chip label="⧉ link" onClick={() => p.onAct({ kind: "copy", text: code.url!, what: "the link" })} /> : null}
    </box>
  )
}

function ObRowView(p: { row: ObRow; width: number; sel: number; onPick: (i: number) => void; onAct: (a: ObAction) => void }) {
  const { row } = p
  const pointer = usePointer()
  if (row.kind === "chips") {
    return (
      <box height={1} flexDirection="row">
        {(row.lead ?? []).map(([t, fg], i) => (
          <text key={`l${i}`} fg={fg}>
            {t}
          </text>
        ))}
        {row.chips.map((c) => (
          <box key={c.label} flexDirection="row">
            <Chip label={c.label} onClick={() => p.onAct(c.action)} />
            <text> </text>
          </box>
        ))}
      </box>
    )
  }
  if (row.kind === "text") {
    let room = p.width
    return (
      <box height={1} flexDirection="row">
        {row.runs.length === 0 ? <text> </text> : null}
        {row.runs.map(([t, fg], i) => {
          const cut = t.slice(0, Math.max(0, room))
          room -= cut.length
          return (
            <text key={i} fg={fg}>
              {cut}
            </text>
          )
        })}
      </box>
    )
  }
  if (row.kind === "field") {
    const on = row.item === p.sel
    const shown = `${row.value}${on ? "▏" : ""}`
    const box = ` ${shown.padEnd(row.width)} `
    return (
      <box height={1} flexDirection="row" onMouseDown={() => p.onPick(row.item)} {...pointer}>
        <text fg={C.focus}>{on ? "▸ " : "  "}</text>
        {row.lead.map(([t, fg], i) => (
          <text key={i} fg={fg}>
            {t}
          </text>
        ))}
        <text fg={C.hi} bg={C.sel}>
          {box}
        </text>
        {row.after ? <text fg={row.after[1]}>{fit(`  ${row.after[0]}`, Math.max(0, p.width - 2 - row.lead.reduce((n, [t]) => n + t.length, 0) - box.length))}</text> : null}
      </box>
    )
  }
  const on = row.item === p.sel
  const bg = on ? C.sel : C.term
  const left = row.runs.reduce((n, [t]) => n + t.length, 2)
  const right = row.right ? fit(row.right[0], Math.max(0, p.width - left - 2)) : ""
  return (
    <box height={1} flexDirection="row" backgroundColor={bg} onMouseDown={() => p.onPick(row.item)} {...pointer}>
      <text fg={C.focus} bg={bg}>
        {on ? "▸ " : "  "}
      </text>
      {row.runs.map(([t, fg], i) => (
        <text key={i} fg={on && fg === C.ctl ? C.hi : fg} bg={bg}>
          {t}
        </text>
      ))}
      <box flexGrow={1} backgroundColor={bg} />
      {right ? (
        <text fg={row.right![1]} bg={bg}>
          {`${right} `}
        </text>
      ) : null}
    </box>
  )
}

export function OnboardingScreen(props: {
  width: number
  height: number
  view: OnboardingView
  engine?: EngineTopic
  local: ObLocal
  paneOpen: boolean
  ctx?: ObContext
  paneRunning: boolean
  onPick: (index: number) => void
  onAct: (action: ObAction) => void
}) {
  const { width, height, view } = props
  const step = stepRect(width, height)
  const inner = step.w - 6
  const { rows } = stepRows({ view, ...(props.engine ? { engine: props.engine } : {}), local: props.local, width: inner, paneOpen: props.paneOpen, ...(props.ctx ? { ctx: props.ctx } : {}) })
  const room = step.h - 3
  const selRow = rows.findIndex((r) => (r.kind === "item" || r.kind === "field") && r.item === props.local.sel)
  const from = selRow >= room ? selRow - room + 1 : 0
  const shown = rows.slice(from, from + room)
  return (
    <box position="absolute" left={0} top={0} width={width} height={height} backgroundColor={C.page}>
      <box position="absolute" left={0} top={0} width={width} height={1} backgroundColor={C.bar} flexDirection="row">
        <text fg={C.good} bg={C.bar}>{" candle  "}</text>
        <text fg={C.dim} bg={C.bar}>{fit("connect Candle or explore 1 Research", Math.max(0, width - 12))}</text>
      </box>
      <box position="absolute" left={step.x} top={step.y} width={step.w} height={step.h} border borderStyle="rounded" borderColor={C.focus} backgroundColor={C.term} flexDirection="column" paddingLeft={2} paddingRight={2}>
        <text> </text>
        {shown.map((row, i) => (
          <ObRowView key={`s${from + i}`} row={row} width={inner} sel={props.local.sel} onPick={props.onPick} onAct={props.onAct} />
        ))}
      </box>
      {props.paneRunning ? <PaneFoot left={step.x + 3} top={step.y + step.h - 4} width={inner} local={props.local} onAct={props.onAct} /> : null}
      <box position="absolute" left={0} top={height - 1} width={width} height={1} backgroundColor={C.bar} flexDirection="row">
        <text fg={C.dim} bg={C.bar}>{props.paneOpen ? " ctrl-] leave pane · Esc explore · ↑/↓ move · ⏎ pick" : " ↑/↓ move · ⏎ select · Esc explore 1 Research"}</text>
        <box flexGrow={1} />
        <text fg={C.dim} bg={C.bar}>{"ctrl-c ×2 quits "}</text>
      </box>
    </box>
  )
}
