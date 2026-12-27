# 系统架构

本文定义当前架构：模块边界、数据流向、真源与自建范围。2026-09-07 的产品选择见 [ADR-0011](adr/0011-desktop-product-and-autonomous-runtime.md)，执行方向由 [ADR-0012](adr/0012-own-suiming-harness.md) 修订，Canon 存储由 [ADR-0010](adr/0010-git-as-canon-storage-engine.md) 改为 git；具体执行规格见 [Harness 设计](harness-design.md)，完成度与已知缺陷见[当前状态](current-status.md)。

> **本文的纪律：每条架构属性都要能指到验证它的代码或测试，指不到的就删。**这不是文档洁癖：我们曾按一份写着六阶段的规范去读四阶段的实现，绕了一圈。

## 1. 结论

> **版本化 Story Artifact 保存作品长期记忆；单一 Agent 在作者的 checkout 上用受限文件工具迭代创作；Checker 验证确定性边界；Review 提供可反驳的判断；checkout 的 diff 作为一个 ChangeSet 原子推进 ProjectRevision。**

核心产品是 Electron 桌面创作工作台。桌面主进程和 `suim` 共用 Runtime。Codex、Claude Code 和 Grok 可以直接编辑同一个 checkout，通过 CLI 使用作品能力。

[ADR-0043](adr/0043-pi-durable.md) 将模型迭代、调度、消息、取消、压缩和恢复交给 Pi Durable。Suiming 定义创作角色、可见材料、可改范围与采用条件。版本权威始终在作品目录的 Git Canon。

| 名称 | 含义 |
| --- | --- |
| Suiming / `suiming` | 产品、主仓与代码命名空间 |
| `suim` | 唯一本地 executable；无子命令打印用法，子命令提供 agent-facing CLI |
| 作品目录 | 一个普通 git 仓库，工作树就是作者和 host agent 直接编辑的 checkout |
| `refs/suiming/canon` | 受保护的 Canon ref，只由过 Checker 的提交推进（`CANON_REF`） |
| `.suiming/` | 本地私有登记与事件库、每段对话的 Pi SQLite、作品锁和写入 journal。整体排除在作品格式外 |
| `suiming-story` | 旧开发仓与一次性迁移来源，不是当前 Runtime |

## 2. 最简心智模型

按 [ADR-0042](adr/0042-author-led-revision.md)，先界定作者要改变什么和希望读者经历什么。每次可以停在讨论、阅读、试写、采用或交付准备的任一处。

```text
作者的阅读问题或创作目标
    ├─ 选取证据 → 原文与长期决定 / 读者可见前缀 / 全知编辑
    └─ 提出修改 → 精确试写或选中的工作稿 → 复核原文、前提与授权范围
                                         ↓
                              实际差异 → Checker → 一个 ProjectRevision
                                         ↓
                             回到原文 / 独立撤回 / 检查交付条件
```

作者工作台、CLI 和外部 host 面向同一作品。Agent 可以自行探索和试写。模型负责找线索和判断读感，作品读写负责核对、版本和恢复。只有正式采用才改变权威版本。

## 3. 领域边界

| 边界 | 拥有 | 不拥有 |
| --- | --- | --- |
| Story | Story Language、Checker、硬状态重放、Frame 投影、Release 的纯规则 | 网络、数据库、模型调用 |
| Artifact | identity、路径 codec、Canon 存储（git）、ChangeSet 构造、Open Story Directory / Package codec | 故事含义、文学判断 |
| 执行 | Pi Durable conversation、submission、task、entry 和扩展文档 | Suiming 提供工具与角色约束，Local 负责进程协调和 AG-UI 传输 |
| Product | `suim` CLI、桌面端、host integrations | 独立 Story 规则 |
| Eval | Dataset、C 题库、运行绑定、盲评 | 作品真值、单一 LLM verdict |

设计顺序固定为：作品目标 → 能力 → 输入与效果边界 → Runtime service → CLI / IPC / API → 界面。**「Capability」在代码里没有对应的类型或注册表**，它是这条设计顺序的词汇：落地形态是 Agent / Worker 的工具集（`agent/agent.ts`、`agent/tools.ts`）与 `packages/sdk` 的命令目录。写文档时不要把它说成一个运行时构造。

## 4. Story Artifact 与版本

### 4.1 identity 与路径

Artifact 的标识不能混用：

