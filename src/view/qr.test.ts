// The deposit QR: module for module what libqrencode makes for the same text, level and mask (kept in
// test/fixtures/qr/qrencode.json, from `qrencode -t ASCII -8 -m 0`), the smallest version that holds it, the mask
// with the least penalty, and the half blocks it's drawn in.
import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { byteCapacity, encodeQr, halfBlocks, type Level, MAX_VERSION, penalty, QUIET } from "./qr"

const GOLDEN = JSON.parse(readFileSync(join(import.meta.dir, "../../test/fixtures/qr/qrencode.json"), "utf8")) as Record<string, { text: string; level: Level; mask: number; rows: string[] }>
const bitsOf = (modules: boolean[][]) => modules.map((r) => r.map((d) => (d ? "1" : "0")).join(""))

describe("the symbol", () => {
  test.each(Object.keys(GOLDEN))("%s is libqrencode's, module for module", (name) => {
    const g = GOLDEN[name]!
    const code = encodeQr(g.text, g.level, g.mask)!
    expect(code.modules.length).toBe(g.rows.length)
    expect(bitsOf(code.modules)).toEqual(g.rows)
  })

  test("the smallest version that holds the text: an address is version 3 or 4 at level L", () => {
    expect(encodeQr("WalletFake111111111111111111111111111111111")!.version).toBe(3)
    expect(encodeQr("9dXSV8VWuYvGfTzqvkBeoFwH9ihVTybDuWo5VaJPCNDL")!.version).toBe(3)
    expect(encodeQr("0x00000000000000000000000000000000000Fa4e1")!.version).toBe(3)
    expect(byteCapacity(3, "L")).toBe(53)
    expect(byteCapacity(10, "H")).toBe(119)
    expect(encodeQr("x".repeat(byteCapacity(MAX_VERSION, "L") + 1))).toBeUndefined()
  })

  test("the mask chosen scores the least penalty of the eight", () => {
    const text = "TeeFake111111111111111111111111111111111111"
    const chosen = encodeQr(text, "M")!
    const scores = [0, 1, 2, 3, 4, 5, 6, 7].map((m) => penalty(encodeQr(text, "M", m)!.modules))
    expect(penalty(chosen.modules)).toBe(Math.min(...scores))
  })
})

describe("half blocks", () => {
  test("two modules a row, inside the quiet zone, dark on light", () => {
    const code = encodeQr("WalletFake111111111111111111111111111111111")!
    const rows = halfBlocks(code)
    const side = code.modules.length + QUIET * 2
    expect(rows.length).toBe(Math.ceil(side / 2))
    expect(rows.every((r) => r.length === side && /^[ ▀▄█]+$/.test(r))).toBe(true)
    // Under the quiet zone, the top-left finder's first two rows: seven dark over one dark, five light, one dark.
    expect(rows[1]!.slice(QUIET, QUIET + 7)).toBe("█▀▀▀▀▀█")
    expect(rows[0]!.trim()).toBe("")
  })
})
