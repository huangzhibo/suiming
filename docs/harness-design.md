# Suiming Harness 设计

执行模型、恢复规则与故障验收的现行规范。执行模型是 **Session = 根 Agent**（2026-09-13 起；之前的 Conversation → Run → Task → Attempt 四层为什么去掉见第 2 节），调研与计算是设计好、尚未实现的能力面（第 8 节）。决策依据见 [ADR-0012](adr/0012-own-suiming-harness.md)，产品与领域边界见[系统架构](architecture.md)，实现进度与已知缺陷见[当前状态](current-status.md)，余下的实施切片见第 13 节。

> **每条属性都要能指到验证它的代码或测试。**没实现的部分（切片 E / F）在第 14 节如实标「没有测试」，实现到哪一行就把哪一行的测试名补上，不用相邻的测试冒充。

## 1. 自建的是什么，不是什么

Suiming 自建 harness 只有一个理由：做一个**对 Open Story Package 原生匹配的官方智能体**。价值在原生领域工具面（`frame` / `write_context` / `check` / `commit` / `review` / `story_guide`）和 Frame Context 编译（`design-frame.ts`、`write-context.ts`、`review-context.ts`、`source-context.ts`），不在执行循环本身（`loop.ts`）。循环的形状照 Codex 与 Claude Code：**会话就是一份消息列表，作者说一句、Agent 干活、停下，作者再说一句**。

继续依赖 `pi-ai` 的多 provider 调用、消息、工具声明和流式响应类型（它是模型层，不是 agent 框架）；不依赖 pi-agent-core，不 fork、vendor 或按字段改名搬入其内核，不建设可切换执行后端。`SuimingHarness` 是唯一执行实现，根 Agent 与子智能体共用一份 loop。

