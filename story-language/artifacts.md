# StoryText、Reference、审稿与 Release

本页定义 Design 之外的作品内容。Reference 是参考资料，里面的话不当作指令；StoryText 保存最终表达；审稿文件记录可反驳的判断及其对应版本；Release 提供发布视图；它们都不维护一份与 Design 竞争的故事事实 Canon。

## Reference

`reference/materials/**` 保存必要的原始资料；`reference/research/**` 保存按稳定主题维护的研究认识。二者都不是作品事实，只有被选择并写入 Design 的结论才能约束后续任务。

它们虽然不是 Canon，仍是作品目录里可移植的 Reference，和 `reference/style/**` 一样随目录、作品包与 Cloud checkout 完整保存，不因当前 Agent 没有读取就被丢掉。

`reference/style/<id>.md` 只保存被 Intent 经 `style_refs` 选择的表达证据。它的 id 必须是 `style_` 开头的 ASCII（如 `style_opening`），是本地 id 用中文的例外。它可以保存足以说明人物说话口吻、叙述距离或场景写法的原创对照例，或作者明确采用的 StoryText 短片段；片段中的故事内容不具有 Canon 权威，也不约束其它 Beat。不复制整章，也不保存 approved 状态。

## StoryText

StoryText 是读者看到的稿子。可以只有一段对白、一部接手的旧稿，或已经按情节设计写完的长篇。关键选择、冲突、揭示、胜负和后果要让读者跟得上，感受得到。正文和设计同属一个作品版本，设计改动不会自动覆写原文。

一段文字可以不推进事件，却推进读者体验：

- 蓄积期待和压力；
- 让胜利获得足够反馈；
- 展示旁人对主角地位变化的反应；
- 让人物闲谈、斗嘴并建立陪伴感；
- 让读者享受能力、资源、身份或世界细节；
- 给高潮留下停顿和余波；
- 制造笑点、熟悉感和人物的说话口吻；
- 在高压情节之间提供呼吸和反差。

> 情节暂时不动，读者的期待、情绪、关系感受和世界体验仍然可以变化。

体验完整不要求把所有动作场景化，也不为凑篇幅保留重复内容。删除后既不损失故事事实，也不损失期待、情绪、关系感受、人物亲近感、爽感反馈、幽默、沉浸、节奏或回响的内容，才属于应压缩的注水。

StoryText 可以创造措辞、动作颗粒、对白、感官、氛围、表演和节奏，也可以创造不改变既定因果、不成为后续故事依赖的局部人物、物件、环境与互动事实。下一节正文接着紧挨的前一节写时可以延续这些内容，但删除 StoryText 后不保证在重新生成或改编时复现。

试写里发现的新动机、因果、知情、关系、状态或承诺，先由作者和 Agent 判断哪些值得长期延续。如果后文要靠它成立，把需要重用的决定与相关正文一起采用。已采用的原文始终可以直接回读，不必先转成大纲才能继续创作。

### 阅读顺序

正文文件是 `text/<text-id>.md`，文件内容就是原文。版本号、摘要、生成参数和运行状态留在作品内容以外。阅读顺序有两种表达。

- 直接按情节写的稿子可以省略章节目录。按 StoryOutline 的顺序读 `text/<beat-id>.md`，每节对应同名正文。
- 要从旧稿起步、插入独立序章或重新分章时，用 `text/index.yaml` 列出全部章节。只读这份目录给出的顺序。每个 id 仅出现一次，正文使用同名文件。可以先列出尚待写作的章，有正文的章必须能在目录中找到。

下面的目录包含一篇独立序章和两章有设计依据的正文。

```yaml
chapters:
  - id: chapter-prologue
    title: 渡口
  - id: chapter-one
    title: 搭船
    beat_ids: [beat-crossing, beat-toll]
  - id: chapter-two
    title: 夜查
    beat_ids: [beat-toll]
```

`chapter-*` 不要求有对应的 Beat。一个 Beat 可跨章，一章也可以关联多个 Beat。关联的 Beat 都要存在。第一次编入原有的 `beat-*` 稿件时可以保留文件名，省略 `beat_ids` 表示关联同名情节，显式空列表表示不再关联。标题用于导航。修改阅读顺序不会改写角色的知情时间或重排状态事件。

Workspace 或 ProjectRevision 可以只包含部分 StoryText，也可以保留尚待校准的完整候选。路径存在和确定性检查通过只说明文件覆盖与机器边界，不是语义接受或审稿结论；文件覆盖与审稿时效都从明确版本派生，不回填正文 frontmatter。

