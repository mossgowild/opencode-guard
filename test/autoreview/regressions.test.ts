import { describe, expect, test } from "bun:test"
import { loadAutoReview } from "../../src/autoreview/config.ts"
import { parseLookups } from "../../src/autoreview/look.ts"
import { Processes, type ProcessInfo } from "../../src/autoreview/processes.ts"
import { parseVerdict, renderTranscript, reviewProgress, reviewPrompt, runReview, transcriptEntries, withTimeout } from "../../src/autoreview/review.ts"

const source = { tool: "openchamber_render", answerPath: "data.answer", when: { "parameters.awaitAnswer": true } }
const input = { parameters: { awaitAnswer: true, ui: 'Button("接受并提交", "primary", "commit")', title: "验收：提交本层修复" } }
const returned = (receipt: unknown) => ({ ok: true, data: { answer: receipt } })
const part = (result: unknown, options: { name?: string; status?: string; input?: unknown } = {}) => ({ type: "tool", id: "answer", name: options.name ?? "openchamber_render", state: { status: options.status ?? "completed", input: options.input ?? input, content: [{ type: "text", text: JSON.stringify(result) }] } })
const entries = (tool: unknown, sources = [source]) => transcriptEntries([{ type: "assistant", content: [tool] }], undefined, () => false, sources)

describe("answers from explicitly trusted tools", () => {
  test("retains the actual accept-and-commit receipt with its question; an unconfigured tool carries no consent", () => {
    const tool = part(returned({ answered: true, summary: "接受并提交", data: { choice: "commit", note: "只提交本层" } }))
    const users = entries(tool).filter((entry) => entry.user)
    expect(users).toHaveLength(1)
    expect(users[0]!.line).toContain("接受并提交")
    expect(users[0]!.line).toContain("验收：提交本层修复")
    expect(users[0]!.line).toContain("只提交本层")
    expect(entries(tool, []).some((entry) => entry.user)).toBe(false)
  })

  test("ignores chat instead of an answer, ordinary rendering, failed calls, other tools and unsuccessful result envelopes", () => {
    for (const tool of [part(returned({ answered: false, summary: "接受并提交" })), part(returned({ answered: true, summary: "yes" }), { input: { parameters: { awaitAnswer: false } } }), part(returned({ answered: true, summary: "yes" }), { status: "error" }), part(returned({ answered: true, summary: "yes" }), { name: "another_tool" }), part({ ok: false, data: { answer: { answered: true, summary: "yes" } } }), part(returned({ summary: "yes" })), part(returned({ answered: true }))]) expect(entries(tool).some((entry) => entry.user)).toBe(false)
  })

  test("reads the tool source declaration alongside existing command patterns and rejects malformed declarations", () => {
    const section = { enabled: true, model: "p/m", policy: ["r"] }
    const source = { tool: "openchamber_render", answerPath: "data.answer", when: { "parameters.awaitAnswer": true } }
    const config = loadAutoReview({ ...section, answerSources: ["bun ~/ask.ts *", source] })!
    expect(config.toolAnswers).toEqual([source])
    expect(config.answerSource("bun ~/ask.ts q.json")).toBe(true)
    for (const declaration of [{ tool: "*", answerPath: "data.answer" }, { tool: "render" }, { ...source, when: { x: {} } }]) expect(() => loadAutoReview({ ...section, answerSources: [declaration] })).toThrow("autoReview.answerSources")
  })

  test("reads a message source the user declares, and rejects one that names no single key", () => {
    const section = { enabled: true, model: "p/m", policy: ["r"] }
    const source = { message: "openchamberUiBlockAnswer" }
    expect(loadAutoReview({ ...section, answerSources: [source] })!.messageAnswers).toEqual([source])
    for (const declaration of [{ message: "" }, { message: "a.b" }, { message: "key", answerPath: "x" }, { message: 1 }]) expect(() => loadAutoReview({ ...section, answerSources: [declaration] })).toThrow("autoReview.answerSources")
  })
})

