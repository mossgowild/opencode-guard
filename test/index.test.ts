import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { rememberPattern } from "../src/autoreview/memory.ts"
import * as config from "../src/config.ts"
import { setup } from "../src/index.ts"
import { harness } from "./harness.ts"
import { tempDir } from "./tmp.ts"

const AUTO = { enabled: true, model: "p/m", policy: ["Allow read-only actions."] }
const plugin = { setup }

let autoReview: unknown
let sandbox: unknown
const restore: { mockRestore: () => void }[] = []
beforeEach(() => {
  autoReview = AUTO
  sandbox = {}
  restore.push(
    spyOn(config, "readConfigFile").mockImplementation(() => ({ sandbox, ...(autoReview !== undefined && { autoReview }) })),
  )
})
afterEach(() => {
  for (const spy of restore.splice(0)) spy.mockRestore()
})

describe("the two modules wired together", () => {
  test("the sandbox's hooks come first", async () => {
    const h = harness()
    await plugin.setup(h.ctx as never)
    expect(h.hooks).toEqual(["shell.create.before", "permission.evaluate", "tool.execute.before", "tool.execute.after", "permission.evaluate", "tool.execute.after"])
  })

  test("a command auto review lets out of the sandbox runs unconfined, saying so; the reviewer sees the call asking for it", async () => {
    const h = harness({ reply: async () => "<decision>allow</decision>" })
    await plugin.setup(h.ctx as never)
    expect((await h.shell("echo hi")).content).toBe("Auto-approved\nhi")
    expect(h.prompts).toEqual([])
    expect(h.reviews).toHaveLength(1)
    expect(h.reviews[0]!.prompt).toContain(`{"user":"yes, go ahead"}\n{"shell":{"command":"echo hi","unsandboxed":true}}\n\n# Looking at files`)
    expect(h.reviews[0]!.prompt).not.toContain("Say hi; read-only.")
  })

  test("a command the reviewer denies stays unrun and never asks the user", async () => {
    const h = harness({ reply: async () => "<decision>deny</decision><reason>The user prohibited this command.</reason>" })
    const stop = await plugin.setup(h.ctx as never)
    try {
      await expect(h.shell("echo denied")).rejects.toThrow("Auto review: The user prohibited this command.")
      expect(h.ran).toEqual([])
      expect(h.received).toEqual([])
      expect(h.prompts).toEqual([])
      expect(h.reviews).toHaveLength(1)
      expect(h.storage.size).toBe(0)
    } finally { stop() }
  })

  test("a sandboxed command goes ahead unreviewed even where the session's rules ask for every shell command", async () => {
    const h = harness({ shellEffect: "ask" })
    await plugin.setup(h.ctx as never)
    expect((await h.shell("echo hi", "e", { unsandboxed: false })).content).toBe("(sandboxed)")
    expect(h.reviews).toEqual([])
    expect(h.prompts).toEqual([])
    // Let out of the sandbox, it was reviewed once, for leaving; the shell's own check does not ask again.
    const out = harness({ shellEffect: "ask", reply: async () => "<decision>allow</decision>" })
    await plugin.setup(out.ctx as never)
    expect((await out.shell("echo hi")).content).toBe("Auto-approved\nhi")
    expect(out.reviews).toHaveLength(1)
    expect(out.prompts).toEqual([])
  })

  test("shared writable edits skip both the reviewer and the card; mixed or protected targets still review", async () => {
    const allowed = tempDir("shared-edits")
    sandbox = { autoAllowEditInWritablePaths: true, filesystem: { allowWrite: [allowed] } }
    const h = harness()
    const stop = await plugin.setup(h.ctx as never)
    const request = { sessionID: "s", action: "edit", resources: [join(allowed, "new/file.ts")] }
    try {
      await h.request(request)
      expect(h.reviews).toHaveLength(0)
      expect(h.prompts).toHaveLength(0)
      for (const resources of [[request.resources[0]!, "/outside/file.ts"], [".opencode/plugin.ts"], [rememberPattern()]]) await h.request({ ...request, resources })
      expect(h.reviews).toHaveLength(3)
      expect(h.prompts).toHaveLength(3)
      autoReview = undefined
      await h.request(request)
      expect(h.prompts).toHaveLength(3)
    } finally { stop() }
  })

  test("one it does not, the user answers on one prompt with the agent's explanation and the review's reason", async () => {
    const h = harness({ reply: async () => "<decision>ask</decision><reason>writes the desktop</reason>" })
    await plugin.setup(h.ctx as never)
    expect((await h.shell("echo hi")).content).toBe("hi")
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toMatchObject({ request: { action: "shell", resources: ["echo hi"] }, message: `Say hi; read-only.\nAuto review: writes the desktop`, alwaysAllow: true })
    expect(h.ran).toEqual(["echo hi"])
  })

  test("the user declining it leaves the command unrun: without a word, with OpenCode's own error; with one, saying it", async () => {
    for (const [answer, said] of [
      ["reject", { _tag: "Permission.DeclinedError" }],
      [{ feedback: "Not here." }, { message: "Not here." }],
    ] as const) {
      const h = harness({ reply: async () => "<decision>ask</decision><reason>Needs permission.</reason>", answer })
      await plugin.setup(h.ctx as never)
      await expect(h.shell("echo hi")).rejects.toMatchObject(said)
      expect(h.ran).toEqual([])
    }
  })

  test("the reviewer reads nothing the sandbox keeps unreadable", async () => {
    const replies = ['<read path="~/.claude/ide/x"/>', "<decision>allow</decision>"]
    const h = harness({ reply: async () => replies.shift()! })
    await plugin.setup(h.ctx as never)
    await h.shell("echo hi")
    expect(h.reviews[1]!.prompt).toContain('<result read="~/.claude/ide/x">\nNot read: this path is kept unreadable.\n</result>')
  })
})
