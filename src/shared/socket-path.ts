// The socket rules. With the instance lock held, a socket at the core's path is either a
// core started without the lock, or a dead core's. Only a socket nobody answers on is removed; a file,
// folder or symlink at the path is never touched.
//
// Windows has AF_UNIX sockets too, kept as a reparse point that lstat can't read (EACCES): one is told by
// its reparse tag, IO_REPARSE_TAG_AF_UNIX, and anything else that can't be read stays refused.
import { dlopen, FFIType as T, ptr } from "bun:ffi"
import { lstatSync } from "node:fs"
import { lstat, rm, unlink } from "node:fs/promises"
import { createConnection } from "node:net"
import { CoreAlreadyRunningError } from "./lock"

export class SocketPathOccupied extends Error {
  constructor(readonly socketPath: string, readonly kind: string) {
    super(`${socketPath} is a ${kind}, not a socket; refusing to remove it`)
    this.name = "SocketPathOccupied"
  }
}

export async function clearStaleSocket(path: string): Promise<void> {
  let info
  try {
    info = await lstat(path) // lstat: a symlink is reported as one, never followed
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === "ENOENT") return
    if (!(process.platform === "win32" && code === "EACCES" && afUnixReparsePoint(path))) throw error
  }
  if (info && !info.isSocket()) {
    throw new SocketPathOccupied(path, info.isSymbolicLink() ? "symlink" : info.isDirectory() ? "folder" : "file")
  }
  if (await answers(path)) throw new CoreAlreadyRunningError(undefined, path)
  await (info ? rm(path) : unlink(path))
}

/** Removes the core's own socket, if it's still there. Windows's can't be lstat'd, so it's unlinked as it is. */
export async function removeSocket(path: string): Promise<void> {
  if (process.platform !== "win32") return rm(path, { force: true })
  await unlink(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}

/** Whether something accepts a connection at `path` within half a second. */
export function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createConnection(path)
    const done = (alive: boolean) => {
      s.destroy()
      resolve(alive)
    }
    s.once("connect", () => done(true))
    s.once("error", () => done(false))
    setTimeout(() => done(false), 500).unref()
  })
}

const FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const IO_REPARSE_TAG_AF_UNIX = 0x80000023
/** WIN32_FIND_DATAW: attributes at 0, and the reparse tag at 36 when the attributes name a reparse point. */
const FIND_DATA_BYTES = 592

let findFile: { FindFirstFileW(name: unknown, data: unknown): bigint; FindClose(handle: bigint): number } | undefined

/** Whether `path` is a Windows AF_UNIX socket: a reparse point tagged IO_REPARSE_TAG_AF_UNIX, read without following it. */
export function afUnixReparsePoint(path: string): boolean {
  if (process.platform !== "win32") return false
  findFile ??= dlopen("kernel32.dll", {
    FindFirstFileW: { args: [T.ptr, T.ptr], returns: T.i64 },
    FindClose: { args: [T.i64], returns: T.i32 },
  }).symbols as unknown as typeof findFile
  const data = new Uint8Array(FIND_DATA_BYTES)
  const handle = findFile!.FindFirstFileW(ptr(Buffer.from(`${path}\0`, "utf16le")), ptr(data))
  if (handle === -1n) return false
  findFile!.FindClose(handle)
  const view = new DataView(data.buffer)
  return (view.getUint32(0, true) & FILE_ATTRIBUTE_REPARSE_POINT) !== 0 && view.getUint32(36, true) === IO_REPARSE_TAG_AF_UNIX
}

/** Whether a socket file, live or stale, is at `path`. Windows's stat can't open one, and says nothing is there. */
export function socketFileAt(path: string): boolean {
  if (process.platform === "win32") return afUnixReparsePoint(path)
  try {
    return lstatSync(path).isSocket()
  } catch {
    return false
  }
}
