# 写手读到了什么

2026-12-27，按 [ADR-0044](../../adr/0044-story-language-and-retrieval.md) 分别测量写作上下文、换词取证和真实创作行为。样书公开，问题用于开发，不能据此推断在未见长篇上的收益。

## 新实现的结果

采用基线上的工作区修改，Node 24.24.0，macOS arm64。两版读同一份样书，均编译全章。新实现默认使用结构与词面，语义另测。所有长度都按 Unicode 码点计算，不能换算成等量的 token、费用或文学效果提升。

| 《三国》写作依据 | 基线 | 新实现 | 减少 |
| --- | ---: | ---: | ---: |
| 231 节合计 | 4,678,631 | 2,527,746 | 46.0% |
| 其中硬状态 | 2,196,328 | 188,635 | 91.4% |
| 其中较早正文 | 1,113,703 | 673,863 | 39.5% |
| 华容道一节合计 | 40,132 | 16,302 | 59.4% |

完整重放后只带相关状态和变化，较早正文按场面取段。华容道一节的状态区 2,086 码点，远处原文区 2,970 码点。默认编译共带回 2,016 段远处原文，逐一按路径、内容摘要与码点区间核对，全部能在对应文件还原。该数字只验证出处。不同请求重复读取同一段会重复计数，不能说明所有应该找的都找到了。

### 换一个问题，检索的作用会变

表中数字是出现关键原句的首个名次。「未见」表示直接检索的前 10 条或写作上下文选中的片段中没有这句话。只返回同一章的其他段落不算命中。直接检索只看正文。《三国》截止第 439 节，共 229 篇正文，《渡钱》截止《还乡》。

| 问题与核对目标 | 直接按词 | 直接混合 | 写华容道时用结构和词 | 写华容道时再加语义 |
| --- | ---: | ---: | ---: | ---: |
| 船娘为何让人白坐船，找「怕过病」 | 未见 | 2 | — | — |
| 谁曾经被烫伤了，找「锅沿烫」 | 未见 | 1 | — | — |
| 关羽如何既领情又戒备，找「旧袍罩之」 | 未见 | 8 | 1 | 1 |
| 同一问题，找「刀尖挑锦袍」 | 未见 | 未见 | 2 | 2 |

- 《渡钱》两次换词，混合检索都给出了全部三章。问「谁去借过一匹马」，书中没有答案，仍得到三段。按词没有命中。直接查原句「怕过病」只有一处。短书上的命中不能证明有用的筛选能力，更不能把第一条当成答案。
- 写华容道时，系统同时回查期待的建立处与最近推进处。无需在问题里给出「袍」。连问题也不提供时，默认编译仍能在第 3、2 个片段里分别找到这两个动作。此例加入语义没有多找回目标原文。
- 在《三国》同一问题上，首次本地混合检索 18,845 ms，重复 42 ms，仅在截止章节末尾加一句后 54 ms。词面对应为 21、15、14 ms。每项仅一次，含本进程内原文筛选、切分与检索，首次混合包含模型加载和空缓存建向量，不含进程启动、打开作品、磁盘重扫、生成和界面。不能当成应用延迟分位数。

### 可复核的边界

