# 技术栈

本文记录已确认的技术选择及其边界。技术服务产品目标，不定义 Story Language；框架发生变化时，Story Artifact、领域 API 和 Eval 语义应保持稳定。

桌面与 CLI 复用 Runtime，执行选择见 [ADR-0043](adr/0043-pi-durable.md)，桌面目标见 [ADR-0011](adr/0011-desktop-product-and-autonomous-runtime.md)。

## 1. 技术选择

| 层 | 技术 | 用途 |
| --- | --- | --- |
| Runtime | Node.js 24；Electron 内置 Node 需实测兼容 | 桌面与 CLI 共享 TypeScript Runtime；桌面在主进程内运行 |
| Language | TypeScript 7，strict | 业务代码、协议、项目引用和测试类型检查。工作台 ESLint 使用 Babel 的 TypeScript / JSX 解析器，类型检查统一交给 tsc |
| Schema | TypeBox 1.x | Story Language、能力输入输出和 HTTP schema |
| Monorepo | npm 11 Workspaces | 少量 app/package 的直接管理；暂不引入 Turborepo/Nx |
| 工作台前端 | React 19 + Vite + TanStack Query + shadcn/ui + Streamdown（Markdown 渲染，含流式）+ CodeMirror 6（源码编辑与 merge 比较） | 桌面首先实现，后续 Cloud Web 复用作品编辑与复杂视图；正文、设计文档与 Agent 消息共用一条 Markdown 管线 |
| 基础 UI 控件 | shadcn/ui（`base-vega` 样式，底层原语是 Base UI；2026-10-06 由 Radix 换过来）+ Tailwind v4；已接入 `apps/workbench`（组件源码在 `src/components/ui`，由 shadcn CLI 生成后随仓库维护，`shadcn` 作开发依赖钉住版本并提供组件用到的 `shadcn/tailwind.css`） | 导航、按钮、表单、菜单、弹层与分栏基础；故事可视化和作品语义由 Suiming 负责。为什么换见下文 |
| AI 交互客户端 | AG-UI 官方客户端 `@ag-ui/client`（2026-10-05 起，替换 TanStack AI）；已接 typed IPC | 把 AG-UI 事件拼成消息、按运行生命周期校验整条流；只实现长连接的 `connect()`，不用它的 `run()` 与 HTTP 传输 |
| Desktop | Electron 45；首个工作台已实现 | 作者面向的本地界面；主进程直接运行 `packages/runtime`，渲染层经 typed IPC，不起 localhost HTTP |
| CLI | Commander + TypeBox-derived JSON schema | `suim` executable、host-agent commands、headless automation |
| Host integrations | Codex / Claude Code / Grok 原生 instructions、Skills 与 `suim --json` | 在现有 coding-agent 产品中直接创作同一个 Local Project |
| Local Canon | 作品目录的 git 仓（isomorphic-git）| `refs/suiming/canon` 是权威：revision = commit，快照 = tree，history = 祖先链 |
| Local Store | SQLite（Node `node:sqlite`） | Pi 持久对话与 Local 登记、事件分库保存 |
| 本地检索 | `@huggingface/tokenizers`、`onnxruntime-node` CPU 与可选 BGE 量化模型 | 本地编码、检索和按需精排。按作品分隔的 SQLite 只缓存可删除的向量 |
| 界面事件 | AG-UI 标准事件 + 类型化 Suiming 扩展；已替换旧事件词汇 | 一份持久事件契约，经进程内 subscription 与桌面 IPC 消费；不长期双写两套协议 |
| Model | `@earendil-works/pi-ai` | 多 provider 调用、tool calling、structured output 与 streaming |
| Agent Harness | `@earendil-works/pi-durable` | 唯一的模型与工具循环、子对话、请求投递、取消、重试和压缩 |
| Telemetry | OpenTelemetry；Langfuse 可选 | 模型与工具 trace、成本、延迟和辅助评分 |
| Test | Node.js test runner + `tsx`；Playwright 驱动真实 Electron | 领域与恢复测试、桌面 E2E 与真实创作验收 |
| Quality | Biome + TypeScript | 格式、lint 与类型检查 |

