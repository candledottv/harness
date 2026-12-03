// A child and everything it started, as one. Each is spawned detached, so on Unix it leads a process group and a
// signal to -pid reaches them all. Windows has no groups, and no signal another process can be asked to stop by:
// there the tree under the child's pid is ended by taskkill, whatever the signal.
import { join } from "node:path"

const TASKKILL = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe")

/** Signals the group (on Windows, ends the tree). Throws as process.kill does when it's gone. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== "win32") {
    process.kill(-pid, signal)
    return
  }
  process.kill(pid, 0)
  Bun.spawnSync([TASKKILL, "/PID", String(pid), "/T", "/F"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
}

/** Whether anything is left of the group: on Windows, whether its first process still runs. */
export function groupAlive(pid: number): boolean {
  try {
    process.kill(process.platform === "win32" ? pid : -pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM"
  }
}
