<h1 align="center">燧明界 · Suiming</h1>

<p align="center">
  <strong>本地优先的 AI 长篇小说工作台</strong><br>
  从一句设想写起，或从旧稿接着写。
</p>

<p align="center">
  <a href="#快速开始">快速开始</a>　·　<a href="docs/validation/2026-12-27-author-revision/duqian.md">试读《渡钱》</a>　·　<a href="#参与开发">参与开发</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/axis-state.webp">
    <img src="docs/media/tour.webp" width="100%" alt="《三国演义》工作台演示。从全书故事轴选中华容道，查看关羽的旧恩与军令状，再回到原文和 Agent 对话。">
  </picture>
  <br>
  <sub><a href="examples/README.md#浏览长篇设计">《三国演义》前五十回</a> · <a href="docs/media/axis-state.webp">故事轴</a> / <a href="docs/media/character.webp">人物关系</a> / <a href="docs/media/reading.webp">原文与对话</a></sub>
</p>

> **开发预览**　桌面端已在 macOS 上验证，尚未正式发行。[安装说明](docs/macos-preview.md) · [当前状态](docs/current-status.md) · [路线图](docs/roadmap.md)

## 两文船钱，牵动三卷

> 让杜娘在第一卷就认出儿子，到第三卷才让读者确认。最后一句一字不动。

《渡钱》第一卷，一个年轻人上船，递来两文钱。杜娘不肯收。

**[原稿](examples/duqian/text/chapter-crossing.md)**　杜娘怕过病，忙把他的手推回去。

**[改稿](docs/validation/2026-12-27-author-revision/duqian.md#搭船)**　杜娘一把攥住了他的腕子。等他咳完，才把他的手指一根根合在钱上。

既然认出了儿子，第二卷那句「也不知她的阿满还活不活着」就说不通了。改稿里，杜娘把缆绳扔给年轻人，让他赶在差役点数前上岸。直到第三卷，读者才知道她为什么攥住了他的**手腕**。

[这次改稿](docs/validation/2026-12-27-author-revision/README.md)用的是三卷各一章的短样书。Agent 一起修订了正文、情节设计和人物档，合成一个可单独撤回的版本。末句「欠的两文呢？」原样保留，开头另一处手改仍留在工作稿里。

## 快速开始

在 macOS 上准备好 **Git 和 Node.js 24**。以下命令会把《渡钱》复制到主目录，打开副本的第一章。

```sh
repo=huangzhibo/suiming
git clone --depth 1 \
  "https://github.com/$repo"
cd suiming
npm ci

book=$(mktemp -d ~/渡钱-XXXXXX)
cp -R examples/duqian/. "$book"
npm run dev:desktop -- \
  --project="$book"
```

- **读样书**　阅读、编辑和浏览故事轴无需配置模型。还可以打开[《三国演义》副本](examples/README.md#浏览长篇设计)，一览 9 卷 231 节。
- **试写两稿**　在「设置 → 提供商」连接服务，到「模型配置」选择对话模型。告诉 Agent「把开头试写两版，等我选」。点击「比较两稿」并排阅读，满意后再采用。
- **写自己的书**　点左下角的书名，选「新建作品」。用「写正文或接入旧稿」直接写，也可以导入纯文本或 Markdown 文件，每个文件一章。无需先写大纲。

下次在仓库根目录运行 `npm run dev:desktop` 即可继续。升级前请先[完整备份作品](docs/repository-recovery.md#完整备份与迁移)。

## 回查旧情节

按 `⌘K` 打开搜索。输入「两文」，点「查原句」，看这两文钱在三卷里各出现在哪里。只记得大意时，输入「杜娘为什么不收船钱」，点「找情节」。点击摘录即可回到原文。

Agent 写作时也能[回查原文](docs/story-language-and-retrieval.md)，结合人物、因果和伏笔，找出这一章需要照应的段落。

<details>
<summary><strong>可选的本地语义检索与精排</strong></summary>

默认按词查找。在仓库根目录安装语义模型后，「找情节」也能匹配措辞不同的段落。要逐段比较候选，可另装精排模型并打开「精排」开关。精排会增加等待时间，默认关闭。

```sh
npm run install:embedding
npm run install:reranker
```

离线安装时，在相应命令后加 `-- --from <本地模型目录>`。查看[模型版本与工作原理](docs/technology.md#本地语义检索)及[检索与写作取材对照](docs/validation/2026-12-27-story-recall/README.md)。

</details>

## 作品保存在本地

书稿保存在你选择的文件夹里。使用[远程模型](docs/technology.md#本地配置与凭据)时，Agent 会把对话和相关书稿发给所选服务商。

- **正文与设计**　每章是一份 Markdown。用 [Story Language](story-language/README.md) 记录谁知道什么、事件有何因果、伏笔何时回收。打开[华容道的情节设计](examples/sanguo/outline/story/vol-0009/beat-0440.md)，就能看到关羽在此还了哪一笔人情。
- **采用与撤回**　Checker 核对格式、引用、顺序和已声明的状态。改稿通过检查并被采用后，会生成一个 Git 版本，方便比较或单独撤回。文笔和节奏留给作者与读者判断。
- **换工具接着写**　桌面、`suim` 命令行和 [Codex、Claude Code、Grok Build](integrations/README.md) 共用同一份作品。普通 Git 提交不会自动成为采用稿。

<details>
<summary><strong>用命令行检查样书、限定搜索范围</strong></summary>

退出桌面后，回到刚才的终端。从仓库根目录构建并全局链接 `suim`，再进入样书副本。下面的搜索只读到第二卷末。

```sh
npm run build
npm link -w @suiming/cli
cd "$book"
suim check
suim search "两文" \
  --mode literal \
  --through chapter-toll
suim history
```

运行 `suim --help` 查看命令。接入其他创作工具时，可在作品目录运行 `suim update --agent codex`，也可选择 `claude-code` 或 `grok`。

</details>

## 参与开发

[![CI](https://github.com/huangzhibo/suiming/actions/workflows/ci.yml/badge.svg)](https://github.com/huangzhibo/suiming/actions/workflows/ci.yml)

工作台用 Electron 和 React 构建，Agent 由 Pi Durable 执行。先读[开发约定](AGENTS.md)。跨包测试读取编译产物，请在仓库根目录依次运行以下命令。

```sh
npm run check
npm test
```

[产品目标](docs/vision-and-requirements.md) · [工作台设计](docs/workbench-design.md) · [系统架构](docs/architecture.md) · [技术栈](docs/technology.md)

[变更记录](docs/changelog.md) · [MIT 许可证](LICENSE) · [示例来源](examples/README.md#浏览长篇设计)
