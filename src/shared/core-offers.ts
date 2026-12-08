// What a core offers a view or a harness that said hello: the methods it may call and the topics it may subscribe to, from
// the core's own method table and topic rules (server.ts's METHOD_ROLES, events.ts's topicAllowed), on the hello's
// `offers`. A view shows Move, the vault's steps or agent access only when their methods are here, and never probes.
// A core older than this list sends none, which reads as offering none of what came with it.
//
// A view on another surface (Candle Desktop) copies this file.

export interface CoreOffers {
  methods: string[]
  topics: string[]
}

/** The hello's `offers`, when it has a well-formed one. */
export function offersOf(hello: unknown): CoreOffers | undefined {
  const raw = typeof hello === "object" && hello !== null ? (hello as { offers?: unknown }).offers : undefined
  if (typeof raw !== "object" || raw === null) return undefined
  const { methods, topics } = raw as { methods?: unknown; topics?: unknown }
  const names = (v: unknown): v is string[] => Array.isArray(v) && v.every((n) => typeof n === "string")
  return names(methods) && names(topics) ? { methods, topics } : undefined
}

/** Whether this connection may call every method named, and subscribe to every topic: false from a core with no list. */
export function offered(hello: unknown, want: { methods?: readonly string[]; topics?: readonly string[] }): boolean {
  const o = offersOf(hello)
  if (!o) return false
  return (want.methods ?? []).every((m) => o.methods.includes(m)) && (want.topics ?? []).every((t) => o.topics.includes(t))
}
