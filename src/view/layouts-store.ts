// Layout persistence store abstraction: in-memory for tests and RPC-backed for decoupled UI views.
import type { Adjusted, LayoutStore, WorkspaceSaveParams, WorkspaceSnapshot } from "../shared/workspace"

export { type Adjusted, type LayoutStore }

/** An RPC-backed store delegating reads/writes to Core's workspace.get / workspace.save JSON-RPC methods. */
export function rpcLayoutStore(
  initial: WorkspaceSnapshot["layouts"],
  save: (params: WorkspaceSaveParams) => void,
  reload?: () => Promise<string | undefined>,
): LayoutStore & { refresh?: () => Promise<string | undefined>; apply(next: WorkspaceSnapshot["layouts"]): void } {
  let state: WorkspaceSnapshot["layouts"] = structuredClone(initial)
  return {
    get path() {
      return state.path
    },
    read: () => state.text,
    write(text) {
      state = { ...state, text }
      save({ layoutsText: text })
    },
    choices: () => ({ ...state.choices }),
    saveChoices(choices) {
      const copy = { ...choices }
      state = { ...state, choices: copy }
      save({ choices: copy })
    },
    told: () => [...state.told],
    saveTold(names) {
      const copy = [...names]
      state = { ...state, told: copy }
      save({ told: copy })
    },
    adjusted: () => structuredClone(state.adjusted),
    saveAdjusted(adjusted) {
      const copy = structuredClone(adjusted)
      state = { ...state, adjusted: copy }
      save({ adjusted: copy })
    },
    dismissedPanes: () => structuredClone(state.dismissedPanes),
    saveDismissedPanes(dismissed) {
      const copy = structuredClone(dismissed)
      state = { ...state, dismissedPanes: copy }
      save({ dismissedPanes: copy })
    },
    opensOn: () => state.opensOn,
    saveOpensOn(tab) {
      state = { ...state, opensOn: tab }
      save({ opensOn: tab })
    },
    ...(reload ? { refresh: reload } : {}),
    apply(next) {
      state = structuredClone(next)
    },
  }
}

/** A store held in memory: for tests, and a view with nowhere to write. */
export function memoryStore(text?: string, choices: Record<string, string> = {}, told: string[] = [], adjusted: Record<string, Adjusted> = {}): LayoutStore & { written: string[] } {
  let file = text
  let chosen = { ...choices }
  let toldOf = [...told]
  let held = { ...adjusted }
  let dismissed: Record<string, string[]> = {}
  let opens: string | undefined
  const written: string[] = []
  return {
    path: "layouts.toml",
    written,
    read: () => file,
    write(t) {
      file = t
      written.push(t)
    },
    choices: () => ({ ...chosen }),
    saveChoices(c) {
      chosen = { ...c }
    },
    told: () => [...toldOf],
    saveTold(names) {
      toldOf = [...names]
    },
    adjusted: () => ({ ...held }),
    saveAdjusted(a) {
      held = { ...a }
    },
    dismissedPanes: () => structuredClone(dismissed),
    saveDismissedPanes(d) {
      dismissed = structuredClone(d)
    },
    opensOn: () => opens,
    saveOpensOn(tab) {
      opens = tab
    },
  }
}
