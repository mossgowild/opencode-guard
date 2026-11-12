# opencode-guard

English | [简体中文](README.zh-CN.md)

An OpenCode 2 plugin (macOS, OpenCode 2.0.32 or later) that runs OpenCode's shell commands in Claude Code's own sandbox ([sandbox-runtime](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime)), configured by the `sandbox` section of the plugin's own config file, written like the `sandbox` section of Claude Code's settings; the plugin never reads Claude's settings. Anything beyond the sandbox is left to OpenCode's own `permissions`, which should prompt for it. Two modules that know nothing of each other do this: the sandbox (`src/sandbox`: the first two items below) and auto review (`src/autoreview`: the third); `src/index.ts` wires them together.

- **Sandbox**: every shell command (the model's and the user's) is wrapped by sandbox-runtime with the `sandbox` section, re-read for each command, plus the session's directory as writable and OpenCode's project config in it (`.opencode/`, `opencode.json`, `opencode.jsonc`) as read-only: a project plugin written there would run in later sessions and could replace the sandbox. It also keeps what Claude Code's own sandbox keeps on top of the settings: Claude's configuration in the session's directory and every directory above it up to home (`.claude/settings.json`, `.claude/skills`, `.claude/hooks`, `.mcp.json` and the like) and its state under `~/.claude` are read-only, and the credentials there (`~/.claude/ide`, `seed-admin`, `bridge-spawn`) are unreadable; git hooks and config, shell startup files and the like are read-only as in Claude Code. Without `allowedDomains` in the `network` section the network is unrestricted: no proxy, every connection (SSH and other raw TCP included) is allowed. With it, network goes through sandbox-runtime's proxy: `deniedDomains` are denied, everything else is allowed, and connections that ignore the proxy fail. The plugin swaps the shell for `bin/sandboxed-shell`, a script shipped with it that runs the wrapped command, passed in the environment, so the command stays as written: OpenCode always runs `[shell, "-c", command]`, and its own permission check, the titles of background commands and the notices to the agent all show that command. If no sandbox can be built (no `sandbox` section, invalid settings), the command is refused.
- **Escape**: for a command the sandbox blocks, the shell tool gets two more fields, `unsandboxed` and `explanation`, as Claude Code's Bash has `dangerouslyDisableSandbox`. What the sandbox allows and when to leave it is in the `unsandboxed` field's own description: OpenCode sets the shell tool's description anew for each request, so text added to it never reaches the agent. The plugin adds them to the tool's Effect input with `mapFields`, from existing fields described anew, so they come from OpenCode's own Effect; an input it does not know stays as it is, and the agent then has no way out of the sandbox. OpenCode gives the `execute.before` hook the input as the agent sent it, before it decodes it, so the plugin takes both fields out there and the shell tool never sees them. With `unsandboxed: true` the agent must give an explanation: one or two plain sentences in the user's language that say what the command is for, why it has to run outside the sandbox, and what it writes, deletes, connects to, starts or stops there, or that it is read-only; without one the user is not asked, nothing runs and the call fails saying why. The plugin asks there, not in the shell tool's own permission check, which the shell tool skips for a command it cannot split into commands. It asks as OpenCode's shell does, under the action `shell`, with the command's parts as resources, split by OpenCode's own parser (`ShellParse.scan` from `@opencode/core`, pinned to OpenCode's version, loaded on first use; the whole command is the one part when that finds none or fails, where OpenCode would not ask), and the call's input (`command`, the `workdir` given, `unsandboxed: true`) in `metadata.input` for whatever reviews the request. The plugin's permission hook puts the explanation, as written, into the prompt's message, shown above it. It always asks, whatever the rules say for `shell`: only a rule denying the command denies it, and no session rule skips the question. Who answers is not the sandbox's concern: OpenCode's prompt, or auto review when it is on. The request carries no `save`, so the prompt offers no "always allow". A denial by a rule, or the user declining with a word, fails the call with that message; declined without a word, the call fails with OpenCode's own error, which ends the agent's step, as OpenCode's own prompts do. Once allowed, the command is an ordinary shell call: in the foreground or, with `background`, in the background, listed with OpenCode's other background commands and reported to the agent when it ends; interrupting the session kills it. OpenCode's shell hook sees only a command and its directory, not the call it came from, so the plugin puts a one-time random token on a comment line above the command; the hook runs the command unwrapped only when the token is one the plugin handed out and has not seen used, and removes the line first, so what OpenCode runs, lists and reports is the command without it. The token alone is the pass, not the command: plugins whose `execute.before` hooks come later in the same call may rewrite the command below the line (RTK turns `ls` into `rtk ls`), and only that call's input carries the token. The session keeps the call as the agent sent it. A token is good once; any other command with such a line, forged or replayed, runs sandboxed with the line in it. The tokens handed out are kept for the process, not for one load of the plugin: OpenCode reloads the plugin while calls are in flight, and a token the old load granted is taken by the new one's shell hook.
- **What the sandbox blocked**: after a sandboxed shell call ends, what Seatbelt denied that command goes after its output in a `<sandbox_violations>` block, with a line on how to leave the sandbox, as Claude Code does; the `unsandboxed` field's description says what a sandbox block looks like, to retry with it rather than ask first, and to tell the user instead when what was blocked has nothing to do with the task. The lines are the kernel's own denials, not a guess from the output, less the system queries every command is denied (`sysctl-read`, `system-info`). sandbox-runtime tags each command's denials in the system log with an id the plugin gives it; the plugin reads them with its own `log stream`, one per process, every line, because sandbox-runtime's monitor keeps only the first denial of each chunk the log writes and drops the rest on a busy machine. A shell between the plugin and `log stream` stops it when OpenCode ends, killed outright included. The log usually arrives within 25 ms of the command's exit; a failed command whose output says it was refused something waits up to two seconds for it, other commands do not wait. A command moved to the background is left as it is.
- **Auto review**: when enabled, takes over every permission request that would prompt, including sandbox escapes; when disabled, leaves them to OpenCode. A model uses `generate.text` to review the latest action under the user's `policy`, with any model OpenCode lists, including `claude-code/…`. Its input includes AGENTS.md, the working and home directories, and a JSON-lines transcript: user messages, question answers with option descriptions, replies from programs, tools or interfaces declared in `answerSources`, and commands the user ran; agent prose and tool calls with their outcome, without treating tool output as consent; compaction identified as an agent-written summary. User entries are kept whole; other entries are cut to about 1,000 tokens and kept newest first within about 20,000. In a subagent's session, its task counts as the user's message, as in Claude. The reviewer may request `<read path="…"/>` (with `offset` and `limit`) or `<list path="…"/>`: five lookups per round, about 2,000 tokens each, three rounds. Paths are resolved through symlinks; binary and sandbox-unreadable files are excluded because lookup results go to the model provider. Only a complete `<block>no</block>` approves the action, adding `Auto-approved` above its output. A block, failure or no verdict within 60 seconds raises a replacement prompt with the same action, resources and details and `Auto review: <reason>`. On T3 Code, whose approval card draws only the request's resources and no message, the replacement request adds the message as a final resource line, so the agent's reason and the review line show under the command or path; the remembered receipt keeps only the real targets. T3 is recognized by the per-thread `t3-code-*` MCP server it adds. Under T3, only a thread in T3's Auto mode is reviewed: T3 writes the same ask rules for Auto and Supervised, so this review is what Auto means for OpenCode there; every other mode, and a mode that cannot be read, leaves the request to T3's own prompt, with one log line per session when the mode cannot be read. Its `opencode-guard.stand-in` marker prevents repeated review. Allow once approves the action; rejection with feedback returns that feedback to the agent; plain rejection preserves OpenCode's error, ending the agent's step.
- **Remembered permission decisions**: with auto review enabled, both OpenChamber and OpenCode's TUI offer their native **Always allow** option. Selecting it records the actual reply, operation, targets and card content for later reviews in the current session. This is standing consent for similar operations on approved targets within the same task, not just a replay of the original patch or command. Different code lines, parameters or implementation details alone do not require fresh consent. Each request still gets reviewed for actual targets and effects: new targets, unrelated tasks, deletion, secret disclosure, unapproved publishing steps and later revocations are not covered by that consent. Memory survives compaction and reloads; another session cannot use it. Stored receipts remain intact; injection identifies the old card message as context from before the user's approval, so an earlier lack-of-consent reason cannot override it. Allow once, rejection and automatic approval add no standing consent. Replacement requests save only the literal marker `auto review consent`, never the original wildcard or real resources. OpenChamber shows **Always: auto review consent**; the TUI keeps its native option. The card body carries only the agent's explanation and the review's reason. OpenCode retains the marker; actual decisions live in the plugin's session storage. The marker grants no access to real resources; requests naming the marker itself still ask or get reviewed. Sandbox escapes offer no Always allow without auto review. Remembered content goes to the review model and may contain commands, paths or patches.
- **Languages**: the plugin's own words for the user (`Auto-approved`, `Auto review: <reason>`) are English; what the agent and the review model write follows the chat: the tool asks the agent for its explanation in the user's language, and the reviewer gives its reason in the language of the user's messages. The save marker is fixed English (`auto review consent`). Text only models read (tool descriptions, what goes back to the agent, the sandbox's errors) stays English.

