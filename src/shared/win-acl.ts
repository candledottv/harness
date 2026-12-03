// Windows's twin of the 0700 and 0600 rules. Windows keeps no Unix mode (Bun's stat says 0666 for every file),
// so who may read or write a file is its DACL: read here with advapi32 through bun:ffi, and set where Unix sets a
// mode. A folder or file is private when its owner is this account (or SYSTEM or Administrators, who stand
// where root does) and no entry lets anyone else in. The parsing and the verdict are plain code, tested on
// every platform; only `securityOf`, `processSids`, `makePrivate` and `mkdirPrivate` call Windows.
import { dlopen, FFIType as T, type Pointer, ptr, read, toArrayBuffer } from "bun:ffi"
import { existsSync } from "node:fs"
import { dirname } from "node:path"

export const SYSTEM_SID = "S-1-5-18"
export const ADMINISTRATORS_SID = "S-1-5-32-544"
/** OWNER RIGHTS: the object's owner, whoever that is. */
const OWNER_RIGHTS_SID = "S-1-3-4"
/** CREATOR OWNER: in an inheritable entry, whoever makes the file or folder inside. */
const CREATOR_OWNER_SID = "S-1-3-0"

/** Names for the SIDs a refusal most often names. */
const WELL_KNOWN: Record<string, string> = {
  "S-1-1-0": "Everyone",
  "S-1-5-11": "Authenticated Users",
  "S-1-5-32-545": "Users",
  "S-1-5-4": "INTERACTIVE",
  "S-1-5-7": "ANONYMOUS LOGON",
  "S-1-5-32-546": "Guests",
  "S-1-3-1": "CREATOR GROUP",
}

const ACCESS_ALLOWED = 0
const ACCESS_DENIED = 1
const ACCESS_ALLOWED_CALLBACK = 9
const ACCESS_DENIED_CALLBACK = 10
/** An entry that applies only to what's made inside, not to the folder itself. */
const INHERIT_ONLY = 0x08
const INHERITABLE = 0x01 | 0x02

/** Rights that change a file, a folder's entries, or the DACL and owner themselves. */
const WRITE_RIGHTS = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x10000 | 0x40000 | 0x80000 | 0x10000000 | 0x40000000
/** Rights that read a file's bytes or list a folder. */
const READ_RIGHTS = 0x1 | 0x8 | 0x10000000 | 0x80000000

export interface Ace {
  allow: boolean
  flags: number
  mask: number
  sid: string
}

export interface Security {
  owner: string
  /** Undefined for a NULL DACL, which lets everyone in. */
  aces: Ace[] | undefined
}

export interface Me {
  /** The account this process runs as. */
  user: string
  /** The owner this process's new files get: the account, or Administrators in an elevated process. */
  owner: string
}

/** A SID's string form from its bytes at `offset`. */
export function sidString(bytes: Uint8Array, offset = 0): string {
  const view = new DataView(bytes.buffer, bytes.byteOffset + offset)
  const revision = view.getUint8(0)
  const count = view.getUint8(1)
  let authority = 0
  for (let i = 2; i < 8; i++) authority = authority * 256 + view.getUint8(i)
  const subs: number[] = []
  for (let i = 0; i < count; i++) subs.push(view.getUint32(8 + i * 4, true))
  return `S-${revision}-${authority}${subs.map((s) => `-${s}`).join("")}`
}

/** A SID's length in bytes, from its first two. */
export const sidLength = (bytes: Uint8Array, offset = 0) => 8 + 4 * bytes[offset + 1]!

/**
 * A DACL's entries, from its bytes. An entry of a kind this doesn't read is taken as one letting everyone do
 * everything, so the folder is refused rather than trusted: NTFS files hold only the four kinds read here.
 */
export function parseAcl(bytes: Uint8Array): Ace[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(4, true)
  const aces: Ace[] = []
  let at = 8
  for (let i = 0; i < count; i++) {
    const type = view.getUint8(at)
    const flags = view.getUint8(at + 1)
    const size = view.getUint16(at + 2, true)
    if (type === ACCESS_ALLOWED || type === ACCESS_DENIED || type === ACCESS_ALLOWED_CALLBACK || type === ACCESS_DENIED_CALLBACK) {
      aces.push({ allow: type === ACCESS_ALLOWED || type === ACCESS_ALLOWED_CALLBACK, flags, mask: view.getUint32(at + 4, true), sid: sidString(bytes, at + 8) })
    } else {
      aces.push({ allow: true, flags, mask: 0xffffffff, sid: "S-1-1-0" })
    }
    at += size
  }
  return aces
}

/** A SID as a refusal says it: its name when it's a well-known group. */
export function sidName(sid: string): string {
  return WELL_KNOWN[sid] ? `${WELL_KNOWN[sid]} (${sid})` : sid
}

/** Whether `sid` may own a private folder or file: this account, its new files' owner, SYSTEM or Administrators. */
export function ownerTrusted(sid: string, me: Me): boolean {
  return sid === me.user || sid === me.owner || sid === SYSTEM_SID || sid === ADMINISTRATORS_SID
}

