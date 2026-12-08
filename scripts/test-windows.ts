// The tests the Windows CI job runs: the core's, the cloud core's DST among them, its shared code's, the MCP
// shim's, the paths', `stop`'s and the test guard's. A file named in UNIX_ONLY tests what is Unix's by nature, and isn't run there.
// Usage: bun scripts/test-windows.ts [bun test flags]
import { readdirSync } from "node:fs"
import { join } from "node:path"

export const WINDOWS_SCOPE = ["src/core", "src/shared", "src/mcp", "src/paths.test.ts", "src/setup/stop.test.ts", "test/no-outside.test.ts"]

export const UNIX_ONLY: Record<string, string> = {
  "src/core/ceremony-core.test.ts": "the prompt channel is a socket pair the candle CLI inherits as fd 3, and the CLI that speaks it runs on macOS and Linux",
  "src/core/hold.test.ts": "the hold is Linux's seccomp and Landlock and macOS's seatbelt, which Windows has no twin of",
  "src/core/research-run-core.test.ts": "research_run runs its program in the hold",
  "src/core/research-run-stop.test.ts": "research_run runs its program in the hold",
  "src/core/supervisor.test.ts": "a code bot runs in a process group of its own and is watched with ps",
  "src/core/supervisor-core.test.ts": "a code bot runs in a process group of its own and is watched with ps",
  "src/core/trade-path.bench.test.ts": "its bar is Unix's fsync: two of them in 50 ms, where one FlushFileBuffers on windows-latest takes most of it, and its TEE stand-in is a /bin/sh script",
  "src/core/system-tools.test.ts": "ps and git, the Unix tools the core runs for code bots",
  "src/core/system-tool-paths.test.ts": "ps and git, the Unix tools the core runs for code bots",
  "src/shared/child.test.ts": "its children are /bin/sh scripts, signalled as process groups",
  "src/shared/exec-path.test.ts": "PATH as Unix splits it, and programs found with no .exe",
  "src/shared/peer-pid.test.ts": "SO_PEERCRED and LOCAL_PEERPID: Windows's AF_UNIX names no peer",
}

export function windowsTests(root: string): string[] {
  const files = WINDOWS_SCOPE.flatMap((entry) =>
    entry.endsWith(".ts")
      ? [entry]
      : readdirSync(join(root, entry))
          .filter((name) => name.endsWith(".test.ts") || name.endsWith(".test.tsx"))
          .map((name) => `${entry}/${name}`),
  )
  return files.filter((file) => !file.endsWith(".live.test.ts") && !(file in UNIX_ONLY)).sort()
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..")
  const run = Bun.spawnSync(["bun", "test", ...process.argv.slice(2), ...windowsTests(root).map((file) => `./${file}`)], { cwd: root, stdio: ["inherit", "inherit", "inherit"] })
  process.exit(run.exitCode ?? 1)
}