依赖采用 lockfile 固定实际版本，定期升级；本文只固定具有架构意义的主版本或技术家族。

## 2. 为什么选择这套组合

### TypeBox 机器边界

TypeBox 定义领域对象与命令的机器边界，CLI JSON 和桌面 typed IPC 共用 schema。内部 Agent 直接调用领域服务，不经过 CLI 或 HTTP。Cloud 旧实现与专属依赖已删除；未来启用时再评估传输技术。

### React + Vite + TanStack

作者端是对话、编辑、长运行、筛选、diff 和派生视图密集的应用，不以 SEO 为主。TanStack Query 管理经 typed IPC 读到的领域数据，Vite 保持构建和部署直接。导航不用路由库：打开了哪些标签、每个标签的后退记录、侧栏与选中对象都在 `WorkbenchState` 里，按作品存在本机；为什么删掉 TanStack Router 见下文「暂不引入」。

renderer 用 `@ag-ui/client` 管理对外消息（`apps/workbench/src/desktop-agent.ts` 的 `DesktopAgent` 只实现 `connect()`，事件来自 IPC 的只读 attach），Query 读取作品、版本、Review 和持久 session。Suiming 编写业务 activity / diff / Review 组件和 typed IPC 事件流；启动与恢复通过唯一命令，attach 只读。客户端的 stop / retry 不决定后台生命周期，也不因客户端限制改动领域语义。

**为什么从 Radix 换成 Base UI（2026-10-06）。**10-05 评估时决定暂不换，三条触发条件之一是「shadcn 不再给 Radix 出新组件」。实际撞上的是它的变体：shadcn 的样式改成「原语-样式」八种（`radix-vega`、`base-vega` 等），我们 `components.json` 里的旧样式 `new-york` 不在其中，8 月的新组件在 `new-york-v4` 下取不到（CLI 报 404）。迁样式迟早要做，顺带换原语只多一份替换工作，换成 Base UI（shadcn 7 月起的默认）就不必再迁第二次。作者定的原则是适配 Base UI 的行为与界面，而不是让它逐处复刻 Radix：浮层的退出动画恢复（Radix 下为连按两次 Esc 去掉的，Base UI 没有那个层栈问题，`model-picker.test.ts` 守着）、菜单勾选项点了不收起、对话框遮罩换成浅色加模糊，都用 Base UI 的默认；只在一致性与可访问性上改：单选菜单项点了就收起（它们都是「选一个就切过去」），视图切换用 RadioGroup 保住 radio 语义，提示补 `role="tooltip"`、关上立即消失。逐项的坑记在 [apps/workbench/AGENTS.md](../apps/workbench/AGENTS.md)。`cn` 仍用本地的 clsx + tailwind-merge，没跟着换成 shadcn 9 月的官方 `cn` 包：那是换类名合并引擎，和换原语是两件事，放在一起改出了样式差异分不清是谁引起的。

**为什么从 TanStack AI 换成 `@ag-ui/client`（2026-10-05）。**TanStack AI 在本仓只用来拼消息：`useChat` 的 `send` 抛错、`isLoading` 恒为 false，它还内嵌另一份 `@ag-ui/core`（0.1.1-canary），`bridge.ts` 靠一次类型强转把两边接起来。AG-UI 的 core 与 client 到了 1.0，换过来之后全链路只剩一份协议版本，拼消息用协议自带的那份逻辑。代价是多了 RxJS 等依赖、没有官方 React 层（自己写了 `useConversation`）；以及官方客户端按运行生命周期校验整条流，Runtime 因此改成每个事件都落在某次运行之内（新建 session 不再发 `suiming.session`，没跑过的对话快照为空，`run-event-stream.test.ts` 守着）。sdk 与 workbench 的 AG-UI 版本要一起升。