export interface Verdict {
  /** The owner, when it's someone else. */
  foreignOwner?: string
  /** Someone else who may write to it (or, for a folder, to what's made inside). */
  othersWrite?: string
  /** Someone else who may read it, or do anything else with it. */
  othersAccess?: string
}

/**
 * What a DACL lets others do. For a folder, an inheritable entry counts as well: it's what every file made
 * inside will let in. Deny entries are passed over, so a refusal never rests on what they might hold back.
 */
export function verdict(sec: Security, me: Me, folder: boolean): Verdict {
  const out: Verdict = {}
  if (!ownerTrusted(sec.owner, me)) out.foreignOwner = sec.owner
  if (sec.aces === undefined) return { ...out, othersWrite: "S-1-1-0", othersAccess: "S-1-1-0" }
  for (const ace of sec.aces) {
    if (!ace.allow) continue
    const applies = (ace.flags & INHERIT_ONLY) === 0
    if (!applies && !(folder && ace.flags & INHERITABLE)) continue
    const trusted = ownerTrusted(ace.sid, me) || (ace.sid === OWNER_RIGHTS_SID && applies) || (ace.sid === CREATOR_OWNER_SID && !applies)
    if (trusted) continue
    if (ace.mask & WRITE_RIGHTS) out.othersWrite ??= ace.sid
    if (ace.mask & (WRITE_RIGHTS | READ_RIGHTS)) out.othersAccess ??= ace.sid
  }
  return out
}

/** The SDDL of a private DACL: this account, SYSTEM and Administrators, inherited by what's made inside a folder. */
export function privateSddl(user: string, folder: boolean): string {
  const inherit = folder ? "OICI" : ""
  return `D:P(A;${inherit};FA;;;${user})(A;${inherit};FA;;;SY)(A;${inherit};FA;;;BA)`
}

interface Win32 {
  adv: {
    GetNamedSecurityInfoW(name: Pointer, type: number, info: number, owner: Pointer | null, group: Pointer | null, dacl: Pointer | null, sacl: Pointer | null, sd: Pointer): number
    SetNamedSecurityInfoW(name: Pointer, type: number, info: number, owner: Pointer | null, group: Pointer | null, dacl: Pointer, sacl: Pointer | null): number
    ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl: Pointer, revision: number, sd: Pointer, size: Pointer | null): number
    GetSecurityDescriptorDacl(sd: Pointer, present: Pointer, dacl: Pointer, defaulted: Pointer): number
    OpenProcessToken(process: Pointer, access: number, token: Pointer): number
    GetTokenInformation(token: Pointer, cls: number, info: Pointer, length: number, returned: Pointer): number
  }
  k32: {
    GetCurrentProcess(): Pointer
    CloseHandle(handle: Pointer): number
    LocalFree(memory: Pointer): Pointer
    GetLastError(): number
    CreateDirectoryW(path: Pointer, attributes: Pointer): number
  }
}

let loaded: Win32 | undefined

function win32(): Win32 {
  if (loaded) return loaded
  if (process.platform !== "win32") throw new Error("Windows ACLs are read only on Windows")
  const adv = dlopen("advapi32.dll", {
    GetNamedSecurityInfoW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.u32 },
    SetNamedSecurityInfoW: { args: [T.ptr, T.u32, T.u32, T.ptr, T.ptr, T.ptr, T.ptr], returns: T.u32 },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: [T.ptr, T.u32, T.ptr, T.ptr], returns: T.i32 },
    GetSecurityDescriptorDacl: { args: [T.ptr, T.ptr, T.ptr, T.ptr], returns: T.i32 },
    OpenProcessToken: { args: [T.ptr, T.u32, T.ptr], returns: T.i32 },
    GetTokenInformation: { args: [T.ptr, T.u32, T.ptr, T.u32, T.ptr], returns: T.i32 },
  })
  const k32 = dlopen("kernel32.dll", {
    GetCurrentProcess: { args: [], returns: T.ptr },
    CloseHandle: { args: [T.ptr], returns: T.i32 },
    LocalFree: { args: [T.ptr], returns: T.ptr },
    GetLastError: { args: [], returns: T.u32 },
    CreateDirectoryW: { args: [T.ptr, T.ptr], returns: T.i32 },
  })
  loaded = { adv: adv.symbols as unknown as Win32["adv"], k32: k32.symbols as unknown as Win32["k32"] }
  return loaded
}

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le")
const SE_FILE_OBJECT = 1
const OWNER_INFO = 0x1
const DACL_INFO = 0x4
const PROTECTED_DACL = 0x80000000

/** The bytes at a native pointer, copied. */
function copied(w: Win32, at: Pointer, length: number): Uint8Array {
  return new Uint8Array(toArrayBuffer(at, 0, length)).slice()
}

function sidAt(w: Win32, at: Pointer): string {
  return sidString(copied(w, at, 8 + 4 * read.u8(at, 1)))
}

class WindowsError extends Error {
  constructor(call: string, code: number, path?: string) {
    super(`${call}${path ? ` on ${path}` : ""} failed with Windows error ${code}`)
    this.name = "WindowsError"
  }
}