## Files

| Path | What |
|---|---|
| `~/.config/opencode/opencode-guard.json` | `sandbox`: as in Claude Code's settings. `autoReview` (optional): see below |

Only the session's own directory is writable as the workspace, not OpenCode's project directory: that is the enclosing git root, which can be far wider.

To share that writable scope with `edit`, `write` and `patch`, set `sandbox.autoAllowEditInWritablePaths` to `true` in `opencode-guard.json` (default: `false`). Keep paths in `sandbox.filesystem.allowWrite` and `denyWrite`; no duplicate `edit` allowlist is needed. The plugin re-reads the setting for each request. When OpenCode would ask, it skips both the card and the review model only if every affected file resolves inside the effective writable scope, outside explicit and built-in write protections. A configured OpenCode `deny` still denies. Mixed patches, invalid settings, unresolved links, hard-linked files and paths outside the scope keep their existing permission handling. Existing OpenCode `allow` decisions are unchanged. This is a permission shortcut; file tools do not run inside the OS sandbox.

```json
"sandbox": {
  "autoAllowEditInWritablePaths": true,
  "filesystem": {
    "allowWrite": ["/tmp"],
    "denyWrite": ["/tmp/keep-read-only"]
  }
}
```

The example shows only the relevant fields; retain the rest of your sandbox settings. Matching uses the pinned sandbox runtime's macOS path rules, resolves symbolic links and existing parents of new files, and checks all source and destination paths supplied by a patch. Only explicitly configured writable paths plus the session's workspace participate; the runtime's extra system paths are not added to this shortcut.

