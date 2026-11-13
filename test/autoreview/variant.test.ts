import { afterEach, expect, spyOn, test } from "bun:test"
import { Effect, Stream } from "effect"
import plugin from "../../src/index.ts"
import * as config from "../../src/config.ts"
import { tempDir } from "../tmp.ts"

const spies: { mockRestore(): void }[] = []
afterEach(() => { for (const spy of spies.splice(0)) spy.mockRestore() })

test("the actual plugin entry asks OpenCode with the configured variant, built rather than decoded", async () => {
  spies.push(spyOn(config, "readConfigFile").mockImplementation(() => ({ sandbox: {}, autoReview: { enabled: true, model: "p/m", variant: "high", policy: ["read only"] } })))
  let asked: unknown
  let evaluate!: (event: unknown) => Effect.Effect<void>
  const registration = Effect.succeed({ dispose: Effect.void })
  const unused: any = new Proxy(() => {}, { get: () => unused, apply: () => { throw new Error("Unexpected host operation") } })
  const host: any = new Proxy({
    app: { version: "2.1.2", channel: "latest" },
    location: { directory: tempDir("effect-variant"), project: { directory: "/" } },
    options: {},
    shell: { hook: () => registration },
    tool: { hook: () => registration, transform: (callback: (editor: unknown) => void) => Effect.sync(() => { callback({ update: () => {} }); return { dispose: Effect.void } }) },
    permission: { hook: (_: string, callback: typeof evaluate) => Effect.sync(() => { evaluate = callback; return { dispose: Effect.void } }), assert: () => Effect.succeed(undefined) },
    event: { subscribe: () => Stream.empty },
    storage: { scan: () => Effect.succeed({ entries: [] }) },
    session: new Proxy({ context: () => Effect.succeed([{ type: "user", text: "read" }]) }, { get: (target, name) => name in target ? target[name as keyof typeof target] : unused }),
    generate: { text: (input: { model: unknown }) => Effect.sync(() => { asked = input.model }).pipe(Effect.andThen(Effect.succeed({ text: "<decision>allow</decision>" }))) },
  }, { get: (target, name) => name in target ? target[name as keyof typeof target] : unused })
  await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    yield* plugin.effect(host)
    yield* evaluate({ sessionID: "ses_variant", action: "edit", resources: ["/outside"], effect: "ask" })
  })))
  expect(asked).toMatchObject({ providerID: "p", id: "m", variant: "high" })
})