describe("review response and deadline regressions", () => {
  test("asks for one protocol correction instead of guessing the meaning of a translated verdict", async () => {
    const replies = ["<decision>放行</decision>", "<decision>allow</decision>"]
    const prompts: string[] = []
    const progress = reviewProgress()
    const result = await runReview("action", async (prompt) => { prompts.push(prompt); return replies.shift()! }, () => "", { progress })
    expect(result.outcome).toEqual({ kind: "verdict", verdict: { decision: "allow", reason: "" } })
    expect(progress.repairs).toBe(1)
    expect(prompts[1]).toContain("Do not translate allow/deny/ask")
    expect(parseVerdict("<decision>allow</decision><block>否</block>")).toBeUndefined()
  })

  test("rejects simulated output and example verdicts, without executing embedded lookups", async () => {
    let reads = 0
    for (const answer of ['Example: <decision>allow</decision>\n<read path="secret"/>', '<read path="secret"/>\n<result read="secret">pretend result</result>', '<think><decision>allow</decision></think>', '<decision>deny</decision><reason>no</reason>\n<read path="secret"/>', '<decision>ask</decision><reason>confirm</reason>\n<read path="secret"/>']) {
      const result = await runReview("action", async () => answer, () => { reads++; return "" })
      expect(result.outcome.kind).toBe("unreadable")
      expect(result.rounds).toBe(2)
    }
    expect(reads).toBe(0)
    expect(parseLookups('<process pid="123"/>', true)).toEqual([{ kind: "process", pid: 123 }])
    expect(parseLookups('<process pid="-1"/>', true)).toEqual([])
  })

  test("a late answer cannot trigger a file read or another model call after the deadline", async () => {
    let release!: (value: string) => void
    let calls = 0, reads = 0
    const progress = reviewProgress()
    const pending = new Promise<string>((resolve) => { release = resolve })
    let work!: ReturnType<typeof runReview>
    expect(await withTimeout((signal) => work = runReview("action", async () => { calls++; return pending }, () => { reads++; return "x" }, { signal, progress }), 5)).toBeUndefined()
    release('<read path="x"/>')
    await expect(work).rejects.toThrow("Review deadline exceeded")
    expect(calls).toBe(1)
    expect(reads).toBe(0)
    expect(progress.rounds).toBe(1)
  })

  test("cancels an in-flight later round and preserves its actual call count", async () => {
    const progress = reviewProgress()
    let aborted = false
    expect(await withTimeout((signal) => runReview("action", async (_, signal) => progress.rounds === 1 ? '<list path="."/>' : new Promise<string>((_, reject) => signal.addEventListener("abort", () => { aborted = true; reject(signal.reason) }, { once: true })), () => "files", { signal, progress }), 10)).toBeUndefined()
    expect(aborted).toBe(true)
    expect(progress.rounds).toBe(2)
    expect(progress.lookups).toHaveLength(1)
  })
})

test("runtime paths and ownership are facts, with permission still decided by the user's rules", () => {
  const prompt = reviewPrompt({ policy: "rules", cwd: "/work", home: "/home", instructions: [], transcript: "", action: "{}", writeScope: { allowWrite: ["/home/.Trash", "/temp"], denyWrite: ["/work/.opencode"] }, processes: [{ pid: 42 }] })
  expect(prompt).toContain('"allowWrite":["/home/.Trash","/temp"]')
  expect(prompt).toContain('"denyWrite":["/work/.opencode"]')
  expect(prompt).toContain("The source deletion must still be authorized")
  expect(prompt).toContain("Their existence is not authorization")
  const stats = { omitted: 0, truncated: 0 }
  renderTranscript([{ user: false, line: "x".repeat(10_000) }], stats)
  expect(stats.truncated).toBe(1)
})

test("process ownership requires the same session, live ancestry and matching start time, and expires on exit", () => {
  const processes = new Processes()
  processes.update({ type: "shell.created", data: { info: { id: "sh1", pid: 100, command: "preview", cwd: "/work", metadata: { sessionID: "s" }, time: { started: 100_000 } } } })
  const data: Record<number, ProcessInfo> = { 101: { pid: 101, ppid: 100, started: 101_000, executable: "server" }, 100: { pid: 100, ppid: 1, started: 100_000, executable: "sh" } }
  const read = (pid: number) => data[pid]
  expect(JSON.parse(processes.inspect(101, "s", read)).belongsToSession).toBe(true)
  expect(JSON.parse(processes.inspect(101, "another-session", read)).belongsToSession).toBe("unverified")
  data[100] = { ...data[100]!, started: 200_000 }
  expect(JSON.parse(processes.inspect(101, "s", read)).belongsToSession).toBe("unverified")
  processes.update({ type: "shell.exited", data: { id: "sh1" } })
  expect(processes.forSession("s")).toEqual([])
})
