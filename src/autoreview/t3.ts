import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, join } from "node:path"

/**
 * T3 Code's own state, as far as auto review needs it: which thread an
 * OpenCode session belongs to, and the permission mode the user set on that
 * thread. T3 keeps both in its state database; a provider's session is linked
 * to its thread by the provider's native session id.
 */

/** How the lookup ended: the thread's mode, or why it could not be read. */
export type T3ThreadMode = { readonly mode: string } | { readonly unknown: string }

/** T3's userdata directory: its own base directory, the one its CLI sits in (`<base>/bin/t3`), else `~/.t3`. */
export function t3StateDir(env: Record<string, string | undefined> = process.env): string {
  const home = env.T3CODE_HOME?.trim()
  if (home) return join(home, "userdata")
  const cli = env.T3CODE_CLI_PATH?.trim()
  if (cli) {
    const bin = dirname(cli)
    if (basename(bin) === "bin") return join(dirname(bin), "userdata")
  }
  return join(homedir(), ".t3", "userdata")
}

type ThreadRow = { mode: string | null; relationship: string | null; parent: string | null }
type Database = import("bun:sqlite").Database

/**
 * The mode of the T3 thread an OpenCode session belongs to. A subagent's
 * thread follows its parent: T3 stores in a child thread the mode it had when
 * the child was created, while the user's choice lives on the conversation.
 * A fork is a conversation of its own, so it keeps its own mode.
 *
 * The database is read on every request, so a mode switch in T3 applies to
 * the next one. Anything that keeps the mode from being read is returned as
 * `unknown`, and the caller leaves the request to T3.
 */
export async function t3ThreadMode(nativeSessionID: string, env: Record<string, string | undefined> = process.env): Promise<T3ThreadMode> {
  const file = join(t3StateDir(env), "statev2.sqlite")
  if (!existsSync(file)) return { unknown: `no T3 state database at ${file}` }
  let open: typeof import("bun:sqlite").Database
  try {
    open = (await import("bun:sqlite")).Database
  } catch {
    return { unknown: "this runtime has no bun:sqlite to read T3's state database" }
  }
  let database: Database | undefined
  try {
    database = new open(file, { readonly: true })
    database.run("PRAGMA busy_timeout = 1000")
    const session = database.query<{ thread: string | null }, [string]>(
      "select p.thread_id as thread from orchestration_v2_projection_provider_threads p where json_extract(p.payload_json, '$.nativeThreadRef.nativeId') = ? order by p.updated_at desc limit 1",
    ).get(nativeSessionID)
    if (!session?.thread) return { unknown: `no thread records OpenCode session ${nativeSessionID}` }
    const thread = database.query<ThreadRow, [string]>(
      "select runtime_mode as mode, json_extract(payload_json, '$.lineage.relationshipToParent') as relationship, json_extract(payload_json, '$.lineage.parentThreadId') as parent from orchestration_v2_projection_threads where thread_id = ?",
    )
    let id: string | null = session.thread
    for (let depth = 0; id !== null; depth++) {
      if (depth >= 32) return { unknown: "the thread chain is too deep" }
      const row = thread.get(id)
      if (!row) return { unknown: `thread ${id} has no row` }
      if (row.relationship !== "subagent" || !row.parent) {
        return row.mode ? { mode: row.mode } : { unknown: `thread ${id} has no permission mode` }
      }
      id = row.parent
    }
    return { unknown: "the thread chain has no end" }
  } catch (error) {
    return { unknown: `could not read T3's state database (${error instanceof Error ? error.message : String(error)})` }
  } finally {
    try {
      database?.close()
    } catch {}
  }
}
