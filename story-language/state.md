# 硬状态投影

StoryBeat 的自然语言正文承载完整因果设计。只有后文不能容忍模型误判、并且能够用简单对象属性准确表达的状态，才进入硬状态投影。它不是第二份细纲、完整认知图谱或视角模型，也不要求为每个 Beat、人物或物品建状态。

属性值的来源只有两处。身份文件的 `initial` 保存开场的已知值，StoryBeat 的 `changes` 保存事件结束时的变化。世界与人物按故事顺序重放。读者披露按[阅读顺序](artifacts.md#阅读顺序)重放，同一事件跨章时到最后一章结束才计入。一章含多个事件时以章首与章末作为披露边界。未关联章节的事件不推断为已经披露。以上都是设计安排，未写出时不能宣称读者见过。

## 必要的进入状态

只有当某个值一旦改变就必须复核这场戏，才在 StoryBeat 的 frontmatter 里写 `uses_state`。每一项指明需要查的属性，值由系统重放。例子假定青釭剑和赵云已有身份，秘密「身世」已在当前或更早的事件声明。

```yaml
uses_state:
  - 青釭剑.holder
  - {scope: "character:赵云", path: 身世.revealed}
  - {scope: reader, path: 身世.revealed}
```

简写等价于客观世界的 `scope: world`。人物和读者只用 `revealed`。明确依赖的值未知时要回读，不能按否定解释。若第八章赠剑给了别人，第二十章已归还，第三十章拔剑只需核对拔剑前的持有者。若这一场还要报当年的赠剑之恩，则用 `refs.beat` 明确依赖那次赠剑。

## 开场状态

Character、Place 或 Resource 文件可以在 frontmatter 写可选 `initial`。文件路径已经确定主体，因此这里只写属性和值。例如 `world/resources/青釭剑.md`：

```markdown
---
initial:
  holder: 夏侯恩
---
曹操的两口宝剑之一，由背剑的心腹夏侯恩随身佩带；剑柄错金刻着「青釭」二字，能与曹操自佩的倚天剑区分。
```

`initial` 表示故事开场状态，不是随情节更新的“当前状态”。若对象在故事中才出现或产生，不要虚构开场值；在产生它的 StoryBeat 写第一次 `changes`。只写后续一致性真正需要的已知值，不用 `dead: false`、`consumed: false` 等默认表把 unknown 填满。

## Beat 变化

StoryBeat 只写本 Beat 造成的稀疏硬状态增量：

```yaml
---
title: 长坂夺剑
refs:
  character: [赵云, 夏侯恩]
changes:
  world:
    青釭剑.holder: 赵云
---
```

`changes` 不是完整退出快照，也不是本 Beat 想完成的任务。只有自然语言故事已经使某项状态在 Beat 结束时成立，才能声明该变化；夺取失败时不能写 `holder: 赵云`。未改变的状态不重复，工具从 `initial` 和更早的 `changes` 推演。

同一 Beat 的 `changes` 是一个没有内部顺序的原子结果。只在 Beat 结尾短暂恢复、且不影响后文的中间状态留在自然语言中；若某个中间结果需要被后续故事单元独立依赖，应拆成两个 StoryBeat，而不是在 frontmatter 编写操作流程。

状态路径采用 `<对象>.<属性>`。对象写已有 Character、Place、Resource 文件的本地 id，工具根据属性判断它是哪一类；同一个本地 id 在几类里撞名时，才写 `resource:<id>.holder` 这样的完整引用。`changes` 涉及的 identity 自动进入本 Beat 的 Context 路由；对象在本 Beat 被实质使用但状态没有变化时，仍须写入 `refs`。

Secret 不对应文件，只在某个 StoryBeat 的 `refs.secret` 里声明，之后才能在同一或更晚的 Beat 写 `revealed`。例如徐庶投奔刘备时化名单福：他化名出场的 Beat 写 `refs: { secret: [单福身份] }`；程昱向曹操道破单福就是徐庶的那一节，读者和曹操同时得知，写下文的 `changes`；刘备要等徐庶自己说出来才知道，那是更晚一节的 `changes`。`revealed` 只属于 Secret，所以 `单福身份.revealed` 与 `secret:单福身份.revealed` 等价；与某个文件的本地 id 撞名时才必须写带前缀的形式。

## 作用域

客观状态写在 `world`。读者或人物新获得的必要知情状态分别写在 `reader` 与 `character`：

```yaml
changes:
  reader:
    单福身份.revealed: true
  character:
    曹操:
      单福身份.revealed: true
```

`character` 下的键是人物本地 id。一个 Beat 可以同时改变客观状态和多个认知作用域；每项只陈述相应观察边界中在 Beat 结束时新成立的结果。人物进入故事之前已经知道的复杂事实写 Character 自然语言；此后的知情变化写 StoryBeat，不为建立完整知识图谱扩张 `initial`。

`reader` 的 `secret.revealed: true` 表示故事已经让读者获得该秘密的真实答案，不表示读者只听到一个可能为假的说法。`world` 的同一属性只在秘密已经成为故事世界中的客观公开信息时使用，也不自动证明每个未接触传播途径的人物都已获知。怀疑、半知、误信、谎言和二阶认知继续由 StoryBeat 自然语言表达。

## 属性与值

P0 只支持以下稳定属性：

| 主体 | 属性 | 值 |
| --- | --- | --- |
| Character | `location` | Place 或 `none` |
| Character | `dead` | boolean；客观世界中只记录不可逆的 `true` |
| Character | `incapacitated`、`imprisoned` | boolean |
| Place | `accessible`、`secured` | boolean |
| Resource | `holder` | Character 或 `none` |
| Resource | `location` | Place 或 `none`；只用于没有 holder 时的自由位置 |
| Resource | `consumed`、`destroyed`、`sealed`、`installed` | boolean |
| Secret | `revealed` | boolean |

不写某项表示未被硬投影，不表示其反面。例如赤壁火攻时黄盖中箭落水，没写 `黄盖.dead: true` 只表示 Checker 不知道他的生死，不能据此推断他活着。死亡确定、后文不会再以活人出现时才写 `dead: true`；诈死、生死不明这类情况用 StoryBeat 自然语言表达，除非现有属性能无歧义表示真正需要的边界。

`holder` 表示当前实际控制，不表示法律所有权。一个 Resource 有非 `none` holder 时，工具把其自由 `location` 置为 `none`；写入非 `none` location 时，holder 置为 `none`。`consumed: true` 与 `destroyed: true` 是 world scope 的终止状态：它们清空 holder 和 location，之后不能恢复或重新持有。同一 `initial` 或 Beat 不能同时让 Resource 终止并拥有 holder / location，也不能同时赋予非空 holder 和自由 location；Checker 将其视为原子冲突，不受 YAML 字段顺序影响。

只为需要稳定追踪的特定资源建立 Resource identity。箭矢这类可重复生产、故事中成千上万的普通物品，不因为某次出现就建立“全局箭矢”状态；只有某一枚或某一组物品具有不可替代身份、会跨 Beat 转移或回收时才建文件并投影。

## 模型与 Checker 的分工

Agent 在 Design 与 Review 中审计 StoryBeat，判断哪些开场状态和变化值得投影、自然语言是否支持声明的结果、是否遗漏或过度硬化。工具把显式 `initial` 与 `changes` 转成规范化的 StateProjection，并按 StoryBeat 顺序检查引用、类型、原子冲突、死亡和资源终止规则。

Checker 不从自然语言自动发明 Canon，也不证明应该投影的状态没有遗漏。`changes` 不重复声明进入条件：当前状态已经可由重放得到，重复写前置条件不能证明故事语义成立。人物动机、关系变化、力量体系、主题、伏笔、复杂真假状态以及自然语言与投影是否一致，仍由完整 StoryOutline 和模型 Review 判断。
