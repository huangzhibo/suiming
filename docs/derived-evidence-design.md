# 派生状态：时效、覆盖率与可发布性

正文时效、审稿时效、Source 覆盖率与能不能发布，怎么从 Canon 历史派生。2026-09-13 起它取代原先由 Runtime 生成的 evidence 层（[Harness 设计](harness-design.md)第 13 节的切片 G）。审稿文件与 Source 笔记的字段归 [Story Language](../story-language/artifacts.md)，这里不复制。

> 纪律同 [Harness 设计](harness-design.md)：每条属性指到代码或测试。

## 1. 原先的 evidence 层

原先的 `evidence/` 目录由 Runtime 生成、随 Canon 提交，作者不手写，有五种记录：DesignCommit（冻结一份 Design 的 hash 表，正文提交必须有覆盖该 Beat 的 current DesignCommit）、StoryText lineage（正文 → DesignCommit）、ContextSnapshot（每次模型调用读了什么）、MaterialEvidence（Source 原文读过哪些范围）、ReviewReport（审稿对当前稿还算不算数）。连同可移植层、把四个内存 store 装在一起的 `project-runtime-session.ts`、harness 每个 Task 结果里的 `sessionEvidence` 导入导出，约 2900 行，Checker 里还有五组专用错误码。

改版时它的实际用量很说明问题：eval-022 的 Canon 里只有 4 个 design-commit 与 6 条 lineage，contexts / reviews / material 全是 0。可移植层整包搬 evidence（`#carryPortableEvidence`）还是 all-or-nothing，局部修改就丢掉全部 lineage（ADR-0009 记过）。作者 2026-09-12 问过「可以去掉 DesignCommit 和血缘设计吗」，2026-09-13 定了「其他能删的都删」并确认 Story Language 可以改。

## 2. 判断：三个问题，历史都答得出来

这些记录归根到底只回答三个问题：

- **(a) X 做的时候 Design 是什么样？**——X 是一份正文、一份审稿、一次 Source 抽取。
- **(b) 那之后有没有变？变了哪些？**
- **(c) 模型 / Reviewer 当时读了什么？**

Canon 是带历史的版本库：每个 revision 是一整棵树，祖先链是历史（当前实现是 git）。于是：

- (a) = **X 最后一次变化所在的 revision**（`writtenAt(path)`），那个 revision 下的树就是当时的 Design。不需要另存一份 hash 表——树本身就是 hash 表。
- (b) 分别在正文写成时和当前版本上，按正文 id 计算适用的 Intent、世界核心、章节关联和各项明确的设计依据。无大纲章节同样可以受阅读范围约束。关联情节的闭包包括直接指明的因果前提、引用的人物、地点、资源、World、状态涉及的对象、Contract 和故事索引。加入、撤销或重排后改变适用范围也要复核。
- 对 `uses_state` 额外比较两版各自进入该场时的值，未知与已知有别。早期转手被后来一次转手覆盖，进入值没有变化，就不会单凭前一次转手让此章过时。若依赖赠剑这件事本身，直接引用相应 Beat。临时读过的雨景、搜索结果和索引不参加比较。
- (c) = 一组路径加上它们当时的样子。Reviewer 审的是哪些文件、当时内容的摘要，记在审稿文件自己的 frontmatter 里（`subjects`；为什么记摘要而不是 revision，见第 5 节）。

初读另从指定版本或试写按阅读顺序取一段前缀。冻结范围内原文和内容摘要，缺章列入 `missing`，有缺口不调用读者模型。[分页初读](harness-design.md)在下一页仅携带读者自己先前的读后记。模型不能读取作者目的、设计、未选原文、工具或父对话。返回的是模型对这次阅读的假设，不参与审稿时效与发布资格判断。

所以 DesignCommit、lineage、ContextSnapshot 三种记录整个消失；审稿与 Source 笔记从「Runtime 生成的 evidence」降为**普通作品文件**；时效、覆盖率、可发布性全部是**按需计算的投影**，不落盘。

