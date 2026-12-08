// A QR code for a deposit address, made on this machine and drawn in half blocks: nothing about the address leaves
// the process to draw it. Byte mode, versions 1 to 10 (an address is 32 to 44 characters, version 3 or 4 at level L),
// Reed-Solomon over GF(256), and the mask with the lowest penalty, as ISO/IEC 18004 sets them out.

export type Level = "L" | "M" | "Q" | "H"

/** Per version, per level: error correction codewords per block, then each group's blocks and data codewords. */
const BLOCKS: Readonly<Record<number, Record<Level, readonly [number, ...(readonly [number, number])[]]>>> = {
  1: { L: [7, [1, 19]], M: [10, [1, 16]], Q: [13, [1, 13]], H: [17, [1, 9]] },
  2: { L: [10, [1, 34]], M: [16, [1, 28]], Q: [22, [1, 22]], H: [28, [1, 16]] },
  3: { L: [15, [1, 55]], M: [26, [1, 44]], Q: [18, [2, 17]], H: [22, [2, 13]] },
  4: { L: [20, [1, 80]], M: [18, [2, 32]], Q: [26, [2, 24]], H: [16, [4, 9]] },
  5: { L: [26, [1, 108]], M: [24, [2, 43]], Q: [18, [2, 15], [2, 16]], H: [22, [2, 11], [2, 12]] },
  6: { L: [18, [2, 68]], M: [16, [4, 27]], Q: [24, [4, 19]], H: [28, [4, 15]] },
  7: { L: [20, [2, 78]], M: [18, [4, 31]], Q: [18, [2, 14], [4, 15]], H: [26, [4, 13], [1, 14]] },
  8: { L: [24, [2, 97]], M: [22, [2, 38], [2, 39]], Q: [22, [4, 18], [2, 19]], H: [26, [4, 14], [2, 15]] },
  9: { L: [30, [2, 116]], M: [22, [3, 36], [2, 37]], Q: [20, [4, 16], [4, 17]], H: [24, [4, 12], [4, 13]] },
  10: { L: [18, [2, 68], [2, 69]], M: [26, [4, 43], [1, 44]], Q: [24, [6, 19], [2, 20]], H: [28, [6, 15], [2, 16]] },
}
const LEVEL_BITS: Readonly<Record<Level, number>> = { L: 1, M: 0, Q: 3, H: 2 }
export const MAX_VERSION = 10

const dataCodewords = (version: number, level: Level): number => {
  const [, ...groups] = BLOCKS[version]![level]
  return groups.reduce((n, [blocks, words]) => n + blocks * words, 0)
}

/** The most bytes a version holds at a level, in byte mode. */
export const byteCapacity = (version: number, level: Level): number => Math.floor((dataCodewords(version, level) * 8 - 4 - (version < 10 ? 8 : 16)) / 8)

function gfMultiply(x: number, y: number): number {
  let z = 0
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d)
    z ^= ((y >>> i) & 1) * x
  }
  return z
}

function rsDivisor(degree: number): number[] {
  const result = new Array<number>(degree).fill(0)
  result[degree - 1] = 1
  let root = 1
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMultiply(result[j]!, root)
      if (j + 1 < degree) result[j]! ^= result[j + 1]!
    }
    root = gfMultiply(root, 2)
  }
  return result
}

function rsRemainder(data: readonly number[], divisor: readonly number[]): number[] {
  const result = new Array<number>(divisor.length).fill(0)
  for (const b of data) {
    const factor = b ^ result.shift()!
    result.push(0)
    divisor.forEach((coef, i) => {
      result[i]! ^= gfMultiply(coef, factor)
    })
  }
  return result
}

