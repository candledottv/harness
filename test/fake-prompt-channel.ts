// The fake `candle`'s prompt channel, protocol 1, as CLI 0.13.74 speaks it (packages/cli/src/prompt-channel/channel.ts at
// candle-monorepo 8d6fe0412): `--prompt-fd <n>` first, `hello` on that descriptor, then everything the command would
// write to stdout or stderr as `show` steps, each prompt as a step classified by its own words (`Type confirm to`
// is a confirm, a hidden one is a secret), a device wait as `factor` then `done`, and `end` with the exit code.
// A `cancel` interrupts the prompt (exit 130). Every frame either side wrote goes to
// $CANDLE_CONFIG_DIR/fake-cli-channel.jsonl, a test's transcript of what the CLI said, with a secret answer's text
// never written: only that one came.
import { appendFileSync, fstatSync, readSync, writeSync } from "node:fs"
import { join } from "node:path"

const CHANNEL_SINCE = [0, 13, 74]

const olderThanChannel = (version: string): boolean => {
  const parts = version.split(".").map(Number)
  for (let i = 0; i < 3; i++) if ((parts[i] ?? 0) !== CHANNEL_SINCE[i]) return (parts[i] ?? 0) < CHANNEL_SINCE[i]!
  return false
}

/** `--prompt-fd <n>` taken off the front of the words, as the CLI's entry reads it. */
export function promptFdOf(words: readonly string[]): { fd?: number; argv: string[] } {
  if (words[0] !== "--prompt-fd") return { argv: [...words] }
  return { fd: Number(words[1]), argv: words.slice(2) }
}

export interface FakeChannel {
  ask(text: string, hidden: boolean): Promise<string>
  factor(kind: "security-key" | "touch-id" | "passkey", waitMs: number): Promise<void>
  /** The terminal would clear here (`\x1b[2J\x1b[H`). */
  clear(): void
}

/** A prompt's kind by its own words, as the CLI's classifyPrompt reads them (prompt-channel/classify.ts). */
function classify(text: string, hidden: boolean): Record<string, unknown> {
  if (hidden) return { kind: "secret", text, secret: true }
  if (/\[y\/N\]\s*$/.test(text)) return { kind: "confirm", text, secret: false, word: "y" }
  const prefix = /Type the key prefix (\S+) to\b/.exec(text)?.[1] ?? /^Rotate (\S+)\?[\s\S]*Type the prefix to confirm: $/.exec(text)?.[1]
  if (prefix !== undefined) return { kind: "confirm", text, secret: false, word: prefix }
  const word = /\bType ([a-z]+) to\b/.exec(text)?.[1]
  if (word !== undefined) return { kind: "confirm", text, secret: false, word }
  return { kind: "line", text, secret: false, enter: /press enter/i.test(text) && !/\btype\b/i.test(text), choices: [] }
}

/**
 * Opens the channel on `fd` for a fake CLI at `version`, or answers as an older CLI does (`Unknown option`, exit 2).
 * `protocol` stands in for a CLI that speaks another one.
 */
export function openFakeChannel(fd: number, opts: { version: string; protocol?: number; dir?: string }): FakeChannel {
  if (olderThanChannel(opts.version)) {
    process.stderr.write("Unknown option: --prompt-fd\n")
    process.exit(2)
  }
  if (!Number.isInteger(fd) || fd < 3) process.exit(2)
  try {
    const stat = fstatSync(fd)
    if (!stat.isSocket() && !stat.isFIFO()) process.exit(2)
  } catch {
    process.exit(2)
  }
  const transcript = opts.dir ? join(opts.dir, "fake-cli-channel.jsonl") : undefined
  const note = (dir: "out" | "in", frame: Record<string, unknown>) => transcript && appendFileSync(transcript, `${JSON.stringify({ dir, frame })}\n`)
  const send = (frame: Record<string, unknown>) => {
    note("out", frame)
    writeSync(fd, `${JSON.stringify(frame)}\n`)
  }
  let nextId = 1
  let lastShown = ""
  const step = (body: Record<string, unknown>): number => {
    const id = nextId++
    send({ v: 1, type: "step", id, ...body })
    return id
  }
  send({ v: 1, type: "hello", protocol: opts.protocol ?? 1, cli: opts.version })
  const show = (stream: "stdout" | "stderr") => (chunk: string | Uint8Array) => {
    const text = typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk)
    if (text !== "") {
      step({ kind: "show", stream, text, secret: false })
      lastShown = text.split("\n").map((l) => l.trim()).filter((l) => l !== "").at(-1) ?? lastShown
    }
    return true
  }
  process.stdout.write = show("stdout") as typeof process.stdout.write
  process.stderr.write = show("stderr") as typeof process.stderr.write
  const exit = process.exit.bind(process)
  let ended = false
  process.exit = ((code?: number) => {
    if (!ended) {
      ended = true
      send({ v: 1, type: "end", exitCode: code ?? 0 })
    }
    return exit(code)
  }) as typeof process.exit
  let held = Buffer.alloc(0)
  const readFrame = (): Buffer | null => {
    const chunk = Buffer.alloc(4096)
    while (!held.includes(0x0a)) {
      let n = 0
      try {
        n = readSync(fd, chunk, 0, chunk.length, null)
      } catch (error) {
        if ((error as { code?: string }).code === "EAGAIN") {
          Bun.sleepSync(5)
          continue
        }
        return null
      }
      if (n === 0) return null
      held = Buffer.concat([held, chunk.subarray(0, n)])
    }
    const at = held.indexOf(0x0a)
    const line = held.subarray(0, at)
    held = held.subarray(at + 1)
    return line
  }
  const interrupted = (): never => {
    process.stdout.write("Cancelled.\n")
    process.exit(130)
  }
  return {
    async ask(text, hidden) {
      const id = step(classify(text, hidden))
      const bytes = readFrame()
      if (bytes === null) return interrupted()
      let reply: { v?: unknown; type?: unknown; id?: unknown; text?: unknown }
      try {
        reply = JSON.parse(bytes.toString("utf8"))
      } catch {
        process.exit(1)
      }
      note("in", { v: reply.v, type: reply.type, id: reply.id, ...(reply.type === "answer" ? (hidden ? { secret: true } : { text: reply.text }) : {}) })
      if (reply.v !== 1 || reply.id !== id) process.exit(1)
      if (reply.type === "cancel") return interrupted()
      if (reply.type !== "answer" || typeof reply.text !== "string" || /[\r\n\0]/.test(reply.text)) process.exit(1)
      return reply.text as string
    },
    async factor(kind, waitMs) {
      const id = step({ kind: "factor", factor: kind, text: lastShown, secret: false })
      await Bun.sleep(waitMs)
      send({ v: 1, type: "done", id })
    },
    clear() {
      step({ kind: "clear", text: "", secret: false })
    },
  }
}