「冻结」这个动作随 DesignCommit 一起去掉。Codex / Claude Code 没有「先冻结再写」的仪式；Design 稳不稳是作者的判断，系统能做的是把「这份正文写完之后 Design 变过」如实标出来。

## 3. 形状

### 3.1 作品目录

`evidence/` 目录不存在。审稿是 `review/<id>.md`，Source 笔记是 `source/<id>/notes/<n>.md`，都和 `reference/**` 一样是零指令权、可手改、过 Checker schema 校验的普通 artifact，字段见 [Story Language](../story-language/artifacts.md)。审稿由 Reviewer 经 `submit_review`（校验 schema、范围与引文逐字存在后落盘）、host 经 `suim review record`（同一个校验器）或作者手写；笔记由 Source Reader 用 `write` 写。`<id>` 由写入方给，路径就是身份，没有 `dc_` / `ctx_` / `me_` / `rr_` 这类内容 hash id，也没有 `evidence/manifest.json`。

Checker 核对审稿和笔记的 frontmatter、正文目录与引用。目录可以显式写在 `text/index.yaml` 中，也可以按情节顺序派生。审稿编译时固定层、范围和主体文件摘要，包括缺失项。交付与恢复要按原范围重新比对。host 通过 `--input-digest` 带回编译时的 `review.inputDigest`，变化则返回 `review_input_changed`。这项核对在审稿写入时做，已保存的审稿允许随后过时。

### 3.2 派生状态

都是纯函数，输入只有 Canon 历史（`RevisionHistoryReader`）与当前候选，在 `packages/runtime/src/artifact/derived.ts`：

| 函数 | 定义 | 结果 |
| --- | --- | --- |
| `writtenAtMap(reader, head)` | 从 head 沿祖先链一次算出每个路径的 blob 最后一次变化的 revision，按 head 缓存 | 路径 → revision id |
| `designClosurePaths(candidate, beatId)` | 按情节取得明确依赖，章节范围与时点值另由阅读投影计算 | 路径集 |
| `textCurrency(reader, head, candidate, textId)` | 比较正文最后写成时和当前已采用版的关联情节、适用决定和声明的进入值。故事索引只比较相关情节的卷和相邻情节。有正文审稿确认本稿和当前完整闭包，且没有意见落在本章或关联情节上，可标复核通过。全书用 `textCurrencies` | `{ textId, state, writtenAt?, changed, reviewedIn? }`。状态为 `current`、`design-changed`、`uncommitted`、`unknown` 或 `missing` |
| `reviewCurrency(reader, head, candidate, review)` | 以 `reviewContentCurrency` 核对主体摘要。正文审稿记录实际 `textIds`，检查阅读目录、受审正文和各自的 Design 闭包。正文主体摘要计入所声明的进入值。邻章只用于读衔接。新增、缺失或摘要不同即过时。历史只负责定位这份审稿第一次进入的版本 | `{ state, changed, revision?, reason? }` |
| `sourceCoverage(candidate, sourceId)` | 取 `material_sha256` 等于当前 `material.txt` sha 的笔记，span 并集 | `{ sourceId, materialCodePoints, materialSha256, covered, gaps }` |
| `releaseReadiness(reader, head, candidate)` | 至少有一章，目录内正文完整、符合逐字要求且时效均为 `current`。全书审稿可选，指定时需要仍对应本稿 | `{ publishable, blockers, texts, review? }`。审稿意见原样带出 |

凡是提交过的正文都有 `writtenAt`；head 里还没有、只在候选里的正文标 `uncommitted`（已提交过的正文在候选里再改，仍按已提交的那一版算）。

历史或当前 Design 无法按当前格式解析时，正文时效为 `unknown`，界面显示「时效无法确认」。不能把回退的全书闭包当成真实变化，也不能推断设计未变；发布检查仍要求可确认的 `current`。旧版本保留原始内容，不为计算时效改写历史。

