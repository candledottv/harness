import { spawnSync } from "node:child_process"
import { chmodSync, statSync } from "node:fs"
import { join } from "node:path"
import { windowsAcl } from "../src/shared/win-acl"

const ICACLS = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe")

/**
 * A path's permission bits as a test reads them. A Windows mode is made up (0666 for every file), so there the ACL
 * is read and said as the mode it amounts to: 0600 (a folder 0700) when only the person, SYSTEM and Administrators
 * get in, 0644 (0755) when others can read, 0666 (0777) when others can write.
 */
export function modeOf(path: string): number {
  const info = statSync(path)
  if (process.platform !== "win32") return info.mode & 0o777
  const folder = info.isDirectory()
  const seen = windowsAcl.verdictOf(path, folder)
  if (seen.othersWrite) return folder ? 0o777 : 0o666
  if (seen.othersAccess || seen.foreignOwner) return folder ? 0o755 : 0o644
  return folder ? 0o700 : 0o600
}

/** chmod, or on Windows the DACL modeOf reads as that mode: group or others writing is Everyone, reading is Users. */
export function setModeOf(path: string, mode: number): void {
  if (process.platform !== "win32") return chmodSync(path, mode)
  const folder = statSync(path).isDirectory()
  windowsAcl.makePrivate(path, folder)
  const inherit = folder ? "(OI)(CI)" : ""
  const grant = mode & 0o022 ? `*S-1-1-0:${inherit}M` : mode & 0o044 ? `*S-1-5-32-545:${inherit}RX` : undefined
  if (grant && spawnSync(ICACLS, [path, "/grant", grant], { stdio: "ignore" }).status !== 0) throw new Error(`icacls couldn't grant ${grant} on ${path}`)
}