/** The codewords in order: the data with its padding, split into blocks, each with its error correction, interleaved. */
function codewords(bytes: Uint8Array, version: number, level: Level): number[] {
  const capacity = dataCodewords(version, level)
  const bits: number[] = []
  const put = (value: number, length: number) => {
    for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1)
  }
  put(0b0100, 4)
  put(bytes.length, version < 10 ? 8 : 16)
  for (const b of bytes) put(b, 8)
  put(0, Math.min(4, capacity * 8 - bits.length))
  put(0, (8 - (bits.length % 8)) % 8)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0))
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad)

  const [ecLength, ...groups] = BLOCKS[version]![level]
  const divisor = rsDivisor(ecLength)
  const blocks: { data: number[]; ec: number[] }[] = []
  let at = 0
  for (const [count, words] of groups) {
    for (let i = 0; i < count; i++) {
      const block = data.slice(at, at + words)
      at += words
      blocks.push({ data: block, ec: rsRemainder(block, divisor) })
    }
  }
  const out: number[] = []
  const longest = Math.max(...blocks.map((b) => b.data.length))
  for (let i = 0; i < longest; i++) for (const b of blocks) if (i < b.data.length) out.push(b.data[i]!)
  for (let i = 0; i < ecLength; i++) for (const b of blocks) out.push(b.ec[i]!)
  return out
}

function alignmentPositions(version: number, size: number): number[] {
  if (version === 1) return []
  const count = Math.floor(version / 7) + 2
  const step = Math.ceil((version * 4 + 4) / (count * 2 - 2)) * 2
  const result = [6]
  for (let pos = size - 7; result.length < count; pos -= step) result.splice(1, 0, pos)
  return result
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

class Grid {
  readonly modules: boolean[][]
  readonly fixed: boolean[][]
  constructor(readonly size: number) {
    this.modules = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
    this.fixed = Array.from({ length: size }, () => new Array<boolean>(size).fill(false))
  }
  set(x: number, y: number, dark: boolean): void {
    this.modules[y]![x] = dark
    this.fixed[y]![x] = true
  }
}

function drawFunctions(g: Grid, version: number): void {
  const { size } = g
  for (let i = 0; i < size; i++) {
    g.set(6, i, i % 2 === 0)
    g.set(i, 6, i % 2 === 0)
  }
  for (const [cx, cy] of [
    [3, 3],
    [size - 4, 3],
    [3, size - 4],
  ] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx
        const y = cy + dy
        const dist = Math.max(Math.abs(dx), Math.abs(dy))
        if (x >= 0 && x < size && y >= 0 && y < size) g.set(x, y, dist !== 2 && dist !== 4)
      }
    }
  }
  const align = alignmentPositions(version, size)
  for (let i = 0; i < align.length; i++) {
    for (let j = 0; j < align.length; j++) {
      const corner = (i === 0 && j === 0) || (i === 0 && j === align.length - 1) || (i === align.length - 1 && j === 0)
      if (corner) continue
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) g.set(align[i]! + dx, align[j]! + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
    }
  }
  drawFormat(g, "L", 0)
  if (version >= 7) {
    let rem = version
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (version << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      g.set(a, b, dark)
      g.set(b, a, dark)
    }
  }
}

function drawFormat(g: Grid, level: Level, mask: number): void {
  const data = (LEVEL_BITS[level] << 3) | mask
  let rem = data
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
  const bits = ((data << 10) | rem) ^ 0x5412
  const bit = (i: number) => ((bits >>> i) & 1) === 1
  const { size } = g
  for (let i = 0; i <= 5; i++) g.set(8, i, bit(i))
  g.set(8, 7, bit(6))
  g.set(8, 8, bit(7))
  g.set(7, 8, bit(8))
  for (let i = 9; i < 15; i++) g.set(14 - i, 8, bit(i))
  for (let i = 0; i < 8; i++) g.set(size - 1 - i, 8, bit(i))
  for (let i = 8; i < 15; i++) g.set(8, size - 15 + i, bit(i))
  g.set(8, size - 8, true)
}

