// Where tests make their temporary folders: /tmp, so a core's socket path stays under macOS's 104 bytes (its
// $TMPDIR is far longer). Windows has no /tmp: there it's the account's own temp folder.
import { rmSync } from "node:fs"
import { tmpdir } from "node:os"

export const TMP = process.platform === "win32" ? tmpdir() : "/tmp"

/**
 * rm -rf, waiting out Windows's hold on a file in use: a program that has just ended, or one the virus scanner is
 * reading, can't be removed for a moment there.
 */
export function removeWhenFree(path: string): void {
  for (let waited = 0; ; waited += 100) {
    try {
      rmSync(path, { recursive: true, force: true })
      return
    } catch (error) {
      if (waited >= 10_000 || !["EPERM", "EBUSY", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error
      Bun.sleepSync(100)
    }
  }
}
