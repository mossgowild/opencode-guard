import { afterEach, expect, spyOn, test } from "bun:test"
import { Effect, Stream } from "effect"
import plugin from "../../src/index.ts"
import * as config from "../../src/config.ts"
import * as review from "../../src/autoreview/review.ts"
import { tempDir } from "../tmp.ts"

const spies: { mockRestore(): void }[] = []
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore() })

test("the actual plugin entry interrupts the host Effect, even though the Promise adapter ignores request options", async () => {
  const timeout = review.withTimeout
  spies.push(spyOn(config, "readConfigFile").mockImplementation(() => ({ sandbox: {}, autoReview: { enabled: true, model: "p/m", policy: ["read only"] } })), spyOn(review, "withTimeout").mockImplementation((run) => timeout(run, 20)))
  let interrupted = false
  let started = false
  let evaluate!: (event: unknown) => Effect.Effect<void>
  const registration = Effect.succeed({ dispose: Effect.void })
  const asked = Promise.withResolvers<any>()
  const unused: any = new Proxy(() => {}, { get: () => unused, apply: () => { throw new Error("Unexpected host operation") } })
  const host: any = new Proxy({
    app: { version: "2.1.2", channel: "latest" },
    location: { directory: tempDir("effect-runtime"), project: { directory: "/" } },
    options: {},
    shell: { hook: () => registration },
    tool: { hook: () => registration, transform: (callback: (editor: unknown) => void) => Effect.sync(() => { callback({ update: () => {} }); return { dispose: Effect.void } }) },
    permission: { hook: (_: string, callback: typeof evaluate) => Effect.sync(() => { evaluate = callback; return { dispose: Effect.void } }), assert: (input: unknown) => Effect.sync(() => { asked.resolve(input) }) },
    event: { subscribe: () => Stream.fromAsyncIterable((async function* () {
      const request = await asked.promise
      yield { id: "evt_asked", created: Date.now(), type: "permission.asked", data: { ...request, id: "per_cancel" } }
      yield { id: "evt_replied", created: Date.now(), type: "permission.replied", data: { sessionID: request.sessionID, requestID: "per_cancel", reply: "once" } }
    })(), (error) => error) },
    storage: { scan: () => Effect.succeed({ entries: [] }) },
    session: new Proxy({ context: () => Effect.succeed([{ type: "user", text: "read" }]) }, { get: (target, name) => name in target ? target[name as keyof typeof target] : unused }),
    generate: { text: () => Effect.sync(() => { started = true }).pipe(Effect.andThen(Effect.never), Effect.onInterrupt(() => Effect.sync(() => { interrupted = true }))) },
  }, { get: (target, name) => name in target ? target[name as keyof typeof target] : unused })
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* plugin.effect(host)
    yield* evaluate({ sessionID: "ses_test_cancellation", action: "edit", resources: ["/outside"], effect: "ask" })
  })))
  expect(started).toBe(true)
  expect(interrupted).toBe(true)
})