首期不采用 Next.js，也不依赖仍在演进的 TanStack Start 全栈层。未来营销站、公开 Reader 或需要 SSR 的产品入口独立评估，不能反向改变作者端领域 API。

产品与交互真源见[作者工作台设计](workbench-design.md)，参考 Langfuse 界面模式的边界在它的第 8 节。

### Electron 桌面与执行底座

Electron 是核心作者应用；`apps/desktop` 承载主进程 / preload，`apps/workbench` 承载首先用于桌面的共享 React 工作台。Runtime、Local Store、凭据与 session owner 位于主进程，renderer 经受限 typed IPC 调用同一命令目录；不建立 localhost server，不把 Node Runtime 放进 renderer。CPU 密集的纯计算可移出主线程，不复制运行状态机。

执行内核采用 Pi Durable。Pi Durable、pi-ai、pi-telemetry 和 chord 同步锁版本。角色、创作工具、讨论权限、用量可见性和作品事务由 Runtime 提供。升级要检查 SQLite 存储、取消、跨进程接续和真实模型用例。详见 [Harness 设计](harness-design.md)。

仓库使用单一 TypeScript 7.1.2 编译器。设计系统 lint 通过 `@babel/eslint-parser` 解析 TS / JSX，不加载第二份 TypeScript。AG-UI 1.0.8 依赖 RxJS 7.8.1，应用保持同版以共享 Observable 类型。

重载 renderer、关窗与退出时 turn 怎么收尾见 [Harness 设计](harness-design.md)第 11 节。打包须验证 Electron 内置 Node、`node:sqlite`、中文输入、长文本和退出恢复；先验收 macOS，再按平台实际验证声明支持。安装、升级、备份与导出属于产品交付，不能以开发服务器能打开代替。

### CLI

`suim` **无子命令时只打印用法**，不进入任何交互界面；`session send` 提供 headless Agent，其余领域子命令调用同一 application service。所有供 host adapter 使用的命令都提供版本化 JSON schema 与明确 exit code。

### Coding-agent integrations

Codex、Claude Code 和 Grok integrations 是薄的 host adapter，使用各平台原生的 instruction / Skill 机制，但不复制 Runtime、Story schema 或状态。adapter 告诉 host 如何读取 Story Language、直接编辑 Open Story Directory，以及何时调用 machine-readable 的 `suim --json`。具体平台文件布局可以随 host SDK 演进，稳定契约是当前 Story Language、capability schema 与 `suim --json` command schema。

host-native 模式使用 Codex / Claude Code / Grok 已配置的模型、凭据、会话和文件工具，不经 `pi-ai`，也不产生 Suiming-managed Session；文件变化只是 dirty candidate。`suim commit` 扫描实际 diff，Runtime 才在内部构造 ChangeSet 并提交 Local ProjectRevision。CLI 同时提供 Context、Search、Source、Design impact、Review 和 Release 等裸文件读写无法可靠替代的领域动作。用户也可以从 host 中显式调用 `suim session send`，此时切换为 Suiming Agent 与 model profile；它与 host 改的是同一份候选，两边不要同时大改同一部作品（[系统架构](architecture.md) 4.3）。

### AG-UI 与传输

界面事件用 AG-UI 标准消息、工具、Step / Activity 和交互生命周期承载通用事件，以 TypeBox 校验的 Suiming 扩展表达作品版本与持久 session 状态；标准 schema 复用上游，不手抄字段表。选它而不是继续自定义 RunEvent，也不是在 RunEvent 之外另建一层 AG-UI 投影：前者要自己维护通用协议、消息状态和界面集成，后者要长期维护两套事件词汇与映射；原生 AG-UI 加受校验的扩展只留一份界面事件契约，还能复用通用客户端。采用标准不消除业务定制，也不保证总成本一定低于自研。