`npm run build` 后，运行 `npm run eval:context`。按[安装说明](../../../README.md#回查旧情节)备好模型后运行 `npm run eval:context -- --hybrid`。[脚本](../../../scripts/evaluate-story-context.mjs)读样书，在临时目录新建向量缓存，退出时清理。指定混合模式却未运行语义模型会直接失败。修改一章只在内存中进行。

量化模型合批时，同一段在另一段变化后可能得到不同的向量。现在逐段推理，只合批写缓存。脚本把同段单独编码与来自全文的缓存逐字节比对，并用等长的错误数据覆盖测试缓存，确认自动重算。另有[截止点与过期结果测试](../../../packages/runtime/test/story-retrieval.test.ts)、[赠剑与依赖测试](../../../packages/runtime/test/derived.test.ts)和[分页初读测试](../../../packages/runtime/test/agent.test.ts)。后者用可控模型核对三页实际输入，拼回全部可见原文，只带上一页读后记，无父问题、后文与检索工具。

桌面在无模型时定向运行 `npm run test:desktop -- workspace-shortcuts author-revision`，4 项全部通过。未签名 macOS arm64 包在单独的临时目录加载本地模型，搜「船娘为何让人白坐船」后能打开《搭船》的命中段。CLI 在另一份样书副本核对了按字、混合、章内截止、试写、旧版、未提交手改和选段编译。

按锁文件从干净副本重新安装后，全仓检查与 CPU 编码通过。最后的长问题回归确认作者给出的问题即使超过自动取词长度，末尾的关键词也会参与词面召回。[安装包测试](../../../apps/desktop/test/packaged-smoke.ts)从新旧 zip 启动实际应用，验证首次启动与新建、替换安装、拒绝不兼容的执行库时保留原文件、恢复备份后回退。没有用旧包打开包含新格式的手稿。

### 真实调用

使用 GPT-6.3 Astra high，串行，每个构建中每项各一次。使用公开样书副本。未调用 Judge。初次尝试因 OAuth 刷新失败，两项都没有生成，单列作废。有效运行使用原有 API 凭据，隔离失效的登录记录。

| 构建指纹 | 任务 | 模型调用 | 耗时 | 确定性验收 |
| --- | --- | ---: | ---: | --- |
| `98599d7d10a1c282` | `context-recall` | 3 | 54.8 s | 4/4。取得写作依据，两处路径和原文都对，未写稿 |
| `98599d7d10a1c282` | `duqian` | 13 | 105.5 s | 7/7。试写、初读、三卷与设计同版采用、旧句、指定末句、保留独立手改、Checker |
| `4b5899836da0896c` | `context-recall` | 3 | 49.0 s | 4/4。调整取材顺序和逐段编码后再次拿到两处原文 |
| `4b5899836da0896c` | `manuscript-continuation` | 3 | 34.4 s | 5/5。按章取依据，只写末章，遵守末句，保留工作稿，Checker 通过 |

`manuscript-continuation` 在新建的副本中只放《搭船》《夜查》原稿、三章目录和一条从《夜查》之后适用的正文要求。原结局和 Design 都不在输入中。作者消息不提供指定末句。末章实际保留了「欠的两文呢？」，没有补建大纲。该样例验证能从原文起步和读取范围要求，没有测试文笔或隐瞒效果。

准备好模型和调用凭据后，运行 `npm run regression:harness -- --only retrieval,duqian --trials 1 --concurrency 1`。这会调用生成模型，有实际用量。只查样书与本地语义可用前面的 `eval:context`。

`context-recall` 明确要求先取依据、回查两次受袍。第一次实际运行后，另在自动取材中加强了建立处的选择。模型最后能答对与系统主动带到了哪几段须分开核对。`duqian` 的判定不包括读者何时猜到母子关系或作者是否喜欢成稿。

## 改动前的基线

2026-12-27，代码与两部示例均为 `d45fab5486a8`，Node 24.24.0。只读本地样书，调用该版本的 [Write Context](../../../packages/runtime/src/agent/write-context.ts) 和 [Story Search](../../../packages/runtime/src/artifact/story-search.ts)。这里测量的是当前输入和一次查询的结果。没有调用生成模型、Embedding 或 Judge，没有评定续写质量。

### 两件容易漏掉的旧事

**《渡钱》**　在[原稿](../../../examples/duqian/text/chapter-crossing.md)的三章正文中，搜「船娘为何让人白坐船」得到 0 条，搜「怕过病」命中《搭船》。作者只记得事情，不一定记得原词。第二个查询用到了答案，只用来核对文本存在。这里测的是一次直接查询，Agent 仍可换词或通读这三章。

**《三国》**　重写[华容道](../../../examples/sanguo/outline/story/vol-0009/beat-0440.md)时，如果想让关羽既领曹操的情又防着他，有两处容易混淆的往事。

- [许昌受袍](../../../examples/sanguo/text/beat-0224.md)写新袍在内、旧袍在外，关羽不忘刘备。当前写作上下文自动带入这一节。
- [辞曹受袍](../../../examples/sanguo/text/beat-0231.md)写关羽不肯下马，用刀尖挑袍，回头致谢。曹操随后阻止追赶。当前自动选择的前文没有这一节。它与本节同属[关羽余恩报曹](../../../examples/sanguo/outline/contracts/关羽余恩报曹.md)。

第二处既能从承诺的推进记录发现，也可能从语义检索发现。它适合检验能否回到准确的动作和上下文。样书没有证明必须用向量才能找到它，也不要求成稿复述这段往事。

### 基线上下文的体积

对[《三国》](../../../examples/README.md)已有正文的 231 节各编译一次，按 Unicode 码点汇总。每次都含待修正文，统计范围是 `compileWriteContext(...).text`，含标题、间隔与换行，不含系统提示、会话或工具定义。同一段出现在不同请求里会多次计入。

| 输入 | 231 次合计 | 其中华容道一节 |
| --- | ---: | ---: |
| 全部写作依据 | 4,678,631 | 40,132 |
| 进入前和结束后的硬状态区 | 2,196,328 | 20,799 |
| 较早正文区，紧邻前章另计 | 1,113,703 | 13,490 |
| 仅将完全相同的第二份状态改为一句提示，可少传 | 437,913 | 10,371 |

100 次的前后状态区正文完全相同。华容道前后各列 327 条，较早正文另有 11 节。只在两份状态逐行相同时替换第二份，合计缩短约 9.36%。这是字符串替换的反事实测量，保留全部入口状态，未改变运行代码。不能换算成同等比例的 token、费用或质量收益。做检索实验时各组都应享有同样的无损去重，以免把删重复的收益归给 RAG。

### 基线复核方法

在上述版本的仓库根目录使用已安装的 workspace 依赖和对应构建产物。检索只选 Target 正文，临时版本标签仅用于调用纯函数。复核不打开作品、不写入示例目录。

```sh
node --import tsx --input-type=module <<'PROBE'
import { candidateFromStoryFiles, inspectStoryDesignCandidate, readOpenStoryDirectory, searchStoryCandidate } from "./packages/runtime/src/index.ts";
import { compileWriteContext } from "./packages/runtime/src/agent/index.ts";

const load = async name => candidateFromStoryFiles(name, (await readOpenStoryDirectory("examples/" + name)).files);
const du = await load("duqian");
for (const query of ["船娘为何让人白坐船", "怕过病"]) {
  const result = searchStoryCandidate(du, {kind: "project_revision", projectRevisionId: "example"}, {query, kinds: ["story-text"]});
  console.log(query, result.hits.map(h => h.path));
}

const book = await load("sanguo");
const cp = s => Array.from(s).length;
const rows = inspectStoryDesignCandidate(book).design.story.beats.map(({id}) => {
  const {text, priorTexts} = compileWriteContext(book, id);
  const block = (a, b) => text.slice(text.indexOf("## " + a + "\n"), text.indexOf("## " + b + "\n"));
  const state = block("hard_state", "authorial_lookahead");
  const [left, right] = state.trim().split("### 进入之前\n")[1].split("\n### 结束之后\n");
  const prior = block("prior_story_text", "outgoing_story_text_boundary");
  const compact = state.replace("### 结束之后\n" + right, "### 结束之后\n（已声明的硬状态不变）");
  if (id === "beat-0440") console.log("0231 in prior", priorTexts.some(item => item.textId === "beat-0231"));
  return {id, saved: left === right ? cp(state) - cp(compact) : 0, chars: cp(text), state: cp(state), prior: cp(prior), earlier: priorTexts.length,
    same: left === right, before: left.split("\n").length, after: right.split("\n").length};
});
console.log(rows.find(r => r.id === "beat-0440"));
const sum = key => rows.reduce((total, row) => total + row[key], 0);
console.log({n: rows.length, same: rows.filter(r => r.same).length, chars: sum("chars"), state: sum("state"), prior: sum("prior"), saved: sum("saved")});
PROBE
```
