// The Windows privacy rules as plain code, on every platform: DACL bytes as NTFS keeps them, and what each lets others do.
import { describe, expect, test } from "bun:test"
import { ADMINISTRATORS_SID, type Ace, type Me, parseAcl, privateSddl, type Security, SYSTEM_SID, sidLength, sidName, sidString, verdict } from "./win-acl"

const ME: Me = { user: "S-1-5-21-1004336348-1177238915-682003330-1001", owner: "S-1-5-21-1004336348-1177238915-682003330-1001" }
const ELEVATED: Me = { user: ME.user, owner: ADMINISTRATORS_SID }
const STRANGER = "S-1-5-21-1004336348-1177238915-682003330-1002"
const EVERYONE = "S-1-1-0"
const AUTHENTICATED_USERS = "S-1-5-11"
const USERS = "S-1-5-32-545"
const CREATOR_OWNER = "S-1-3-0"
const OWNER_RIGHTS = "S-1-3-4"

const FULL = 0x1f01ff
const MODIFY = 0x1301bf
const READ_EXECUTE = 0x1200a9
const OICI = 0x01 | 0x02
const INHERIT_ONLY = 0x08
const INHERITED = 0x10

function sidBytes(sid: string): Uint8Array {
  const [, revision, authority, ...subs] = sid.split("-").map(Number)
  const out = new Uint8Array(8 + 4 * subs.length)
  const view = new DataView(out.buffer)
  view.setUint8(0, revision!)
  view.setUint8(1, subs.length)
  view.setUint16(2, 0)
  view.setUint32(4, authority!)
  subs.forEach((s, i) => view.setUint32(8 + 4 * i, s, true))
  return out
}

function aclBytes(aces: { type: number; flags: number; mask: number; sid: string }[]): Uint8Array {
  const bodies = aces.map((a) => {
    const sid = sidBytes(a.sid)
    const out = new Uint8Array(8 + sid.length)
    const view = new DataView(out.buffer)
    view.setUint8(0, a.type)
    view.setUint8(1, a.flags)
    view.setUint16(2, out.length, true)
    view.setUint32(4, a.mask, true)
    out.set(sid, 8)
    return out
  })
  const size = 8 + bodies.reduce((n, b) => n + b.length, 0)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  view.setUint8(0, 2)
  view.setUint16(2, size, true)
  view.setUint16(4, aces.length, true)
  let at = 8
  for (const b of bodies) {
    out.set(b, at)
    at += b.length
  }
  return out
}

const allow = (sid: string, mask = FULL, flags = 0): Ace => ({ allow: true, flags, mask, sid })
const deny = (sid: string, mask = FULL, flags = 0): Ace => ({ allow: false, flags, mask, sid })
const sec = (aces: Ace[] | undefined, owner = ME.user): Security => ({ owner, aces })
/** What CreateDirectoryW gives a folder from privateSddl, and every file made inside it inherits. */
const PRIVATE_FOLDER = [allow(ME.user, FULL, OICI), allow(SYSTEM_SID, FULL, OICI), allow(ADMINISTRATORS_SID, FULL, OICI)]

describe("DACL bytes", () => {
  test("a SID reads back as its string, a 48-bit authority and every sub-authority", () => {
    for (const sid of [ME.user, EVERYONE, SYSTEM_SID, ADMINISTRATORS_SID, "S-1-15-2-1", "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464"]) {
      const bytes = sidBytes(sid)
      expect(sidString(bytes)).toBe(sid)
      expect(sidLength(bytes)).toBe(bytes.length)
    }
  })

  test("allow, deny and their callback kinds are read as they are, each entry's flags and mask kept", () => {
    const bytes = aclBytes([
      { type: 0, flags: OICI, mask: FULL, sid: ME.user },
      { type: 1, flags: 0, mask: 0x2, sid: USERS },
      { type: 9, flags: INHERITED, mask: READ_EXECUTE, sid: AUTHENTICATED_USERS },
      { type: 10, flags: 0, mask: MODIFY, sid: EVERYONE },
    ])
    expect(parseAcl(bytes)).toEqual([allow(ME.user, FULL, OICI), deny(USERS, 0x2), allow(AUTHENTICATED_USERS, READ_EXECUTE, INHERITED), deny(EVERYONE, MODIFY)])
  })

  test("an entry of a kind not read here is taken as Everyone allowed everything, so it's refused, never trusted", () => {
    const bytes = aclBytes([
      { type: 0x11, flags: 0, mask: 0x1, sid: "S-1-16-8192" },
      { type: 0, flags: 0, mask: FULL, sid: ME.user },
    ])
    const aces = parseAcl(bytes)
    expect(aces).toEqual([allow(EVERYONE, 0xffffffff), allow(ME.user)])
    expect(verdict(sec(aces), ME, false)).toEqual({ othersWrite: EVERYONE, othersAccess: EVERYONE })
  })
})