事件契约与恢复规则（持久序号、先持久后发布、attach 只读、`threadId` / `runId` 的对应）见[系统架构](architecture.md) 6.5 与 [Harness 设计](harness-design.md)第 11 节。

### 本地语义检索

检索模型使用 [BGE-small-zh-v1.5](https://huggingface.co/BAAI/bge-small-zh-v1.5) 的 [ONNX 量化版](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)。安装脚本固定版本并校验模型与分词文件，推理仅读取本机资产。量化模型一次只编码一段，单次编码上限为 512 个分词 token。显式问题的词面检索保留全文。实测同一段在不同批次中合并推理可能产生不同向量，缓存复用会让隐藏后文影响可见前缀。缓存键含编码版本与内容，值校验键和向量。一笔只读事务取本轮所需向量，释放读锁后计算缺失值，分批写入。新建 SQLite 缓存使用普通表和 16 KiB 数据页，保留既有缓存布局。连接请求最多映射 64 MiB，命中仍逐行校验。进程中只复用上一次可见文档按内容生成的分块与倒排表。先截断再计算内容摘要。排序时重算当前可见范围内的稀有度与长度归一化，后文不能影响前缀。写作绑定复用前也逐项复核目录与设计等输入。用 `npm run eval:context -- --hybrid` 复核。

精排使用 [BGE-reranker-base](https://huggingface.co/BAAI/bge-reranker-base) 的[固定版 ONNX 权重与分词器](https://huggingface.co/Xenova/bge-reranker-base/tree/280bcc27a84e0b898c251e06fddb25171bd9b101)。模型本体约 279 MB，分词文件约 17 MB。两个模型共用离线安装、SHA-256 校验和推理模块，按需各开一个 CPU 会话。向量编码和精排共用首次加载模型时选定的并行度。最近一分钟平均负载达到可用逻辑核数时，每个模型最多用两个线程，否则最多用六个。多核机器至少给前台留一个逻辑核的余量。没有负载读数时沿用核数限制。精排以对应的问题和单个候选组成 XLM-R 句对，最多 512 个 token，预留四个特殊标记。超长输入先保留至多 380 个原文 token 的空间，问题超过剩余额度时保留首尾，原文用余量。精排只改变位置，返回的引文始终来自未改写的稿本。开关精排的回放用 `npm run eval:rerank`，见 [ADR-0045](adr/0045-local-reranker.md)。整条检索和写作取材用 `npm run eval:recall`，见[重构对照](validation/2026-12-27-story-recall/README.md)。加 `--holdout` 可纳入此前未作答案的章节，见[同书追加题与性能复测](validation/2026-12-27-evidence-fixes/README.md)。

### Local SQLite 与 Open Story Directory

本地使用 Node 自带的 `node:sqlite`。每个对话独占一份 Pi Durable 数据库。另一份 Local 数据库处理对话查找、工作台事件和单写协调。删除会话不影响已采用的版本。

Open Story Directory 是 Local Project 的 checkout，也是 repository-native integrations 的目录格式。外部工具可以直接修改它，Runtime 通过确定性扫描和内容 hash 计算 status / diff，经 Checker 后在内部生成 ChangeSet；外部工具不提交 ChangeSet schema。更新多文件 checkout 时使用 journal + 临时文件 + atomic rename，并在下次启动时恢复；SQLite transaction 与文件系统无法假装成一个跨介质事务。

`.suiming` 不属于开放作品格式，不随作品 export 导出；secret 只保存在用户级配置、环境变量或 OS credential store。作品目录本身就是 git 仓：ProjectRevision 是 `refs/suiming/canon` 上的 commit，作者或 host 自己的普通 commit 只是候选，进不了 Canon（[系统架构](architecture.md) 4.3）。

本地修改命令需要 project-scoped process lock；所有提交仍检查 baseRevision。文件枚举与 Open Story Package 使用同一个 story package codec：识别的 Artifact 进入 snapshot，`.suiming` / `.git` 和明确的仓库辅助文件不进入，Story Language 保留路径下的未知文件则报错，避免静默丢失。扫描拒绝 project root 外 symlink / path traversal。host 侧的 `rg` 只用于召回可读 checkout 内容，结果仍要回到已识别 artifact 才能作依据；Suiming Agent 没有 `rg`，搜索走 `searchStoryCandidate`。

Runtime 只实现当前 story package codec，不读取旧 `.suim`，也不提供 legacy importer。需要保留的开发期 fixture 和作品数据直接在仓库中一次性重写到当前格式；其余旧运行数据可以丢弃。

### OpenTelemetry + Langfuse

Suiming 直接使用 OpenTelemetry 埋点，现有 pi-telemetry 显式 TelemetryContext port 与 NOOP 保留，不引入 Agent framework integration。桌面与 CLI composition root 负责 SDK 与 exporter。每次进程内驱动使用有限 trace，模型、工具与 Checker 形成 span；恢复沿用同一个 Session / Task，以新 trace 关联，不能让跨重启的 Session 对应一个必须恢复的长 span。

Langfuse 是可选的 OpenTelemetry 后端，用于查看调用树、经数据策略允许的 Prompt 与响应、延迟、token、缓存、成本、错误和辅助 score。它帮助我们避免自建通用 trace UI，但可关闭、替换或自托管，故障不能影响创作和任务恢复。CLI 退出时调用有界 shutdown，由 SDK 导出已结束的 span 并关闭 provider，不再叠加两次等待；桌面主进程在 5 秒的退出窗口内为保存和观测收尾分配时间。执行存储保留恢复所需消息、准确调用绑定与 Context 引用、动作结果、权威用量和 trace 关联；数据归属见 Harness 设计。trace 可丢失，不能作为这些数据的唯一保存位置。

桌面主进程 → Workspace → Controller → Pi Durable → Gateway 全程接了观测。开发时从仓库根目录运行 `npm run dev:desktop`，启动脚本加载根 `.env`，已有进程环境优先；直接运行 Electron 需由启动环境提供配置。Langfuse keys 只留在主进程。OTLP 发送 v4 header，并向子 observation 传播 session、turn / Task 与 project 的可筛选关联字段。Review 归属父 Task；模型、工具与阶段提交 Checker 分别记录。缓存 token 按互斥分类上报，费用使用实际消息用量中的金额。默认不采集 prompt / 正文，通用异常仅记录类型；导出沿用 OTLP 默认超时与重试，退出等待单独有界；失败批次用脱敏原因、数量、耗时和 span / trace ID 定位，不记录异常原文或响应正文，不影响领域结果。验收见[Langfuse 检查与修复](validation/2026-09-11-langfuse-audit.md)。

Langfuse 的 Prompt、Dataset、Experiment 和 Score 不作为 Suiming 真源。故事专属 Eval 需要绑定完整 ProjectRevision、Context、候选、随机重复、paired blind result、作者修改和发布反馈，由 Suiming 保存；需要观察时可以把其 score 副本发送给 Langfuse。完整 Prompt、provider payload 和 stream event 不默认长期复制进 Local SQLite。

### `@earendil-works/pi-ai`

首期采用 `@earendil-works/pi-ai` 作为默认多 provider 调用层，文中简称 `pi-ai`。它直接使用 TypeBox，覆盖 OpenAI、Anthropic、Google、xAI、DeepSeek、MiniMax、Moonshot、Qwen、ZAI 和 OpenAI-compatible provider，并保留各 wire API 的类型化参数、thinking 流、严格 tool schema、prompt cache、usage 与原始 payload 调试能力。旧包名 `@mariozechner/pi-ai` 已 deprecated，不再作为依赖。

`pi-ai` 本身就是模型调用边界。Model Gateway 是 Suiming 的应用服务，不是另一套 provider 协议。边界固定为：

- `Model Gateway` 是 Suiming 的应用模块，负责模型选择、凭据、调用记录和失败分类；
- 每类模型任务显式选择稳定的 `modelProfileId`；静态配置把 profile 映射到 pi `Model`、provider-specific 参数与凭据引用，不建立自动 Router 或模型配置数据库；
- profile 是 `main`（对话用的根 Agent）、`reviewer`、`writer`、`source-reader`、`source-extractor` 与 `judge`（`model/config.ts` 的 `MODEL_PROFILE_IDS`）。只有 `main` 必须配置，其余省略时跟随这次对话的模型（作者没在输入框另选时就是 `main`；`rank` 这类不在对话里的调用用 `main`）；各 profile 可指向不同模型，也可共享同一 provider 和凭据；Langfuse 不是模型调用前置条件；
- Model Gateway 直接使用 pi-ai 的 `Model`、`Context` 和流式调用。Pi Durable 负责消息、工具声明的编排和执行。Suiming 提供角色、作品能力、参数校验和诊断。
- 模型选择在 turn 边界确认。每次新输入按当前角色和讨论权限安装扩展。每次模型调用由 Pi 组装上下文，模型调用和压缩使用同一网关。原始消息、交付和用量留在 Pi，详细观测通过 OpenTelemetry 输出。
- 工具参数与结果由 schema、Checker 和 tool contract 校验。模型可以按错误反馈修正，不能因调用出错而透明换模型或重复已确认的作品写入。
- 高杠杆任务使用 provider-specific `stream` / `complete` 参数；`streamSimple` / `completeSimple` 只用于确认不需要原生差异的调用；
- 长期上下文不靠 pi 的跨 provider thinking 转换交接，耐久的结论写回作品（不变量 8）。换模型只发生在 turn 边界，Session 的消息列表照常接着用，其中的 thinking 块由 pi-ai 按目标 provider 转换（[Harness 设计](harness-design.md)第 4 节）；
- 原始 provider payload、response id、usage、stop reason、thinking/tool 事件和错误进入可追溯 trace，但不进入 Story Canon。

若某项新模型能力无法由 `pi-ai` 无损表达，依次尝试 provider-specific API 和 custom provider；仍有缺口时先用固定输入做官方 SDK 对照测试，确认存在质量或可重放差异后，再在 Model Gateway 内局部接入。只有形成两个需要长期互换的完整实现时，才按真实差异抽取调用接口。不得因假设未来替换而预先维护平行协议或官方 SDK adapter。不采用 Mastra、LangChain 或其他通用 Agent framework。

### 本地配置与凭据

本地产品以 `~/.suiming/config.toml` 作为人类可编辑的用户级配置真源，模型路由不应长期依赖项目根目录 `.env`。首期配置形态如下；`main` 以外的 profile 省略时跟随对话的模型：

```toml
version = 1

[models.profiles.main]
provider = "deepseek"
model = "deepseek-flash"
thinking = "high"

[models.profiles.main.options]
maxTokens = 65536

[models.profiles.reviewer]
provider = "deepseek"
model = "deepseek-flash"
thinking = "high"

[models.profiles.source-reader]
provider = "deepseek"
model = "deepseek-flash"
thinking = "low"

[models.profiles.source-reader.options]
maxTokens = 32768

```

`main` 以外的 profile（`writer`、`reviewer`、`source-reader`、`source-extractor`、`judge`）都可省略，省略时跟随这次对话的模型（`ModelGateway.followsConversation`；2026-10-05 之前复用 `main`，作者给一段对话另选了模型，委派出去的子任务仍用默认模型）。只设了 `options` 或 `thinking` 的算单独配置，模型沿用 `main`。这不是自动 Router，而是按 Task kind 选择并冻结实际 profile。`thinking` 是设置页写的档位，绑定时由 Gateway 转成 provider 的 API 参数（[Harness 设计](harness-design.md)「对话模型选择与默认配置」）；provider 的原生参数也可以直接写在 `options` 里。

示例沿用本项目真实调用过的 provider / 模型（`deepseek-flash` 是 DeepSeek 官方 V4.1 Flash 在 pi-ai 目录里的 id；旧的 `deepseek-v4-flash` 已从官方 provider 目录消失，写它会报找不到模型），不表示已证明它的文学质量最优；模型 id 随 pi-ai 升级可能再变，以安装版本的目录为准。正式盲排实验按协议选择 `judge`，不在可复制配置中留下虚构模型名。实际可用参数以安装版本的 provider schema 为准。

旧配置的 `[cloud]` 段不再生效，加载时忽略它，不重写用户文件。API key 与 OAuth token 不写入 config.toml；pi-ai 的 CredentialStore 使用权限为 0600 的用户级 auth.json，macOS Keychain 可按同一凭据端口扩展。凭据按 provider id 隔离。

`[models].disabled_providers` 保存本机停用的 provider id，未列出的默认启用。它独立于凭据与 profile；模型目录隐藏停用项，Model Gateway 拒绝新绑定（包括显式模型选择），冻结绑定继续按 turn 的绑定快照恢复。桌面开关经唯一 SDK 命令 `models.provider.setEnabled` 写入同一 config.toml，不另建偏好数据库。

本地路由解析优先级为本次对话显式选的模型 → `SUIMING_*` 环境覆盖 → `~/.suiming/config.toml`。provider 凭据遵循 `pi-ai` 语义：持久 CredentialStore 优先，provider 官方环境变量只作无已存凭据时的 fallback。`.env` 仅用于仓库开发、CI 和容器，并由启动器或 `node --env-file` 显式加载；产品运行不能搜索当前目录并静默摄入任意 `.env`。

订阅套餐额度与单次调用参数必须分开。`maxTokens` 是单次模型输出上限，不是 Token Plan 的总额度或 Context window；套餐 Credits 由 provider 根据专属 API key 与 Base URL 在服务端扣减。Suiming 的创作路径不设调用上限（[Harness 设计](harness-design.md)第 10 节），也不能用一个虚构的“套餐 token 总数”覆盖 provider 账单状态。

凭据按 provider 的实际认证接口、权限、额度和错误处理接入。删除仅依据 `isSubscription` 或 provider 名单禁止 automation 的判断，以及仅服务于此的 `ModelCredentialUse`、CLI 选项和观测字段；不保留虚假的用途开关。当前代码已删除该规则及其专用配置。某个 OAuth provider 在 pi 中存在，不等于 Suiming 已完成登录、刷新、取消与恢复验收，也不等于标准 API 能消费另一产品的订阅。

## 3. 暂不引入

| 技术 | 暂不采用的原因 | 重新评估条件 |
| --- | --- | --- |
| Redis / BullMQ | 增加一致性与运维边界；本地没有分布式任务队列需求 | 远程执行成为真实需求且任务领取出现可测瓶颈 |
| Tauri | Runtime 是 Node，Tauri 需要把它做成 sidecar 并经 IPC / HTTP 通信，把 Electron 主进程能直接消掉的进程边界加回来 | Runtime 不再依赖 Node，或 Electron 体积成为分发的实证障碍 |
| Obsidian 插件 | 最快能用，但产品会绑在别人的平台、插件模型和私有状态上，与拒绝 fork coding agent 的理由相同 | 不重新评估；把目录当 vault 打开阅读不在此限 |
| ClickHouse | 适合海量 trace 分析，不适合 Story Canon | 官方云观测量超出 Langfuse/托管后端能力 |
| LangGraph / Temporal / 其他 Agent 内核 | Pi Durable 已覆盖通用执行职责 | 新增引擎会分裂执行与恢复语义 |
| TUI（曾有的 `apps/tui`，基于 `@earendil-works/pi-tui`） | 2026-09-13 删除：它是一千行的开发者控制台，产品是桌面，把 Run / Attempt 的词汇改到 Session 等于重写一遍 | 不重新评估 |
| CopilotKit / A2UI / TanStack AI | 已选 AG-UI 与它的官方客户端，不需要额外 agent loop、通用生成 UI 平台或自带运行时的 React 层；TanStack AI 2026-10-05 换掉，理由见上文 | 出现现有组件与领域工具无法表达的真实交互 |
| 通用的工具 / 中断组件工厂（TanStack AI 的 `/ui`、CopilotKit 的生成 UI 这一类） | Runtime 不发标准 `TOOL_CALL_*`，工具动作投影成 `suiming.action`，两者并存即双协议投影；这类工厂要为每个工具名注册组件，未注册的调用在转录里消失，而工具有 18 个以上，也与 workbench-v7 的一致性验收冲突 | **已裁决：attach 不补成双向。**决策卡的问答往返走普通消息——模型在文本里问、停下，作者的回答是 inbox 的下一条——与 attach 无关，attach 保持只读，不变量 10 不动。因此也不需要 AG-UI 的 interrupt 往返通道，自建卡片即可。剩下的唯一缺口是 `validateProductEvent` 的 CUSTOM 白名单要放行一个新事件名 |
| MCP Apps（`ui://` 资源 → 沙箱 iframe） | 需要 MCP Apps 宿主与自托管 sandbox-proxy 页，撞全功能 MCP 冻结，也与「renderer 打不开外部窗口、链接渲染成 span」的安全模型冲突 | 全功能 MCP 解冻后另行评估 |
| TanStack Router（及其他 URL 路由库） | 桌面没有地址栏，作者既看不到也不会分享 URL；工作台是多标签的，每个标签有自己的后退记录，一个 URL 与浏览器的一条全局历史装不下，导航状态于是全在 `WorkbenchState`。2026-10-05 删掉之前它只建了一个根路由、渲染整个工作台，没有别的路由，也没有别处引用 | 做 Cloud Web、作品对象要有能在浏览器里打开和分享的链接。那时的工作量在 `WorkbenchState` 与 URL 互相转换，不在路由库本身；桌面的系统链接（`suiming://`）用不着它，收到后直接调打开文档的函数 |
| TanStack Start / Next.js | 作者端不需要同构全栈框架 | 独立入口出现明确 SSR/SEO 需求 |
| pgvector / 专用向量数据库 | 工作稿和试写可就地枚举可见片段，按内容复用本机编码 | 中文长篇消融证明语义召回在质量、Context 或成本上显著增益 |
| CRDT / WebSocket | 首期不做多人同文档实时协作，单作者单写入者足够 | 多人实时编辑成为核心需求 |
| 无沙箱的通用 shell | managed 创作由领域能力与受限文件工具覆盖，Canon 写入走 ChangeSet。需要算的（统计用词、推演资源曲线、核对日期）由切片 F 的 `run_command` 在 Seatbelt 沙箱里跑，未实现（[Harness 设计](harness-design.md)第 8.5 节） | 不做无沙箱版本；Seatbelt 不在的平台上这个工具不出现 |
| Kubernetes / 微服务 | 模块化单体足以验证产品 | 独立扩缩、故障隔离或团队边界形成实证需求 |

## 4. 部署形态

桌面是核心本地发行物；host integrations 由 host 调用同一个 `suim`。本地作品能力不依赖 Cloud：

```text
Electron renderer → typed IPC → 主进程 Runtime → git Canon + Pi SQLite + 本地登记与事件
                                      ├→ Pi Durable → pi-ai → model provider
suim CLI      → 同一 Runtime           └→ 本地作品目录
Codex / Claude Code / Grok → checkout + suim 领域命令
```

Cloud 代码已移除。未来按 [ADR-0030](adr/0030-remove-frozen-cloud.md) 从届时核心设计，不维护第二套冻结部署。