计算量：`writtenAt` 走一遍祖先链，逐 commit 取整棵树的 blob id（`fileDigests`，只走 tree 不读内容）再与上一个 commit 比，一次算出全部路径的最后变化点；每个 commit 是 O(文件数)，不是只看变化子树的树 diff。摘要按 revision 缓存（`LocalProjectService.historyReader()`），桌面的正文时效投影按 head 缓存（`LocalWorkspace` 的 `#textProjectionFor`，`workspace.show` 每 100ms 一次也只算一遍）。

谁在用：Agent 查覆盖率用 `source_coverage` 工具，CLI 是 `suim source list` 的 `coverage`，Source 审稿与合并任务的输入（`renderSourceNotes`）读同一份，桌面还没有覆盖率视图；`suim review show` 是读文件加 `reviewCurrency`；`suim status`、Agent `project_status` 和工作台证据栏用 `releaseSummary` 显示已采用版本的发布条件和首个阻碍。`suim release status` 检查已有发布稿与当前版本是否一致，`publish` 用 `releaseReadiness`，`publish` 仍生成 `release/**`。桌面每篇正文 显示「写于哪个版本 · 设计未变 / 设计已变：N 个文件」，只给个数，`changed` 的清单还没在界面上列出；审稿页与故事轴的审稿泳道读 `review/**` 加 `reviewCurrency`，finding 的段落锚点由 `anchors.ts` 从引文派生。

可移植：Open Story Directory 是 git 仓，`git clone` / `git bundle` 带走历史，派生状态在任何一处算出来都一样。Open Story Package 是快照，没有历史：导入即一次提交，所有正文的 `writtenAt` 就是导入 revision，全部 `current`。这是如实的——快照里本来就没有更早的信息；原先整包搬 evidence，局部改动就全丢，反而更脆。`RevisionHistoryReader` 当前由 git 实现；未来新增存储必须通过 Canon 契约并提供同等历史读取能力。

## 4. 拆掉的代码

约 2900 行：五个 evidence store、可移植层的 evidence 部分、harness 里的 `#captureContext` / `sessionEvidence` / 临时 session / `record_source` / `source_notes` / `commit` 的 freeze 分支、CLI 的 `design freeze` / `source freeze` / `context show`，以及 Checker 的 `design_not_frozen`、`story_text_lineage_conflict`、`review_design_commit_mismatch`、`design_commit_*`、`material_coverage_*`、`material_evidence_mismatch`、`review_report_mismatch`。新增的派生函数、两种 identity 与 `submit_review` 落盘约 370 行，净减约 2600 行。这些名字都不要重建。现在的 `material_coverage_incomplete` 不是旧的 Checker 码：它是 Runtime 在合并抽取与 Source 审稿前，从派生的覆盖率得出的 ArtifactError（`harness/material.ts`），与本文的设计一致。

## 5. 代价与放弃

- **不再证明「模型看了什么」。**作者的原话：不是医疗系统。模型输入只在内存里、不另存（2026-10-06 起连 checkpoint 也不存），不是作品的一部分。
- **没有部分冻结（`through`）。**每份正文有自己的 `writtenAt`，天然是「到这个 Beat 为止」的粒度，比 `through` 更细。
- **快照包导入后历史归零。**上面 3.2 说明了为什么这是更诚实的选择。
- **「Design 已变」是闭包级信号，不是语义判断。**闭包外的改动不报，闭包内改一个错别字也报；这和原先 DesignCommit 的 hash 比对同样粗，只是不再需要作者先冻结一次。
- **同名审稿覆盖。**`review/<id>.md` 路径就是身份，写同名文件就是覆盖；原先内容 hash id 保证「同样内容同一个 id」，现在不保证，也不需要。
- **审稿时效比内容摘要，不比时间。**最初的设计把「审的是哪一版」编码成时间（审稿文件何时进版本）。Agent 的自然循环「审 → 按意见改 → 一次提交」让审稿与改过的正文落在同一个 revision，比较区间为空——这不是「可能漏判」而是必然：第一次真实对话就撞上了，一份引文已不在正文里的审稿被判成 `current`（[记录](validation/2026-09-16-first-real-session/README.md)）。所以 `submit_review` 把审的时候各主体文件的 sha256 写进 `subjects`，`reviewCurrency` 比内容不比时间，`revision`（可为 `candidate`）降为展示标签。写审稿和判时效共用 `reviewSubjectPaths`，改主体范围时改一处。不要为此把 ContextSnapshot 加回来——摘要是审稿文件自己的一个字段，不是第二套记录。

