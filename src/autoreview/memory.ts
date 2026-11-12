import type { Plugin } from "@opencode/plugin"

/**
 * Native clients require a save pattern to offer "always". The client shows it
 * after its own "always" label, whose language the plugin cannot see, so the
 * marker is fixed English like the card's `Auto review:` line. This reserved,
 * literal resource represents review memory, never a tool's real resources.
 * Even an actual request for it must still ask (see the evaluate hook).
 */
const PATTERN = "auto review consent"

export const rememberPattern = (): string => PATTERN
export const isRememberPattern = (resource: string): boolean => resource === PATTERN
export const memoryPrefix = (sessionID: string): string => `autoReview:always:${sessionID}:`

/** Each receipt has its own key, so concurrent answers cannot overwrite one another. */
export async function rememberedPermissions(storage: Plugin.Context["storage"], sessionID: string, signal: AbortSignal): Promise<unknown[]> {
  const entries: unknown[] = []
  let after: string | undefined
  do {
    signal.throwIfAborted()
    const page = await storage.scan({ prefix: memoryPrefix(sessionID), ...(after && { after }), limit: 100 })
    entries.push(...page.entries.map((entry) => entry.value))
    after = page.next
  } while (after)
  signal.throwIfAborted()
  return entries
}