describe("what a DACL lets others do", () => {
  test("the private DACL lets nobody else in, for the folder and for every file made inside it", () => {
    expect(privateSddl(ME.user, true)).toBe(`D:P(A;OICI;FA;;;${ME.user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)`)
    expect(privateSddl(ME.user, false)).toBe(`D:P(A;;FA;;;${ME.user})(A;;FA;;;SY)(A;;FA;;;BA)`)
    expect(verdict(sec(PRIVATE_FOLDER), ME, true)).toEqual({})
    expect(verdict(sec(PRIVATE_FOLDER.map((a) => ({ ...a, flags: INHERITED }))), ME, false)).toEqual({})
  })

  test("an elevated process's files are owned by Administrators, which is trusted as its own", () => {
    expect(verdict(sec(PRIVATE_FOLDER, ADMINISTRATORS_SID), ELEVATED, true)).toEqual({})
    expect(verdict(sec(PRIVATE_FOLDER, SYSTEM_SID), ME, true)).toEqual({})
  })

  test("another account's folder is said to be theirs, whatever its entries", () => {
    expect(verdict(sec(PRIVATE_FOLDER, STRANGER), ME, true)).toEqual({ foreignOwner: STRANGER })
  })

  test("a NULL DACL lets Everyone write", () => {
    expect(verdict(sec(undefined), ME, true)).toEqual({ othersWrite: EVERYONE, othersAccess: EVERYONE })
  })

  test("others who can only read are let in, but can't write", () => {
    expect(verdict(sec([...PRIVATE_FOLDER, allow(USERS, READ_EXECUTE, OICI)]), ME, true)).toEqual({ othersAccess: USERS })
  })

  test("C:\\'s inheritable Modify for Authenticated Users makes a folder's new files writable by them, but isn't the folder's own", () => {
    const fromRoot = allow(AUTHENTICATED_USERS, MODIFY, OICI | INHERIT_ONLY)
    expect(verdict(sec([...PRIVATE_FOLDER, fromRoot]), ME, true)).toEqual({ othersWrite: AUTHENTICATED_USERS, othersAccess: AUTHENTICATED_USERS })
    expect(verdict(sec([...PRIVATE_FOLDER, fromRoot]), ME, false)).toEqual({})
  })

  test("CREATOR OWNER in what's inherited, and OWNER RIGHTS where it applies, stand for the owner", () => {
    expect(verdict(sec([...PRIVATE_FOLDER, allow(CREATOR_OWNER, FULL, OICI | INHERIT_ONLY), allow(OWNER_RIGHTS, FULL)]), ME, true)).toEqual({})
    expect(verdict(sec([...PRIVATE_FOLDER, allow(CREATOR_OWNER, FULL)]), ME, true)).toEqual({ othersWrite: CREATOR_OWNER, othersAccess: CREATOR_OWNER })
  })

  test("a deny entry never makes a folder private: the allow it might hold back still counts", () => {
    expect(verdict(sec([deny(EVERYONE, FULL, OICI), ...PRIVATE_FOLDER, allow(EVERYONE, MODIFY, OICI)]), ME, true)).toEqual({ othersWrite: EVERYONE, othersAccess: EVERYONE })
  })

  test("a refusal names the group it means", () => {
    expect(sidName(EVERYONE)).toBe("Everyone (S-1-1-0)")
    expect(sidName(AUTHENTICATED_USERS)).toBe("Authenticated Users (S-1-5-11)")
    expect(sidName(STRANGER)).toBe(STRANGER)
  })
})