Load the plugin as a directory in an OpenCode plugin directory, `~/.config/opencode/plugins/opencode-guard/`, with two one-line forwarders: `index.ts` for the server and `tui.tsx` for the terminal.

```js
// index.ts
export { default } from "/Users/<you>/code/opencode-guard/src/index.ts"
// tui.tsx
export { default } from "/Users/<you>/code/opencode-guard/src/tui.tsx"
```

OpenCode's terminal prompt for a shell request shows the command but not the request's message, so the terminal half (`src/tui.tsx`) draws the agent's explanation for leaving the sandbox right above the prompt, in the prompt's colors and edge, until the request is answered. OpenChamber shows the message itself.

`autoReview`, all of it read for each request, so edits apply at once; when it is off, requests prompt as OpenCode's own; when it is on but cannot be used, a request that would prompt goes to the plugin's own prompt without a review:

```json
"autoReview": {
  "enabled": true,
  "model": "magpie/claude/claude-haiku-5-5",
  "policy": ["## The user's write scope", "1. …", "…"]
}
```

`model` is `<provider>/<model ID>` as OpenCode lists it. `variant`, optional, is one of that model's variants (such as `"high"`), as OpenCode's own `variant` beside an agent's `model`; without it the model's default is used. `policy` is the user's rules, one string per line: the reviewer allows what they let go ahead and asks for the rest. `answerSources`, optional, lists the commands that speak for the user, such as a script that serves a question page and prints the answers given on it (`"bun ~/tools/ask.ts *"`). Tool output is never shown to the reviewer, as it is the agent's program talking. The output of a shell call that matches one of these patterns and exits with code 0 is the exception: it goes into the transcript as the user's answer, cut to about 4,000 tokens. For a background call, the output comes from the message OpenCode adds when the call ends. A pattern must match the whole command. `*` stands for any run of characters except those that join, redirect or expand commands (`;&|<>$`, backquotes, parentheses, braces, backslashes, newlines), so a matching command is that one program run alone. A word starting `~/` starts in the home directory, in the pattern and in the command alike. Declare only programs the agent cannot change.

