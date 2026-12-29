<h1 align="center">
  <img src="apps/workbench/public/suiming.png" width="112" height="112" alt=""><br>
  燧明界 · Suiming
</h1>

<p align="center">
  <strong>本地优先的 AI 长篇小说工作台</strong><br>
  从一句设想写起，或从旧稿接着写。
</p>

<p align="center">
  <a href="https://github.com/huangzhibo/suiming/releases/download/v0.2.0/Suiming-0.2.0-macOS-arm64-notarized.zip"><strong>下载 macOS 版（Apple 芯片）</strong></a>　·　<a href="#快速开始">快速开始</a>　·　<a href="#回查旧情节">回查旧情节</a>　·　<a href="#参与开发">参与开发</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-reduced-motion: reduce)" srcset="docs/media/axis-state.webp">
    <img src="docs/media/tour.webp" width="100%" alt="在《三国演义》的故事轴上选中华容道，查看关羽的人物关系、原文和 Agent 对话。">
  </picture>
  <br>
  <sub><a href="examples/README.md#浏览长篇设计">《三国演义》前五十回</a> · <a href="docs/media/axis-state.webp">故事轴</a> / <a href="docs/media/character.webp">人物关系</a> / <a href="docs/media/reading.webp">原文与对话</a></sub>
</p>

演示中的正文取自《三国演义》，人物关系和情节由 Agent 整理。[第五十回](examples/sanguo/text/beat-0440.md)，曹操在华容道问关羽「五关斩将之时，还能记否？」故事轴上的一条紫线连回[第二十八回](examples/sanguo/text/beat-0236.md)。那一回，被拦在路上的是关羽，派张辽来传令放行的是曹操。

> **开发预览**　升级前请先[备份作品和对话](docs/macos-preview.md#数据位置与升级范围)，旧版对话可能无法直接打开。[当前状态](docs/current-status.md) · [路线图](docs/roadmap.md)

## 快速开始

**[下载燧明界 v0.2.0](https://github.com/huangzhibo/suiming/releases/download/v0.2.0/Suiming-0.2.0-macOS-arm64-notarized.zip)**　[版本说明](https://github.com/huangzhibo/suiming/releases/tag/v0.2.0) · [SHA-256 校验文件](https://github.com/huangzhibo/suiming/releases/download/v0.2.0/Suiming-0.2.0-macOS-arm64-notarized.zip.sha256)

适用于搭载 Apple 芯片的 Mac（macOS 13 及以上）。安装包已签名并通过 Apple 公证。解压 ZIP，把 `Suiming.app` 拖进「应用程序」后打开，无需安装 Node.js。

- **写自己的书**　点「开始新作」，选择空文件夹。进入「写正文或接入旧稿」，可以直接写，也可以导入纯文本或 Markdown 文件，每个文件一章。
- **读《三国演义》**　[下载含示例的源码包](https://github.com/huangzhibo/suiming/archive/refs/tags/v0.2.0.zip)，解压后把 `examples/sanguo` 文件夹复制到桌面。点「打开作品」，选择这份副本。阅读、编辑和浏览故事轴都不需要配置模型。

## 回查旧情节

打开《三国演义》，按 `⌘K` 搜索。点开结果就能读到上下文。

- 记得原话，输入「五关斩将之时」，点「查原句」。
- 只记得情节，输入「谁劝夏侯惇放关羽走」，点「找情节」。

Agent 写作时也能[回查原文](docs/story-language-and-retrieval.md)。默认按词查找，不必下载模型。

<details>
<summary>可选的本地语义检索与精排</summary>

这两项功能需要 macOS 14 及以上。准备好 [Node.js 24 和源码](#参与开发)后，在源码目录运行第一条命令，给「找情节」加上语义检索。第二条安装精排模型。打开「精排」后会逐段比较候选，等待时间更长，默认关闭。

```sh
npm run install:embedding
npm run install:reranker
```

离线安装时，在相应命令后加 `-- --from <本地模型目录>`。详见[模型版本](docs/technology.md#本地语义检索)和[检索与写作取材对照](docs/validation/2026-12-27-story-recall/README.md)。

</details>

## 和 Agent 一起改稿

在「设置 → 提供商」连接服务，再到「模型配置」选择对话模型。使用[远程模型](docs/technology.md#本地配置与凭据)时，对话和相关书稿会发给所选服务商。

选一段不满意的文字，让 Agent 试写两版，等你选。点「比较两稿」并排读，满意后再采用。一次改稿可以跨好几章，之后也能单独撤回。

作品保存在本地文件夹里，每章是一份 Markdown。用 [Story Language](story-language/README.md) 记录人物知道什么、哪些事有因果关系。故事轴上那条紫线就来自[华容道的情节设计](examples/sanguo/outline/story/vol-0009/beat-0440.md)。

<details>
<summary>命令行和其他创作工具</summary>

[安装开发依赖](#参与开发)后，在源码目录构建并全局链接 `suim`。

```sh
npm run build
npm link -w @suiming/cli
```

进入作品目录后，运行 `suim check` 检查作品，`suim history` 查看版本。桌面与 [Codex、Claude Code、Grok Build](integrations/README.md) 共用同一份书稿。修改通过 Checker 并被采用后才成为作品版本，普通 Git 提交不会自动采用。

</details>

## 参与开发

[![CI](https://github.com/huangzhibo/suiming/actions/workflows/ci.yml/badge.svg)](https://github.com/huangzhibo/suiming/actions/workflows/ci.yml)

工作台使用 Electron 和 React，Agent 由 Pi Durable 执行。安装 [Node.js 24](https://nodejs.org/zh-cn/download/archive/v24.24.0)，[下载并解压源码](https://github.com/huangzhibo/suiming/archive/refs/heads/main.zip)，在仓库根目录运行以下命令启动开发版。

```sh
npm ci
npm run dev:desktop
```

开发前请读[开发约定](AGENTS.md)。跨包测试会读取编译产物，请先检查再测试。

```sh
npm run check
npm test
```

[产品目标](docs/vision-and-requirements.md) · [工作台设计](docs/workbench-design.md) · [系统架构](docs/architecture.md) · [技术栈](docs/technology.md)

[macOS 打包](docs/macos-preview.md) · [变更记录](docs/changelog.md) · [MIT 许可证](LICENSE)
