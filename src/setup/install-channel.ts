// Detects how `candle-harness` or `candle` was installed so doctor and update hints recommend the
// native package manager (Homebrew, apt, dnf, pacman/AUR) rather than telling package-manager users
// to run install.sh or self-overwrite a root-owned binary.
import { existsSync, realpathSync } from "node:fs"

export type InstallChannel = "homebrew" | "system" | "script"
export type SystemPackageManager = "apt" | "dnf" | "pacman" | "unknown"

export interface InstallInfo {
  channel: InstallChannel
  path: string
  packageManager?: SystemPackageManager
}

export interface InstallChannelDeps {
  realpath?: (path: string) => string
  fileExists?: (path: string) => boolean
  which?: (command: string) => string | null
}

function defaultRealpath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function defaultWhich(command: string): string | null {
  return Bun.which(command)
}

export function detectSystemPackageManager(deps: Pick<InstallChannelDeps, "fileExists" | "which"> = {}): SystemPackageManager {
  const fileExists = deps.fileExists ?? existsSync
  const which = deps.which ?? defaultWhich
  if (fileExists("/var/lib/pacman/local") || which("pacman")) return "pacman"
  if (fileExists("/var/lib/dpkg/status") || which("apt-get")) return "apt"
  if (fileExists("/var/lib/rpm") || which("dnf")) return "dnf"
  return "unknown"
}

export function isHomebrewPath(path: string): boolean {
  return (
    path.includes("/Cellar/") ||
    path.startsWith("/opt/homebrew/") ||
    path.startsWith("/home/linuxbrew/") // scrub-ok: Homebrew on Linux installs there
  )
}

export function isSystemPackagePath(path: string): boolean {
  return path.startsWith("/usr/bin/") || path.startsWith("/usr/sbin/") || path.startsWith("/bin/")
}

/** Classifies a binary path (following symlinks when present) into Homebrew, system package manager, or standalone install. */
export function detectInstallChannel(execPath: string, deps: InstallChannelDeps = {}): InstallInfo {
  const resolve = deps.realpath ?? defaultRealpath
  const resolved = resolve(execPath)
  if (isHomebrewPath(execPath) || isHomebrewPath(resolved)) {
    return { channel: "homebrew", path: resolved }
  }
  if (isSystemPackagePath(execPath) || isSystemPackagePath(resolved)) {
    return { channel: "system", path: resolved, packageManager: detectSystemPackageManager(deps) }
  }
  return { channel: "script", path: resolved }
}

export type ManagedTool = "candle-harness" | "candle"

/** Returns the native upgrade command for a tool and install channel, or undefined when the system package manager is unknown. */
export function upgradeCommand(tool: ManagedTool, info: InstallInfo): string | undefined {
  if (info.channel === "homebrew") {
    return `brew upgrade candledottv/tap/${tool}`
  }
  if (info.channel === "system") {
    switch (info.packageManager) {
      case "apt":
        return `sudo apt update && sudo apt upgrade ${tool}`
      case "dnf":
        return `sudo dnf upgrade ${tool}`
      case "pacman":
        return `yay -Syu ${tool}-bin`
      default:
        return undefined
    }
  }
  return tool === "candle"
    ? "candle update"
    : "curl -fsSL https://github.com/candledottv/harness/releases/latest/download/install.sh | bash"
}

/** Human-readable upgrade instruction tailored to how the binary is managed. */
export function upgradeHint(tool: ManagedTool, info: InstallInfo): string {
  const cmd = upgradeCommand(tool, info)
  if (info.channel === "homebrew") {
    return `Run \`${cmd}\`.`
  }
  if (info.channel === "system") {
    return cmd
      ? `Managed by your system package manager; run \`${cmd}\`.`
      : "Update it through your system package manager (apt, dnf, or pacman/AUR)."
  }
  return `Run \`${cmd}\`.`
}
