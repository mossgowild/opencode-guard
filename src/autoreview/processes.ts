import { execFileSync } from "node:child_process"

export interface SessionProcess {
  readonly shellID: string
  readonly sessionID: string
  readonly pid: number
  readonly command: string
  readonly cwd: string
  readonly started: number
}

/** Ownership comes from OpenCode's lifecycle events, never a PID printed by an agent's program. */
export class Processes {
  readonly running = new Map<string, SessionProcess>()

  update(event: { type?: unknown; data?: unknown }): void {
    const data = event.data as { info?: { id?: unknown; pid?: unknown; command?: unknown; cwd?: unknown; metadata?: { sessionID?: unknown }; time?: { started?: unknown } }; id?: unknown } | undefined
    const info = data?.info
    if (event.type === "shell.created" && info && typeof info.id === "string" && typeof info.pid === "number" && Number.isSafeInteger(info.pid) && typeof info.metadata?.sessionID === "string" && typeof info.time?.started === "number") {
      this.running.set(info.id, { shellID: info.id, sessionID: info.metadata.sessionID, pid: info.pid, command: typeof info.command === "string" ? info.command : "", cwd: typeof info.cwd === "string" ? info.cwd : "", started: info.time.started })
    } else if ((event.type === "shell.exited" || event.type === "shell.deleted") && typeof data?.id === "string") this.running.delete(data.id)
  }

  forSession(sessionID: string): SessionProcess[] {
    return [...this.running.values()].filter((process) => process.sessionID === sessionID)
  }

  /** Read bounded process metadata, excluding arguments and environment; follow parents to a recorded live shell. */
  inspect(pid: number, sessionID: string, read = readProcess): string {
    const ancestry: ProcessInfo[] = []
    const seen = new Set<number>()
    let current = pid
    for (let depth = 0; depth < 16 && current > 1 && !seen.has(current); depth++) {
      seen.add(current)
      const info = read(current)
      if (!info) break
      ancestry.push(info)
      const owner = this.forSession(sessionID).find((process) => process.pid === current && Math.abs(info.started - process.started) < 2_000)
      if (owner) return JSON.stringify({ pid, belongsToSession: true, shellID: owner.shellID, root: owner, ancestry })
      current = info.ppid
    }
    return JSON.stringify({ pid, belongsToSession: "unverified", ancestry })
  }
}

export interface ProcessInfo { readonly pid: number; readonly ppid: number; readonly started: number; readonly executable: string }

function readProcess(pid: number): ProcessInfo | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined
  try {
    const text = execFileSync("/bin/ps", ["-p", String(pid), "-o", "pid=,ppid=,lstart=,comm="], { encoding: "utf8", timeout: 500, maxBuffer: 8_192, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, stdio: ["ignore", "pipe", "ignore"] }).trim()
    const match = /^(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.+)$/.exec(text)
    if (!match) return undefined
    const started = Date.parse(match[3]!)
    if (!Number.isFinite(started)) return undefined
    return { pid: Number(match[1]), ppid: Number(match[2]), started, executable: match[4]! }
  } catch { return undefined }
}
