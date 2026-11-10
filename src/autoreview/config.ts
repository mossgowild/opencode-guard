import { homedir } from "node:os"

/** "provider/model", where the model ID may itself contain slashes, and the model's variant when one is set. */
export interface ModelRef {
  readonly providerID: string
  readonly id: string
  readonly variant?: string
}

/** The autoReview section: the model that reviews a request before it prompts, and the user's rules it reviews under. */
export interface AutoReviewConfig {
  readonly model: ModelRef
  /** The user's rules, its lines joined. */
  readonly policy: string
  /** True for a shell command the user has declared to speak for them: what it prints are the user's answers. */
  readonly answerSource: (command: string) => boolean
  /** Structured answers returned by tools the user explicitly trusts. */
  readonly toolAnswers: readonly ToolAnswerSource[]
  /** Messages the user explicitly trusts to carry their answers, as an interface writes them. */
  readonly messageAnswers: readonly MessageAnswerSource[]
}

/** A synthetic message whose metadata carries `message`: an interface wrote it when the user answered. */
export interface MessageAnswerSource {
  readonly message: string
}

export interface ToolAnswerSource {
  readonly tool: string
  /** Dot-separated path in the tool's JSON result, containing an answered receipt. */
  readonly answerPath: string
  /** Required values at dot-separated paths in the tool's input. */
  readonly when?: Readonly<Record<string, string | number | boolean>>
}

export function atPath(value: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((item, key) => typeof item === "object" && item !== null && Object.hasOwn(item, key) ? (item as Record<string, unknown>)[key] : undefined, value)
}

function toolAnswerSource(value: unknown): value is ToolAnswerSource {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const { tool, answerPath, when } = value as Record<string, unknown>
  const path = (value: unknown) => typeof value === "string" && /^[\w-]+(?:\.[\w-]+)*$/.test(value)
  return typeof tool === "string" && /^[\w.-]+$/.test(tool) && path(answerPath) && (when === undefined || typeof when === "object" && when !== null && !Array.isArray(when) && Object.entries(when).every(([key, value]) => path(key) && ["string", "number", "boolean"].includes(typeof value)))
}

/** A message answer source names exactly one metadata key; the message's own words carry the answer. */
function messageAnswerSource(value: unknown): value is MessageAnswerSource {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  const { message, ...rest } = value as Record<string, unknown>
  return Object.keys(rest).length === 0 && typeof message === "string" && /^[\w-]+$/.test(message)
}

/** Characters that join, redirect or expand commands; a wildcard never matches them, so a matching command is that one program run alone. */
const CONTROL = ";&|<>$`(){}\\\\\\n\\r"

/** A word's leading `~/` as the home directory, in a pattern or a command alike. */
const expandHome = (text: string, home: string) => text.replace(/(^|\s)~(?=\/)/g, `$1${home}`)

/**
 * Whether a command matches one of the patterns: the whole command, trimmed,
 * where `*` stands for any run of characters other than those that join,
 * redirect or expand commands, and a word starting `~/` starts in the home
 * directory.
 */
export function commandMatcher(patterns: readonly string[], home = homedir()): (command: string) => boolean {
  const regexes = patterns.map(
    (pattern) =>
      new RegExp(
        `^${expandHome(pattern.trim(), home)
          .split("*")
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
          .join(`[^${CONTROL}]*`)}$`,
      ),
  )
  return (command) => {
    const text = expandHome(command.trim(), home)
    return regexes.some((regex) => regex.test(text))
  }
}

/** The section as read from the config file, or undefined when it is off; throws when it is on but unusable, so callers ask as before. */
export function loadAutoReview(autoReview: unknown): AutoReviewConfig | undefined {
  if (autoReview === undefined) return undefined
  if (typeof autoReview !== "object" || autoReview === null || Array.isArray(autoReview)) throw new Error("autoReview must be an object")
  const { enabled, model, variant, policy, answerSources } = autoReview as Record<string, unknown>
  if (enabled !== true) return undefined
  if (typeof model !== "string" || !/^[^/]+\/.+/.test(model)) throw new Error('autoReview.model must look like "provider/model"')
  if (variant !== undefined && (typeof variant !== "string" || variant === "")) throw new Error("autoReview.variant must be a variant name")
  if (!Array.isArray(policy) || policy.length === 0 || !policy.every((line) => typeof line === "string")) throw new Error("autoReview.policy must be a list of lines")
  if (answerSources !== undefined && (!Array.isArray(answerSources) || !answerSources.every((source) => typeof source === "string" ? source.trim() !== "" : toolAnswerSource(source) || messageAnswerSource(source)))) {
    throw new Error("autoReview.answerSources must be a list of command patterns, tool answer sources or message answer sources")
  }
  const slash = model.indexOf("/")
  return {
    model: { providerID: model.slice(0, slash), id: model.slice(slash + 1), ...(variant !== undefined && { variant }) },
    policy: policy.join("\n"),
    answerSource: commandMatcher((answerSources as unknown[] | undefined ?? []).filter((source): source is string => typeof source === "string")),
    toolAnswers: (answerSources as unknown[] | undefined ?? []).filter(toolAnswerSource),
    messageAnswers: (answerSources as unknown[] | undefined ?? []).filter(messageAnswerSource),
  }
}