- `namespace` 区分 Target 与每个 `sourceId`；
- Story Language identity 是 namespace 内的 `(kind, localId)`；引用按它写（frontmatter 是 `character: [黄盖]`，不是路径），所以跨 Volume 移动不改变 beat id；
- 路径是它在 Open Story Directory 里的位置。**identity 与路径都是事实，一起扫出来一起带着**（`CandidateArtifact.path`），不是一个从另一个推出来的；
- Pi entry 和 task 的编号只在会话文件内有效，查询必须带 sessionId。子对话另有 taskId，角色结果用原始 entry 的引用。

**路径不从 `index.yaml` 反推**（2026-09-14 改）。反推时，Checker 拿到的卷号来自它自己推出来的路径，story-outline 里那条「文件所在的卷必须与 index 一致」的规则永远自证通过；真正在拦的是扫描阶段的 `noncanonical_story_path`，而它抛异常、不产生 Checker 诊断，一个还没写进 index 的新 Beat 文件会让 `status` / `diff` / `check` / `commit` 与 turn 开场的扫描一起读不出来。现在扫描保留真实路径，那条双向规则第一次做实事，诊断给出「加进卷里或删掉文件」两条出路；`noncanonical_story_path`、`path_projection_mismatch`、`story_beat_not_indexed` 与 `storyBeatVolumeById` 已删，不要重建。

**换卷因此是两步：改 index、`mv` 文件。**顺序只有 index 能表达（eval-022 第一卷是 1 68 2 3 4 5 69 6 7），位置只有文件能表达；只做一半由 Checker 双向报出。同一 identity 换了路径在 ChangeSet 里是 `replace`（`artifact.test.ts`「StoryBeat 换卷是两步：改 index 加移动文件；只改一半由 Checker 拒绝」、`local-project-service.test.ts`「host 换卷是改 index 加 mv 两步，diff 里两个 artifact 都算改过」）。

手上有 artifact 时直接读 `artifact.path`。`storyPackageCodec.pathForIdentity(identity, candidate)` 只是**在候选里查表**，留给解析 Story Language 的引用（手上只有 kind + localId）；引用可能指向不存在的 artifact，所以查不到就抛 `artifact_not_in_candidate`。手写 ChangeSet 的 create / replace 要自己填 `path`，`applyChangeOperations` 用 `identityForPath`（不看 index，所以不是自证）比对，拼错报 `path_identity_mismatch`。候选保留实际路径，git tree 保存版本路径。开放文件与候选的转换使用 `candidateFromOpenStoryFiles` / `openStoryFilesFromCandidate`；格式转换不经过另一个版本库。旧测试专用内存版本库已按 [ADR-0034](adr/0034-local-architecture-consolidation.md) 删除，提交与历史验收使用真实 Git Canon。

未修改 artifact 经导入再导出保持原始字节；修改只重新序列化被修改的 artifact。一个事实只由拥有它的 artifact 表达，人物轨迹、关系反向边、Contract 生命周期、时间线、影响图都从明确 revision 派生，不能独立编辑。

### 4.2 作品版本与一次改稿

- `ProjectRevision` 是基础设施版本：**一个 git commit**，id 就是 commit sha，快照就是它的 tree，history 就是 canon ref 的祖先链。它允许尚未闭合的 StoryContract，用来保存合法的工作进度。**类型上只有 `{id, parentId}`**，版本里有哪些文件要读快照。它曾经带一份逐 artifact 清单，git store 为了填它要把每个 revision 的整棵 tree 连字节读出来再逐个 sha256：eval-022 的 121 文件 / 21 版本，未走缓存的 `history()` 234 ms，随版本数线性增长；而 `workspace.show` 每 100 ms 调一次、`readProjectStatus` 每个 turn 开场调一次，两处都只用 `{id, parentId}`，瘦身后 5 ms。**不要往版本身份上加字段**：加一个就是加一次全树读取，`git-canon-real-work.test.ts` 断言 `Object.keys` 恰好是这两个。本地 git 的 tree 本身就是清单。`history()` 仍按 head 缓存，因为它是每秒十次的查询。
- 没有第二种 Commit。DesignCommit 与 StoryText lineage 已删：正文的 Design 时效、审稿时效、Source 覆盖率与能不能发布都从 Canon 历史派生，定义见[派生状态](derived-evidence-design.md)。Design 重开不删除正文，只让受影响的正文变黄；Release 只接受每篇正文都 `current`。

