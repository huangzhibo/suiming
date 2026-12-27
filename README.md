# 燧明界 Suiming

[![CI](https://github.com/huangzhibo/suiming/actions/workflows/ci.yml/badge.svg)](https://github.com/huangzhibo/suiming/actions/workflows/ci.yml)

开源的 AI 长篇小说工作台。可以从一句设想、一段对白或已有书稿开始。读到不满意的地方就试写，改一个决定时能一起修订几卷正文和相关设定，保留你亲手写下的其他段落。

<!-- 这一段只在阶段变化时改。 -->

> **当前状态：开发预览**。桌面工作台与自主 Agent 已经贯通，桌面端已在 macOS 上验证。完成度、验证范围与已知缺陷见[当前状态](docs/current-status.md)，接下来做什么见[路线图](docs/roadmap.md)第 6 节。

<p align="center"><img src="docs/media/tour.webp" alt="全书故事轴：读者期待、因果依赖与人物轨迹；选中华容道那一节查看状态，进入赤壁一卷，打开关羽的人物页，最后读这一节的正文和 Agent 的回答" width="100%"></p>
<p align="center"><sub>示例作品是《三国演义》第一回到第五十回：设计由 Suiming 的 Agent 从原著忠实抽取，正文是原著原文。就是仓库里的 <a href="examples/README.md">examples/sanguo</a>，不配模型也能打开。</sub></p>

## 先读一段，看看值不值得改

「让母亲第一卷就认出儿子，第三卷才让读者确认。最后一句一个字都不要动。」在这项改稿里，母亲知道的事、她做的事和读者能确定的事各有时间。只改设定，第二卷那段独白就会露出破绽。

可以先读[《渡钱》三章](docs/validation/2026-12-27-author-revision/duqian.md)，到第二章末停一停，想想船娘在替谁做什么。读完再看[原稿、改稿和验证记录](docs/validation/2026-12-27-author-revision/README.md)。这是一次真实模型短样本，阅读效果由你判断。

在工作台用「写正文或接入旧稿」打开自己的起点。让 Agent 试写时，先看改过的原句，点「采用改稿」才落版。你也可以明确授权 Agent 自主修订，事后按版比较或撤回。初读可以只读到某一句，模型的反应作为猜测单独保留。

## Story Language 让正文与设计一起演进

正文按作者安排的章节阅读。一个情节可以跨章，一章也可以承载几个情节。需要追踪因果、人物知情和长期承诺时，用开放的 Story Language 记录。例如《三国演义》的华容道有这样一份情节设计。

```markdown
---
title: 华容道关羽念恩放曹
refs:
  character: [曹操, 张辽, 许褚, 徐晃, 程昱, 关羽]
  place: [华容道]
  secret: [华容放曹之意]
  beat: [beat-0133, beat-0201, beat-0223, …]   # 依赖前面哪几节
contracts:
  resolve: [关羽余恩报曹]                       # 在这一节兑现的读者期待
  advance: [华容军令状]
---
……程昱以关羽傲上不忍下、重恩怨信义，劝曹操亲以旧恩求放。曹操欠身问候求念旧，关羽先说斩颜良、
文丑解白马已经报恩，不能以私废公。……关羽忆曹恩及过关情，见曹军欲哭又不忍，勒马回头令军四散，实是放路。……
```

<sub>示例作品 <a href="examples/README.md">examples/sanguo</a> 里的一节，有删节。</sub>

- **开头几行是确定的事实**。这一节牵着哪些人物、地点、物品与世界设定，依赖前面哪几节，在哪条读者期待上埋下、推进或兑现；谁拿到了什么、谁死了、哪个秘密对谁揭开，也写在这里。规则能逐条核对。
- **下面是自然语言写成的因果**。关羽在什么处境下作出选择，付出什么代价，之后发生了什么。可以从这份设计写出正文，也可以从一场好戏里发现值得长期保留的设定。
- **其余各有归处**。人物、地点、关键物品、世界设定各一个文件；需要跨多节回应的读者期待（StoryContract）单独成文件；你当前仍然有效的创作要求写在 `intent/`。

**规则管得住的，交给规则**。Checker 只核对确定的东西：格式、引用、顺序、硬状态（谁持有什么、谁已死去、哪个秘密何时揭开），这些不对就提交不了；读者期待到期没回应、秘密没埋下就揭开这类设计问题，检查标出来，但不拦阶段提交。文笔好坏、节奏快慢交给模型与独立审稿，不交给规则。

格式全文在 [story-language/](story-language/README.md)，是公开的：人、燧明界的 Agent、Codex / Claude Code / Grok 读同一份说明，改同一份文件。

## 一眼看全整本书

作品写成了结构，就能画出来。故事轴的横轴是全书的节，读者期待、因果依赖、人物的出场与死亡、秘密的揭示叠在同一条轴上；画的都是作品文件里写明的，不是模型临时推断的，点哪里都回到原文件。

**选中一节，看那一刻的世界**。故事轴上点一节，只留下与它有关的因果弧；右栏按进入前、本幕变化、结束后列出谁拿着什么、谁知道什么、哪条期待在这里兑现，每一条都能点回出处。

<img src="docs/media/axis-state.webp" alt="选中华容道关羽念恩放曹：远处的因果弧汇向这一节，右栏列出关羽余恩报曹在此兑现、华容军令状在此推进" width="100%">

**人物牵着哪些情节**。人物页末尾是关系图：依赖他的情节、和他有关的读者期待，想看下一层再点一下。

<img src="docs/media/character.webp" alt="关羽的人物页：84 节情节与 3 条读者期待依赖他" width="100%">

## Agent 在上面推进，你随时插手

Agent 在作品目录上读、改、自检，可以把写正文、审稿交给子任务，按创作目的保存多个版本。你可以中途插话、打断或直接编辑。长期要求写回 `intent/`，哪些文件真的发生了变化，每轮结束都能核对。

**原文旁边就是 Agent**。问它「关羽在华容道放走曹操，前面埋了哪些线」，它按故事顺序列出 11 节，从小沛之战里关羽与张辽相惜，到乌林、葫芦口两遇伏兵。

<img src="docs/media/reading.webp" alt="左边是华容道这一节的原文，右边是 Agent 按故事顺序列出的伏笔" width="100%">

**在原文旁写修改要求**。阅读时拖选文字，或悬停段落、标题并点「请 Agent 修改」，都能在原文旁打开输入框。打字时引用范围保持高亮，发送时要求和引用一起进入当前对话。已有草稿时，两者会追加到草稿，等你一起发送。[对话与作品联动](docs/workbench-design.md#42-对话与作品联动)

```text
作者的目标 / 作品意图（intent/）
   ↓
Suiming Agent：在作品目录上读、改、自检，按需委派写作与独立审稿
   ↓
选中的改动 → Checker → 采用为一个新版本
   ↓
作品的一个版本（同一个对话可以接着改）
```

一个任务交给 Agent，常常一跑就是一两个小时。Agent 的执行循环是燧明界自己写的，为改小说做了这几件事，都由程序保证、不靠模型自觉：

- **分开保存你的手改**。按文件提交时，Agent 默认只采用这次对话写过且没有夹带其他修改的文件。按原句改稿时，同一章的其他段落可以留在工作稿。子任务不能自己提交。
- **停下了能接着做**。退出应用、进程崩溃、断网之后从原处继续；做到一半、结果说不准的动作会标明被打断，Agent 结合已保存的结果决定下一步，不自动重放。
- **原地打转会被拦下**。同一个动作得到同一个结果连续三次就停；一轮的用量到了上限先停下，说一句「继续」再接着做，上限在设置里可调。
- **每轮结束对一次账**。你发了几条消息、意图改没改、设计和正文各改了几个文件、提交了几个版本，由系统从文件差异算出来，不靠 Agent 自报。

在一次创作试验中，Claude 扮演作者，通过十四轮对话引导 Agent 从零写成《典忆》三卷 36 章，作品通过 Checker。文学质量仍待作者评阅。[创作试验记录](docs/validation/2026-10-21-original-novel/README.md)

## 作品就是一个文件夹

大纲、人物、世界设定、正文、审稿都是 Markdown 文件；作品目录本身是 git 仓库，历史随它走，随时比较、回退。人、燧明界的 Agent、外部 coding agent 改的是同一份文件，换工具也带得走，不锁在任何服务里。

```text
my-book/
  intent/                  作者意图：当前仍然有效的创作要求
  outline/story/index.yaml 卷与节的顺序
  outline/story/vol-0001/   每一节（StoryBeat）的完整因果设计
  outline/contracts/       需要跨多节回应的长期期待
  world/                   世界设定；characters/、places/、resources/ 是人物、地点与物品
  text/index.yaml          独立编排的章节顺序与关联情节，可省略
  text/                    一章一份原稿，未独立编排时按情节顺序阅读
  review/                  独立审稿
  reference/style/         作者选定的样章
  source/                  导入的原作材料与忠实抽取（改编时用）
```

最小的完整例子是测试样例里的苦肉计与火烧赤壁（[`packages/runtime/test/sample-work.ts`](packages/runtime/test/sample-work.ts)）；完整规模的例子是 [`examples/sanguo`](examples/README.md)，《三国演义》前五十回，9 卷 231 节。

## 快速开始

需要 Node.js 24 以上与 git。桌面端目前只在 macOS 上验证过，其他平台未验证。

**已有作品先做[完整冷备份](docs/repository-recovery.md#完整备份与迁移)。** 当前版使用 Pi Durable 和 Local v7。它会保留旧执行库并提示版本不兼容。若只继续作品，可在另一份完整副本中移出旧 `.suiming`，保留 `.git` 和手稿，再重新打开。旧对话用原版本查看。

### 桌面工作台

```sh
npm ci
npm run dev:desktop
```

打开一个已有作品，或选一个空目录新建。想先看看一部长篇在里面是什么样，打开示例作品：打开作品时会在目录里建 git 仓库，所以先复制到仓库外，再点「打开作品」选复制出来的目录。

```sh
cp -R examples/sanguo ~/Documents/sanguo
```

阅读与编辑不需要模型。要和 Agent 对话，在导航轨底部打开「设置」，在「提供商」里填 API key 或登录，再到「模型配置」里选模型。

在 macOS 上也可以运行 `npm run package:mac`，在 `dist/macos/` 生成本机架构的 `Suiming.app` 和 zip。未签名预览包已在 arm64 本机验证首次启动、替换安装与回退。正式签名、公证与自动更新仍待完成。[macOS 预览安装说明](docs/macos-preview.md)

### 命令行 `suim`

```sh
npm ci
npm run build
npm link -w @suiming/cli
suim --version
```

```sh
suim init ~/stories/my-book --intent-file intent.md   # 新建作品，intent.md 是你的创作意图
cd ~/stories/my-book
suim session send "先试写渡口这一场，暂时不要采用"
suim status        # 当前采用版、发布条件、未提交的修改与过时的审稿
suim check         # 跑 Checker
suim history       # 版本历史
```

接入旧稿和撤回改稿都可以先预览。把 `BASE` 和 `REV` 换成 `suim status` 或 `suim history` 里对应的完整版本号。重试同一次采用时保留原操作编号。

```sh
suim change preview --manuscript 第一章.md 第二章.txt --base BASE
suim change adopt --manuscript 第一章.md 第二章.txt --base BASE --command-id import-book
suim read prefix chapter-0002 --code-points 30
suim change preview --revert REV
suim change adopt --revert REV --command-id undo-revision
```

不带子命令运行 `suim` 显示全部命令；命令的输出始终是带版本的 JSON 信封，给程序用也稳定，`--json` 只为兼容保留。

### 回查旧情节

工作台按 ⌘ / Ctrl K 打开搜索。记得原话就点「查原句」，只记得发生过什么就点「找情节」。点击摘录回到已保存的工作稿。Agent 也可以直接按问题查旧文，或从指定章节、选段和作者决定出发编译写作依据。

默认按标识、中文单字 BM25 和短语查找，结合整章与局部线索给出原文。同一章的不同证据都可入选。需要本地语义时，在本仓的 Node 24 环境运行一次 `npm run install:embedding`，也可用 `npm run install:embedding -- --from <本地模型目录>` 离线导入[指定版本](docs/technology.md#本地语义检索)。模型默认放在 `~/.suiming/models/bge-small-zh-v1.5`，可用 `SUIMING_EMBEDDING_DIR` 改目录。只下载模型文件，编码在本机完成。未安装时「找情节」会说明仅按词查找。日常打开作品不会下载模型或索引全书。

需要在相似情节中细找证据时，可另装[本地精排模型](docs/technology.md#本地语义检索)。运行 `npm run install:reranker`，或用 `npm run install:reranker -- --from <本地模型目录>` 离线导入。默认目录为 `~/.suiming/models/bge-reranker-base`，可用 `SUIMING_RERANKER_DIR` 指定。工作台打开「精排」再点「找情节」，CLI 给搜索或写作回查加 `--rerank`。它逐段比较前 20 条候选，有额外等待，默认关闭。只查原句会跳过精排。未安装时保留原排序并给出提示。见[检索与取材对照](docs/validation/2026-12-27-story-recall/README.md)。

以下命令在已接入的《渡钱》副本中运行。

```sh
suim search "船娘为何让人白坐船" --through chapter-toll --mode hybrid
suim search "船娘为何让人白坐船" --through chapter-home --mode hybrid --rerank
suim search "怕过病" --mode literal
suim search "船钱和认子有什么关系" --question "第一次为什么没接钱" "后来凭什么认出孩子" --mode hybrid
suim context compile write-text:chapter-toll --selection 0:5 --query "船钱" --mode hybrid
```

查两次照应时保留原问，`--question` 后面可以跟多个独立问题，搜索和写作取材都可用。写手看到的是有出处的原文和仍需补读的线索。逐字查找只接受一个原句。

`--through` 只查正文，可加 `--end N` 将截止章限制到前 N 个 Unicode 码点。选段从 0 起算，左闭右开。`search` 默认查已保存的工作稿，可用 `--revision <完整版本号>` 查某次采用稿，或用 `--preview <改稿.json>` 查试写。控制可见范围和独立初读的区别见[检索设计](docs/story-language-and-retrieval.md)。检索候选可能无关，判断要回到原文。本地向量缓存位于 `~/.suiming/cache/passages/`，不随作品导出。

### 在 Codex / Claude Code / Grok 里写

```sh
suim init ~/stories/my-book --intent-file intent.md --agent claude-code
```

`--agent`（可重复，`codex` / `claude-code` / `grok`）会在作品目录里装上对应 host 的 Skill 与入口说明，之后用那个 host 打开目录、用自然语言提要求即可；host 用它自己的模型与凭据，经 `suim check` / `suim commit` 提交。已有作品用 `suim update --agent <host>` 补装或刷新。细节见 [integrations](integrations/README.md)。

## 模型配置

模型调用基于 [pi-ai](https://www.npmjs.com/package/@earendil-works/pi-ai)，可以用它支持的各家提供商。不同角色可以用不同模型，比如 `main`（对话的根 Agent）、`writer`、`reviewer`、`judge`（盲读评委，最好与 writer 用不同模型）；除 `main` 外都可以省略，省略时用 `main`。

配置在 `~/.suiming/config.toml`，桌面「设置」改的也是这份文件：

```toml
version = 1

[models.profiles.main]
provider = "deepseek"
model = "deepseek-flash"
```

全部角色与完整形状见[技术栈](docs/technology.md)「本地配置与凭据」。凭据存在 `~/.suiming/auth.json`，经桌面设置或提供商自己的登录流程写入；开发时也可以用 [`.env.example`](.env.example) 里的 `SUIMING_*` 变量覆盖。

部分提供商支持用订阅账号登录。各家对第三方应用使用订阅登录的条款不同，以提供商的条款为准。产品只使用你自己的系统代理与环境变量里的代理设置，不内置任何代理。

## 参与开发

规范真源是 [AGENTS.md](AGENTS.md)：产品目标、核心不变量、工程边界与开发约定（命令、检查脚本、提交与测试纪律）都在那里，人和 coding agent 共用；只在某个目录用得上的约定写在那个目录的 AGENTS.md。动手之前先读。Codex、Grok 直接读 AGENTS.md，Claude Code 从 2.1.277 起也直接读，本仓没有 CLAUDE.md。

```sh
npm run check          # 文档链接、生成文件对账、biome、类型检查
npm test               # 单元与集成测试
npm run test:desktop -- author-revision    # 定向验证旧稿、采用和撤回
npm run test:desktop    # 增量构建桌面端，串行跑完整 Electron 回归
npm run format         # biome 自动格式化
```

- workspace 包互相引用的是 `dist`：改了 `packages/*` 之后先 `npm run check` 或 `npm run build`，再 `npm test`。
- 生成文件不要手改：故事宪法、Story Language 文档与 host 接入文件各有 `npm run generate:*`，`check` 会核对。
- 修缺陷先写能复现它的测试；不靠弱化断言、跳过或吞掉错误让测试变绿。
- 提交信息用 `type(scope): 中文摘要`，正文写为什么。文档与代码注释用中文。
- 开源前的开发历史压成了一个基线提交（`chore: 开源基线（MIT）`）；文档里 2026-10-03 及之前的提交号指那段历史，在本仓里查不到（见 AGENTS.md）。

Cloud 是未来可选扩展；旧实现已删除，当前产品不提供云同步。见 [ADR-0030](docs/adr/0030-remove-frozen-cloud.md)。

## 文档

各文档管什么、按什么顺序读，见 AGENTS.md「真源与阅读顺序」。常用入口：

- [需求与目标](docs/vision-and-requirements.md)、[故事创作宪法](strategies/story-constitution.md)
- [Story Language](story-language/README.md)：作品的语义与目录格式
- [系统架构](docs/architecture.md)、[Harness 设计](docs/harness-design.md)：执行模型、恢复与故障验收
- [作者工作台设计](docs/workbench-design.md)、[可视化设计](docs/visualization-design.md)
- [技术栈](docs/technology.md)
- [当前状态](docs/current-status.md)、[实施路线图](docs/roadmap.md)
- [ADR](docs/adr/README.md)：历史决策，不是现行规范

## 代码结构

```text
apps/
  desktop/   Electron 主进程：持有 Runtime 与凭据
  workbench/ React 作者工作台，经 typed IPC 接入桌面
  cli/       suim 命令行与给程序用的 JSON 契约

packages/
  story/     Story Language、Story Core、Checker（不依赖网络、数据库与模型）
  runtime/   作品存储、Pi Durable（唯一执行内核）、创作工具、事件、模型网关、本地服务
  sdk/       命令目录、领域 schema 与事件信封

integrations/    Codex / Claude Code / Grok 的薄接入（Skill 与入口说明）
story-language/  Story Language 文档（生成进 packages/story）
strategies/      故事创作宪法
```

## 许可证

[MIT](LICENSE)。Story Language 与测试里的故事示例取自《三国演义》，属于公有领域。
