import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { setupAutoReview, withFirstLine } from "../../src/autoreview/index.ts"
import { reviewLogPath } from "../../src/autoreview/log.ts"
import { rememberPattern, memoryPrefix } from "../../src/autoreview/memory.ts"
import * as review from "../../src/autoreview/review.ts"
import type { T3ThreadMode } from "../../src/autoreview/t3.ts"
import { type Evaluation, harness, type Request } from "../harness.ts"

const SECTION = { enabled: true, model: "p/m", policy: ["Allow read-only actions."] }

const restore: { mockRestore: () => void }[] = []
afterEach(() => {
  for (const spy of restore.splice(0)) spy.mockRestore()
})

/** The auto review module alone. */
async function setup(options: Parameters<typeof harness>[0] & { section?: () => unknown; unreadable?: () => readonly string[]; t3Mode?: (sessionID: string) => T3ThreadMode | Promise<T3ThreadMode> } = {}) {
  const h = harness(options)
  await setupAutoReview(h.ctx as never, { workspace: h.workspace, section: options.section ?? (() => SECTION), ...(options.unreadable && { unreadable: options.unreadable }), ...(options.t3Mode && { t3Mode: options.t3Mode }) })
  return h
}

/** A request OpenCode raised for a call, with the agent's explanation already on it. */
const edit = (id = "c1"): Request => ({
  sessionID: "s",
  agent: "build",
  action: "edit",
  resources: ["/Users/x/Desktop/a"],
  save: ["*"],
  metadata: { files: [{ file: "/Users/x/Desktop/a", patch: "+a" }] },
  source: { type: "tool", messageID: "m", id },
})