### 4.3 Canon 是 git，候选是普通 commit

作品目录本身是 git 仓库（`artifact/git-canon-store.ts`）。**任何人都可以在里面 commit——那是候选**；`suim commit` 跑完 Checker 才推进受保护的 `refs/suiming/canon`。门禁仍是结构性的：普通 commit 再多也进不了 Canon。作者当然可以 `git update-ref` 手动搬 ref 绕过去，但那与直接改 `.suiming` 里的数据库是同一级别的动作，不是新增的弱化。

普通 git 提交仍是候选。可以主动 `suim check` 或预览，在推进权威引用时必须对实际候选运行 Checker。预览的通过结果不能替代采用时的复核。

**选择什么进入版本。** `LocalProjectService` 在作品锁内读当前版本和工作文件。两种入口都只从实际差异生成 ChangeSet，调用同一 `GitCanonStore.commit` 推进版本。identity 变化按删除和新建处理。

- 工作文件走 `commitCheckout`。作者可在版本页选文件并凭比较时的摘要采用，CLI 可用 `commit --path`。作者直接提交完整目录的命令仍保留。Agent 的默认范围仅限该对话有写入依据的文件。被作者后来改过、与写入前已有的手改混在一起时要求重读并明确选稿。返回清单来自锁内差异。
- 原文改稿走 `previewChange` 和 `adoptChange`。一次 `StoryChange` 表达按原句修订、按序接入原稿或撤回一个版本。基线是已有版本，精确引文必须唯一，按原文同时定位，复核所在段、指定依赖与保护项。分别对当前采用稿和作者工作稿应用修改。前者决定新版本，后者保留未选文字。撤回生成反向差异并另存一个版本。找不到确定位置就保留现场并返回冲突。

**写到一半退出。** 需要更新 checkout 时，先存变化文件的预期原文摘要、目标内容和基线、目标版本号，再推进 canon ref。若重开时仍在基线，清掉未生效的准备记录。若指向目标版本，只补写仍匹配预期内容的文件，保留停机期间的手改。作品侧回执用命令号和指纹识别重交。版本指针原子推进，多个普通文件的落盘可以分步恢复。

**正文不做内容级自动合并。**作者在仓里自行 `git merge` 时，建仓写入的 `.gitattributes` 把 `text/**` 标为 `merge=binary`。两侧各改一章的不同段落，自动拼出的正文未必连贯，而 Checker 无法验证文学连贯性。本地提交只有一份候选，不需要三方合并服务。

### 4.4 审稿、笔记与派生状态

