// What each screen of Connect Candle setup and the main workspace shows: the exact words drawn in src/,
// verified by screens.test.ts against the source and kept Connect frames.
export const SCREENS = {
  connect: ["Connect Candle", "built-in Quant ready", "1. Sign in with Candle", "2. Live key", "3. Explore 1 Research", "Connect Claude Code / Codex"],
  oauthPending: ["Waiting for Candle approval in browser…", "restart sign-in"],
  byoHarnesses: ["optional BYO coding agent"],
  harnessRow: ["not signed in"],
  harnessPane: ["finish signing in; the pane says if it needs a code"],
  setupBar: ["ctrl-c ×2 quits"],
  paneDone: ["⏎ or Esc closes"],
  tabs: ["1 Research", "2 Build", "3 Live"],
  /** The hint line while a card waits for Enter: a card that ended earlier doesn't show it. */
  cardWaiting: ["⏎ approve"],
} as const satisfies Record<string, readonly string[]>

/** The menu row a step picks, as drawn after the highlight's "▸ ". */
export const PICKS = {
  oauth: "1. Sign in with Candle",
  explore: "3. Explore 1 Research",
  byoHarnesses: "Connect Claude Code / Codex",
  claudeCode: "Claude Code",
} as const