function drawData(g: Grid, words: readonly number[]): void {
  const { size } = g
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const upward = ((right + 1) & 2) === 0
        const y = upward ? size - 1 - vert : vert
        if (!g.fixed[y]![x] && i < words.length * 8) {
          g.modules[y]![x] = ((words[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1
          i++
        }
      }
    }
  }
}

function applyMask(g: Grid, mask: number): void {
  const at = MASKS[mask]!
  for (let y = 0; y < g.size; y++) for (let x = 0; x < g.size; x++) if (!g.fixed[y]![x] && at(x, y)) g.modules[y]![x] = !g.modules[y]![x]
}

const FINDER_LIKE = [
  [true, false, true, true, true, false, true, false, false, false, false],
  [false, false, false, false, true, false, true, true, true, false, true],
] as const

/** The penalty a masked symbol scores: runs, 2×2 blocks, finder-like patterns, and the balance of dark and light. */
export function penalty(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length
  let score = 0
  const lines: boolean[][] = []
  for (let i = 0; i < size; i++) {
    lines.push([...modules[i]!])
    lines.push(modules.map((row) => row[i]!))
  }
  for (const line of lines) {
    let run = 1
    for (let i = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) run++
      else {
        if (run >= 5) score += 3 + (run - 5)
        run = 1
      }
    }
    for (let i = 0; i + 11 <= size; i++) for (const pattern of FINDER_LIKE) if (pattern.every((dark, k) => line[i + k] === dark)) score += 40
  }
  for (let y = 0; y + 1 < size; y++) {
    for (let x = 0; x + 1 < size; x++) {
      const c = modules[y]![x]
      if (c === modules[y]![x + 1] && c === modules[y + 1]![x] && c === modules[y + 1]![x + 1]) score += 3
    }
  }
  const dark = modules.reduce((n, row) => n + row.filter(Boolean).length, 0)
  score += 10 * Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5)
  return score
}

export interface QrCode {
  version: number
  level: Level
  mask: number
  /** Rows of modules, top first: true is dark. */
  modules: boolean[][]
}

/** The smallest symbol that holds `text` at `level`; undefined past version 10. `mask` forces one, for tests. */
export function encodeQr(text: string, level: Level = "L", mask?: number): QrCode | undefined {
  const bytes = new TextEncoder().encode(text)
  let version = 1
  while (version <= MAX_VERSION && byteCapacity(version, level) < bytes.length) version++
  if (version > MAX_VERSION) return undefined
  const words = codewords(bytes, version, level)
  const size = version * 4 + 17
  const build = (m: number) => {
    const g = new Grid(size)
    drawFunctions(g, version)
    drawData(g, words)
    applyMask(g, m)
    drawFormat(g, level, m)
    return g
  }
  let best = mask === undefined ? 0 : mask
  if (mask === undefined) {
    let least = Number.POSITIVE_INFINITY
    for (let m = 0; m < 8; m++) {
      const score = penalty(build(m).modules)
      if (score < least) {
        least = score
        best = m
      }
    }
  }
  return { version, level, mask: best, modules: build(best).modules }
}

/** The quiet zone around the symbol, in modules. */
export const QUIET = 2

/**
 * The symbol as rows of half blocks, two modules a row, inside its quiet zone: drawn dark on light, so `▀` is a
 * dark module over a light one. A screen of N rows shows a symbol of 2N - 2·QUIET modules at most.
 */
export function halfBlocks(code: Pick<QrCode, "modules">, quiet = QUIET): string[] {
  const size = code.modules.length + quiet * 2
  const dark = (x: number, y: number) => {
    const mx = x - quiet
    const my = y - quiet
    return mx >= 0 && my >= 0 && mx < code.modules.length && my < code.modules.length && code.modules[my]![mx] === true
  }
  const rows: string[] = []
  for (let y = 0; y < size; y += 2) {
    let row = ""
    for (let x = 0; x < size; x++) {
      const top = dark(x, y)
      const bottom = y + 1 < size && dark(x, y + 1)
      row += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " "
    }
    rows.push(row)
  }
  return rows
}