阅读目录单独表达原文顺序，见 [StoryText](../story-language/artifacts.md#阅读顺序)。正文时效从关联情节与意图派生。独立试读按版本或试写截取可见前缀，摘要只覆盖给读者的原文。读者任务无工具，既不看编剧说明和结局，也不带父对话。缺稿列出范围，不发起一次假装完整的试读。审稿在编译时绑定主体范围和内容，提交意见时重新核对，旧意见只能代表原先的稿子。

没有 evidence 层。审稿是 `review/<id>.md`、读材料的笔记是 `source/<id>/notes/<n>.md`，都是普通 Story artifact（字段见 [Story Language](../story-language/artifacts.md)），走同一条 diff → ChangeSet → Checker 路径进版本；Checker 只查它们的形状（`packages/story` 的 `review-file.ts` / `source-note.ts`）。「这份审稿对当前稿还算不算数」「材料读到哪了」「能不能发布」都是 `artifact/derived.ts` 按需算的投影，不落盘，定义见[派生状态](derived-evidence-design.md) 3.2。审稿时效比的是审稿 frontmatter 里 `subjects` 记下的主体文件摘要，不是审稿进版本的时间（`derived.test.ts`「审稿时效比的是审的时候主体文件的摘要，不是审稿进版本的时间」）。

判定逐条按路径进行，无关修改不让整批失效（`derived.test.ts`「审稿时效比的是审的时候主体文件的摘要，不是审稿进版本的时间」）。stale Release 只是不能发布，不阻塞作品继续提交（同文件「发布 Release 后 host 修改正文仍能提交」）。派生层只依赖 `RevisionHistoryReader`（`history` / `fileDigests` / `snapshot`），目前只有 git 实现（`derived.test.ts` 用一串快照冒充历史）。

portable package 是导入导出格式，不是运行时持久化载体：Open Story Package 是没有历史的快照，导入即一次提交，此后时效从导入版本起算；导入必须重新解析、核对 hash、运行 Checker，不信任包内的成功声明。本地 Open Story Directory 本身是 git 仓；历史传递须显式携带 `refs/suiming/canon`，默认 clone 不会复制它。已持久化对话在 `.suiming`，作品与对话的恢复需停止写入后复制整个自含目录；桌面应用草稿的范围与操作见[仓库迁移与恢复](repository-recovery.md)。

### 4.5 Open Story Directory

Story Artifact、Open Story Directory、Open Story Package、repository-native project 描述同一作品的不同粒度，共用一个 path codec。目录扫描只接受 codec 识别的逻辑路径，排除 `.suiming`、`.git`、仓库辅助文件与临时文件，拒绝越出 project root 的 symlink 与路径穿越；Story Language 保留路径下的未知文件报错而不是静默丢弃。顶层的非保留项（`.gitattributes`、`README` 等）归为 `repository-auxiliary`，可以和作品共存但不进快照。Runtime 只实现当前格式，不读旧 `.suim`，不提供 legacy importer；验证门之前 Story Language 保持不稳定，开发期数据直接重写。

## 5. Story 内核

Markdown 主体承载完整因果设计；frontmatter 只保存路由与稀疏硬状态。Checker 累积全部诊断而不是首错即停。它验证 schema、identity、引用、顺序、Contract 结构生命周期、硬状态重放、StoryText 完整性与 exact 片段，并补上对长程一致性关键的确定性检查：正文提到但 `refs` 未引用的人物、已死人物再次进入 refs、Contract subjects 不在其 open / resolve Beat 的 refs、未先声明就 `revealed` 的 secret。世界可达性只是 warning，不阻塞「先写设定再写 Beat」的正常顺序。

硬状态 IR 以 `(scope, subject, property)` 为键，只表达后文不能容忍误判的少量边界；`character` 与 `reader` scope 只承载 `secret.revealed` 并可被读取，这是知情边界与读者视角的确定性基础。

「某个时点的硬状态」**靠重放得到，没有增量快照结构**：`StateProjection` 是 `initial` 加一串按 Beat 排序的 `changes`（`story/src/ir/types.ts`），查询 t 时点就是把晚于 t 的 `changes` 过滤掉再 `evaluate`（`agent/design-view-context.ts`）。规模上限因此是「重放到 t」而不是「重放全书」，但对靠后的 t 两者相同。真要做增量快照时，`StateProjection` 的形状已经够用，不需要新实体。

Checker 不从自然语言发明 Canon，也不证明该投影的状态没有遗漏；人物动机、关系、主题、伏笔与自然语言是否支持投影，由模型 Review 判断。

## 6. Harness

### 6.1 一个引擎，持续 Agent 与原子能力

Pi Durable 是唯一的执行内核，直接通过 `defineExtension`、`defineTool` 与 `GenerationTask` 的钩子接入创作能力。职责、存储和故障验收见 [Harness 设计](harness-design.md)。

Agent 的动作覆盖发现与 Context、Source、Design、正文、检查、Review 与提交；Release 不是 Agent 的工具，由 `suim release publish` 生成。写作方法（`STORY_TEXT_METHOD`）是可选方法而不是状态机：Agent 可以直接写作或委派，不强制先 brief 再 Writer、先 authoring 再 Review 再 resolution。独立 Review 仍要求隔离 Context 和准确被审版本。

一个作者对话有一份 Pi SQLite 和一个根 conversation。委派、初读和审稿使用隔离的子 conversation。普通工具任务由 Pi 管理，不成为作者看到的子智能体。全是读操作或写入范围经校验互不重叠时，Pi 可以并行执行。

**计划不是实体**：没有 `plan` / `execute_task`，也没有显式任务图，模型要分步就在消息里分步（[Harness 设计](harness-design.md)第 2 节）。留下的是父子委派与结果依赖分开——子任务不等待尚未结束的父 Agent，已完成历史不重写。实际读取、执行依赖和可能的故事影响分别表达；不引入第二套状态库或有效性规则。详细取舍见 [Graph Engineering 研究](history/graph-engineering-assessment.md)。

Design / Write / Source / Review 不是带权限预设的入口，只是桌面与 CLI 发出的消息模板（[Harness 设计](harness-design.md)第 6 节「scope 去掉」）；写入范围只随委派的 profile 收窄。

### 6.2 候选与工具

Agent 直接在作者的 checkout 上工作，与作者、host agent 共用一份候选和一条提交路径（4.3）。Agent 与子任务只拥有限制在 checkout 根内的工具，清单与哪些可重读见 [Harness 设计](harness-design.md)第 6 节。`.git`、`.suiming` 与 host 接入目录（`.agents` / `.claude` / `.codex` / `.grok`）由 `ConfinedExecutionEnv` 挡在读写之外，其余整个 checkout 可写，是不是作品文件由 codec 与 Checker 在 `commit` 判。**没有 shell，也没有 `rg`**——`search` 背后是纯函数 `searchStoryCandidate`，不调用任何外部二进制（`confined-env.test.ts`「受限环境：路径逃逸、symlink 与只读策略都被拒绝，没有 shell」）。**子任务拿不到 `commit`，也不能再委派**，它的交付出口只有 `submit_task`（Reviewer 是 `submit_review`）。可修复的工具 / 领域错误作为反馈；持久化失败或 owner 失效立即停止推进，`stopReason === "length"` 单独处理。

工作文件提交与试写采用都经作品层核对（4.3）。试写用对话里成功的预览动作来引用，工作台和 Agent 按同一 id 查验采用回执。保留提案无需新的工作流表。执行收到结果前退出，下一轮按回执说明是否已生效。

桌面文件访问还可经临时编辑器端口同步对应草稿，继续使用原保存 CAS 与共享草稿；无独立草稿库或执行队列，CLI 不连接桌面缓冲。同步、冲突合并与 Canon 提交的边界见 [ADR-0036](adr/0036-agent-editor-sync.md)。

### 6.3 Context 与 Frame

[Story Language 与 RAG](story-language-and-retrieval.md) 分别承担长期决定和临时取证。Frame 给开场和按需观察使用。写作时按正文位置取得依据，作者可以直接交一部没有大纲的旧稿。故事先后按变化顺序重放，阅读披露按正文目录投影。跨章变化的读者披露在最后一个关联章节计入，属于设计安排。真实读者看到了什么仍须查正文。

`compileWriteContext` 接受正文身份和可选的选段。能唯一定位到一章时也接受 Beat。它先交付适用的 Intent、因果前提、必要人物和世界、相关状态与期待，再给连续接缝。状态完整重放后，只显示有关对象、关系两端、秘密的相关知情和本次变化。未声明的进入值标明未知。无大纲时直接取原文。接缝遇到缺章会标明中断。前后文分区，后文只供接续。

剩余输入空间用于[按问题回读原文](adr/0046-story-evidence-retrieval.md)。写手用已经获准读取的情节、别名和阅读目录找到值得回看的章节。回应期待时，分别定位建立处和最近推进处。按情节线索定位，并单独考虑期待与情节设计共有的细节，排除仅因同一人物出现带来的额外加分。如果原文和设计里有共同线索，可按稀有度找到两次动作各自所在的段落，再读紧邻的铺垫与反应。没有可单独核对的段落就保留现场或提示补读。同章内的不同变化须分别核对实际交付区间。有明确问题时，原问和子问题优先各取一处线索，再用余额展开和补充。没有附加问题时先保留要回应的现场，剩余空间再查其他旧事。一般回查以估算 2,400 token 为起点，按实际现场和子问题增加，受模型剩余窗口约束。Agent 可主动换词、读邻段或换稿比对。每段附路径和码点区间。窗口装不下明确决定与接缝时，返回缩小选段或分段核对的提示。实际交给模型的材料、[复核所需的依据](derived-evidence-design.md)和改稿可能波及的地方分别计算。

写作导航遇到本名、单独查询的别名或带姓称呼时，可以直接展开同一人物的其他称呼。别名只出现在一句话里时，同一段原文还要有其他问题短语佐证。没有追加问题时，按多读完整一章所需的额外 token 从少到多分配余额。同章的几次回应可以共用这段已获准读取的原文。有明确问题时，候选从 12 条扩到 20 条，每个子问题另加两条。全部候选都在各章开头 100 码点以内时仍按原深度取材。先给每个问题留线索，再把回应承诺之外约三分之二的预算用于靠前的完整片段。用余额补入短摘时，按同一问题的用词、候选内的稀有度和句界选原话。只见于一两段的短语优先带入更多上下文。纯语义命中不猜测具体字词。

`searchStoryCandidate` 是桌面、CLI、根 Agent、子任务和写作上下文共用的作品检索。先绑定工作稿、已采用版本或指定试写，执行角色读权限，按需截取到指定章内。带阅读截止点的查询只处理这一段正文，截断后才分块、算词频或编码。初读读完整前缀，没有检索工具。Source 原始材料的逐字定位仍走 `findInMaterial`，用于锚定 `source_span`。

- `literal` 在原字串上逐处定位。`lexical` 默认按标识、中文单字 BM25、短语和外文词查找。每个片段有独立的排名，整章只辅助导航。整章只有一段时不重复计分。`hybrid` 加入[本地向量](technology.md)，按名次融合。语义不可用时明确标明降级。相似度只用来选择回读处。
- Pi 或 host 可以保留原问，另给要分别核对的问题。各问共用本次可见语料和原文向量，分别排名，轮流选取。重叠出处合并，重复语境后置，同章没有条数上限。前 20 条中独立选中的相邻片段可以相互支持，只在同一问题的探索性位置间调整。
- 混合检索只用可见篇章统计稀有度。片段与问题没有共同短语，只有罕见单字相合时，语义分最多再加一份，词面和语义之和最多补到单路第一名的分数。对只有一段的短章，结合语义和稀有短语校正同一问题中可移动的首位。
- 混合检索按问题检查前 20 条中的同章线索。若一章至少有三段独立入选，且占该章得分为正的候选的至少一半，就尝试补读该章其余候选。补入的片段只能替换候选末尾可移动的位置，不能挤掉已选的同章线索和保护项，也不能再给邻段加分。
- 可选的[本地精排](adr/0045-local-reranker.md)在去重后、截取返回条数前处理前 20 条。按原问或对应的子问题分别打分，仅在同一问题的可移动位置间排序，逐字查询、精确原句、标识与明确引用保持原位。结果数组是最终名次，首轮分数和精排模型的原始分数各自保留。候选不足时跳过，异常时保留整批原排序。模型只接收已授权的文字，不能扩大读取范围。
- 查询返回稿本、路径、可见内容摘要、原文、码点区间和命中渠道。异步返回前复核可见输入。工作台打开原文前再比较文件摘要和未保存草稿。索引只缓存模型和内容对应的向量，保存、撤回、替换试写或删段后，下一次查询从当前可见内容重新选键。清空缓存不改变作品、审稿时效和发布资格。

### 6.4 执行状态与恢复

作者输入、模型绑定、更改目标与 Pi admission 使用同一次 Pi 事务。Pi 原生记录保存原始参数和结果，界面按需读取，子任务只把引用和摘要交给父调用。正文、审稿和长期选择分别写进对应作品文件，经 Checker 后才能采用。

每个 checkout 同时只有一个活跃写者。其他入口可以只读查看，或通过本机 IPC 转发新消息给它。进程消失时，读者显示上轮中断。下次明确发消息才接管，查验 Git 回执并交给模型决定下一步。工作稿保留在原地。

### 6.5 唯一界面事件契约

AG-UI 标准事件与类型化 Suiming 扩展组成唯一的 `SessionEvent`。Pi 的提交观察器把已确认的消息、工具进度和子任务结果投影到本地事件日志，日志落盘后才通知界面。其序号只用于客户端接续，不能驱动执行。Pi SQLite 和界面事件库各自提交，界面写入故障不会撤销模型的已确认结果，重发命令也不会重跑模型。

发消息、打断与恢复走命令目录；attach 只读已有执行，首次返回对外消息快照，之后按 `afterSequence` 补缺失事件（桌面 IPC 是 `local-workspace.ts` 的 `session.attach`，CLI 是 `suim session events --after`）。断线和 renderer 重载只解除订阅，不中断 turn、不新开 turn。**AG-UI 的 threadId 就是 sessionId、runId 就是 turn id**，二者稳定关联但不混同；协议结束不是作品完成。

正常结束、作者停止和用量检查点以 `RUN_FINISHED` 收尾。模型或执行故障以 `RUN_ERROR` 结束，附可识别的错误码和说明。活动更新沿用同一消息编号。Runtime 校验本轮快照、来源与 JSON Patch，在日志写入前展开为完整的 Activity，重放和实时展示保留首次出现的位置。

[写法选择](adr/0047-author-choices.md)沿用根 Agent 的工具结果和 `suiming.action`。每个试写引用都在当前对话核对，正文由工作台打开时按需读取并按现稿重新预览。作者通过普通消息作答，正在自动续跑的目标先标为 blocked。阅读、回填与重放均不能采用试写。

## 7. Checker、Review 与 Eval

| 数据 | 真源 | 作用 | 不能承担 |
| --- | --- | --- | --- |
| 持久执行 | Local SQLite | Session、Task、inbox、持久事件与恢复所需消息 / 结果、权威 usage | 通用调用分析、质量结论 |
| 调用观测 | OpenTelemetry，Langfuse 可选 | Prompt、响应、tool、延迟、token、错误 | 任务恢复、Story Canon |
| 质量学习 | Suiming Eval | C 题库、Dataset、候选偏好、盲评 | 在线调度、单一 LLM verdict |

三者以 `sessionId / turn id / taskId / traceId / ProjectRevision` 关联，不互相镜像。观测后端不可用时任务仍须正确完成（`telemetry.test.ts`「观测 flush / shutdown 超时和故障均不抛回业务」）。

观测按 turn 记 completed / failed / stopped，generation 与工具共用持久 `model_call_id`。来源由桌面 / CLI 入口设置，环境和构建由进程配置标识。默认只导出运行元数据；显式开启内容采集后，才发送过滤且有界的模型请求 / 响应、工具内容和本轮输入 / 回复。关闭时不构造内容副本，不把观测 payload 写回执行状态；过滤不保证匿名化，配置与限制见 [ADR-0024](adr/0024-observability-results-and-content.md) 和根目录 `.env.example`。

Review 使用独立 Task、独立 Context 与 `reviewer` profile，不强制不同厂商；模型只返回 ReviewDraft，`submit_review` 校验 schema、范围与每条引文逐字出自被审文件（Source 审稿也可以引原作）后写成 `review/<id>.md`，随下一次 commit 进版本；意见锚定实际路径，可被 Agent 反驳。同一候选不通过重复采样追求 pass；发现问题后由 Agent 修订，再决定是否建立新 Task，不建立无界回边。

正式 Eval 不能先于可信样本：先用真实长篇暴露失败，从失败中抽取确定性长程题作为 C 的最低证据，R 的强基线是同模型、同 Intent 的整书或逐章直写。策略、Context、模型路由的改进走固定输入的 paired eval，达标晋级、可回退；生成模型不能裁决自己的晋级，宪法与作者 Intent 不被运行反馈自动改写。

## 8. 产品与入口

```text
Codex / Claude Code / Grok + Skill → 编辑 Open Story Directory → suim --json check / commit
suim session send                 → 进程内 Pi Durable → checkout → 提交
桌面端（核心产品）                  → Electron 主进程内 Runtime，typed IPC 承载命令与事件
```

- **命令目录是两份，适配手写**：`SUIM_CLI_COMMANDS`（CLI 与 host）与 `LOCAL_COMMANDS`（桌面 IPC）。CLI 有选项与退出码，桌面有异步回执，不强行生成一套传输。领域 schema 只在 `sdk/src/domain-schema.ts` 定义，摘要与检查结果共用投影；同名 payload 的一致性与必要例外由 `packages/sdk/test/domain-schema.test.ts` 验证。作品查询由 TanStack Query 管理，消息由 AG-UI 官方客户端拼接；客户端状态不决定后台 Session 生命周期。
- `suim` 是唯一 executable。无子命令打印用法；`session send` 开一个 turn 并可用 `--events` 流式输出统一事件；其余命令非交互，输出前按目录校验，exit code 从错误类别派生（`sdk/src/error-category.ts` 的正则规则加少量 override，不是手抄表）。CLI 只调用 Runtime service，不直操 store。
- 开工用 `init [path] --agent <host>`，维护接入用 `update`（发现全部已安装 host）或 `update --agent <host>`（补接或指定刷新），不暴露内部 project ID。`update` 要求作品已初始化，只更新辅助文件并保留作者模型配置；CLI 与桌面的补写结构、首次登记和失败清理共用 `LocalProjectService.initWithStarter`。见 [ADR-0013](adr/0013-cli-init-and-update.md)。
- host-native 模式使用 host 自己的模型与工具，文件修改只是 dirty candidate，不伪装成 Suiming Session。它与 Suiming Agent 改的是同一份候选，没有交接机制，不要两边并行跑（4.3）；Harness 也不加载 host 的接入文件（[Harness 设计](harness-design.md)第 6 节）。Skill 只解释读取顺序、Story Language 与 CLI contract，安装检查与命令表对账。
每个作者 turn 内，Agent 可以多次采用改动。对话模型在本轮冻结，作者插话由 Pi 按命令 ID 收取，切换模型在下一轮生效。目标续写在同一轮共享用量检查点。
- 派生视图中的编辑必须转换回拥有该事实的原始 artifact，再经同一 ChangeSet 验证。默认自主模式允许 Agent 提交可回退 revision，不设逐项接受门；外部不可逆动作与权限升级另行授权。

## 9. Cloud 的未来边界

旧 Cloud API、PostgreSQL / S3 adapter、同步服务与 CLI 命令已按 [ADR-0030](adr/0030-remove-frozen-cloud.md) 删除。Cloud 仍是未来可选方向，当前不提供云端存储、同步或远程执行。不维护另一套 Canon 接口，也不预选未来存储和传输技术。

重新启动时按届时核心与真实需求设计部署、认证和同步，复用 Story Language、Checker、Canon 契约与 Pi Durable 扩展。同步应显式、可核对，冲突不能静默覆盖；作品格式不混入账户、部署或执行状态。

此次删除不操作用户文件、数据库或外部 Cloud 数据。旧 SQLite 的绑定表保留原样但不再创建、访问；旧配置的 cloud 段被忽略。完整冷备份和跨目录恢复仍按[恢复边界](repository-recovery.md)执行。

## 10. 存储与安全

- **Local Canon：作品目录的 git 仓**，`refs/suiming/canon` 是权威；revision = commit，快照 = tree，history = 祖先链。提交回执写成 commit message 的 `Suiming-Command-Id` / `Suiming-Fingerprint` trailer，崩溃后按 commandId 核对。
- **本地执行**使用 `.suiming/sessions/*.sqlite`。其中原生 Pi 数据与 Suiming 扩展共同描述一段对话。`.suiming/local.sqlite` v7 只登记作品和对话文件、协调写者并保存界面事件。冷备份要包括隐藏目录及 SQLite 的附属文件。

- 模型凭据只有一条路：pi-ai 的 `Models.login(provider, type, interaction)`，API key 与 OAuth 都走它，凭据只落在用户级 credential store 或环境变量，配置只保存非敏感路由，renderer 不读取 secret。认证按实际 provider 能力处理，不按订阅标签拒绝 automation；未验证的登录方式不标为支持。
- 执行点重新检查项目边界与 baseRevision，不依赖模型自觉遵守；trace 默认不采集 prompt 与正文。

## 11. 代码形态

```text
apps/{cli,desktop,workbench}
packages/{story,runtime,sdk}
integrations/{codex,claude-code,grok}
```

目录树和命名已经说明了大部分结构，这里只写从中读不出来的形状：

- 包的依赖边界（`packages/story` 不碰网络与数据库、`packages/runtime` deployment-neutral）见 AGENTS.md「工程边界」；story 的隔离由 `scripts/check-story-isolation.mjs` 强制。
- `runtime/src/agent` 包含角色、工具、作品 Context 与提示。`durable` 将它们接入 Pi 并从已提交记录投影对话。两者通过 `StoryProjectPort` 访问作品，不依赖 `local`。Local 组装 SQLite、写者、IPC 和退出控制。
- `apps/desktop` 是主进程（Runtime、凭据、session owner），`apps/workbench` 是它的 renderer，也留给后续 Cloud Web 复用。两者互不 import，只经 preload 挂的 `window.suiming` 通信，契约是 `@suiming/sdk` 的 `DesktopBridge`；renderer 只依赖 sdk，碰不到 Runtime 与凭据，这是分成两个目录的用处。renderer 2026-10-05 之前叫 `apps/web`：它离开桌面打不开，monorepo 里 `apps/web` 却通常是网站；也没叫 `ui`，那通常是共用组件库（将来抽出桌面与 Cloud Web 共用的组件，`packages/ui` 正是它的位置）。`workbench` 与文档里的「作者工作台」、代码里的 `WorkbenchState` 是同一个词。
- `packages/eval` 在 M6 有真实 Dataset 后才创建，现在不存在。
- `integrations/*` 是共用一份 Skill 的薄安装入口，内容由 `npm run generate:host-files` 生成进 `apps/cli/src/host-files.ts`。

技术选择与暂不引入的清单见[技术栈](technology.md)。
