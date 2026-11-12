# opencode-guard

[English](README.md) | 简体中文

一个 OpenCode 2 插件（macOS，OpenCode 2.0.32 或更新）：把 OpenCode 的 shell 命令放进 Claude Code 自己的沙箱（[sandbox-runtime](https://www.npmjs.com/package/@anthropic-ai/sandbox-runtime)）里跑。沙箱按插件自己配置文件的 `sandbox` 段配置，写法与 Claude Code 设置里的 `sandbox` 段相同；插件从不读 Claude 的设置。沙箱管不到的事交给 OpenCode 自己的 `permissions`，由它弹卡片询问。这些由互不相关的两个模块做：沙箱（`src/sandbox`，下面前两条）和自动审查（`src/autoreview`，第三条），`src/index.ts` 把它们接在一起。

- **沙箱**：每条 shell 命令（模型的与用户的）都由 sandbox-runtime 按 `sandbox` 段包好再跑，每条命令都重读一遍配置；另把会话目录设为可写，会话目录里 OpenCode 的项目配置（`.opencode/`、`opencode.json`、`opencode.jsonc`）设为只读：写在那里的项目插件会在之后的会话里运行，能换掉沙箱。Claude Code 自己的沙箱在设置之外另加的保护也照加：会话目录以及它往上直到家目录的每一层里 Claude 的配置（`.claude/settings.json`、`.claude/skills`、`.claude/hooks`、`.mcp.json` 等）和 `~/.claude` 下的状态只读，那里的凭据（`~/.claude/ide`、`seed-admin`、`bridge-spawn`）不能读；git 钩子与配置、shell 启动文件等和 Claude Code 一样只读。`network` 段里不写 `allowedDomains` 时网络不受限：不走代理，一切连接（含 SSH 与其他裸 TCP）都放行。写了它，网络就走 sandbox-runtime 的代理：`deniedDomains` 照挡，其余放行，不认代理的连接连不上。插件把 shell 换成随插件提供的脚本 `bin/sandboxed-shell`，它执行经环境变量传来的、包好的命令，所以命令原文不动：OpenCode 起命令固定是 `[shell, "-c", command]`，它自己的许可判定、后台命令的标题、发给代理的通知显示的都是这条命令。沙箱建不起来（没有 `sandbox` 段、设置无效）时，命令被拒绝执行。
- **出沙箱**：为了跑被沙箱挡下的命令，shell 工具多了两个参数 `unsandboxed` 与 `explanation`，跟 Claude Code 的 Bash 有 `dangerouslyDisableSandbox` 一样。沙箱放行什么、什么时候出沙箱，写在 `unsandboxed` 字段自己的说明里：OpenCode 每次请求都重设 shell 工具的说明，加在那里的字到不了代理。插件用 `mapFields` 把它们加进工具的 Effect 参数格式，两个字段由原有字段改说明得来，与 OpenCode 用的是同一份 Effect；参数格式认不出时原样不动，代理也就出不了沙箱。OpenCode 先把代理给的原始入参交给 `execute.before` 钩子、再解码，插件在那里把两个字段取走，shell 工具本身看不到它们。带 `unsandboxed: true` 时代理必须给一段说明：用用户的语言写一两句话，讲清命令做什么、为什么要出沙箱、在沙箱外写或删什么、连什么、起停什么，或者说明它只读；没有说明就不问用户、不运行，调用报错并说明原因。插件在这里发询问，而不靠 shell 自己的许可判定：shell 拆不出子命令时不做判定。询问照 OpenCode 自己的 shell 那样发：动作是 `shell`，资源是用 OpenCode 自己的解析器拆开的各段（`@opencode/core` 的 `ShellParse.scan`，版本钉成 OpenCode 的，第一次用时才载入；拆不出或解析失败时整条命令算一段，这种情况 OpenCode 自己不问），这次调用的入参（`command`、代理给了的 `workdir`、`unsandboxed: true`）放在 `metadata.input` 里，供审查用。插件的许可钩子把说明原样写进卡片顶上的 message。不论规则对 `shell` 怎么写，一律问：只有规则拒绝这条命令时照样拒绝，会话级的规则也跳不过这一问。谁来回答不归沙箱管：OpenCode 的卡片，或者开着的自动审查。请求不带 `save`，所以卡片没有“始终允许”。被规则拒绝、或用户附了话再拒绝，这次调用就带着那句话报错；用户直接拒绝时，调用带着 OpenCode 自己的错误失败，代理这一步停下，跟 OpenCode 自己的卡片一样。允许之后它就是一次普通的 shell 调用：前台跑，或带 `background` 在后台跑、列进 OpenCode 的后台命令、结束时通知代理；打断会话会结束它。OpenCode 的 shell 钩子只看得到命令和目录，看不到来自哪次调用，所以插件在命令上方加一行带一次性随机令牌的注释；钩子只在令牌是插件发出、还没用过时才不套沙箱运行，并先去掉这一行，所以 OpenCode 运行、列出、报告的都是不带这一行的命令。令牌本身就是通行证、不认命令：同一次调用里排在后面的插件钩子（`execute.before`）可能改写这一行下面的命令（RTK 把 `ls` 改成 `rtk ls`），而令牌只出现在这次调用的入参里。会话里记的是代理发来的原样调用。令牌只能用一次；别的带这种行的命令（伪造的、重放的）都带着这一行在沙箱里跑。发出的令牌记在进程里，不记在插件的某一次加载里：OpenCode 会在调用途中热重载插件，旧加载发的令牌由新加载的 shell 钩子来收。
- **自动审查**：开着时，接管所有本来要弹卡片的许可请求，沙箱出沙箱的也算；关着时交给 OpenCode。模型通过 `generate.text` 按用户的 `policy` 审查最新动作，支持 OpenCode 列出的模型，包括 `claude-code/…`。输入有 `AGENTS.md`、工作目录与家目录，以及按 JSON 行排列的会话记录：用户消息、提问答案（含选项说明）、`answerSources` 声明的程序、工具或界面答复、用户直接跑的命令；代理的话与工具调用及其结果状态，工具输出不作为授权；压缩摘要注明由代理写成。用户的内容保留，其他行各截到约 1,000 token，在约 20,000 token 内从最新往前保留。子代理的任务说明照 Claude 的方式作为该会话的用户消息。模型可用 `<read path="…"/>`（支持 `offset`、`limit`）、`<list path="…"/>` 先查事实，每轮最多五项、每项约 2,000 token、最多三轮；路径先解链接，不读二进制或沙箱禁止读的文件，因为读取结果会交给模型提供方。只有完整的 `<block>no</block>` 放行，并在输出前加 `Auto-approved`；拦下、出错或 60 秒内没有结论时，插件代发同样动作、资源与详情的卡片，显示 `Auto review: <理由>`。T3 Code 的审批卡只画请求的 `resources`，不画 `message`，所以在 T3 里代发请求会把正文（代理的理由与 `Auto review: <理由>`）作为最后一段资源附在命令/路径下面，各占一行、不加空行；保存的回执仍只认真实目标。T3 靠它给每个线程加的 `t3-code-*` MCP 服务认出。在 T3 里只有线程处在 Auto 档才接管：T3 给 Auto 与 Supervised 写同一套“问”规则，所以 Auto 对 OpenCode 的含义由这次审查提供；其他档位、以及读不到的档位，都把请求留给 T3 自己的卡片，读不到时为每个会话记一行日志。`opencode-guard.stand-in` 标记自己的请求，避免重复审查。允许一次就放行；附话拒绝把话交回代理；直接拒绝保留 OpenCode 的错误，结束代理这一步。
- **始终允许的审查记忆**：自动审查开启时，OpenChamber 和 OpenCode 自带 TUI 的卡片都有原生“始终允许”。点击后，插件按真实回执把动作、目标与卡片内容存入当前会话的后续审查上下文；它是本任务内对已批准目标进行同类操作的持续授权，不限定到原补丁或命令，代码行、参数与实现细节变化本身不需要重新询问。每次仍核对实际目标与影响；新目标、不同任务、删除、秘密外传、未批准的发布步骤和后来撤销的授权不能据此放行。压缩、重载后保留，新会话不引用。原始回执不变，注入时把旧卡片说明标成用户同意之前的背景，旧的“没有授权”理由不能覆盖后来的同意。允许一次、拒绝和模型自动放行不会新增这种记忆。为兼容原生按钮，代发请求的 `save` 只含固定英文标记 `auto review consent`，不含原来的 `*` 或真实资源；OpenChamber 显示“始终：auto review consent”（英文界面为“Always: auto review consent”），TUI 保留原生选项。卡片正文只写代理的理由与审查意见，不再写授权范围。OpenCode 会保存标记记录，真实决定另存在插件的会话存储里。标记不放行真实资源；请求恰好把标记当资源时，也强制继续询问或审查。沙箱原始请求本身仍不提供“始终允许”，这项能力由自动审查接管。记忆的卡片内容会交给审查模型，可能包含命令、路径或补丁。
- **语言**：插件自己给用户看的字（`Auto-approved`、`Auto review:`）是英文；审查理由跟着聊天语言。工具要求代理用用户的语言写说明，审查者用用户消息的语言写理由。`save` 的标记固定英文 `auto review consent`。只给模型看的文字（工具说明、交回代理的话、沙箱的报错）保持英文。

## 文件

| 路径 | 内容 |
|---|---|
| `~/.config/opencode/opencode-guard.json` | `sandbox`：写法同 Claude Code 的设置。`autoReview`（可选）：见下 |

可写的工作区只有会话自己的目录，不是 OpenCode 的项目目录：后者是所在 git 仓库的根，可能大得多。

要让 `edit`、`write` 和 `patch` 共用这份可写范围，在 `opencode-guard.json` 中设置 `sandbox.autoAllowEditInWritablePaths: true`（默认关闭）。路径仍只写在 `sandbox.filesystem.allowWrite` 和 `denyWrite`，不必再维护一份 `edit` 放行名单。插件每次请求重读：OpenCode 判为“问”时，只有全部目标的真实路径都在有效可写范围内，且不在显式及内置拒写范围内，才跳过卡片和审查模型。OpenCode 明确配置的 `deny` 仍然拒绝。混合补丁、无效配置、无法解析的链接、硬链接文件及范围外路径沿用原有许可处理；原本已被 OpenCode 放行的请求也保持原判定。这是许可层的免审，文件工具仍未运行在系统沙箱中。

```json
"sandbox": {
  "autoAllowEditInWritablePaths": true,
  "filesystem": {
    "allowWrite": ["/tmp"],
    "denyWrite": ["/tmp/keep-read-only"]
  }
}
```

示例只展示相关字段，已有的其他沙箱设置照常保留。匹配复用已安装版本的沙箱库的 macOS 路径规则，解析符号链接和新文件已经存在的父目录；补丁提供的源路径、目标路径都要通过。免审范围只取显式配置的可写路径与会话目录，不额外加入沙箱库为命令运行开放的系统路径。

在 OpenCode 的插件目录里放一个目录来加载插件：`~/.config/opencode/plugins/opencode-guard/`，里面两个一行的转发文件，`index.ts` 给服务端，`tui.tsx` 给终端界面。

```js
// index.ts
export { default } from "/Users/<你>/code/opencode-guard/src/index.ts"
// tui.tsx
export { default } from "/Users/<你>/code/opencode-guard/src/tui.tsx"
```

OpenCode 终端界面的 shell 许可卡片只显示命令、不显示请求的 message，所以终端那一半（`src/tui.tsx`）把代理出沙箱的说明画在卡片正上方，用卡片自己的底色与左边框，请求答完就消失。OpenChamber 自己会显示 message。

`autoReview` 每次请求都整段重读，改了立刻生效；关着时请求照 OpenCode 原样弹卡片；开着却用不了时，本来要弹卡片的请求不经审查，直接由插件发卡片问：

```json
"autoReview": {
  "enabled": true,
  "model": "magpie/claude/claude-haiku-5-5",
  "policy": ["## The user's write scope", "1. …", "…"]
}
```

`model` 是 `<provider>/<模型 ID>`，照 OpenCode 列出的写。`variant` 可选，是该模型的一个变体（如 `"high"`），跟 OpenCode 自己 agent 配置里 `model` 旁的 `variant` 一样；不写就用模型默认。`policy` 是用户的规则，一行一个字符串：规则放行的，审查者放行，其余交给用户。`answerSources` 可选，列出代表用户作答的命令，比如一个起提问页、把页上的答案打印出来的脚本（`"bun ~/tools/ask.ts *"`）。工具输出一律不给审查者看，因为那是代理的程序说的话；例外是命中这些匹配式、以退出码 0 结束的 shell 调用，它的输出作为用户的答复写进会话记录，截到约 4,000 token。后台调用的输出，取它结束时 OpenCode 发来的那条消息。匹配式要对上整条命令。`*` 能对上任意一串字符，但不含连接、重定向、展开命令的字符（`;&|<>$`、反引号、括号、花括号、反斜杠、换行），所以命中的一定是那个程序单独跑。匹配式与命令里以 `~/` 开头的词都按家目录算。只声明代理改不了的程序。

`answerSources` 也可以声明返回结构化用户答复的工具，和上述命令匹配式混用。例如，把 OpenChamber 提问卡片的答案交给审查：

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

`tool` 精确匹配会话里的工具名；`answerPath` 是 JSON 结果中的点分路径；可选的 `when` 指定调用入参必须满足的点分路径和值。工具必须成功完成，返回的答案对象必须有 `answered: true`，并包含非空的 `summary` 或 `data`。代理写的题面和选项与用户的选择、备注分开呈现，分别截到约 4,000 token。只画页面、用户改在聊天里答、调用失败或普通工具返回的文字，都不会被当作用户授权。该机制按配置工作，不依赖特定产品。

第三种来源管的是聊天界面自己画的卡片或页面上的答案。这类界面通常不写用户消息，而是加一条 `synthetic` 消息：正文是答案，`metadata` 里用一个键记下是哪个界面写的。这种消息原先被整条丢掉，审查者只看到题目，会把一次点选读成只是好奇。`answerSources` 接受 `{ "message": "<metadata 里的键>" }`：带这个键、正文非空的 `synthetic` 消息记成用户的话，截到约 4,000 token，并标明键名；正文里的题目与按钮字样仍算界面的，选中的那项算用户的。没声明的键与空正文照旧丢掉。例如与上面的条目并列：

```json
{ "message": "openchamberUiBlockAnswer" }
```

实现只知道你声明的键，不知道是哪个界面写的。能调 OpenCode 接口的代理可以自己写一条这样的消息，跟它替用户答 `question` 工具同属故意作弊；声明的键越少越具体越好。

审查的整个流程共用 60 秒时限，超时会取消实际模型请求，并停止后续读取和调用。结论只接受完整、唯一的英文协议标签；中文控制词、示例或混合结论会触发一次格式纠正，仍无有效结论则询问用户。实际可写范围、禁写范围和经 OpenCode 生命周期与进程祖先核实的归属只作为事实供审查使用，已有的授权规则照常适用。

审查日志在 `$XDG_STATE_HOME/opencode-guard/reviews.jsonl`（默认 `~/.local/state/…`）。`type: "review"` 记录审查结果、调用次数、格式纠正、逐轮耗时与提示词长度、读取目标、截断数量、工作目录和代码、规则及 OpenCode 版本；转交卡片的请求另写一条 `type: "permission"`，用同一个 `reviewID` 关联最终答复和附言。统计审查次数时只数 `review`，旧记录没有 `type` 时照旧算审查。日志不保存整份提示词；资源和模型原话可能带命令中的敏感信息。

配套的许可规则（`opencode.json` 的 `permissions`），只让沙箱管不到的事弹卡片：先全部放行，再让会话目录以外的改动（OpenCode 给这类改动的是绝对路径）询问。出沙箱的命令不用规则，一律询问：

```json
[
  { "action": "*", "resource": "*", "effect": "allow" },
  { "action": "edit", "resource": "/*", "effect": "ask" }
]
```

## 测试

`bun test` 跑单元测试；跑真实沙箱的那几个在另一层 Seatbelt 沙箱里会跳过，因为 Seatbelt 不能嵌套。端到端的检查同理，要在任何沙箱之外起 `opencode serve`。

卸载时删掉 `~/.config/opencode/opencode-guard.json`、插件目录与那几条许可规则。
