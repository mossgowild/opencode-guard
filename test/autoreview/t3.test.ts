import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { t3StateDir, t3ThreadMode } from "../../src/autoreview/t3.ts"
import { tempDir } from "../tmp.ts"

type Thread = { id: string; mode?: string; relationship?: string; parent?: string }
type Session = { session: string; thread: string; updated?: string }

/** A T3 state database with just the two tables the lookup reads. */
function state(threads: readonly Thread[], sessions: readonly Session[] = []): string {
  const base = tempDir("t3-home")
  mkdirSync(join(base, "userdata"))
  const db = new Database(join(base, "userdata", "statev2.sqlite"))
  db.run("create table orchestration_v2_projection_threads (thread_id text primary key, runtime_mode text, payload_json text not null)")
  db.run("create table orchestration_v2_projection_provider_threads (provider_thread_id text primary key, thread_id text, payload_json text not null, updated_at text)")
  const thread = db.prepare("insert into orchestration_v2_projection_threads (thread_id, runtime_mode, payload_json) values (?, ?, ?)")
  for (const entry of threads) {
    thread.run(entry.id, entry.mode ?? null, JSON.stringify({ lineage: { ...(entry.relationship && { relationshipToParent: entry.relationship }), ...(entry.parent && { parentThreadId: entry.parent }) } }))
  }
  const session = db.prepare("insert into orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, payload_json, updated_at) values (?, ?, ?, ?)")
  // One native session can have several rows (T3 records a pending one too); only provider_thread_id is unique.
  sessions.forEach((entry, index) => {
    session.run(`provider-thread:${index}:${entry.session}`, entry.thread, JSON.stringify({ nativeThreadRef: { nativeId: entry.session } }), entry.updated ?? "2026-11-13T00:00:00.000Z")
  })
  db.close()
  return base
}

const env = (home: string) => ({ T3CODE_HOME: home })

describe("T3 state", () => {
  test("finds userdata from T3's own directory, its CLI path, and the default", () => {
    expect(t3StateDir({ T3CODE_HOME: "/base" })).toBe(join("/base", "userdata"))
    expect(t3StateDir({ T3CODE_CLI_PATH: "/base/bin/t3" })).toBe(join("/base", "userdata"))
    expect(t3StateDir({ T3CODE_CLI_PATH: "/other/tool" })).toBe(join(homedir(), ".t3", "userdata"))
    expect(t3StateDir({})).toBe(join(homedir(), ".t3", "userdata"))
  })

  test("reads the mode of the thread the session belongs to", async () => {
    const home = state([{ id: "thread-1", mode: "auto" }], [{ session: "ses_1", thread: "thread-1" }])
    expect(await t3ThreadMode("ses_1", env(home))).toEqual({ mode: "auto" })
  })

  test("follows a subagent to the conversation's mode, but not a fork", async () => {
    const home = state(
      [
        { id: "root", mode: "auto" },
        { id: "child", mode: "approval-required", relationship: "subagent", parent: "root" },
        { id: "fork", mode: "full-access", relationship: "fork", parent: "root" },
      ],
      [
        { session: "ses_child", thread: "child" },
        { session: "ses_fork", thread: "fork" },
      ],
    )
    expect(await t3ThreadMode("ses_child", env(home))).toEqual({ mode: "auto" })
    expect(await t3ThreadMode("ses_fork", env(home))).toEqual({ mode: "full-access" })
  })

  test("uses the latest row when a session was recorded more than once", async () => {
    const home = state(
      [
        { id: "old", mode: "approval-required" },
        { id: "new", mode: "auto" },
      ],
      [
        { session: "ses_1", thread: "old", updated: "2026-11-12T00:00:00.000Z" },
        { session: "ses_1", thread: "new", updated: "2026-11-13T00:00:00.000Z" },
      ],
    )
    expect(await t3ThreadMode("ses_1", env(home))).toEqual({ mode: "auto" })
  })

  test("says why the mode is unknown", async () => {
    expect(await t3ThreadMode("ses_none", env(state([{ id: "thread-1", mode: "auto" }])))).toEqual({ unknown: expect.stringContaining("no thread records") })
    expect(await t3ThreadMode("ses_1", env(tempDir("t3-empty")))).toEqual({ unknown: expect.stringContaining("no T3 state database") })
    const orphan = state([{ id: "child", mode: "approval-required", relationship: "subagent", parent: "gone" }], [{ session: "ses_1", thread: "child" }])
    expect(await t3ThreadMode("ses_1", env(orphan))).toEqual({ unknown: expect.stringContaining("gone") })
  })

  test("is unknown when the database has no such tables", async () => {
    const base = tempDir("t3-broken")
    mkdirSync(join(base, "userdata"))
    const db = new Database(join(base, "userdata", "statev2.sqlite"))
    db.run("create table something (x text)")
    db.close()
    expect(await t3ThreadMode("ses_1", env(base))).toEqual({ unknown: expect.stringContaining("could not read") })
  })
})