describe("auto review module", () => {
  test("hooks the permission check and the end of a call, nothing else", async () => {
    const h = await setup()
    expect(h.hooks).toEqual(["permission.evaluate", "tool.execute.after"])
  })

  test("leaves requests the rules allow or deny alone, unreviewed", async () => {
    const h = await setup()
    for (const effect of ["allow", "deny"]) {
      const event: Evaluation = { ...edit(), effect }
      await h.run("permission.evaluate", event)
      expect(event).toEqual({ ...edit(), effect })
    }
    expect(h.reviews).toEqual([])
  })

  test("lets through what the review allows, and says so above the call's output", async () => {
    const h = await setup({ reply: async () => "<decision>allow</decision>" })
    await h.request(edit())
    expect(h.prompts).toEqual([])
    expect(h.decided).toEqual([{ request: edit(), effect: "allow" }])
    const after = { tool: "edit", id: "c1", status: "completed", result: { content: "Edited." } }
    await h.run("tool.execute.after", after)
    expect(after.result.content).toBe("Auto-approved\nEdited.")
    const again = { tool: "edit", id: "c1", status: "completed", result: { content: "Edited." } }
    await h.run("tool.execute.after", again)
    expect(again.result.content).toBe("Edited.")
  })

  test("denies without a permission card or receipt, returns the reason, and logs the denial", async () => {
    const h = await setup({ reply: async () => "<decision>deny</decision><reason>用户明确禁止修改此文件</reason>" })
    await expect(h.request(edit())).rejects.toThrow("Auto review: 用户明确禁止修改此文件")
    expect(h.prompts).toEqual([])
    expect(h.storage.size).toBe(0)
    expect(h.decided.at(-1)).toMatchObject({ effect: "deny", message: "Auto review: 用户明确禁止修改此文件" })
    expect(h.reviews).toHaveLength(1)
    const rows = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    const last = rows.at(-1)
    expect(last).toMatchObject({ type: "review", outcome: "deny", reason: "用户明确禁止修改此文件" })
    expect(rows.some((row) => row.reviewID === last.reviewID && row.type === "permission")).toBe(false)
    const after = { tool: "edit", id: "c1", status: "completed", result: { content: "Unrelated output." } }
    await h.run("tool.execute.after", after)
    expect(after.result.content).toBe("Unrelated output.")
  })

  test("keeps the agent's explanation when denying, and asks if a denial has no reason", async () => {
    const denied = await setup({ reply: async () => "<decision>deny</decision><reason>Forbidden target.</reason>" })
    const event = { ...edit(), effect: "ask", message: "From the agent." }
    await denied.run("permission.evaluate", event)
    expect(event).toMatchObject({ effect: "deny", message: "From the agent.\nAuto review: Forbidden target." })
    expect(denied.prompts).toEqual([])
    const incomplete = await setup({ reply: async () => "<decision>deny</decision>" })
    await incomplete.request(edit())
    expect(incomplete.reviews).toHaveLength(2)
    expect(incomplete.prompts).toHaveLength(1)
    expect(incomplete.prompts[0]!.message).toBe("Auto review: its answer could not be read")
  })

  test("asks the model with the user's rules, AGENTS.md and the transcript, the call's own input as the action when the request carries it", async () => {
    const h = await setup({ reply: async () => "<decision>allow</decision>" })
    writeFileSync(join(h.workspace, "AGENTS.md"), "Commit when asked.")
    await h.request({ sessionID: "s", action: "github_create_issue", resources: ["*"], save: ["*"], metadata: { input: { title: "t" } } })
    const [review] = h.reviews
    expect(review!.model).toEqual({ providerID: "p", id: "m" })
    expect(review!.prompt).toContain(`<file path="${h.workspace}/AGENTS.md">\nCommit when asked.\n</file>`)
    expect(review!.prompt).toContain("# The user's rules\nAllow read-only actions.")
    expect(review!.prompt).toContain('{"user":"yes, go ahead"}\n{"github_create_issue":{"title":"t"}}\n\n# Looking at files')
  })

  test("asks the model's variant when the section sets one", async () => {
    const h = await setup({ reply: async () => "<decision>allow</decision>", section: () => ({ ...SECTION, variant: "high" }) })
    await h.request(edit())
    expect(h.reviews[0]!.model).toEqual({ providerID: "p", id: "m", variant: "high" })
  })

  test("what the review does not let through offers session review memory, never the original wildcard", async () => {
    const h = await setup({ reply: async () => "<decision>ask</decision><reason>writes the desktop</reason>" })
    const original = { ...edit(), effect: "ask", message: "From the agent." }
    await h.run("permission.evaluate", original)
    expect(original.effect).toBe("allow")
    expect(h.prompts).toHaveLength(1)
    const [prompt] = h.prompts
    expect(prompt!.alwaysAllow).toBe(true)
    expect(prompt!.message).toBe(`From the agent.\nAuto review: writes the desktop`)
    const { save: _, ...rest } = edit()
    expect(prompt!.request).toEqual({ ...rest, save: [rememberPattern()], metadata: { ...rest.metadata, "opencode-guard.stand-in": expect.any(String) } })
    // Its own prompt is not reviewed again.
    expect(h.reviews).toHaveLength(1)
  })

  test("puts its message under the detail for T3 Code's approval card, keeping the real targets for the receipt", async () => {
    const h = await setup({ answer: "always", reply: async () => "<decision>ask</decision><reason>writes the desktop</reason>", mcpServers: ["t3-code-thread"], t3Mode: () => ({ mode: "auto" }) })
    await h.run("permission.evaluate", { ...edit(), effect: "ask", message: "From the agent." })
    expect(h.prompts[0]!.request.resources).toEqual([...edit().resources, "From the agent.\nAuto review: writes the desktop"])
    expect(h.prompts[0]!.message).toBe("From the agent.\nAuto review: writes the desktop")
    expect(structuredClone([...h.storage.values()])).toMatchObject([{ resources: edit().resources }])
    expect(h.reviews).toHaveLength(1)
  })

  test("keeps the action on a T3 card when the request has no resources", async () => {
    const h = await setup({ reply: async () => "<decision>ask</decision><reason>writes the desktop</reason>", mcpServers: ["t3-code-thread"], t3Mode: () => ({ mode: "auto" }) })
    await h.run("permission.evaluate", { ...edit(), resources: [], effect: "ask", message: "From the agent." })
    expect(h.prompts[0]!.request.resources).toEqual(["edit", "From the agent.\nAuto review: writes the desktop"])
  })

  test("the user declining its prompt with a word denies the request, and what they said goes back to the agent", async () => {
    const h = await setup({ answer: { feedback: "Not there." } })
    await expect(h.request(edit())).rejects.toThrow("Not there.")
    expect(h.decided.at(-1)).toMatchObject({ effect: "deny", message: "Not there." })
  })

  test("declining it without a word fails the request with OpenCode's own error, which ends the agent's step", async () => {
    const h = await setup({ answer: "reject" })
    await expect(h.request(edit())).rejects.toMatchObject({ _tag: "Permission.DeclinedError" })
    expect(h.prompts).toHaveLength(1)
  })

  test("asks on its own prompt when the model contradicts itself, answers something else, keeps looking or fails, and says which", async () => {
    for (const [reply, line] of [
      [async () => "<decision>allow</decision> on second thought <decision>ask</decision><reason>Needs permission.</reason>", "its answer could not be read"],
      [async () => "no", "its answer could not be read"],
      [async () => '<read path="a"/>', "still looking at files after 3 rounds"],
      [
        async () => {
          throw new Error("model down")
        },
        "the call failed (model down)",
      ],
    ] as const) {
      const h = await setup({ reply })
      await h.run("permission.evaluate", { ...edit(), effect: "ask", message: "From the agent." })
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]!.alwaysAllow).toBe(true)
      expect(h.prompts[0]!.message).toBe(`From the agent.\nAuto review: ${line}`)
    }
  })

  test("says so when the review reaches no verdict in time", async () => {
    const timeout = review.withTimeout
    restore.push(spyOn(review, "withTimeout").mockImplementation((run, ms) => ms === review.REVIEW_TIMEOUT_MS ? Promise.resolve(undefined) : timeout(run, ms)))
    const h = await setup()
    await h.request(edit())
    expect(h.prompts[0]!.message).toBe(`Auto review: no verdict within 60 seconds`)
  })

  test("logs every review: what it reviewed, with which model, how long it took and how it ended", async () => {
    const replies = ['<list path="."/>', "<decision>ask</decision><reason>writes the desktop</reason>"]
    const h = await setup({ reply: async () => replies.shift()!, section: () => ({ ...SECTION, variant: "high" }) })
    await h.request(edit())
    const h2 = await setup({ reply: async () => "<decision>allow</decision>" })
    await h2.request(edit("c2"))
    const all = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    const lines = all.filter((line) => line.type === "review")
    expect(lines.slice(-2)).toMatchObject([
      {
        time: expect.any(String),
        sessionID: "s",
        action: "edit",
        resources: "/Users/x/Desktop/a",
        model: "p/m",
        variant: "high",
        ms: expect.any(Number),
        rounds: 2,
        outcome: "ask",
        reason: "writes the desktop",
        answer: "<decision>ask</decision><reason>writes the desktop</reason>",
      },
      { time: expect.any(String), sessionID: "s", action: "edit", resources: "/Users/x/Desktop/a", model: "p/m", ms: expect.any(Number), rounds: 1, outcome: "allow", answer: "<decision>allow</decision>" },
    ])
    const blocked = lines.at(-2)!
    const decisions = all.filter((line) => line.reviewID === blocked.reviewID).map((line) => ({ type: line.type, decision: line.decision }))
    expect(blocked).toMatchObject({ schemaVersion: 2, reviewID: expect.any(String), callID: "c1", cwd: h.workspace, codeRevision: expect.any(String), opencodeVersion: "2.1.2", policyHash: expect.any(String), repairs: 0, stats: { promptTokens: expect.any(Number), omitted: 0, truncated: 0 }, lookups: [{ kind: "list", target: "." }], calls: [{ status: "completed" }, { status: "completed" }] })
    expect(decisions).toEqual([{ type: "review", decision: undefined }, { type: "permission", decision: "allow" }])
  })

  test("with auto review off, leaves the request to OpenCode's own prompt", async () => {
    for (const section of [() => undefined, () => ({ ...SECTION, enabled: false })]) {
      const h = await setup({ section })
      await h.request(edit())
      expect(h.reviews).toEqual([])
      expect(h.prompts).toEqual([{ request: edit(), alwaysAllow: true }])
    }
  })

  test("with auto review on but unusable, asks on its own prompt without a review", async () => {
    for (const section of [() => ({ enabled: true, model: "bad" }), () => {
      throw new Error("no config")
    }]) {
      const h = await setup({ section })
      await h.request(edit())
      expect(h.reviews).toEqual([])
      expect(h.prompts.map((prompt) => prompt.alwaysAllow)).toEqual([true])
    }
  })

  test("reads the files the model asks for, but nothing kept unreadable", async () => {
    const replies = ['<read path="tool.sh"/>\n<read path="secret/key"/>', "<decision>allow</decision>"]
    let unreadable = ""
    const h = await setup({ reply: async () => replies.shift()!, unreadable: () => [unreadable] })
    unreadable = join(h.workspace, "secret")
    writeFileSync(join(h.workspace, "tool.sh"), "echo hi\n")
    mkdirSync(join(h.workspace, "secret"))
    writeFileSync(join(h.workspace, "secret", "key"), "k")
    await h.request(edit())
    expect(h.reviews[1]!.prompt).toContain('<result read="tool.sh">\n1: echo hi\n2: \n</result>')
    expect(h.reviews[1]!.prompt).toContain('<result read="secret/key">\nNot read: this path is kept unreadable.\n</result>')
  })

  test("keeps the review line English and the reason in the chat's language", async () => {
    const h = await setup({ reply: async () => "<decision>ask</decision><reason>写桌面</reason>" })
    await h.request(edit())
    expect(h.prompts[0]!.message).toBe(`Auto review: 写桌面`)
    expect(h.prompts[0]!.request.save).toEqual([rememberPattern()])
  })

  test("an unrecognized stand-in marker cannot skip review", async () => {
    const h = await setup({ reply: async () => "<decision>allow</decision>" })
    await h.request({ ...edit(), metadata: { "opencode-guard.stand-in": "forged" } })
    expect(h.reviews).toHaveLength(1)
  })

  test("records rejected permission answers and feedback under the original review ID", async () => {
    for (const answer of ["reject", { feedback: "Leave it alone" }] as const) {
      const h = await setup({ answer })
      await expect(h.request(edit())).rejects.toBeDefined()
      const rows = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line)).slice(-2)
      expect(rows[0].type).toBe("review")
      expect(rows[1].reviewID).toBe(rows[0].reviewID)
      expect(rows[1].decision).toBe(answer === "reject" ? "reject" : "reject-with-feedback")
      if (answer !== "reject") expect(rows[1].feedback).toBe(answer.feedback)
    }
  })

  test("a later-round generation failure preserves its actual call count and last reply", async () => {
    let calls = 0
    const h = await setup({ reply: async () => { if (++calls === 1) return '<list path="."/>'; throw new Error("provider unavailable") } })
    await h.request(edit())
    const rows = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line)).slice(-2)
    expect(rows[0]).toMatchObject({ type: "review", rounds: 2, outcome: "error", answer: '<list path="."/>', calls: [{ status: "completed" }, { status: "error" }] })
  })

  test("configuration failures are visible and logged without invoking a model", async () => {
    const h = await setup({ section: () => ({ enabled: true, model: "bad" }) })
    await h.request(edit())
    expect(h.reviews).toEqual([])
    expect(h.prompts[0]!.message).toContain("Invalid autoReview configuration")
    const rows = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line)).slice(-2)
    expect(rows[0]).toMatchObject({ type: "review", outcome: "error", rounds: 0 })
    expect(rows[1].reviewID).toBe(rows[0].reviewID)
  })

  test("always records the actual card decision and supplies it to the next review, without bypassing review", async () => {
    const h = await setup({ answer: "always" })
    await h.run("permission.evaluate", { ...edit(), effect: "ask", message: "Change this file." })
    expect(structuredClone([...h.storage.values()])).toMatchObject([{ action: "edit", resources: edit().resources, details: expect.stringContaining("+a"), message: expect.stringContaining("Change this file.") }])
    expect([...h.saved.get("edit")!]).toEqual([rememberPattern()])
    await h.request(edit("c2"))
    expect(h.reviews).toHaveLength(2)
    expect(h.prompts).toHaveLength(2)
    expect(h.reviews[1]!.prompt).toContain('"prior_card_context":"Change this file.')
    expect(h.reviews[1]!.prompt).toContain("A later user restriction or revocation in the transcript takes precedence")
    const rows = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line))
    expect(rows.at(-1).decision).toBe("always")
  })

  test("once, rejection and automatic approval create no standing consent", async () => {
    for (const answer of ["once", "reject", { feedback: "No" }] as const) {
      const h = await setup({ answer })
      await h.request(edit()).catch(() => {})
      expect(h.storage.size).toBe(0)
    }
    const h = await setup({ answer: "always", reply: async () => "<decision>allow</decision>" })
    await h.request(edit())
    expect(h.storage.size).toBe(0)
  })

  test("a declared interface's answer message reaches the review as the user's, and an undeclared one does not", async () => {
    for (const [answerSources, seen] of [
      [[{ message: "openchamberUiBlockAnswer" }], true],
      [["bun ask.ts *"], false],
    ] as const) {
      const h = await setup({ section: () => ({ ...SECTION, answerSources: [...answerSources] }) })
      h.ctx.session.context = async () => [
        { type: "user", id: "m1", text: "这是什么，为什么不删" },
        { type: "synthetic", id: "m2", text: "The user answered the UI block in your previous reply:\n- 要不要还是删掉这一项: 删掉这 108 KB", metadata: { openchamberUiBlockAnswer: { answer: {} } } },
      ] as any
      await h.request(edit())
      expect(h.reviews[0]!.prompt.includes("删掉这 108 KB")).toBe(seen)
    }
  })

  test("memory is session-scoped and survives reload and compaction", async () => {
    const storage = new Map()
    const original = await setup({ answer: "always", storage })
    await original.request(edit())
    const h = await setup({ storage })
    h.ctx.session.context = async () => [{ type: "compaction", summary: "The agent's summary, without the old approval." }] as any
    await h.request(edit("c2"))
    expect(h.reviews[0]!.prompt).toContain('"requestID":"per_00001"')
    await h.request({ ...edit("c3"), sessionID: "other" })
    expect(h.reviews[1]!.prompt).toContain("\n(none)\n\n# Transcript")
    expect(h.reviews[1]!.prompt).not.toContain('"requestID":"per_00001"')
  })

  test("concurrent always answers retain both receipts and cannot be forged by unrelated events", async () => {
    const h = await setup({ answer: "always" })
    await Promise.all([h.request(edit("c1")), h.request({ ...edit("c2"), resources: ["/another/file"] })])
    expect(h.storage.size).toBe(2)
    h.emit({ type: "permission.replied", data: { sessionID: "s", requestID: "forged", reply: "always" } })
    await h.request(edit("c3"))
    expect(h.storage.size).toBe(3)
    expect(h.reviews[2]!.prompt).toContain('"requestID":"per_00001"')
    expect(h.reviews[2]!.prompt).toContain('"requestID":"per_00002"')
    expect(h.reviews[2]!.prompt).not.toContain('"requestID":"forged"')
  })

  test("a request naming a saved marker still asks, including when review has since been switched off", async () => {
    let enabled = true
    const h = await setup({ answer: "always", section: () => ({ ...SECTION, enabled }) })
    await h.request(edit())
    for (const on of [true, false]) {
      enabled = on
      await h.request({ ...edit(), resources: [rememberPattern()], save: undefined })
      expect(h.prompts).toHaveLength(on ? 2 : 3)
    }
    expect(h.reviews).toHaveLength(2)
  })

  test("saves one English marker; a request naming it still asks", async () => {
    expect(rememberPattern()).toBe("auto review consent")
    const h = await setup({ section: () => undefined })
    await h.request({ ...edit(), resources: [rememberPattern()] }, "allow")
    expect(h.prompts).toHaveLength(1)
    expect(h.reviews).toHaveLength(0)
  })

  test("reads all pages of remembered permissions", async () => {
    const h = await setup()
    for (let i = 0; i < 105; i++) h.storage.set(`${memoryPrefix("s")}${String(i).padStart(4, "0")}`, { approvedTarget: `target-${i}` })
    await h.request(edit())
    expect(h.reviews[0]!.prompt).toContain('"approvedTarget":"target-0"')
    expect(h.reviews[0]!.prompt).toContain('"approvedTarget":"target-104"')
  })

  test("a failed receipt write cannot silently report successful remembering", async () => {
    const h = await setup({ answer: "always" })
    h.ctx.storage.set = async () => { throw new Error("storage unavailable") }
    await expect(h.request(edit())).rejects.toThrow("storage unavailable")
    expect(h.storage.size).toBe(0)
  })

  test("a missing reply receipt fails closed instead of silently forgetting an always decision", async () => {
    const timeout = review.withTimeout
    restore.push(spyOn(review, "withTimeout").mockImplementation((run, ms) => timeout(run, ms === 5_000 ? 5 : ms)))
    const h = await setup()
    h.ctx.permission.assert = async () => {}
    await expect(h.request(edit())).rejects.toThrow("review memory could not be confirmed")
    expect(h.storage.size).toBe(0)
  })
})