/** A file's or folder's owner and DACL, read where it leads. */
export function securityOf(path: string): Security {
  const w = win32()
  const owner = new BigUint64Array(1)
  const dacl = new BigUint64Array(1)
  const sd = new BigUint64Array(1)
  const name = wide(path)
  const code = w.adv.GetNamedSecurityInfoW(ptr(name), SE_FILE_OBJECT, OWNER_INFO | DACL_INFO, ptr(owner), null, ptr(dacl), null, ptr(sd))
  if (code !== 0) throw new WindowsError("GetNamedSecurityInfoW", code, path)
  try {
    const ownerSid = sidAt(w, Number(owner[0]) as Pointer)
    if (dacl[0] === 0n) return { owner: ownerSid, aces: undefined }
    const at = Number(dacl[0]) as Pointer
    return { owner: ownerSid, aces: parseAcl(copied(w, at, read.u16(at, 2))) }
  } finally {
    w.k32.LocalFree(Number(sd[0]) as Pointer)
  }
}

let me: Me | undefined

/** This process's account and the owner its new files get. */
export function processSids(): Me {
  if (me) return me
  const w = win32()
  const token = new BigUint64Array(1)
  if (!w.adv.OpenProcessToken(w.k32.GetCurrentProcess(), 0x0008 /* TOKEN_QUERY */, ptr(token))) throw new WindowsError("OpenProcessToken", w.k32.GetLastError())
  const handle = Number(token[0]) as Pointer
  try {
    const sidOf = (cls: number) => {
      const buffer = new Uint8Array(1024)
      const length = new Uint32Array(1)
      if (!w.adv.GetTokenInformation(handle, cls, ptr(buffer), buffer.byteLength, ptr(length))) throw new WindowsError("GetTokenInformation", w.k32.GetLastError())
      return sidAt(w, read.ptr(ptr(buffer), 0) as Pointer)
    }
    me = { user: sidOf(1 /* TokenUser */), owner: sidOf(4 /* TokenOwner */) }
    return me
  } finally {
    w.k32.CloseHandle(handle)
  }
}

/** Runs `use` with a self-relative security descriptor made from `sddl`, freed after. */
function withDescriptor<T>(w: Win32, sddl: string, use: (sd: Pointer) => T): T {
  const out = new BigUint64Array(1)
  if (!w.adv.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(wide(sddl)), 1, ptr(out), null)) {
    throw new WindowsError("ConvertStringSecurityDescriptorToSecurityDescriptorW", w.k32.GetLastError())
  }
  const sd = Number(out[0]) as Pointer
  try {
    return use(sd)
  } finally {
    w.k32.LocalFree(sd)
  }
}

/** Sets a protected private DACL on a file or folder: chmod 600 or 700. Entries it inherited are dropped. */
export function makePrivate(path: string, folder: boolean): void {
  const w = win32()
  withDescriptor(w, privateSddl(processSids().user, folder), (sd) => {
    const present = new Int32Array(1)
    const dacl = new BigUint64Array(1)
    const defaulted = new Int32Array(1)
    if (!w.adv.GetSecurityDescriptorDacl(sd, ptr(present), ptr(dacl), ptr(defaulted))) throw new WindowsError("GetSecurityDescriptorDacl", w.k32.GetLastError())
    const code = w.adv.SetNamedSecurityInfoW(ptr(wide(path)), SE_FILE_OBJECT, DACL_INFO | PROTECTED_DACL, null, null, Number(dacl[0]) as Pointer, null)
    if (code !== 0) throw new WindowsError("SetNamedSecurityInfoW", code, path)
  })
}

const ERROR_ALREADY_EXISTS = 183

/**
 * Makes a folder and any missing parents, each private from the moment it exists (mkdir -p -m 700): the DACL is
 * given to CreateDirectoryW, so nothing can be put in one before it's private. A folder already there is left as
 * it is, for the caller to check.
 */
export function mkdirPrivate(path: string): void {
  const missing: string[] = []
  for (let at = path; !existsSync(at); at = dirname(at)) {
    if (dirname(at) === at) break
    missing.unshift(at)
  }
  if (missing.length === 0) return
  const w = win32()
  withDescriptor(w, privateSddl(processSids().user, true), (sd) => {
    const attributes = new BigUint64Array([24n, BigInt(sd), 0n])
    for (const folder of missing) {
      if (!w.k32.CreateDirectoryW(ptr(wide(folder)), ptr(attributes))) {
        const code = w.k32.GetLastError()
        if (code !== ERROR_ALREADY_EXISTS) throw new WindowsError("CreateDirectoryW", code, folder)
      }
    }
  })
}

/** What the 0700/0600 rules call on Windows: the real calls, or a test's. */
export interface AclOps {
  mkdirPrivate(path: string): void
  verdictOf(path: string, folder: boolean): Verdict
  makePrivate(path: string, folder: boolean): void
}

export const windowsAcl: AclOps = {
  mkdirPrivate,
  verdictOf: (path, folder) => verdict(securityOf(path), processSids(), folder),
  makePrivate,
}