`answerSources` also accepts explicitly trusted tools that return structured user answers, alongside the existing command patterns. For example, to include answers submitted on OpenChamber question cards:

```json
"answerSources": [
  "bun ~/tools/ask.ts *",
  {
    "tool": "openchamber_render",
    "answerPath": "data.answer",
    "when": { "parameters.awaitAnswer": true }
  }
]
```

`tool` matches the exact tool name stored in the session. `answerPath` is a dot-separated path in its JSON result; optional `when` entries require exact values at dot-separated paths in the tool's input. The call must complete successfully and its receipt must contain `answered: true` and a nonempty `summary` or `data`. The agent-written question and options are kept separate from the user's choices and notes, each cut to about 4,000 tokens. Rendering without an answer, a reply sent in chat instead, failed calls and ordinary tool output carry no consent. This mechanism is configured, with no product-specific tool names in the implementation.

A third kind of source covers answers given on cards or pages the chat interface draws itself. Such an interface usually writes no user message: it adds a `synthetic` message whose text holds the answer and whose `metadata` names the interface under a key. Those messages were dropped, so the reviewer saw only the question and read a click as mere curiosity. `answerSources` accepts `{ "message": "<metadata key>" }`: a `synthetic` message carrying that key, with nonempty text, becomes the user's entry, cut to about 4,000 tokens and marked with the key it came from; the question and button labels inside stay the interface's, the pick is the user's. Undeclared keys and empty text are still dropped. For example, next to the entries above:

```json
{ "message": "openchamberUiBlockAnswer" }
```

The implementation knows only the keys you declare, not which interface wrote them. An agent able to call OpenCode's API could write such a message itself, the same deliberate forgery as answering a question tool on the user's behalf; keep declared keys few and specific.

One 60-second deadline covers the entire review, cancels the actual model request and prevents further lookups or calls. Only a complete, single English protocol verdict is accepted; translated control words, examples or mixed verdicts get one format correction before the request is left to the user. The sandbox's actual writable and denied paths, and process ownership checked against OpenCode lifecycle events and live ancestry, are supplied as facts; the user's authorization rules still apply.

The log is `$XDG_STATE_HOME/opencode-guard/reviews.jsonl` (default `~/.local/state/…`). A `type: "review"` entry records the outcome, actual call count, repairs, per-call timing and prompt size, lookups, truncation counts, working directory, and code, policy and OpenCode versions. A request sent to a permission card also gets a `type: "permission"` entry with its final answer and feedback, linked by `reviewID`. Count only `review` entries when measuring reviews; old entries without `type` are reviews too. Full prompts are not logged; resources and model replies may still contain secrets typed in a command.

Permission rules that go with it (`permissions` in `opencode.json`), so that only what the sandbox does not cover prompts: allow everything, then ask for edits outside the session's directory (OpenCode gives an edit there as an absolute path). A command run outside the sandbox always asks, without a rule:

```json
[
  { "action": "*", "resource": "*", "effect": "allow" },
  { "action": "edit", "resource": "/*", "effect": "ask" }
]
```

## Tests

`bun test` runs the unit tests; the ones that run the real sandbox are skipped inside another Seatbelt sandbox, since Seatbelt cannot nest. End-to-end checks need an `opencode serve` started outside any other sandbox for the same reason.

To uninstall, remove `~/.config/opencode/opencode-guard.json`, the plugin directory, and those permission rules.
