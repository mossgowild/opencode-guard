import type { Plugin } from "@opencode/plugin"
import type { Language } from "./i18n.ts"

/** Native clients require a save pattern to offer "always". These reserved,
 * literal resources represent review memory, never a tool's real resources.
 * Even an actual request for one must still ask (see the evaluate hook).
 */
const PATTERNS: Record<Language, string> = {
  en: "Allow",
  zh: "允许",
}

export const rememberPattern = (language: Language): string => PATTERNS[language]
export const isRememberPattern = (resource: string): boolean => [...Object.values(PATTERNS), "Auto approve task", "本任务自动同意", "Auto approve", "自动同意", "Auto review", "自动审查", "同意", "[review memory: current session]", "[审查记忆：当前会话]"].includes(resource)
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