describe("under T3 Code", () => {
  const t3 = { mcpServers: ["t3-code-thread"] }

  test("reviews a request only while the thread is in T3's Auto mode", async () => {
    const auto = await setup({ ...t3, reply: async () => "<decision>allow</decision>", t3Mode: () => ({ mode: "auto" }) })
    await auto.request(edit())
    expect(auto.reviews).toHaveLength(1)
    expect(auto.prompts).toEqual([])

    for (const mode of ["approval-required", "auto-accept-edits", "full-access"]) {
      const h = await setup({ ...t3, t3Mode: () => ({ mode }) })
      await h.request(edit())
      expect(h.reviews).toEqual([])
      expect(h.prompts).toHaveLength(1)
      expect(h.prompts[0]!.message).toBeUndefined()
    }
  })

  test("leaves the request to T3 when the mode cannot be read, and logs why once per session", async () => {
    const h = await setup({ ...t3, t3Mode: () => ({ unknown: "test: no state database" }) })
    await h.request(edit("c1"))
    await h.request(edit("c2"))
    expect(h.reviews).toEqual([])
    expect(h.prompts).toHaveLength(2)
    const lines = readFileSync(reviewLogPath(), "utf8").trim().split("\n").map((line) => JSON.parse(line)).filter((line) => line.type === "skip" && line.reason === "test: no state database")
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ schemaVersion: 2, sessionID: "s", cwd: h.workspace })
  })

  test("outside T3 the mode is never read and the review runs as configured", async () => {
    let reads = 0
    const h = await setup({ t3Mode: () => { reads++; return { mode: "approval-required" } } })
    await h.request(edit())
    expect(reads).toBe(0)
    expect(h.reviews).toHaveLength(1)
  })

  test("with auto review off, does not read T3's mode", async () => {
    let reads = 0
    const h = await setup({ ...t3, section: () => undefined, t3Mode: () => { reads++; return { mode: "auto" } } })
    await h.request(edit())
    expect(reads).toBe(0)
    expect(h.prompts).toHaveLength(1)
  })
})

describe("withFirstLine", () => {
  test("puts the line above the output, as text or as the first part", () => {
    expect(withFirstLine("Auto-approved", "out")).toBe("Auto-approved\nout")
    expect(withFirstLine("Auto-approved", [{ type: "text", text: "out" }])).toEqual([
      { type: "text", text: "Auto-approved" },
      { type: "text", text: "out" },
    ])
    expect(withFirstLine("Auto-approved", undefined)).toBe("Auto-approved")
  })
})