正文的 Design 时效由它最后一次提交时的 Design 闭包（这一章关联的各个 Beat、它们引用的人物 / 地点 / 资源 / World 文档、Contract、适用的 Intent，以及这些 Beat 所在的卷与相邻情节）与当前 Design 的差异派生：闭包没变是 `current`，变了是 `design-changed` 并列出变过的文件，等待影响分析、修订或复核，不自动删除；候选里未提交的正文是 `uncommitted`。正文不必改时，复核的记录就是一份正文审稿：它看过这一节正文与现在的整个闭包（`subjects` 的摘要都对得上），也没有意见落在这一节的正文或 StoryBeat 上，这一节就回到 `current`，并记下是哪份审稿复核的；不为消掉提示去改字。这个状态不证明正文已经符合当前 text Intent 或通过 Review；它是版本派生值，不进入 StoryText 内容。

## 审稿与历史派生状态

审稿与读材料的笔记是普通作品文件，只记录判断和它对应的版本，不维护故事事实：

- ReviewDraft 是 Reviewer 的结构化模型输出，只含 verdict、摘要、可定位 finding、未覆盖范围和不确定性，不让模型手写版本号、hash 或运行元数据。
- `review/<id>.md` 是一份审稿，由审稿工具写出、不手写，正文是给作者看的摘要。frontmatter 记：
  - `layer`：design、text 或 source；
  - `scope` 取 `book`、按阅读顺序排列的正文 id 列表或 `source:<id>`。正文可以按情节选取，记录时落到真正受审的章节。邻章只供检查衔接，不算已审范围；
  - `revision`：审的是哪个 ProjectRevision，审提交前的候选时写 `candidate`。**这只是标签**，不参与时效判定；
  - `subjects`：审的时候每个主体文件的内容摘要，路径 → `sha256:<hex>`。**时效由它决定**；
  - `verdict` 与 `findings`：finding 的 wire 字段用 snake_case（`repair_layer`、`source_id`）。每条 `evidence` 必须逐字出自被审文件，写入时校验；Source 审稿锚在抽取文件上时也可以引原作。
- `source/<id>/notes/<n>.md` 是读过一段原文后留下的交接笔记，格式见 source 主题「笔记与覆盖率」。

审稿从编译输入起就绑定主体。Reviewer 交付时若发现主体已经变化，需按新稿重新审读。正文初读另有边界，读者只看截至指定位置的可见原文，不接收编辑上下文，也不出具正式审稿。

时效与覆盖率不存文件，按需派生：审稿的主体（design 层是整套 Design，text 层是阅读目录、范围内正文及其关联的 Design 闭包，source 层是该 Source 的材料与 extraction）在当前候选里的摘要与 `subjects` 一致就是 `current`；有主体变了、或审稿之后才成为主体的文件，就是 `stale` 并列出这些路径；Source 的覆盖率由笔记派生。这些派生值只能说明对象是否已经变化，不能证明模型理解正确，也不拥有作品接受权。写作过程中的探索性意见通常只留在运行 trace 里；不要增加 waiver、override、批准 DAG 或面向作者的 hash 工作流。

本地的 Open Story Directory 是 git 仓库，传递作品历史要显式带上 `refs/suiming/canon`。Open Story Package 是没有历史的快照，导入即一次提交，此后的时效从导入版本起算。本地登记、对话和任务保存在 `.suiming/`，不进入作品包。完整备份必须连同它们和 `.git/` 一起保留。临时 Context 与 cache 属于可重建数据。

## Release

`release/**` 只能从完整且 Design 时效为 `current` 的 StoryText 派生。`release/manifest.yaml` 记录依据的 ProjectRevision、每篇原文的内容摘要、可选的有效全书正文审稿，以及发布章节到原文码点范围的无损映射。独立章节用 `chapter_id`，同名情节正文用 `story_beat_id`。已发布版本仍可按版本号读取。正文或设计变化会使旧 Release 过时，作者可以继续修订。

正式发布须经作者授权。推荐先做全书语义审稿，也允许作者不绑定审稿。绑定的审稿必须是本稿的全书正文审稿，意见与作者的裁决各自保留。显式章节按作者的顺序与边界发布。只有未另行分章的正文才依据目标篇幅优先在段落或句子边界切分。