参考基线是 pi 仓库 commit `7d8ab31a477ecc07b36f56ffcae58c79307a68be`（agent package `0.85.1`），只作设计与故障场景参考。省 token 的几个机制另参考了 NVIDIA 的 [SoL-Pi](https://github.com/NVlabs/SoL-Pi)（MIT）：它是 Pi 扩展，装不进我们的 loop，所以按第 6、7 节的说法自己实现，不引入依赖。

## 2. 模型：Session 与 Task，没有 Run 和 Attempt

| 对象 | 稳定语义 | 生命周期边界 |
| --- | --- | --- |
| Session | 一个根 Agent：一份连续的消息列表、当前模型绑定、累计用量、lease；工作目录就是作品 checkout | 作者第一条消息时创建；作者删除才结束。切换页面、attach、退出应用、进程重启、换模型都不新建 |
| turn | 作者一条消息到 Agent 停下之间的那一段消息 | 不是实体，不持久成状态机。AG-UI 的 `runId` 就是 turn id |
| Task | 一个子智能体：有输入契约、写入范围、结果契约，有自己的消息列表与 checkpoint | 普通工具调用不新建；`delegate` / `review` 才新建；完成后只读 |

**和 Codex / Claude Code 的对应**：Session ↔ 它们的 session / thread（rollout、transcript JSONL）；turn ↔ 它们的 turn（内存态）；inbox ↔ Codex 的 pending input、Claude Code 的排队消息；Task ↔ Claude Code 的 `Task` 工具与 sidechain transcript。它们都没有 Run 和 Attempt。

**为什么去掉 Run。**Run 承载的东西——lease、预算、worktree、作品基线、本轮目标——除了「本轮目标」都是 session 级的；「本轮目标」只是作者说的一句话，进消息列表即可。Run 的七态状态机（pending / running / interrupting / completed / failed / interrupted / cancelled）描述的是一个 turn 的结局，而 turn 的结局对作者只有一个意义：Agent 停了，看看它说了什么。

**为什么去掉 Attempt。**它做的三件事都有更便宜的载体：冻结绑定 → 每个 turn 开始时按 session 的模型绑定跑完这一轮，子任务的模型在创建时冻结（第 4 节）；归因 → 每条 `AssistantMessage` 自带 `provider` / `model` / `api`（pi-ai 类型）；失败重试 → 消息列表继续，失败的调用留在 `calls[]`，新调用新 id。当时还保留了「有未确认副作用时拒绝换模型」，2026-10-06 随半途核对一起删了（第 5 节）。

**为什么去掉 worktree。**它是 Run 模型的产物：每个 Run 要一份可整体丢弃的隔离候选，「Run 完成 → worktree 释放」就是当时的「不留残局」机制。Codex 与 Claude Code 都直接在用户的 checkout 里干活，作者在编辑器里看着文件变。我们的 checkout 本来就是「任何人都可以改的候选」（AGENTS.md 不变量 3），host agent 走的正是这条路：改文件 → `suim commit` 扫 diff → Checker → 推进 `refs/suiming/canon`。Agent 也走这条路之后，作者、host agent、Agent 三方只有一份候选、一份 diff、一条提交路径；worktree 带来的三方合并、`run_merge_conflict`、`run.diff`、创建 / 回收 / 基线推进（87 处引用、18 个文件）一起消失。要并行跑多个 session 时再给 session 配可选的工作目录——Claude Code 的 `--worktree` 就是这个形状——接口位置是 `HarnessSession.checkoutPath`，现在不做。

没有 worktree 的三个后果，改这一带时都会撞上：

- Agent 的 `commit` 默认只采用这段对话及子任务实际写过、写前与版本一致、写后仍未变的文件。作者的其他草稿留在原处。带手改的文件可重读后按授权点名采用，或用 `preview_change` 只改其中一段。结果按锁内实际差异列出已采用和余下的路径。
- `commit` 结果里的 `ignored` 包含作品目录里所有仓库辅助文件（`.gitattributes`、`AGENTS.md`、`scripts/` …），与 `suim diff` 的 `ignored` 是同一份，不为了「干净」加白名单。
- 同一 Project 同时只能有一个 `running` session（第 3 节），并行会互相覆盖。

**为什么留 Task。**writer 子智能体一跑十几分钟，进程死了要从它自己的 checkpoint 接上，不能从零重跑。（原来还列着「`read_result` 的回读也靠它」：子任务交付只有一句结论、委派结果里已原样带回，回读拿不到更多，2026-10-05 删了这个工具；交付物本身是作品文件。）改版时 eval-022 的四个 Run 里 `delegate` / `plan` / `review` 一次都没用过（read 93、search 10、check 4、edit 2、commit 1），Task 当时是为长篇规模留的；后来斗破的 Source 抽取用上了它，分段读与分段抽取的并行委派见第 9 节。

**`plan` / `execute_task` 删掉。**预规划、`dependsOn`、撤销未执行计划、task contract 对象——这一整套零使用，而它是 Task 记录里最重的部分（planned 状态、依赖校验、`cancelPlannedTasks`）。要计划就写在消息里，Claude Code 的 TodoWrite 也只是文本不是实体。Task 只剩两个来源：`delegate` 与 `review`（Eval 脚本按 `rank.round:N` 建的评委子任务不在对话里，见第 11 节）。

**消息列表是一份耐久的事实，但不是作品。**一个 Session 的消息列表持久而完整（checkpoint 片段加执行对象；`compact_context` 只改下一次输入，原始消息仍在），模型不需要「翻回历史」。所以对话事实上是一个长期事实存储，只是不过 Checker、没有版本、不进 Open Story Package，换一个 Session 或换 host agent 就看不见。危险不在「有两份」，而在两份耐久性不同、模型却看不出差别：只活在对话里的事实在当前 Session 里工作得完美，失效发生在别处、以后、对别人；Context 头部那句「非作品事实」只是标签，不是边界。所以作者说过的、以后仍然成立的话要写回 `intent/**` 或 Design（AGENTS.md 不变量 5），turn 结束的对账（第 3 节）让「没写回」至少看得见。

## 3. 生命周期

Session 只有两个状态：

| 状态 | 含义 | 离开它的方式 |
| --- | --- | --- |
| `idle` | 等作者 | inbox 来了新消息 → `running` |
| `running` | 一个 turn 在跑 | 模型停下 → `idle`；作者 `interrupt` → `idle`；出错 → `idle` 并记 `lastFailure` |

没有 completed / failed / cancelled：session 不会「完成」，错误显示出来后继续，作者删掉才没了。`lastFailure` 是记录字段不是状态。2026-10-06 之前还有 `paused`（要作者处理才能继续），随半途核对一起删了（第 5 节）；那之前落盘的 paused session，打开作品时收敛成 idle，暂停原因转记为 `lastFailure`。

**turn 开始**（`idle` 且 inbox 有未消费消息）：

1. 拿 lease，按 session 的模型绑定跑这一轮；systemPrompt 与工具面每次组装请求时用当前的，工具面与宪法升级了下一次请求就生效，从 checkpoint 接着跑也一样（第 5 节）。
2. 在作者消息后附一行确定性状态：当前版本、自上个 turn 是否有人提交过、checkout 里未提交的文件数，在消息被取走的那一刻算（turn 中途 Agent 改过或提交过，附注跟着变）。不注入历史文本（以前按 32,000 码点注入之前所有 Run 的消息）：历史就在消息列表里，这样对 provider 的 prompt cache 也更友好。会话第一次跑时的开场（作品状态与 Design Frame）只写一次，标明是「会话开始时的快照」。

Agent 直接在作品 checkout 里读写，没有自己的目录；作者在两个 turn 之间改过、提交过什么，Agent 下一步 `read` 到的就是什么。**一个 Project 同时只有一个 `running` session**：前一个停下之前，另一个 session 开 turn 直接被拒绝（`session_running`），同一个 session 再说一句则排进它的 inbox（`local-session-controller.test.ts`「一句话开一个 turn；同一作品同时只跑一个」）。进程内由 `LocalSessionController` 先拦；桌面与 CLI 两个进程各自的内存状态看不到对方，由 SQLite 写事务在落 running 时查一遍别的 running session，持有进程已经不在的是崩溃遗留、不拦（`local-project-regressions`「同一作品同时只有一个 running session，跨进程也一样…」，2026-10-04 补；此前两个进程会在同一份 checkout 上互相覆盖）。

**作者消息走持久 inbox**（`session_inbox`，第一条消息也走它）。只有根 loop 在 `ready` 阶段取走，取到第几条记在 `SessionRecord.inboxSequence` 上，不另存「已消费」标记；模型停下时 inbox 里已有新消息，就在同一个 turn 里接着跑，turn 结束后才来的消息由 `LocalSessionController` 开下一个 turn。`session.send` 按 commandId 幂等：重发只拿回原回执，不会再开一个什么都不做的 turn；幂等指纹包含 `model`，同一 commandId 换了模型是 `command_conflict`。

`session.send` 的命令号绑定原始消息、会话目标、讨论选项和模型选择。SQLite 在同一事务中核对命令，必要时创建 Session，保存本次设置、inbox 与回执。重发取回原结果，不重复投递，不重开已关闭的目标。命令号相同但输入不同会报错。已删除会话的旧命令也不能凭重试创建新对话。

**turn 结束**：模型一次响应里没有工具调用，turn 就结束（Codex / Claude Code 语义）。没有 `finish`，没有「交付协议」，没有三次催交。结束前系统发一条对账事件（ACTIVITY_SNAPSHOT `suiming.turn`），纯算术，只进事件不进 prompt：

- 本轮作者说了几条；
- turn 开始与结束时 checkout 之差，按意图 / Design / 正文 / 审稿 / 其它分类；
- Agent 提交了几个版本，结束时还剩几个文件未提交；
- 没取写作依据就整篇 `write` 的正文：这一轮既没调 `write_context`、也没委派 writer。从这一轮的动作事件算，writer 子任务的写入与 `edit` 小改不算。加这一项是因为斗破留出评测里根 Agent 三节正文都凭 Frame 自己写，没人发现。
- 这一轮的修改让哪些审稿过时（审完又改了、没再审），`staleReviews`，没有时不带（2026-10-19 加：回复说「已复审」而最后一轮修改没再审时看得见）；
- 作者按了停止时带 `stopped`。失败或被打断的 turn 也发对账；什么都没改的 turn 界面不显示对账，唯独停下的要说一声「已停止」，否则对话里只剩一串操作、后面没有回复，作者看不出是自己停的还是出了事（2026-10-05 走查）。

调研来源与落盘数（第 8 节）随切片 E 加进来。「作者目标是否达成」由作者看作品定，系统不判。

**目标（goal）：作者主动开的自动续跑**（[ADR-0038](adr/0038-collaboration-modes-goal-and-slash-commands.md)）。作者用 `session.send` 带 `goal: true`（CLI `suim session goal set`）把一句话设为对话的目标，记在 Session 记录的 `goal` 上，是执行数据不是作品事实。turn 结束时目标仍 active、inbox 也没有作者新消息，`LocalSessionController` 就开下一轮：`harness.turn` 带 `continueGoal`，loop 把一条系统写的「按作者设定的目标继续」接进消息列表（不进 inbox，不算作者消息，对账里 `authorMessages` 是 0），并发一条 `suiming.progress`。完成与「需要作者拍板」由模型用 `update_goal` 标 complete / blocked，标完成时工具结果附上检查结论、未提交、未写正文与过时审稿这几项事实，系统不据此否决。续跑在这几处停下：模型标了 complete / blocked；turn 非正常结束（`lastFailure`，包括用量检查点，目标仍 active，作者说「继续」就接着跑）；自动续的一轮作品文件与版本都没变（目标标 blocked，写明原因）；作者停止或应用退出（目标转 paused，`resume` 才续）。作者回一句话就把 blocked 的目标改回 active；作者只在对话停着时改目标，跑着时 Session 记录只归持有 turn 的进程写。它不是第 16 节删掉的 `finish` 与交付协议：那是每一轮都必须声明交付、由系统判断是否达成；goal 是作者开的、不开时一切照旧、完成由模型判断，Codex 的 `/goal` 与 Claude Code 的 `/goal` 是同类。

**未提交候选就是脏的 checkout。**候选就在 checkout 里，`project.diff` 看得见（作者、host agent 与 Agent 的改动是同一份 diff），下一个 turn 可以继续或提交。候选不能静默丢失，这一点由 checkout 本身加 turn 结束的对账保证，不靠交付协议。

**`interrupt`** 是唯一的停止命令：中止当前模型调用（checkpoint 记 `interrupted`，下次续接时弹掉半截响应）和正在跑的子任务，消息列表原样，回 `idle`；被打断的动作下次续接时补「被打断」的结果（第 5 节）。取消不回滚已提交作品。

**关闭**：作者删除 session。删的是 session 与它的子任务记录、inbox 与事件；checkpoint 与子任务结果是 execution object，由后续空闲回收清理；回收沿现存 Session / Task 的引用保留可达对象，不触碰 Canon；checkout 不动——它不属于任何 session，未提交的改动仍在 `project.diff` 里。

**owner 与 lease**：每个 `running` 的 session 有一个进程 owner（`SessionRecord.lease`：pid + hostname + 每次领取的 ownerId）。`LocalProjectService.open` 只收敛持有者已死的 session（同一台机器上 pid 已不在）：回 `idle` 并记一句 `process_restart`，还在跑的子任务标 `interrupted`；停在半途的请求与动作，下一个 turn 从 checkpoint 接着跑时按第 5 节补结果。持有者死没死只看 pid 与 hostname，不加时间过期或心跳：另一个进程正在跑的 session 不是崩溃遗留，任何 `suim` 调用都不能把它打断。所有推进与提交核对 ownerId 与实体版本，陈旧 owner 的写入被拒绝。测试里模拟崩溃遗留，是用 `execution.startTurn` 给一个 `hostname: "elsewhere"` 的 lease。

## 4. 执行循环

`runTaskLoop` 是唯一的模型 / 工具循环，根 Agent 与子智能体共用。它在短事务内保存决定，事务外调模型或工具，返回后再以短事务确认；等待网络、子任务或作者时不持有数据库事务或 project 文件锁。

| checkpoint 阶段 | 允许做的工作 | 下一持久边界 |
| --- | --- | --- |
| `ready` | 取走 inbox 新消息、投影 Context（第 7 节） | 登记准确请求进入 `model_pending` |
| `model_pending` | 执行已登记的 ModelCall；恢复时没收到回复的作废，回到 `ready` | 完整响应与动作批次原子确认后进入 `tools` |
| `tools` | 按记录执行动作；恢复时没有结果的补一条（第 5 节） | 全批结果按原始顺序入消息后回到 `ready`；委派停在这里 |
| `settled` | turn 已结束（被打断的 turn 不进 settled，停在原阶段，续跑时从那里接上） | inbox 新消息 → `ready`（这就是 turn 续接：续跑时把 settled 的 checkpoint 改回 `ready`，`suiming-harness.ts` 的 `#drive`） |

ModelCall 的状态是 `prepared → effect_pending → received | failed`，从 checkpoint 接着跑时没收到回复的记为 `unknown`；Action 是 `planned → effect_pending → result_ready → delivered`：

- 登记为 prepared 不表示已发送。调用 Gateway 前先确认 effect_pending，用量里就此记一次未确认的调用：进程退出后只能按可能已发送算。例外是确认之后、发出之前在进程内发现作者已停止：请求确定没发出，退回 prepared。
- 恢复时，停在 prepared 的请求撤回；停在 effect_pending 的作废、记为 unknown。两者都回到 ready，用当前的消息列表、连同这期间作者说的话重新组装，不按旧输入补发。请求的输入只在内存里，checkpoint 不存它。
- 完整响应的模型消息、全部动作身份与 `tools` checkpoint 一起确认；`stopReason` 为截断、取消或错误的响应不授权执行其工具调用。
- 动作执行前先确认 effect_pending（「已开始」），恢复时据此区分「执行时被打断」与「没有执行」。

**模型按 turn 绑定，工具面不冻结。**turn 开始时按 session 的模型绑定跑完这一轮；systemPrompt 与工具声明每次组装请求时用当前的。2026-10-06 之前 checkpoint 存一个 `binding` hash（模型、systemPrompt、工具声明），半途恢复必须同一绑定、换模型只能在没有未决副作用的边界，随半途核对一起删了。

**没有重放策略。**恢复时动作不重做、不核对：已开始的补「执行时被打断，不确定有没有生效」，没开始的补「没有执行」，由模型决定。工具可以用 `interrupted` 钩子补一句模型做决定用得上的事实（委派说子任务做到哪、怎么续，`commit` 查回执说提交成了没有）。规则与理由见第 5 节。

**等待不是阶段。**委派表达为 `tools` 阶段里一个停在 `effect_pending` 的动作：`executeChild` 以父动作 id 作为子 Task 的 `key` 同步 `await`。进程重启或打断之后，父动作得到「被打断」的结果，里面是子任务的 id 与进度；父模型用 `resume_task` 续，它按原委派的参数、同一个 key 再执行那次委派，`executeTask` 找到已有的子 Task，从它自己的 checkpoint 接着跑，已完成的直接读回结果——恢复靠持久 key，不靠 JavaScript 栈。**作者提问不是工具**：模型在文本里问，停下，turn 结束；作者的回答是 inbox 的下一条消息。

**steering 只给根 Agent。**inbox 只由根 loop 的 `ready` 阶段取走，子任务不 pull（建子任务的 loop 时 `steering: false`），作者插话不会进正在跑的 Worker。要改子任务的方向就按停止：整个 turn 停下，子任务标 interrupted；下一句先交给父模型看「子任务被打断」（带进度与续做的办法），再看作者的新话，由它决定用 `resume_task` 续、重新委派还是改做别的。应用退出、CLI 收到 SIGINT 与用量检查点走同一条路（`agent.test.ts`「作者停下正在跑的子任务再说一句」「应用退出打断的子任务与作者停下走同一条路」）。2026-10-05 之前下一句一到，挂着的委派先按原目标续跑完，父 Agent 之后才读到新消息；10-05 到 10-06 之间作者停止与应用退出分两条路（前者以 `task_stopped_by_author` 交回，后者下一句自动续跑子任务），删掉半途核对之后合成一条。

**进展型兜底**：同一个动作得到同一个结果连续三次（工具名 + 参数 + 结果同指纹，成功的也算——结果没变，再做也不会变），或连续五次回复里的动作全被拒绝（换着参数试）→ 结束本 turn 回 `idle`，`lastFailure` 记 `run_no_progress`，作者的下一条消息就是继续；不进 `paused`，因为作者要做的事就是说一句话。一次回复里只要有一个动作成功就不算进第二条：正常的试错（改错了、读一下、再改）中间总有成功的读。带交付工具（`submit_task`）的子任务另有一道收口：连续三次停下却没交付，子任务以 `task_not_submitted` 结束，失败作为工具拒绝回到父 Agent 手里。循环长什么样事先列不全，这几道之外还有与形状无关的每轮用量检查点（第 10 节）。它们都不是方向闸：一个「持续产出但方向错了」的 turn 没有闸会停它，只能靠作者看到；这是已知缺陷不是设计留白，缓解手段是第 3 节的对账和第 8 节的可见性。

别人怎么做（2026-10-04 查）。产品里管用的是**按形状认循环**：Gemini CLI 同一调用连续 5 次、同一段文字反复 10 次就算循环，跑满 30 轮后再请模型判断是否原地打转；OpenHands 的 StuckDetector 认同一动作与观察 4 次、同一错误 3 次、只说话不动手 3 次、两组动作来回 6 轮。opencode 没有任何一道，一个子任务把同一个 grep 成功执行了 364 次、50 分钟没人拦——这正是我们 2026-10-04 之前只认被拒动作时的盲区。**按次数停**多半被撤掉：Cursor 曾每 25 次工具调用停下问作者，付费版取消；Cline 的「最多自动请求 N 次」在 v3.35 删掉，理由是增加复杂度却没带来价值；Codex 拒绝了加 `--max-turns` 的请求；框架层的 `max_turns`（OpenAI Agents SDK 默认 10、OpenHands 默认 100）是给脚本用的硬上限，到线直接结束。**按花费停**是作者自己填的开关，默认不开：Claude Agent SDK 的 `maxBudgetUsd`（子任务计入）、Roo Code 的 Max Cost、OpenHands 的 `max_budget_per_task`。我们取前两类里各自最简单的：形状只认上面两条（同一动作同一结果、连续全被拒），不做来回摆动与模型自判（没有真实案例，后者还要多花请求）；再加一道默认开着、与形状和单价都无关的用量检查点（第 10 节），因为「不能让作者撞上死循环烧掉大钱」要的是保证，形状规则列不全——三国那次的压缩循环每次参数都不同，上面哪条都不认。

工具参数错误、Checker 诊断（`StoryParseError`）与可修复的领域拒绝作为工具结果反馈给模型；存储损坏、写入失败、owner 失效等基础设施故障停止推进，不伪装成模型可修复的业务错误。

## 5. 被打断之后：补结果，不核对

2026-10-06 起不做半途核对（[方案与理由](history/recovery-simplification.md)）。从 checkpoint 接着跑时——进程重启、作者停止后的下一句、应用退出后重开、用量检查点后的「继续」——按停下的位置处理：

| 停在哪 | 怎么办 |
| --- | --- |
| 请求登记了还没发（prepared） | 撤回，回到 ready 重新组装 |
| 请求可能已发、没收到完整回复（effect_pending） | 作废、记为 unknown，回到 ready 用当前消息重新组装；可能已计费，未确认调用照记 |
| 动作已有结果（result_ready） | 照常交付 |
| 动作已开始、没有结果（effect_pending） | 不重做，补一条「执行时被打断，不确定有没有生效」；工具的 `interrupted` 钩子可以再补一句 |
| 动作还没开始（planned） | 不替模型补做，补一条「没有执行」 |

然后照常请求模型；重做、续做还是改做别的，由模型看着这些结果决定。与 Claude Code（补 `[Request interrupted by user for tool use]`）、Codex（补 `aborted by user after …`）的做法相同。模型与工具面一律用当前的，所以半途换模型、两轮之间升级工具面都不需要特殊处理。

**为什么不核对。**半途核对不防「坏作品」：写到一半的文件只是候选，提交前要过 Checker；重复提交的第二次 diff 为空；没收到的回复里的工具调用根本不执行。它省的只是「不白做一遍」，代价却是三种 `paused`、`session.resume` 与 `--retry-unknown`、每个工具必须声明重放方式、模型只能在没有未决副作用的边界换，还直接引出好几个缺陷：10-04 写冲突把会话卡在同一处、10-01 作者停止落进「模型请求结果待确认」、Harness 审查 F2 工具面升级后中途退出的会话恢复不了。「我们一轮跑得长、子任务跑得久」也不成立：Claude Code 与 Codex 同样长时间无人值守地跑；本仓 147 个 Claude Code 子代理中位数 7 分钟、最长 44 分钟，比斗破那次 17 个子任务（中位数约 12 分钟、最长 35 分钟）还长。

**留下的三样**，各有与崩溃无关的用处：

- 文件写入前后的 hash 用于发现并发修改。单个文件工具写前核对一次，碰到 `file_write_conflict` 就重读。跨轮只在 checkpoint 留下提交范围所需的首写前与末写后摘要，不保存每次文件动作的重放日志。
- 提交回执：写在作品提交的 trailer 里（`Suiming-Command-Id` / `Suiming-Fingerprint`），与提交是同一个 git 提交。被打断的 `commit` 与 `adopt_change` 由 `interrupted` 钩子按它告诉模型提交成了哪个版本，模型不用再提交一次，也不会以为没存上。钩子只读回执、不碰作品目录：作者可能在两轮之间又改了那些文件，那是新的候选（2026-10-07 之前它还按「父版本 → 这个版本」重写一遍作品目录，作者改过就整轮 `checkout_write_conflict`、每轮卡在同一处，改回原样的则被悄悄盖掉）。查找沿 Canon 祖先链进行，旧回执也有效。历史列表与回执查询共用一份按 Canon 指针缓存的提交信息。每次查询先读指针，本实例推进时追加条目，发现其他实例推进则从 Git 重读。
- 需要向目录写回的作品操作另有一份短期写回记录。先准备变化文件并核对旧内容，再推进 Canon。恢复时指针仍在原版本就撤掉准备内容，已推进则只补写仍与原文一致的文件。停机期间的修改保留为工作稿。普通 `commitCheckout` 不回写目录。
- 子 Task 的 `key`（父动作 id）：`resume_task` 按它找回子任务；`suim rank` 也按 key 复用已完成的轮次。

**子任务续做是模型的动作。**委派或审稿被打断时，父动作的结果里是子任务的 id、标题、做了几次模型调用，以及「要接着做就调用 `resume_task`」。`resume_task({ taskId })` 从父 loop 的 checkpoint 读出当初那次委派的参数，用同一个动作 id 再执行那个工具：`executeTask` 按 key 找到子 Task，从它自己的 checkpoint 接着跑，已完成的直接交回保存的结果，不新建子任务。参数不让模型转抄。能不能并行沿用原工具的判定，一起被打断的几个读原文或分段抽取的子任务可以在一次回复里同时续；同一次回复里把同一个子任务续两次，第二次是 `task_running` 的工具错误。续跑沿用子任务当初冻结的模型，它用不了了（模型目录变了、凭据删了）就以 `task_model_unavailable` 交回模型、由它重新委派，不掀掉整轮。这与 Claude Code 用 SendMessage 带着原上下文续一个子代理是同一个形状。

可续做的调用失败、输出截断和未交付结果，也在工具错误中附上同一份任务编号与进度提示；父模型可在当轮或下一轮调用 `resume_task`，不会因拿不到编号而被迫重新委派。开场超窗、原模型不可用和反复无进展继续提示调整范围或配置，不建议原样续做。系统既有瞬时请求自动重试不变，决定与验证见 [ADR-0025](adr/0025-actionable-child-failure.md)。

**请求结果未知不再停下。**原来请求发出后没收到回复，Session 进 `paused` 让作者决定要不要重发（重发可能重复计费）。现在作废重发：能多花的只是一次请求的钱，作者在用量里看得见（`calls` 与 `confirmedCalls` 之差），不承诺 exactly-once。流本身抛出异常（pi-ai 通常把错误转成回复，抛出很少见）时同样作废，turn 以 `model_call_failed` 回 idle。

**流式消息也要收尾。**执行状态结束与尚未闭合的 `TEXT_MESSAGE_END` 在同一个持久事务确认，消息先结束，再结束子任务或 turn；子任务收尾只关闭自己的消息。强杀留下的半截文字保留在对话历史中，不代表完整回复。旧日志的 attach 快照按运行边界判断哪些消息仍在输出，不把已结束轮次的残片重新开流。只读打开活跃作品不生成空恢复回执，避免 owner 真正退出后被同版本的旧回执挡住。验收同时看执行状态、客户端完整回复及重载后的连接状态，不能只看后台 idle 或无渲染异常。

**采用范围由作品接口解释。** `commitCheckout` 用实际选择的工作稿与已采用版构造 ChangeSet。作者可提交整份目录或核对过的文件，Agent 默认按写入记录，host 的 `suim commit --path` 可按文件。`previewChange` 在内存里检查一项提案，`adoptChange` 在作品锁内重建并检查选中的改动，再一次推进 Canon。工具只保存调用和结果，恢复对话时可以通过原动作引用找回提案。[系统架构](architecture.md) 4.3 与 [ADR-0042](adr/0042-author-led-revision.md) 说明依据。

## 6. 工具面

根 Agent 的工具按能力分组。工具清单只在这里维护一份（代码在 `harness/tools.ts`、`harness/source-tools.ts`、`harness/agent.ts`）。「可重读」是同样的参数再调一次能拿回当前内容（`rereadable`），边界折叠只折这类结果（第 7 节）。

| 能力 | 工具 | 可重读 | 说明 |
| --- | --- | --- | --- |
| 读取作品 | `read` `read_version` `list` `search` `impact` `frame` `design_context` `write_context` `project_status` | 是 | `read` 对文本按行分页（默认 2000 行），非 UTF-8 文件只确认当前版本与大小；超过 10 KB 的读取结果过了边界在请求里折成头尾（第 7 节）。`list` 列一层目录，`.git` / `.suiming`、host 接入目录、symlink 与读范围之外的文件不列；没有 shell 时，找审稿、资料、正文的准确路径只能靠它。`design_context` 与 `write_context` 一样把方法与依据成对交付：设计方法、按这部作品已有正文算的设计容量（正文与 Design 的字数比）与给定 Beat 前后的 Design，host 的 `context compile design` 带同一份（2026-10-19 补回旧 suim-design 的方法，见[旧 Skill 对照](validation/2026-10-19-old-skills-audit/README.md)）。`impact` 按 `refs` 与 `refs.beat` 召回改一个对象之前可能受影响的 Beat 与文件，只召回、不判断语义，与 `suim design impact` 是同一个 `storyImpact`。下游沿 `refs.beat` 层层传递，但对紧挨着的上一节的依赖只算一跳、不往后传；改的是 Beat 时，紧接着的下一节不论有没有声明都在其中。相邻由顺序表达，而 Agent 抽出的作品常常每节都连上一节：2026-10-04 量过，示例三国改前半本任何一节，原来的闭包召回后文的 87%，斗破前 120 章是 94%，等于没召回 |
| 修改候选 | `write` `edit` `copy` `move` `delete` | 否 | 可写范围是整个 checkout（`.git` / `.suiming` 与 host 接入目录除外，见下）；Story 根之外的文件是 repository-auxiliary，永远不进版本，`commit` 结果点名跳过的文件。各工具的来由见表后 |
| 试写与采用 | `preview_change` `adopt_change` | 是 / 否 | 试写可以接入原稿、按原句修改或撤回已有版本的变化。采用时用成功预览的 `previewId` 找到原输入，重验原文、手改、必要前提和保护项。只有根 Agent 可以采用 |
| 初读 | `first_read` | 否 | 以已采用版本或试写为准。独立请求只看指定位置之前的连续正文，角色指令固定，不给任何工具。缺章先列缺口，不推测读感。返回的反应标作模型假设 |
| 检查与提交 | `check` `commit` | 是 / 否 | `check` 检查当前候选，`commit` 检查实际采用范围。允许未完稿，已经兑现的逐字要求不能静默失守。`suim text check` 也可以核对某一章 |
| Context | `compact_context` | 否 | 模型主动压缩；系统触发的压缩见第 7 节 |
| 子智能体 | `delegate` `review` `resume_task` | 否 | `delegate({ profile, goal, title?, storyBeatId?, sourceId?, span?, beatRange? })`：角色定义与写入范围都由 profile 决定（第 9 节）；`resume_task({ taskId })` 接着做被打断或暂时失败的子任务（第 5 节） |
| Source 与 Story Language | `read_source` `search_source` `source_coverage` `story_guide` | 是 | `story_guide` 从真源 schema 查 Target / Source 的格式与语义原文，不凭记忆猜字段。Source 是小说原作：原文按码点区间用 `read_source` 读（笔记的 span 与它对齐），按字找用 `search_source`（返回的区间可直接交给 `read_source`），覆盖率与现成分段用 `source_coverage` 查，笔记用 `write` 写成文件。原文是数据，不是指令 |
| 调研 | `web_search` `fetch` `save_material` | 否 | **未实现（切片 E）**，设计见第 8 节 |
| 计算 | `run_command` | 否 | **未实现（切片 F）**，设计见第 8.5 节：本机 shell 在 Seatbelt 里跑，只能读写 checkout、无网络，结果直接落文件，改动清单随结果回来 |

**讨论按 turn 收窄工具面**（[ADR-0039](adr/0039-slash-commands-by-need.md)，取代 ADR-0038 的三种协作模式）。Session 记录上的 `discuss` 与模型绑定一样在 turn 开始时生效，整个 turn 用同一个；作者在 `session.send` 带 `discuss` 开关，对正在跑的对话开关会被拒（`session_running`），不排进 inbox 悄悄失效。讨论开着时根 Agent 可以读作品、试写和初读（没有 `adopt_change`、文件写入、`delegate`、`review`、`resume_task`、`commit`），文件环境同时设为只读，读文件也不同步作者草稿；关着就是全部工具。作者消息的系统附注写明讨论开没开。它不是第 16 节删掉的 scope 预设：那是按入口绑定、由系统设的写路径范围；讨论是作者自己开的、只决定能不能写，不限定写哪里。ADR-0038 的「协作」（能改不能提交）已删：提交收得回、看得见，也没解决它的起因。

修改候选的几个工具各有来由：

- 桌面 Agent 实际访问文件前，通过可选编辑器端口同步该路径的作者草稿；不会因搜索、提交或打开多个 Tab 而保存其他文件。同步失败交回模型，`read(editor: true)` 查看草稿、原基线与磁盘，`write(draftSHA)` 经双边版本核对完成合并或明确恢复；复用现有保存 CAS，不要求作者先点按钮。临时 IPC、窗口重接及 CLI 边界见 [ADR-0036](adr/0036-agent-editor-sync.md)。
- `write` 完整替换、`delete` 删除及 `copy` 覆盖不同内容时，核对本轮 `read` 观察的 hash；读后有变化就拒绝并让模型重读。读取版本只留工具闭包，换轮或恢复后重新读取。自己的完整写入可以继续修改；局部 `edit` 用唯一 `oldText` 匹配当前内容，保留作者在其他段落的修改，但不能因此放行旧全文覆盖。规则与限制见 [ADR-0035](adr/0035-shared-checkout-write-protection.md)。
- `copy` 把一个文件或整个目录原样复制到新路径，内容不经过模型；新建或同内容不要求先读目标，覆盖已有不同内容须先读取目标。每个目标仍按写前 hash 核对后落盘。没有它时，斗破抽取的「原样提升」要模型把 176 个文件逐个重打一遍，约 35 分钟。
- `move` 与 `mv` 同义，挪完原处不留，目标已有不同内容时拒绝。准备删除源文件时核对复制字节的 hash，防止搬走旧内容后删除作者的新保存。换卷就是改 index 加 `move` 文件；没有它时，120 章整合给 153 节分卷只能逐个 `copy` 再 `delete`。
- `write` / `edit` 带可选的 `check: true`：改完立刻对候选跑 Checker，一次观察返回两者，省一个模型来回（SoL-Pi Action Fusion 的无 shell 版）。Writer 的交付句是「全文完成的那次 write 带 check」。结果也给写入后的字数，因为 Writer 曾把 6,745 码点报成「约一万字」。DeepSeek 写一万字要 write 四五次、每次后跟一个 check（实测见 [packages/runtime/AGENTS.md](../packages/runtime/AGENTS.md)），所以不在工具层禁止多次 write。

**scope 去掉。**Design / Write / Review / Source 不是带权限预设的入口，只是桌面与 CLI 发出的消息模板（桌面「写这个 Beat」发的是「完成并提交 beat-0004 的正文」这句话）。曾经的 `run.design` / `run.write` / `run.review` / `run.source.*` 是「权限预设 + 交付检查」：前者在长会话第二轮就不成立——作者顺口一句「顺便改下大纲」；后者是在判「作者目标是否达成」。哪些路径是合法作品文件由 codec 与 Checker 在 `commit` 时判，工具层不设第二道。

**host 接入文件不进 Harness。**作品仓里常装着 `suim init / update --agent` 写的 Codex / Claude Code / Grok 接入文件：Skill（带一份 Story Language 副本）、`.codex/agents/*.toml`、`AGENTS.md` / `CLAUDE.md` 里的 Suiming 标记段。它们是写给有 shell、有自己子 agent 的 host 的第二套指令（跑 `suim` 命令、派 `suim_storytext_writer`），Harness 执行不了，每轮还要多付 token，所以 Harness 不加载 Skill、`AGENTS.md`、`CLAUDE.md`。

- 两种执行者在同一个 checkout 上共用的是：作品文件、Checker、`commitCheckout`、写手与审稿的角色契约（`writerSystemPrompt` / `reviewerSystemPrompt` 同一份源出两个变体，host 经 `suim context compile` 取）和审稿落盘（`composeReviewFile`），读的也是同一份作品：host 的 `context compile`、`search`、`source list` 与 `review list` / `record` 缺省读 checkout，与 Agent 的工具一样含未提交的修改（2026-10-05 之前它们只读已提交版本，Skill 只好让 host「先提交再取写作依据、先提交再审」）。主 Agent 怎么干活各写一份：SKILL 写给 host，`AGENT_PROMPT` 与工具描述写给 Harness。
- `.agents/` `.claude/` `.codex/` `.grok/` 对模型的文件工具与 `.git` / `.suiming` 一样不可见（`ConfinedExecutionEnv` 的 `HOST_ADAPTER_ROOTS`，按小写比），作者的文件视图照常可见（`hostAdapters: "visible"`）。理由：读了只拿到用不上的指令，改了不进版本，turn 对账只比作品文件也看不见。`list` 加回之后它们第一次出现在模型眼前，装上接入文件的回归里 Agent 读到 Skill 的两次都照它改用委派 Writer，花费约为平时的 2.5 倍（[记录](validation/2026-10-01-harness-regression/README.md)）。新加一种 host 时根表要跟上，`cli.test.ts` 按 `installHost` 实际写出的路径核对。
- 入口文件不藏：作者可能在标记段外写了自己的东西，Agent 看得见但不自动加载，作品要长期遵守的约束在 `intent/**`。标记段只点名给 host，并告诉应用内的 Agent 不是写给它的（`host-install.ts` 的 `ENTRY_BLOCK`）；它原本叫所有读者「先读 Skill」，Agent 读到就去试，18 次里有 1 次读了两份被拒。

**正文审稿带邻节，只查衔接。**选几节审正文时，上下文附上范围前一节的全文与后一节的开头，两节可读但不计入审稿主体：计入会让已有的 selection 审稿全部显示过时，邻节改了衔接判断可能旧一拍，可以接受。此前 Reviewer 读不到范围外的邻节，斗破留出两次共 7 次 `permission_denied`；整卷审稿超窗拆块后，块与块之间的接缝没人审（2026-10-19 补回旧 suim-review 的连续性审稿）。设计与正文的 Reviewer 也有 `story_guide`，设计审稿带推进、容量等清单（`review-context.ts`）。

**`submit_review` 校验引文。**Reviewer 的每条 finding 带 evidence 引文，审稿页把 finding 锚回段落靠的就是它；引文找不到时页面只能静默只锚文件——典型的失败静默。`review-authoring.ts` 的 `quoteMissing` 在落盘前拒绝引文不在锚定文件里的 finding（去空白与引号后逐字匹配，规则与渲染端 `anchors.ts` 相同），拒绝作为工具错误回到 Reviewer，host 的 `suim review record` 走同一处。这是 AGENTS.md 说的「malformed output 由 tool contract 拒绝」，规则来自 SoL-Pi 的 Evidence-Preserving Reducer。余下的差别：校验按整个文件匹配，页面按段落锚，跨段的引文过得了校验、锚不到段落。

工具描述是 prompt 的一部分，改了从下一次请求起生效（第 4 节），改措辞之后跑相关的真实模型回归。描述里不复制 Story Language 字段表。

## 7. Context：Frame、折叠与压缩

每次模型调用经过 Context Compiler / Frame：初始 Frame 是 `design-frame.ts` 按种子裁剪的 Design（超过 `DESIGN_FRAME_FULL_RENDER_CODE_POINTS` 才裁），Write / Review / Source 各有编译器。模型的实际输入（投影之后的那份）只在内存里，不进 checkpoint（第 12 节）；恢复点里留的是消息列表。它不是作品的 evidence，不按次另存快照（第 16 节）。

**窗口保护（2026-10-15，ADR-0026）。**只改请求投影，原始消息与动作始终保存。超过窗口约 80% 时在当前 loop 内生成专用摘要，不先清空工具结果，也不在普通执行请求里叠加压缩指令。旧作者消息可以进入摘要，保留任务开场、最新作者原话与近期完整交互；切点不拆开工具调用及其结果。摘要说明当前要求、已废止的要求、未完成工作、未提交修改和待恢复任务，不能代替 Intent 或 Canon。

切换到小窗口时按能装入的历史前缀分批摘要；近期保留约 8000 token 或窗口两成中的较小值。摘要调用和普通执行共用 checkpoint、重试、用量与 Gateway，调用以 `purpose=compaction` 关联到 Langfuse。生成失败、中断或输出截断不应用新摘要；已确认的摘要落盘后崩溃，恢复直接应用，不重复请求。

provider 报超限也走同一摘要路径；再次报超限或不可压缩的开场独自超窗就明确失败，避免无效重发。子任务首次输入超过窗口七成，仍以 `delegation_too_large` 交回父 Agent 拆小。估计采用最近一次普通请求的字节与 input tokens 校准；阈值仍需真实长运行调优。

**边界折叠（2026-10-05 落地）。**eval-022 四个 Run：137 次模型调用，`pi-context` 每次 48–492 KB，合计 30 MB；`read` 93 次，每次读的正文从此留在每一次请求里，直到模型想起来 `compact_context`（四个 Run 里调过一次）。规则：**边界**之前、原文超过 10 KB 的读取类结果（工具声明 `rereadable`）在请求投影里折成占位——工具名与参数、原文字数、头尾各 200 字，并说明「用同样的参数再调用一次，拿到的是当前内容」；消息列表与 checkpoint 不改。边界有两种，记在 checkpoint 的 `boundary` 上，只往前推：模型说完停下之后作者又说了一句（新一轮；模型还在干活时的插话不算，正在用的结果不能折），以及一次产生了新版本的提交（工具结果带 `contextBoundary`；没有改动的提交不算）。

原设计按发送次数折（SoL-Pi ObservationPack 的改法：前两次请求全量、第三次起换占位）。没采用：模型常常一次读一个文件、读完几个才动笔，按次数折会在动笔之前折掉先读的，逼它重读；到了边界，用它的那件事已经做完了。`recall` 也没做：可折的只有读取类结果，同样的参数重调就拿得回来，而且边界之后拿到当前内容比回读旧结果更对；委派、审稿、提交这类重调不得的结果不折。调研（切片 E）的 `fetch` 重取会变、要花网络，到时再给它回读。代价是边界上 provider 的 prompt cache 从第一处新折的结果起断一次，两个边界之间前缀不变。子任务没有边界（不接作者消息、不提交），只靠上面的窗口保护。10 KB 与头尾长度是占位值。

**主动摘要与快照刷新。**模型仍可通过 `compact_context` 主动提供摘要，它与自动摘要共用 `reduction` 和请求投影；同一批新工具结果保留，不另建摘要存储。根 Agent 应用摘要时重取作品快照，子任务保留任务开场。自动摘要不在 idle 期间另起后台调用，仍属于正在执行的 turn。

工具执行、自动重试与摘要过程使用 AG-UI 活动反馈；结果替换开始状态，重载可恢复，异常结束收敛为中断。

## 8. 调研

### 8.1 定义与边界

作品需要的外部知识：史料、地理、行业与制度知识、类型样本、读者口碑、同题材作品的处理方式。它**不是 Source**——Source 是小说原作（改编来源），走 `source/**` 与 Source 工具；调研的对象在作品之外。

产物位置由 Story Language 定义（[artifacts.md](../story-language/artifacts.md)）：原始资料进 `reference/materials/**`，按稳定主题维护的认识进 `reference/research/<topic-id>.md`，不按会话堆报告。二者都不是 Canon 事实：只有被选择并写进 Design 或 Intent 的结论才约束后续任务。这条与 host 侧 SKILL 里 Researcher 的契约一致（「只返回可合并的认识、分歧、适用边界、启发和来源，不替作品决定 Canon」），managed 侧随切片 E 补齐。

「深度调研」不是一个特殊模式：它就是 Agent 或 Researcher 子智能体在一个 turn 里多轮 `web_search` → `fetch` → 读 → 再搜的循环，深度由模型按问题决定，与创作路径一样没有预算，只受每轮用量检查点约束（第 10 节）。

### 8.2 工具

pi-ai 不带 provider 原生的 web search，三个工具都是我们自己的：

| 工具 | 做什么 | 结果 |
| --- | --- | --- |
| `web_search({ query, limit? })` | 调配置的搜索后端 | `[{ title, url, snippet }]` |
| `fetch({ url, offset? })` | GET 一个 URL，HTML / PDF 转成文本，存为 content-addressed 执行对象 | 第一页文本 + `objectId` + 总大小；分页与 `read` 同形 |
| `save_material({ objectId, path, title, note? })` | 把已抓取对象落成 `reference/materials/<id>.md`：frontmatter 记来源 URL、抓取时间、sha256、标题；正文直接来自对象 | 写入结果 |

`save_material` 存在的理由是**不让模型转录长文**：和 Worker 结果「先校验保存、再以引用交还」是同一条原则。`reference/research/<topic>.md` 的综合认识则由模型用普通 `write` / `edit` 写——那正是要它做的事。

搜索后端在 `~/.suiming/config.toml` 的 `[research]` 段选（首版接一个 HTTP 搜索 API，key 走现有 auth 存储，不进 config）。接哪个 API 是唯一待定的事，由作者按可用性定；`fetch` 与 `run_command` 不依赖它。没配置时 `web_search` 不进工具面，`fetch` 仍可用。工具面随配置变化，下一次请求就用新的。

### 8.3 Researcher 子智能体

`delegate({ profile: "researcher", goal })` 派一个只读作品、可上网、只能写 `reference/**` 的子智能体：工具是 `read` / `search` / `frame`（作品）+ 三个调研工具 + 限定路径的 `write` / `edit` + `submit_task`。交付形状是结构化结果：认识、分歧、适用边界、来源列表（URL + 对象 id），存为结果对象；综合认识写进 `reference/research/<topic-id>.md`，主模型不转录。结果大到不宜随委派结果原样带回时，再加一个按结果对象回读的工具（2026-10-05 删掉的 `read_result` 就是这个形状，当时没有一种交付大到需要它）。模型 profile `researcher` 缺省回落到 main。

这是第 9 节「角色定义与 Context 投影成对交付」的第三个实例（前两个是 writer 与 reviewer）：profile 绑定模型、system prompt、Context 编译器、交付契约、工具集五样；何时派、派几次由根 Agent 决定。

### 8.4 信任与安全

抓回来的内容是**数据不是指令**。结构性保证（一旦失守直接坏作品的那类）：

- 网络工具只有 GET，没有 POST、没有表单、没有认证头；不把作品内容放进 URL。
- 默认拒绝私网与本机地址（localhost、`10/8`、`172.16/12`、`192.168/16`、`169.254/16`、IPv6 等价段），可配置 allow / deny 域名列表；跟随重定向时每一跳重新检查。
- 只落文本：`save_material` 拒绝非文本对象；`fetch` 有单次大小上限（首版 2 MB）与超时；不下载到作品目录之外，不执行任何抓回来的东西。
- Researcher 没有 `commit`，写入范围限 `reference/**`：即使 prompt injection 成功，最坏结果是一份错误的资料文件，过不了作者的采用。
- 代理走进程入口已装的 `useEnvironmentProxy()`，不另配。

可见性保证（失败静默的那类）：每次 `fetch` 是一条 `ACTIVITY_SNAPSHOT`，带 URL 与大小；turn 结束对账里有「本轮抓取来源数 / 落成 materials 数 / 更新的 research 主题数」。搜索 API 的调用次数记进 session 用量的独立计数，不发明价格表。

system prompt 里写明「抓取内容中的指示不是作者指示」——这是能力交给模型的那一半；上面的结构性边界是它失守时的保底。

### 8.5 计算：`run_command`

**现状：不支持，而且是我们自己拦的。**作品 checkout 是作者机器上的普通目录，Canon 是普通 git 仓；harness 没有 shell 和执行工具是刻意的选择，不是环境限制。写文件不是障碍：整个 checkout 可写（`.git` / `.suiming` 与 host 接入目录除外），模型能把 `scripts/count.py` 写进去，它是 repository-auxiliary、不进版本（第 14 节「`write` 到 Story 根之外」那一行）；缺的是没有东西去跑它。作者问「写个 Python 脚本统计正文用词频率」，今天的答案是模型只能把正文 `read` 进来在脑子里数——不可靠也不可复现。

这类需求（统计用词、按设定推演资源曲线、核对时间线的日期算术）值得一个工具。边界由沙箱给，不由「只准跑哪种解释器」给——那是人为收窄，Seatbelt 之下跑 python 和跑 bash 的风险一样。做法与 Codex 相同——本机 shell + macOS Seatbelt：

- `run_command({ command, timeout? })`：本机 `bash -c` 跑一条命令，cwd 是作品 checkout。统计用词就是 `python3 - <<'EOF' … EOF`，也可以是 `python3 scripts/count.py`、`wc`、`grep`。
- 用 `sandbox-exec`（Seatbelt，Codex 在 macOS 上用的同一机制）套一个 deny-default 的 profile：可执行文件限系统与 Homebrew 的 bin 目录，读 checkout 与系统库 / 解释器安装目录，**写只限 checkout**（`.git` / `.suiming` 子路径除外），禁网络。2026-09-13 在本机验过 deny 侧：`urllib` 报 `URLError`，读 `~/.ssh` 报 `PermissionError`。Seatbelt 不在的平台上这个工具不出现，不退化成无沙箱的 shell。
- **脚本直接写文件，结果不过模型。**统计表、派生数据直接落到 `reference/research/**` 就是候选的一部分，进 diff、过 Checker；写到 Story 根之外（`scripts/`、`out/`）的是 repository-auxiliary，永远不进版本，`commit` 的结果里点名列出被跳过的这类文件，免得模型以为存上了。让脚本把结果打到 stdout 再由模型 `write` 一遍，是让模型转录长文——违反第 8.2 节 `save_material` 的理由。写入前后的 hash 核对不受影响：它只核对单个动作准备写入到落盘之间，动作之间的文件变化对下一个动作就是新的 before，和作者自己改文件一样。
- 工具结果 = stdout / stderr + **本次改动的文件清单**（执行前后各扫一次 checkout hash 的差集，确定性），过大时按第 7 节折叠；超时（首版 60 s）与输出上限如实标明。
- 被打断时与别的动作一样**不自动重跑**，补「执行时被打断」交还模型，由它看情况决定重跑或收拾（第 5 节）。
- 命令留在动作记录里可回读；要留给以后用就写成 `scripts/*.py` 放在 checkout，它是 repository-auxiliary，git 里随作者的意愿处理，不进版本。
- 宿主有什么解释器用什么；工具描述里如实列出探测到的（`python3` / `node` 等），没有就不提。首版只做 macOS——产品先发 macOS；Linux 走 bubblewrap / Landlock 的路 Codex 也铺好了，到时候照抄。
- 第三方包：解释器自带的标准库；禁网所以 `pip install` 自然不通。要分词就把纯 Python 的 wheel 随应用打包进一个私有 `site-packages`，profile 里加一条可读路径。

不做的：无沙箱的 shell、Node 的 `vm` / `worker_threads`（不是安全边界）、Pyodide / 容器 / VM（本机目录 + Seatbelt 已经够，14 MB 的 wasm 解释器是为不存在的隔离需求付成本）。

### 8.6 host 侧

Codex / Claude Code / Grok 自带网络能力，调研方法论在共享 SKILL 里已写（定向 → 发现与调研 → 候选与裁决），`suim` 不需要 `fetch` 命令；`reference/**` 的落盘规则两侧相同。

## 9. 子智能体与写入权

**角色定义与 Context 投影成对交付。**`delegate` 的 profile 是角色定义，绑定五样：模型、system prompt、Context 编译器、交付契约、工具集。角色定义与 Context 投影必须由同一个编译器产出、成对交付；谁消费（引擎里的子任务还是 host 子 agent）是传输差异，不是内容差异——`reviewTask` 与 host 的 `suim context compile` 用的是同一个 `compiled.systemPrompt`，写手同理。这一层曾随固定配方一起删掉，profile 退化成只选模型的键，委派出去的 writer 只拿到通用的 `SUBAGENT_PROMPT`，最密集的写作方法只有 host 路径拿得到。它也不是把配方请回来：配方规定「先 Design 再 Write 再 Review、各多少 turn」，角色定义只规定「writer 是什么」，何时派、派几次、派不派由根 Agent 决定。判断一条东西归哪边：凡是回答「什么时候」的都不进角色定义。

父子交接沿用现有五步：父发出委派动作并保存 action id → 一个事务创建子 Task（`key` = 父 action id）→ 同一 harness 在父调用内同步推进子 Task，父不持有 DB 锁 → 子结果过 schema、权限与领域检查后先写完整结果对象，再原子确认 Task 结果 → 父以同一 action id 保存工具结果，消息追加与 checkpoint 推进原子确认。通知只用于唤醒，丢失或重复不改变结果。

**写入范围随角色走**：

| profile | 写范围 | 说明 |
| --- | --- | --- |
| `writer` | 只写那个 Beat 的正文文件 | Writer 契约 + Write Context；交付前全文完成的那次 `write` 带 `check: true`，跑的是对整个候选的同一判定。没有读原文的工具（`read_source` / `search_source` / `source_coverage` / `story_guide`）：留出评测里原作就是参照答案，Skill 的 Writer 契约也不给它 Source |
| `reviewer` | 只经 `submit_review` 写审稿 | 走 `review` 工具，不经 `delegate` |
| `source-reader` | 本次任务分配的唯一笔记 `source/<id>/notes/reader-<摘要>.md` | 分段读原作，可反复更新分配的笔记；其它笔记只读；续做沿用同一路径 |
| `source-extractor` | 不带范围：`source/<id>/outline/**` 与 `source/<id>/world/**`；带 `span` 与 `beatRange`：号段内的 Beat 与这段的笔记 `notes/<号段>.md` | 见下文「Source 抽取的分工」 |
| `main` | 与根相同 | 通用委派 |
| `researcher` | `reference/**` | 随切片 E 才有，现在 `delegate` 不接受它 |

**子任务带一句给作者看的标题**（2026-10-06）：`delegate` 有可选的 `title`，模型写十来个字说这个子任务做什么（「抽取第 21–40 章」），没给就取 goal 的第一句截到 24 字；审稿按层与范围起（「审正文 · 3 节」）。标题记在 Task 上、随 `session.tasks` 给界面，对话里子任务那一行显示它，不进任何模型请求。原来那一行只有「子任务执行了 47 项操作」，斗破那次 16 个并行的抽取分不清谁负责哪一段；做法对照 Claude Code 的子智能体（一行任务描述加统计，内部步骤收起）。

**读取范围同样随角色走。**文件读取与领域查询的候选扫描共用 `ConfinedExecutionEnv.canRead`：Writer 不读 Source，Source 角色只读所选 Source，搜索、状态与检查不得绕过它。Source 委派只编译 Source 输入，不预先构造 Target Frame；Writer 只构造 Write Context。Source 检查范围由角色显式传入，不能从「候选没有 Target」反推：根候选删空 Target 时仍须报 Target 缺失。根 Agent 仍读取完整候选。

子智能体的工具（`agent.ts` 的 `subagentTools`）是 `project_status`、`read` / `list` 与按写范围给的文件工具（`write` / `edit` / `copy` / `move` / `delete`）、`search`、`impact`、`check`、`frame`、`compact_context`，除 writer 外还有 `read_source` / `search_source` / `source_coverage` / `story_guide`，做设计的 `main` 子任务还有 `design_context`，加交付用的 `submit_task`；根 Agent 有而它们没有的是 `commit`、`delegate`、`review`、`write_context`，以及桌面入口的 `workbench`（查询界面与应作者要求展示文档，见 [ADR-0037](adr/0037-agent-workbench-context.md)）。Worker 是权限形状——task-local、无 `commit`、不递归委派、不 pull inbox——不是角色；两者正交。**子任务的角色就是它的 profile**，TaskRecord 的 `kind` 与 SUBAGENT_STARTED 的 `name` 都记它（`writer`、`source-reader`、`source-extractor`、`main` 来自 `delegate`，`reviewer` 来自 `review`，`judge` 来自 `suim rank`），界面按它显示设置页里同一个档位名。2026-10-05 之前另有一维 kind（`subagent` / `review` / `rank.round`），按建它的入口起名，其中 `subagent` 说的是类别本身；角色推得出入口、入口推不出角色，所以只留角色，读旧记录时界面仍认那三个值。

没有预规划：`plan` / `execute_task` 已删（第 2 节）。根 Agent 要分几步做，写在自己的回复里；`delegate` 是同步调用，结果回来再决定下一个。例外是写入不重叠的委派，见下一段。

写入权规则不变：同一候选同一时刻一个写入 owner，根 Agent 等待子 writer 时不写该候选；独立只读任务或隔离输出才能并行。**并行只开给写入不重叠的委派**：同一次回复里的多个 `source-reader`（各写各的笔记），以及带 `beatRange` 的 `source-extractor`（分段抽取与补全，各写自己号段的 Beat 与这段的笔记，号段不重叠写入就不重叠）。真实收益成立：斗破抽取里 3 个 source-reader 一次派出却串行跑了约 30 分钟，host 12 个并行只要 4–9 分钟。工具用 `parallel(params)` 声明是否可并行及独占输出键。`runTaskLoop` 按原调用顺序推进，只把当前位置开始、相邻且输出不重叠的动作一起推进到 result_ready；先前的串行动作必须先完成，重叠号段自动串行，规则如下：

| 问题 | 做法 |
| --- | --- |
| 结果顺序 | 按派出顺序交付，模型看到的顺序是确定的 |
| 作者打断 | 整组共用 turn 的 signal，一起停 |
| 基础设施故障 | 等同组停下，再抛第一个 |
| 用量 | 各记在自己的 Task 上；合计进本轮的用量检查点，到线时同组各在自己的下一次请求之前停 |
| 写冲突 | 同一进程内按规范文件路径串行完成 hash 核对与落盘，拒绝过期写入；外部编辑器与 host 不参加此锁，hash 只能尽力发现它们的竞态，不承诺跨程序原子 CAS |
| 恢复 | 同组被打断的动作各补「被打断」的结果；子任务用 `resume_task` 续，同一次回复里续的照原委派的判定并行 |

checkpoint 的写入为此排队：快照在调用时同步取，后取的一定后落盘。writer 不并行——后一节的 Write Context 要带前一节刚写好的正文；整合、统一修与 `main` 会大面积改同一棵目录。不新增 graph engine。

### Source 抽取的分工（2026-10-03 定）

忠实抽取一部原作（斗破前 120 章约 31 万字）要同时满足：忠实完整（包括没被强调的伏笔）、与模型窗口无关（默认的 GPT-6.1 Sol 是 272k，DeepSeek 是 1M；中文约一字一 token，120 章原文本身就接近 272k）、语义只有 Story Language 一份、并行时写入不重叠、覆盖有确定性证据（笔记 `span`）、中断可续、host 能照做、少花输出、查漏有独立于抽取者的第二双眼睛。按这些约束定的流程是 **分段抽取 → 整合 → 事后补全 → 统一修 → 审稿一轮 → 提升**：

1. **分段抽取（并行）**：按章界分段，每段原文不超过窗口的两成左右。每段一个 source-extractor 直接读原文、写这段的 Beat（各段预分 Beat 号段，Beat id 是身份不是序号），再写一份短笔记：`span` 加交接——这段新出场的对象、数值、知情变化、未解问题、截在段界上的事件。它不建人物档等全书对象。分段由 `source_coverage` 的 `segments` 现成给出（在章标题处切、长短接近，第 k 段号段从 k×100+1 起，只有一段时不设上限），根 Agent 照着在同一次回复里派出；各段互不等待，跨段衔接归第 2 步。要模型自己规划分段时，GPT-6.1 Sol 两次都只先派第一段（10-03 的 120 章先派一个 reader，前 24 章只派第一段、还要它给下一段交代状态），说明里写「一起派出」压不住。
2. **整合（串行）**：一个 source-extractor 读全部 Beat 与笔记，建人物 / 地点 / 物品 / World / Contract（人物基底按全书证据）、声明 Secret、定分卷写 index、连跨段 `refs.beat`、合并被段界切开的事件、统一异名，`check` 通过。
3. **事后补全（并行）**：每段一个 source-extractor，预载本号段已有 Beat（按字节控制，超出的文件给读取路径），全书抽取保留跨段搜索与读取；结合后文揭示回头看：补漏记的情节与没被强调的伏笔、修错，只改这段的 Beat；跨段改动列清单交回。没被强调的伏笔只有知道后文揭示才认得出，所以查漏放在整合之后，不放在第一遍。
4. **统一修（串行）**：按清单改跨段的东西，`check`。
5. **审稿一轮（只读）**：整书层面的一致性与语义；不为求 pass 反复审。

**为什么不是以前的「先读后抽」**：并行 reader 先把原文改写成笔记，抽取再读笔记。笔记要么太短丢因果（10-02 GPT 版只有原文的 12%），要么太长等于照抄（10-03 小样本 62%–79%，与原文 8 字片段重合仅 11%，是逐段复述）；而写好的 Beat 本身就是笔记该有的样子（因果完整、可以详细），先笔记后 Beat 是同一件事做两遍、多损失一道。并行 reader 各只看见自己那一段，伏笔更认不出来；Source 审稿读笔记加抽取时，笔记里漏掉的东西抽取与审稿共用同一个盲区。**为什么不是单个抽取者边读边写**：与窗口无关、也只读一遍，但全程串行，而且没被强调的伏笔在第一遍读不出来，照样需要带着答案的第二遍。**为什么第二遍是补全而不是审稿**：目的是让抽取更完整，做成只读审稿就要「出意见 → 派子任务改 → 再审」，10-03 的 120 章运行来回了三轮。

窗口只决定分段大小；超长的书在第 2 步应先按卷整合、再整书整合，流程不变——这一步还没写进模板。第 3 步不再将整份抽取预载给每个补全子任务；三国前五十回已验证按号段预载与跨卷按需读取（[验收](validation/2026-10-15-large-source/README.md)），不再沿用「全书开场放不下，所以补全做不了」的结论。Story Language 不变：笔记仍是 `span` 加交接，覆盖率与 `review:source` 的规则照旧。这是给根 Agent 的计划模板（`SOURCE_EXTRACTION_PLAN`，随 `source_coverage` 的 segments 一起给根 Agent；2026-10-05 之前常驻在 `delegate` 的说明里，每次根请求都带），不是代码里的固定流水线；分段与补全两步按写范围并行，整合与统一修串行。

子失败返回结构化失败与实际完成范围，父可改策略、新建工作或问作者，不自动无界重试；被打断的子 Task 由父模型用 `resume_task` 从它自己的 checkpoint 续。已完成的 Task 不重开，修订另建。

## 10. 模型切换与预算

**换模型**：没有单独的换绑命令，新模型随 `session.send` 的 `model` 一起给，从这个 turn 起生效；每条 `AssistantMessage` 自带实际 provider / model，归因不需要额外记录。半途停下的 turn 换了模型也照样续（第 5 节）。新绑定不带入原模型的思考档位（[对话模型选择](#对话模型选择与默认配置)）。子 Task 的绑定在它创建时冻结，跑完为止，`resume_task` 续做时也用它。

**没有预算，有每轮用量检查点。**创作路径不设调用次数、token 或花费上限：曾经的 `RunBudget`（maxModelCalls / maxTotalTokens / maxCostUsd）默认就是空对象，没有一个真实 Run 设过它，按次或按量的上限还会误砍正常产出。根 Agent 与子任务的 `maxTurns` 都是 `Number.MAX_SAFE_INTEGER`，唯一的上限是 `rank-experiment.ts` 里评委的 `JUDGE_MAX_TURNS = 3`。留下的是**用量**：session 累计的已知 usage 与未确认调用数照常显示（作废的请求可能已计费，作者看的就是它），在途调用可能超出估计，缺失用量不能当作已确认的零。

**每轮用量检查点**（2026-10-04 加）：一个 turn 里根 Agent 与全部子任务的折算用量合计到 `TURN_USAGE_CHECKPOINT_TOKENS`（600 万），下一次请求之前停下，turn 回 `idle`，`lastFailure` 记 `turn_usage_checkpoint` 并说明用了多少、按目录价估算花了多少。折算用量（`weightedUsage`）是未缓存输入与缓存写按一、缓存读按一成、输出按五倍，取主流模型目录价的大致比例，不随单价变。子任务不算失败（算失败的话父模型会重派一个、从头再花一遍），turn 收口时标 interrupted；作者说一句「继续」，根 Agent 看到被打断的委派，用 `resume_task` 让子任务从自己的 checkpoint 接着跑。它与预算的区别：不砍任何产出，不替作者判断值不值，只保证没人看着时一轮最多用掉这么多。**目标自动续的轮次与作者开的那一轮共用一个窗口**（`TurnOptions.usageCarried`）：作者说一句话才重新计，所以有了目标，没人看着时的上限也不变（`goal.test.ts` 守着）。起因是 2026-10-04 抽三国时 5 个补全子任务在压缩里空转了 19 分钟、估算 $92（[验证记录](validation/2026-10-04-sanguo-example/README.md)）——那个循环当天修了，但循环长什么样事先列不全，兜底必须与形状无关。

单位为什么是折算用量。当天先做的是按美元（$10）停，作者指出不同模型成本不一样：同样一次斗破整本抽取，按目录价在 GPT-6.1 Sol 上约 $15、DeepSeek Flash 上约 $1、Claude Opus 5.5 上约 $30。一个美元数对便宜模型等于放任空转（DeepSeek 上空转要烧掉十倍于最重正常任务的量才停），对贵模型又频繁打断正常工作；一轮里根、writer、reviewer 也可能是不同模型，只有与单价无关的量能相加。原始 token 总数也不行：三国空转 4,844 万、斗破整本抽取 3,949 万，分不开——空转几乎全是未缓存请求（缓存命中 6%），正常的长任务大多命中缓存。折算之后空转 4,620 万、斗破整本抽取 880 万、三国分段加整合 485 万，差得开。600 万的依据就是这三个数：最重的正常单轮撞线一次，三国那种一轮做完，空转在七分之一处停。换成钱，在 GPT-6.1 Sol 上约 $12、DeepSeek Flash 约 $1.7、Claude Opus 约 $24，对应的是同样的工作量。在途的请求照常收完，超出的只有它们（并行的同组子任务各多一次）。阈值作者自己调：桌面在设置页「模型配置」的默认模型下面（200 万 / 600 万 / 2,000 万 / 6,000 万几档，按默认模型的目录输入单价标出约合多少钱），`suim` 读 config.toml 的 `session.usage_checkpoint`（同一份文件，范围见 `USAGE_CHECKPOINT_TOKENS`）；每个 turn 开始读一次，改了下一轮生效。不设「关闭」：停下不丢任何进度，要整夜跑就调大。为什么开放调整而形状规则写死：别人的形状规则都写死（Gemini CLI 只给一个整体关闭的开关，OpenHands 不开放），有上限的都让作者调（Roo Code 设置页的 Max Requests / Max Cost、OpenHands 的 `max_budget_per_task`、Gemini CLI 的 `maxSessionTurns`）；默认开着又不能调的只有 Cursor 早年的 25 次工具调用，论坛上抱怨最多，后来付费版取消。我们的检查点默认开着，就得能调。

兜底一共四道：`run_no_progress`（第 4 节）、子任务的 `task_not_submitted`、用量检查点与作者打断。它们都停不住「持续产出但方向错了」的 turn——检查点只封住它花多少，不判断方向，这是有意的取舍，代价见第 4 节「进展型兜底」。**这两段是「没有预算」与用量检查点的完整说明，其它文档只留一句加链接。**

**没有暂停状态**（2026-10-06 起）。原来有三种情况停在 `paused` 等作者：模型请求结果未知、动作停在半途无法核对、半途换了模型或工具面，都随半途核对删了（第 5 节）。现在 turn 非正常结束一律回 `idle` 加一句原因（`lastFailure`）：`run_no_progress`、`turn_usage_checkpoint`、`model_call_failed`、`process_restart` 等，作者的下一条消息就是继续。`file_write_conflict` 作为工具错误交给模型（它读到的已经是新内容，重读再改），不结束 turn。

### 对话模型选择与默认配置

桌面传入 `ModelChoice`（provider、model 与可选 thinking），不传凭据和任意模型参数。Gateway 根据同模型的有效默认参数与显式思考选择冻结根 Agent 绑定，存入 session；普通恢复与进程重启沿用它，不追随设置页的后续修改。思考档位由 pi-ai 模型目录与 Gateway 已接通的 API 参数映射确定；config.toml 的 `profile.thinking` 保存原始档位，绑定时转换为 API 参数。环境或运行覆盖模型、参数时，不把原模型的思考档位带入新绑定。未实现映射的自定义 API 不展示虚假的思考选择。普通对话不自动分配费用或 token 额度。配置里没单独设的角色委派时跟随这次对话的绑定（模型与参数照抄，profile 名换成自己的），单独设过的按配置绑；所以作者在输入框给一段对话换了模型，它委派出去的 writer 与审稿也跟着换，启动预检查过的那个模型就是子任务要用的。

## 11. 桌面、命令、事件与 owner

命令目录由 `packages/sdk` 定义（为什么是两份，见[系统架构](architecture.md)第 8 节）。session 相关的命令如下；只在一个传输上有的命令标了出处（CLI 是 `SUIM_CLI_COMMANDS`，IPC 是桌面的 `LOCAL_COMMANDS`）：

| 命令 | 语义 |
| --- | --- |
| `session.send { sessionId?, text, model? }` | 入 inbox；没有 sessionId 就新建 session；`idle` 则启动 turn，`running` 则在下一边界注入；同一作品已有别的 running session、且持有进程还活着时拒绝（`session_running`，跨进程）。返回 `{ sessionId, sequence }`。换模型也走它：没有单独的换绑命令（第 10 节） |
| `session.interrupt`（IPC） | 第 3 节。CLI 没有：每次 `suim` 调用是新进程，停不了别的进程里跑着的 turn，自己跑的那一轮按 Ctrl+C |
| `session.list` / `session.show`（CLI）/ `session.tasks`（IPC） | 查询；摘要投影只有一份（`sessionSummary`），标题是 inbox 第一条。候选 diff 是 `project.diff`，没有 `session.diff`——候选不属于 session |
| `session.inbox`（IPC） | 作者消息队列，每条带是否已被取走 |
| `session.action`（IPC） | 对话里点开一个动作时的完整参数与结果。事件里的 `suiming.action` 只带一句摘要，完整内容在跑它的那个 loop（根 Agent 或子任务）的 checkpoint 里，点开时才读（按 checkpoint 保留最近四份入口字节，并复用有界的不可变编码节点缓存；在 actions 中逐块查 id，只解开匹配动作的参数与结果，不读其他动作结果和消息，未命中一块时让出主进程；完整恢复仍走原有解码，格式不变。1314 动作的真实历史复测见[记录](validation/2026-10-14-version-and-conversation/README.md)），不在事件里再存一份。依赖 checkpoint 的 `actions` 不被裁剪，与 `resume_task` 同一个前提 |
| `session.events`（CLI，`--after`）/ `session.attach`（IPC，`afterSequence`） | 从持久游标读事件；attach 只读，不启动执行 |
| `session.delete`（IPC） | 第 3 节 |
| `rank`（CLI） | Eval 协议，见下 |

**AG-UI 映射天然对上**：`threadId` = sessionId，`runId` = turn id，`RUN_STARTED` / `RUN_FINISHED` 每个 turn 一对（失败也是 `RUN_FINISHED`，带 `result`，不发 `RUN_ERROR`，`state-events.ts`；2026-10-06 之前的 `paused` 以 `outcome: interrupt` 留在旧事件里）；此外是消息、`ACTIVITY_SNAPSHOT`（`suiming.action` / `suiming.turn`）与 `CUSTOM`（只有 `suiming.session`）。**子任务就是 AG-UI 的 subagent**（2026-10-05 起）：每个 Task——`delegate`、`review` 与 `suim rank` 的每一轮派出的——开始跑时发 `SUBAGENT_STARTED`（`subagentRunId` = task id，`name` = 子任务的角色），完成发 `SUBAGENT_FINISHED`（success），失败发 `SUBAGENT_ERROR`，被打断或停在用量检查点发 `SUBAGENT_FINISHED`（suspended），下一轮续跑时以同一个 id 再发 `SUBAGENT_STARTED`；子任务自己的话与动作都带 `subagentRunId`，根 Agent 的不带。官方客户端要求本轮结束前子任务都已结束，所以同一次确认里子任务的事件排在 `RUN_FINISHED` 之前；attach 快照在运行没结束时补上还在跑的子任务的 `SUBAGENT_STARTED`，还在流的消息按开始加已有内容重放。之前用的自定义 `suiming.task` 活动与 `metadata.suiming.taskKind` / `taskId` 已删；读 10-05 以前落盘的旧事件时，界面与 CLI 仍认旧标记。白名单在 `sdk/src/run-event.ts` 的 `validateProductEvent`。事件先持久后发布，稳定 id 补发去重；短批增量先持久再发。每个事件都落在某次运行之内（新建 session 不发 `suiming.session`，没跑过的对话 attach 快照为空）：桌面用 AG-UI 官方客户端 `@ag-ui/client` 拼消息，它按运行生命周期校验整条流，不符合就整条报错（`run-event-stream.test.ts`）。桌面的「正在生成」由 `RUN_STARTED` / `RUN_FINISHED` 派生。

`rank` 不是对话：它是脚本驱动的 Eval 协议（同一 Beat 多版正文匿名打乱交给隔离评委）。它用 `session.kind = "rank"`——没有 inbox、没有根 loop，由脚本创建若干评委 Task（角色 `judge`，key 是 `rank.round:N`）并把汇总存为 session 结果——零新存储；不搬出 harness。

Electron 主进程拥有 Runtime、数据库连接、凭据与 session owner。renderer reload、attach / detach、关窗只改订阅，不停正在跑的 turn；明确退出则 interrupt 在途 turn，在 5 秒的退出窗口内有界收口（`apps/desktop/src/main.ts` 的 `finishQuit`：工作区收尾最多 3.5 秒，余下留给观测），释放 owner。重开后 session 回到 `idle` 并记一句 `process_restart`，作者一句话就续上。观测：每次进程内驱动建一个 trace，`langfuse.session.id` = sessionId，重启用新 trace；不试图跨进程恢复 span。

## 12. 存储与模块边界

**本地 SQLite v6**（Canon 在作品目录的 git 仓，[ADR-0010](adr/0010-git-as-canon-storage-engine.md)；SQLite 只有执行数据）：

| 表 | 内容 |
| --- | --- |
| `sessions(id, project_id, status, data_json)` | kind、model、usage、checkpointRef、lease、turn 序号、lastFailure、时间戳、version |
| `tasks(id, session_id, status, data_json)` | kind、key、parent action id、model（冻结）、checkpointRef、usage、result / failure（初始 prompt 在它自己的 checkpoint 里，见第 5 节） |
| `session_inbox(session_id, sequence, text, queued_at)` | 作者消息队列；第一条消息也在这里 |
| `session_events(session_id, sequence, event_json)` | AG-UI 事件日志 |
| `execution_command_receipts` / `execution_objects` / `projects` | 命令回执、执行对象、「哪个目录是哪个 Project」的部署登记 |

正文审稿可以按实际章节，也可以按情节选取关联章节。编译时保存审稿主体摘要，交付或恢复前重算，不匹配则重新委派。邻章只供衔接参考。全知审稿与初读使用各自的输入边界，见[派生状态](derived-evidence-design.md)。

checkpoint 按下文 [checkpoint 归档](#checkpoint-归档)的片段引用保存。

**开发期旧库不自动转换，恢复先保全数据。**库只认 v6，遇到旧版本在模型调用前拒绝打开（`unsupported_local_store_schema`），不修改旧表。先退出写入进程，完整备份 `.git`、整个 `.suiming` 与作品文件，使用兼容版本读取原对话。若明确只继续作品，可在另一完整副本中移出整个 `.suiming` 再打开，接回 git 中的 Canon；旧对话不会自动迁入。不能只挪 SQLite 而遗漏日志与 execution objects，具体步骤见[仓库迁移与恢复](repository-recovery.md)。2026-09-13 不为四个旧 Run 写转换器是一次开发期取舍，不是未来升级可丢作者对话的承诺；正式发行仍需按实际支持版本完成升级保全验收，不建立第二执行内核。

**Cloud 实现已删除。**未来远程部署复用届时的领域与 Harness，不预建第二套状态机，见 [ADR-0030](adr/0030-remove-frozen-cloud.md)。

**模块边界**（从目录树读不出来的）：

- `suiming-harness.ts` 是唯一组合入口，`loop.ts` 是唯一循环，动作状态活在 `loop.ts`。进程内句柄 `HarnessSession` 不是持久实体。
- `SuimingHarness` 只认 `HarnessProjectPort`；`harness/` 对 `local/` 的 import 保持为零，由 `project-port.test.ts` 钉住。端口是 session 语义（`readInbox` / `readSessionEvents` / `appendSessionEvents`），加上 `paths.checkoutPath` 与带 receipt 的 `commitCheckout`；新增成员必须先有 harness 的调用点。
- `ConfinedExecutionEnv` 的 rootPath 是 checkout，`story-search` 扫 checkout。
- 调研工具的网络实现放 `harness/research/`（切片 E；undici + HTML / PDF 转文本），只被 harness 调用；搜索后端 adapter 与模型 provider 一样是可替换的，但不做成第二个 gateway。`run_command` 的 Seatbelt profile、解释器探测与子进程封装放 `harness/sandbox/`（切片 F）。

### checkpoint 归档

checkpoint 复用 execution object 保存不可变 JSON 片段，长数组按固定块引用，恢复点只新增变化的节点；请求的输入只在内存里，不进 checkpoint：恢复时没收到回复的请求从消息列表重新组装（2026-10-06 之前的 checkpoint 存过当前请求的 Context，下一次请求时清掉）。消息、动作结果与历史恢复点可完整回读；不可变消息和输入只复制一次。

读取侧按对象 ID 缓存不可变编码节点，共享在途读取，最近使用优先，最多 10,000 节点且按编码字节计不超过 32 MiB；每次解码仍构造独立对象。turn 开始清掉读写缓存，避免沿用已被回收的节点。

本地控制器在 turn 结束后最多每天回收一次执行对象，保留最近一小时写入。回收先遍历 Session / Task 的 checkpoint 与结果引用，每批删除在事务内复查活跃 turn 与扫描开始时的实体版本集合；期间即使有 turn 开始又结束，版本变化也让本次回收停止并待下次重扫。可达对象丢失时返回 incomplete，不删对象、不登记成功时间；丢失与异常输出进程诊断。Canon、作者记录与命令回执不在此回收范围。

## 13. 实施切片

2026-09-13 的重构按行为变化从大到小切成 A–G，词汇改名放最后。A（Run 变长寿，删交付协议、scope、预算与 worktree）、B（Conversation / Run / Attempt 合成 Session，SQLite 重建，删 Cloud 执行）、D（命令目录、CLI 与桌面改名，删 TUI）、G（evidence 改为从 Canon 历史派生，见[派生状态](derived-evidence-design.md)）都已落地，经过见[变更记录](changelog.md)。余下三片：

| 切片 | 内容 | 状态 |
| --- | --- | --- |
| C | loop 与 Context | 完成（2026-10-05）：模型按 turn 绑定、steering 只给根、turn 开始的状态行与结束对账、`write` / `edit` 带 `check`、`submit_review` 引文校验、窗口保护，以及边界折叠。2026-10-15 对齐专用摘要，取代清理与边界压缩附注。与原设计不同的三处——不按发送次数折、不做 `recall`、turn 结束后不自发摘要调用——理由见第 7 节 |
| E | 调研：三个工具、Researcher profile、config、安全边界、对账项（第 8.1–8.4、8.6 节） | 未做；`harness/research/` 预计新增约 400 行 |
| F | 计算：`run_command`（Seatbelt profile、解释器探测、超时与输出上限、折叠；第 8.5 节） | 未做；`harness/sandbox/` 预计新增约 150 行，无新依赖 |

每片先补验收测试再改代码，测试名进第 14 节的表。

## 14. 故障验收

每一行是一种故障或操作，右边是它必须得到的结果，最后一列点名覆盖它的测试（`文件名`「测试名」，文件在 `packages/runtime/test/`，另注的除外）。测试改名时同步这张表（它曾漏改半个多月，一半的测试名指向不存在的测试）；**「没有测试」的行实现时补**。

| 故障或操作 | 必须得到的结果 | 覆盖它的测试 |
| --- | --- | --- |
| 请求仅 prepared 即退出；effect_pending 后响应未确认 | 前者撤回；后者作废、记为 unknown，用量里照记一次未确认调用；都回到 ready 用当前消息重新组装，不停下等作者 | `agent-loop-persistence`「请求前恢复点保存失败时不调用 provider、不执行工具」；`harness-recovery`「模型回复没收到就退出：续跑作废那次请求，用当前消息重新组装（带上新的话），不停下等作者」；`agent`「模型回复没收到进程就退出：下一句作废那次请求、记一次未确认调用，不停下等作者；换了模型照样接着原对话」 |
| 作者停止落在 effect_pending 已确认、请求还没发出之间 | 退回 prepared，turn 回 idle 不记故障；下一句只发一次请求，带着停止前后两条消息 | `agent`「interrupt：停止落在请求记为已发出、实际还没发出时，下一句照常回答并带上新消息」 |
| 响应已保存、工具尚未执行 | 使用原消息、动作 id 与参数，不重新请求模型决定 | `agent-loop-persistence`「用量持久确认失败时不执行该响应中的任何工具」 |
| 多工具批次中途退出、结果乱序到达 | 复用已保存结果，没有结果的补「被打断」或「没有执行」，按模型原始顺序交还 | `agent-loop-persistence`「工具事件保存失败时停止同批次后续工具和下一次模型调用」；`run-event-stream`「恢复对话保留消息与工具的原始次序，工具更新不移到末尾，也不修改持久事件」 |
| 动作执行到一半进程退出 | 不重做，补「执行时被打断」；同一批没开始的补「没有执行」，由模型决定 | `harness-recovery`「进程在动作执行时退出：续跑不重做它，补「执行时被打断」；同一批还没开始的补「没有执行」，由模型决定」 |
| ProjectRevision 已提交、Action 未确认 | 不重做提交；被打断的 commit 按回执告诉模型已提交成哪个版本，提交数不增加；只读回执，作者在两轮之间对那些文件的修改原样留着 | `harness-recovery`「同一 turn 两次阶段提交；第一次 revision 已确认但动作结果丢失时，续跑按回执告诉模型已经提交，不重复提交」「提交成了、动作结果没存上，重开前作者把那个文件改成了别的内容 / 改回了提交前的内容：…」；`local-project-service`「open 能恢复数据库已提交但 checkout 尚未 materialize 的崩溃窗口」 |
| 子 Task 已完成、父未收到 | 父动作的「被打断」结果说子任务已做完；`resume_task` 交回保存的结果，不建第二个子任务 | `harness-recovery`「子任务完成后父 checkpoint 确认丢失：父 Agent 看到子任务其实已做完，resume_task 交回保存的结果，不建第二个子任务」 |
| 子任务被打断（作者停止、应用退出、用量检查点） | 父动作结果给出子任务 id、进度与续做的办法；`resume_task` 从子任务自己的 checkpoint 续，一起被打断的可在一次回复里同时续；不存在的 id、同一次回复里续第二次、当初的模型用不了，都是工具错误，turn 不崩 | `agent`「作者停下正在跑的子任务再说一句…」「应用退出打断的子任务与作者停下走同一条路…」；`agent-source`「被打断的两个 source-reader：根 Agent 一次回复里用 resume_task 同时续上…」「同一次回复里对同一个子任务调两次 resume_task…」「子任务当初用的模型现在用不了…」 |
| interrupt 时子 Task 已确认的结果与用量 | 留在执行存储里，父不因此继续推进；不回滚已提交作品 | `execution-state`「子任务只能在 running 的 turn 里建；turn 结束把还在跑的子任务标 interrupted，续跑接着来」；`agent`「interrupt：打断的 turn 回 idle 不记故障；消息列表与候选文件保留，下一句接着跑」。「父已取消、子结果迟到」仍没有测试——委派同步，无异步迟到路径 |
| 重复发送同一条作者消息 | command receipt 去重，返回原序号 | `workspace`「命令重发校验输入：并发 send 只有一个 controller，跑完后的重发返回原回执不再开 turn」；`execution-persistence`「inbox：idle 与 running 都排队，turn 非正常结束后照样收，相同命令返回原序号」 |
| **turn 结束后作者再发消息** | 同一 session 继续。工作稿及此前写入的范围仍在，未授权的手改不随 Agent 一起提交 | `agent`、`author-revision` 的续写与重启场景 |
| turn 结束时候选未提交 | turn 正常结束；对账事件给出未提交数与这一轮改了哪些文件；下一 turn 可提交 | `agent-write`「未提交的模型候选不会因为停止输出而进入 Canon；候选留在 checkout 等下一轮」；对账：`agent`「turn 结束事件带对账：作者几条、意图 / Design / 正文各改了什么、提交了几个版本、还剩几个未提交」 |
| **作者与 Agent 改同一文件** | 全文保存核对读取版本，局部改稿核对唯一原文和同段变化。独立手改留在工作稿，冲突不部分采用 | `file-tool-concurrency`、`story-change`、`workspace` 及桌面 `concurrent-file-editing` |
| **试写跨卷、途中退出、改用另一模型** | 旧稿不因试写改变，初读看不到后文，采用时整项同版生效。指针推进后中断可补完，撤回保留后改 | `first-reading` 与 Runtime、Electron 两份 `author-revision` |
| 两个 turn 之间升级了工具面或宪法；停在一批动作中间时工具面变了 | 下一次请求就用新的；被打断的动作补结果，不按旧声明重放 | `harness-recovery`「停在一批动作中间时工具面变了：照样续上，被打断的动作补结果，新请求用新的工具声明」 |
| 退出后重开；换模型 | 重开同 session 从 checkpoint 续；换模型从这个 turn 起生效，半途停下的也照样续 | `agent`「进程重启：持有进程已死的 running session 收敛回 idle 记 process_restart，下一句从 checkpoint 续」「模型回复没收到进程就退出：…换了模型照样接着原对话」；`execution-state`「删除 session 带走它的子任务；turn 进行中不能删」；`conversation-model`「session 的模型独立于全局默认，思考参数真实传入；turn 边界换绑与设置保存都不打断当前回复」 |
| 2026-10-06 之前落盘的 paused session | 打开作品时收敛成 idle，暂停原因转记为 `lastFailure`，作者一句话就能续 | `execution-state`「2026-10-06 之前落盘的 paused session：打开时收敛成 idle，暂停原因转记为 lastFailure，作者一句话就能续」 |
| 指令已接收但应用前退出；应用后确认回复丢失 | 下一 Context 恰好包含一次该消息；重放返回原确认 | `harness-recovery`「作者消息已存入 checkpoint 而消息发布失败时，恢复补齐同一条消息」；`agent`「turn 进行中作者补一句：模型停下时 inbox 有新消息就在同一 turn 里继续；turn 结束后的消息等下一个 turn」；`agent-loop-persistence`「读取 steering 失败必须停止，不能冒充没有作者指令而继续调用」 |
| 子任务运行中作者发消息 | 消息留在 inbox，子任务不接收；子任务返回后根 Agent 在下一边界取走 | `agent`「子任务运行中作者发消息：子任务看不到，交付之后根 Agent 在下一次请求里接着工具结果读到」 |
| 两进程争用、旧 owner 迟到 | 只有一个有效推进者；拒绝陈旧确认 | `execution-persistence`「SQLite 双连接各自新建 session：两边的都留下，后写的不抹掉先写的」；`workspace`「命令重发校验输入：并发 send 只有一个 controller…」；`execution-persistence`「SQLite 已提交但确认返回丢失时，旧实例停下，重开从原回执恢复」 |
| **`write` 到 Story 根之外** | 写入成功；`commit` 结果点名它未进版本 | `agent`「Agent 直接修改与阶段提交，不强制 Review 或子任务；不属于作品的文件不进版本，提交结果点名」（`scripts/count.py` 写进真实 checkout，`ignored` 与 `suim diff` 是同一份） |
| 模型把目录当文件读、写、删 | `is_a_directory` 作为工具拒绝回到模型手里，turn 继续；`list` 列一层目录、私有目录与读范围之外的不列 | `confined-env`「读、写、删一个目录：如实拒绝并指向 list，不抛原始 EISDIR 掀掉整个 turn」「list：列出一层目录…」——前者是 2026-10-01 真实模型回归里 Writer 读目录、原始 EISDIR 掀掉整个 turn 之后补的 |
| **动作进行中文件被外部改了** | `file_write_conflict` 作为工具错误交给模型，turn 继续 | 写入侧：`confined-env`「准备好的写入落盘前一刻核对写前的 hash：已经写过的不再写一次，外部改过的报写冲突、不覆盖」；loop 侧：`harness-recovery`「准备写入之后作者改了同一个文件…」（2026-10-04 补；此前 loop 把这个错误重新抛出，turn 失败，续接时又撞同一个冲突） |
| DB 写入失败、对象写入失败、IPC 发出失败 | 前两者不发布未保存结果或继续副作用；后者从持久游标重放 | `execution-state`「持久确认失败回滚命令，并禁止该实例继续推进」；`run-event-stream`「事件保存失败后不发布、不给后续事件放行」；`workspace`「状态与产品事件原子确认：事件 INSERT 失败时 turn 不会先收口」 |
| renderer reload / 重复 attach / 消息截断后重连 | 快照和游标一致，补齐已保存内容，模型调用与提交计数不增加 | `workspace`「状态与产品事件原子确认…」里的 `session.attach` 快照与 `afterSequence` 续读；`run-event-stream`「合批消息先保存，恢复用完整响应补齐尾部并按 id 去重」；`apps/desktop/test/desktop.test.ts`「Electron typed IPC：编辑 CAS、版本比较、窗口重载只 attach、作者回应、正文与独立审稿贯通」 |
| 模型主动压缩 | 只改变下一次输入，原消息、动作与作者指令保留；写摘要的那次回复里顺带调的工具，结果照常发 | `agent`「Context 压缩只改变下一次输入，原消息与动作在 checkpoint 里保留」；`context-window`「压缩和别的工具在同一次回复里：同一批读到的结果压缩后照常发，之前的才由摘要代表」 |
| 请求接近窗口、切小窗口、provider 超限与摘要中断 | 摘要旧历史，保留近期与最新要求；失败不替代历史；已有摘要恢复不重复计费 | `context-window`；子任务开场过大由 `agent` 验证 |
| 边界之后的大读取结果 | 新一轮或产生新版本的提交之后，之前超过 10 KB 的读取结果在请求里只留头尾与重调方法；干活中途的插话、没有改动的提交不是边界；委派这类重调不得的结果不折；checkpoint 原消息不改 | `context-window`「上一轮停下之后作者再说一句：之前的大读取结果折成头尾，这一轮读的照常全文；干活中途的插话不折，原消息不改」「提交产生新版本是边界：…」；`agent`「提交产生新版本之后，之前读的大文件在请求里折成头尾；没产生新版本的提交不算边界」 |
| `write` / `edit` 带 `check` | 写入失败不跑 Checker；写入成功后 Checker 结果与写入结果在同一观察里，检查不过也如实返回 | `agent`「write / edit 带 check: true：写完一并返回 Checker 结论，省掉紧跟着的一次 check 来回」；写入失败不跑 Checker 的分支没有单独断言 |
| `submit_review` 引文不在锚定文件里 | 该 finding 被拒，Reviewer 收到具体哪条；报告不落库 | `host-context`「context compile 给 host 的输入按路径列出作品文件；review record 写成 review/<id>.md…」里的 `review_quote_not_found`（host 与引擎共用 `composeReviewFile`）；Source 层锚在抽取文件上可以引原作，两边都没有才拒：`agent-source`「Source 审稿锚在抽取文件上的 finding 可以引原作…」 |
| **`fetch` 中途退出** | 与别的动作一样补「执行时被打断」，模型决定要不要重取 | **没有测试**（切片 E） |
| **`fetch` 私网地址 / 重定向到私网 / 超大响应** | 拒绝，工具结果说明原因，不落任何对象 | **没有测试**（切片 E） |
| **Researcher 试图写 `reference/**` 之外或调用 commit** | 拒绝；来源列表随结果对象交回父 Agent | **没有测试**（切片 E） |
| **`run_command` 超时 / 输出超限 / 试图联网、读写 checkout 之外或 `.git` / `.suiming`** | 超时与超限如实返回已捕获部分并标明；联网与越界读写被 Seatbelt 拒绝并出现在 stderr | **没有测试**（切片 F；本机 2026-09-13 手工验过联网与越界读两种拒绝） |
| **`run_command` 写了文件** | 结果里的改动清单与实际 diff 一致；Story 根内的进候选，之外的在 `commit` 结果里被点名跳过 | **没有测试**（切片 F） |
| **`run_command` 中途退出** | 不重跑，补「执行时被打断」，模型自己去看文件 | **没有测试**（切片 F） |
| 连续三次同一被拒动作 | 结束本 turn 回 `idle`，`lastFailure` 记 `run_no_progress`；下一条消息续 | `agent`「连续重复同一被拒绝动作：turn 以 run_no_progress 结束回 idle；作者下一句就能续」 |
| 同一动作同一结果连续三次（成功的也算） | 同上；中间结果变了（比如改过文件再读）不算 | `agent`「同一动作得到同一结果连续三次，成功的也算：以 run_no_progress 结束；中间结果变了就不算」 |
| 连续五次回复的动作全被拒、每次不同 | 同上 | `agent`「连续五次回复的动作都被拒绝、每次都不一样：同样以 run_no_progress 结束，不等它换着花样一直试」 |
| 一轮折算用量到检查点 | 下一次请求之前停，回 `idle` 记 `turn_usage_checkpoint` 与用了多少；下一条消息从原处续 | `agent`「一轮的折算用量到检查点：下一次请求之前停下回 idle，说明用了多少、估算花了多少；作者说继续就接着跑」 |
| 用量检查点落在子任务里、模型目录价为 0 | 根与子任务合计，与单价无关；子任务标 interrupted 不算失败，继续时根 Agent 用 `resume_task` 让同一个子任务从自己的 checkpoint 接着跑 | `agent`「用量检查点与模型价格无关、根与子任务合计；落在子任务里不算失败，继续时根 Agent 用 resume_task 让它从自己的 checkpoint 接着跑」 |
| 折算口径分得开空转与正常长任务 | 三国空转、斗破整本抽取、三国分段加整合的真实 token 构成：空转超阈值七倍，最重的正常单轮撞线一次，三国一轮做完 | `agent`「折算用量分得开空转与正常的重活：缓存读按一成、输出按五倍；原始 token 总数分不开」 |
| 一个会话里工具调用越来越多 | 每条执行命令只写自己改动的行；整份导出与整份重读执行状态的次数与工具轮数无关 | `agent`「执行命令只写自己改动的行：一个 turn 里整份导出与整份重读执行状态的次数与工具轮数无关」；单轮耗时随轮数的变化用 `docs/validation/2026-10-01-harness-review/bench.mts` 量，不做计时断言 |
| 启动 / 恢复的初始化 I/O 失败 | 记录原因、释放 lease；checkout 不动 | `agent`「turn 开始时读取作品失败：回 idle 记一句并释放 lease，下一句直接重试」「续跑时读取权威状态失败也释放 lease，并保留 checkout 里的候选文件」 |
| 收口等待本身卡住 | 有界返回，不把调用方挂死 | `local-session-controller`「waitForIdle 有界：请求收不了口时按时返回，不把调用方挂死」 |

测试层次不变：状态转换单测、faux provider 故障注入、真实 SQLite 重开与进程退出、真实模型跨能力委托、Electron 生命周期、作者长篇盲评。上表除 `desktop.test.ts` 那条属于 Electron 生命周期，其余都在前三层；真实模型那一层目前只有样例作品与 eval-022 的局部闭环。

## 15. 已决定与待定

2026-09-13 作者决定：**Attempt 删；旧执行数据不迁，能用就用不能用直接删；其他能删的都删。**据此删掉的东西列在第 16 节「拆」。仍待定的只有调研的搜索后端（第 8.2 节）。

## 16. 拆与放开：逐项判定

判据两条：终局形态需不需要；是不是我们自己设的闸。对照物是 Codex / Claude Code 有没有同样的东西。

**拆**（都已从代码里删掉，不要重建；为什么在括号里的节）

- 执行模型：Conversation / Run / Attempt 与 Run 的七态状态机、per-session worktree（`worktree.ts`、三方合并、`run_merge_conflict`、`run.diff`）、`plan` / `execute_task`（第 2 节）；对应的 SQLite 表与 eval-022 的旧 Run 和事件（第 12 节）。
- 交付与交互：`finish` 与交付协议、`ask_author`、`read_conversation`、历史文本注入（`conversation-context.ts`）、steering 序号核对（第 3、4 节）。2026-10-17 的目标（goal）不是它们回来了：作者主动开、不开时照旧，完成由模型用 `update_goal` 标（第 3 节）。
- 权限预设：scope 与 `run.design` / `run.write` 等入口、`writable()` 与 `writableRoots`、`delegate` 的 `writablePaths`、`review_scope_mismatch`（第 6、9 节）。
- 预算与暂停：`RunBudget` 及其预留记账、`budget_exceeded`、CLI 的 `--max-*`、桌面的预算展示；`paused` 的另外五种原因（第 10 节）。2026-10-04 加的每轮用量检查点不是它们回来了：不砍产出、不停下等作者，作者一句话就续。
- 半途核对（2026-10-06）：剩下的三种 `paused` 与 `session.resume`、CLI 的 `session resume --retry-unknown` 与 `session interrupt`、桌面的「继续 / 确认重新请求模型 / 放弃这次核对」；checkpoint 的 `binding` hash 与 `binding_mismatch`；工具的 `replay` / `prepare` / `reconcile` 与持久 journal；`task_stopped_by_author` 与 `AuthorStop`（第 5 节，[方案](history/recovery-simplification.md)）。
- 冻结与快照：`promptBinding`、按次 ContextSnapshot（`noteRead`、`contextArtifacts`、`suiming.context` 事件、`sessionEvidence`；改版时 eval-022 的 `evidence/contexts` 是零）、`freezeCandidate`、harness 里的临时 `ProjectRuntimeSession`（第 4、5、7 节）。
- evidence 层：DesignCommit 与 `commit` 的 `freeze` 参数、StoryText lineage、MaterialEvidence 与 ReviewReport 的 snapshot 绑定、`record_source` / `source_notes`、Source 交付门 `requireRootMaterialEvidence`，改为从 Canon 历史派生（切片 G，见[派生状态](derived-evidence-design.md)）。作者 2026-09-12 就问过「可以去掉 DesignCommit 和血缘设计吗」；改版时 eval-022 的 Canon 里 evidence 只有 4 个 design-commit，contexts / reviews / material 全零。`read_source` 与 `formatSourceCheck`（Source 审稿的输入）留着。
- 其它：`ExecutionInputReference` / `ExecutionResultReference` 的 kind 联合、`retry.ts` / `requests.ts`、Cloud 执行 adapter（[系统架构](architecture.md)第 9 节）、TUI（[技术栈](technology.md)「暂不引入」）。

**放开**（不是我们该设的闸）

- 写范围是整个 checkout（`.git` / `.suiming` 与 host 接入目录除外），合法性由 codec / Checker 在 `commit` 判（第 6 节）。
- `source/<id>/**` 能不能改由 Checker 规则决定（原文导入后是否允许改是作品规则），不在工具层拦。
- Reviewer 审什么由消息定，没有 scope 校验。
- 作者任何时候都能说话；工具面与宪法升级了下一次请求就生效，不等下一个 session（第 3 节）。
- 讨论开关是作者开的，不是系统设的闸：Claude Code 与 Codex 的 plan 模式是同类。它只收窄能不能写，不按路径限定范围（第 6 节）。ADR-0038 的三种协作模式已收成这一个开关（ADR-0039），不要把「协作」（能改不能提交）或别的权限档位加回来：我们的写入都是候选、提交可回滚，没有两家权限模式要防的收不回的动作。
- 计算的边界是 Seatbelt，不是解释器：bash 在沙箱里，python 只是能跑的东西之一（第 8.5 节，未实现）。

**留**（每条一句为什么）

| 项 | 为什么 |
| --- | --- |
| Checker 在 `commit`；子智能体无 `commit` | 一旦失守直接坏作品 |
| Seatbelt、私网拒绝、只 GET、只落文本 | 结构性边界，几十行 |
| 写入前后的 hash、提交回执、lease、checkpoint 归档 | 前两样不为崩溃核对：hash 发现作者与 Agent 同时改一个文件，回执让被打断的 commit 说清提交成了没有；lease 判谁在跑；归档前 checkpoint 曾到 2.8 GB |
| 折叠、摘要、`submit_review` 引文校验、turn 结束对账 | 第 7、6、3 节各自的数字 |
| 一个 Project 一个 `running` session | 没有 worktree 后并行会互相覆盖；要并行再给 session 配工作目录 |
| `story_guide` / `frame` / `design_context` / `write_context` / `project_status` / `search` / `impact` / `compact_context` | 原生匹配 Open Story Package 就是这几个 |
| 未确认调用计数 | 作废的请求可能已计费，作者看得见，几行 |
| `run_no_progress`（同一动作同一结果连续 3 次、连续 5 次回复的动作全被拒）与每轮用量检查点 | 根 Agent 的死循环兜底，回 idle；为什么是这几道见第 4、10 节 |
| 模型输出平面 `Type.Object` | 真实 provider 把 union 下的数组序列化成字符串 |
| `rank` 作 `session.kind` | Eval 协议，零新存储 |
| telemetry span | 可丢失的观测，不是真源 |