## 6. 迁移

已完成：当时只有 `eval-022-suiming` 与 `suiming-new-001` 两部当前格式的作品，各用一次 Checker 通过的 Canon 提交删掉 `evidence/`，正文的 `writtenAt` 从历史算出。旧仓格式照旧不做 importer。

## 7. 验收

| 故障或操作 | 必须得到的结果 | 测试 |
| --- | --- | --- |
| 正文提交后改了它闭包里的一个人物文件 | 该 Beat `design-changed`，`changed` 列出该文件；闭包外的 Beat 仍 `current` | `derived.test.ts`「正文时效从历史派生…」、`local-project-service.test.ts`「host 提交 StoryText 后正文时效从 git 历史派生…」（闭包外的情形由 `derived.test.ts` 的 r4 一步覆盖） |
| 闭包变了、正文没改，之后一份正文审稿看过它与当前闭包且没指出这一节的问题 | 该 Beat 回到 `current`，`reviewedIn` 记那份审稿；有意见落在这一节、或审稿看的是旧闭包，仍 `design-changed` | `derived.test.ts`「Design 变了、正文不必改时…算复核」 |
| 改了闭包外的文件 | 全部正文仍 `current` | `derived.test.ts` Release 一节：加审稿与 Release 文件不改变正文时效 |
| 正文写了、还从没提交过（head 里没有） | 该 Beat `uncommitted` | `derived.test.ts`「候选里有正文、head 里没有」 |
| 审稿之后主体文件改了（哪怕和审稿落在同一次提交），或出现了审稿时不存在的主体文件 | `stale`，`changed` 列出这些路径 | `derived.test.ts`「审稿时效比的是审的时候主体文件的摘要，不是审稿进版本的时间」 |
| `submit_review` / `review record` 引文不在被审文件里、锚到不存在的路径 | 拒绝（`review_quote_not_found` / `review_anchor_not_found`），文件不落盘；Source 审稿的引文也可以出自原作 | `host-context.test.ts`「context compile 给 host 的输入…」、`cli.test.ts` host 领域命令 |
| 交付前编辑了受审正文或关联设计 | 拒绝旧意见。允许独立章节参与，邻章可读但不能挂意见 | `review-basis.test.ts`、`host-context.test.ts` |
| 空书、只有未采用稿、已有发布稿 | 只推导已采用版的生成条件。空书无正文，未采用稿不改变本版，历史发布稿单独核对 | `story-change.test.ts`、`cli.test.ts` |
| Source notes 的 `material_sha256` 与当前原文不符 | 不计入覆盖率 | `host-context.test.ts`「host 自己读材料…」 |
| 快照包导入 | 全部正文 `current`，`writtenAt` = 导入 revision | `derived.test.ts` r2：一次提交带上全部正文即全部 `current`；没有单独的导入测试 |
| Release publish 条件 | 正文完整、全部 `current`，由派生给出；全书审稿不是必需，但 `--review` 指定的那份必须是 `current` 的全书正文审稿；有 `design-changed` 正文时拒绝并列出 | `derived.test.ts`「Release 从完整且 current 的正文派生…」、`local-project-regressions.test.ts`、`cli.test.ts` 主流程 |
