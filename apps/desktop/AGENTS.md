# apps/desktop：Electron 主进程与桌面 E2E

改这个目录之前先读完本文。全仓通用的命令、提交与测试纪律见根目录的 [AGENTS.md](../../AGENTS.md)；主进程启动时解析系统代理、用 `shell.openExternal` 打开登录链接这两件事的来龙去脉见 [packages/runtime/AGENTS.md](../../packages/runtime/AGENTS.md)「模型与凭据」。

## 主进程与 IPC

- `workspace.show` 是 renderer 的根查询，turn 期间每 100ms 就会被刷一次：正文时效（`storyText`）由 `textCurrencies` 从 git 历史派生，`LocalWorkspace` 按 head 缓存一次 promise，`LocalProjectService.historyReader()` 再按 revision 缓存 `fileDigests`；派生失败只标 `derivedError`。目录读取走 `OpenStoryDirectoryCache`（按文件状态复用字节，投影按字节对象记住），斗破上 48ms → 11ms；**检查、提交与 turn 开场的扫描不要走这个缓存**——视图旧一拍下一次就纠正，提交读到旧字节就坏作品。不要在 show 里打开执行会话（2026-10-04 删掉的 `ProjectRuntimeSession` 就是这么做的），也不要让它因派生失败而整体失败。
- `LocalProjectService.init` 里锁先于校验建出 `.suiming`，校验失败时若这个目录原本不存在就整个删掉，否则作者的旧仓文件夹会留下一个空 `.suiming`（2026-09-09 打开一个旧仓作品时发生过）。同一处 catch 还会收回 scaffold 刚补的文件（`initWithStarter` 的 `written`，CLI 的 `suim init` 也走这条路），桌面主进程再把 `invalid_document` 的 diagnostics 翻成中文；旧仓格式不做 importer。`suiming:choose-project` / `open-project` 与 `suiming:command` 一样返回 `{ok, value|error}`，preload 统一 unwrap，否则 renderer 看到的是 Electron 的 "Error invoking remote method" 前缀。
- 桌面「打开作品」对没有 `.suiming` 的目录就地 init（scaffold 幂等，只补缺失的 index.yaml）；既非空又没有作品文件的目录拒绝，避免误选 `~/Documents` 时往里写东西。`openProject` 串成一条 promise 链，连续切换作品不会交错。
- **自定义属性过不了 contextBridge。**preload 抛给 renderer 的 Error 会被复制，只留 message 与 stack（2026-10-02 在 Electron 42 上实测：`code`、`diagnostics` 都丢）。preload 一直给 Error 挂 `code`，renderer 从来没拿到过，只是没人读所以没发现；做桌面检查诊断时撞上。所以 `suiming:command` 失败时 preload 抛的是普通对象 `DesktopCommandFailure`（普通对象按键复制，能过），`apps/workbench/src/bridge.ts` 的 `invoke` 再还原成带 `code` / `diagnostics` 的 `CommandError`。renderer 只经那个 `invoke` 调命令；E2E 里直接 `window.suiming.invoke` 时拒绝值不是 Error，按 `{code, message}` 读。其余几个 bridge 方法只需要 message，仍抛 Error。

## 升级 Electron

- Electron 44.6.0、44.9.1 与 45.2.1 的 npm 包已不带 `postinstall`：首次运行时下载二进制，也可提前运行 `node node_modules/electron/install.js`。不要靠 `allowScripts` 或 `npm rebuild electron` 判断二进制已经安装；升级后核对实际可执行文件的版本，再跑桌面与安装包验收。旧的版本化 Electron `allowScripts` 条目已移除（2026-11-03 核对官方 npm 包与安装说明）。
- 当前锁定的下载器（`@electron/get`）在 `ELECTRON_GET_USE_PROXY=1` 时使用 undici 的 `EnvHttpProxyAgent`，读取 `HTTP_PROXY` / `HTTPS_PROXY` / `NO_PROXY`；需要代理下载时带这些变量运行 `node node_modules/electron/install.js`。不要继续使用旧下载器的 `GLOBAL_AGENT_HTTPS_PROXY` 配法（2026-11-03 核对已安装包的 `proxy.js`）。
- Electron 只支持最近三个大版本，升级前看两份破坏性变更：发布说明的 Breaking Changes 与仓库里的 `docs/breaking-changes.md`。

## 桌面 E2E

- **优先按需跑。** 改局部功能用 `npm run test:desktop -- author-revision check-page` 这样的文件短名列表。只改 `*.test.ts` 且应用和测试入口已构建时用 `node scripts/test-desktop.mjs author-revision`。改共享启动、IPC、导航基础或做整体验收时跑一次 `npm run test:desktop`。个别失败修复后定向复测，避免为局部问题反复启动整套。
- **保持在 30 个场景以内（至多 29 个）。** 只把真实窗口、输入、进程、IPC 与恢复的跨层风险留给 Electron。排序、状态推导、路径和数据规模组合优先放普通测试。新场景先找能取代的旧场景，不把多个独立测试套在一个 `test()` 里凑数。测试文件共用一个 Node 进程，避免改全局环境。每例隔离 Electron、作品与凭据，关闭应用后再清理目录。平时不写截图，有明确验收需求时按环境变量开启。

- **启动一律经 `apps/desktop/test/launch.ts` 的 `launchDesktop`。**它把 `SUIMING_CONFIG_PATH` / `SUIMING_AUTH_PATH` 指到这次测试的临时目录，去掉开发 shell 里的 `SUIMING_*`、各家 API key 与 Langfuse / OTel 变量：2026-10-04 之前只有设置页这样做，其余用例读的是维护者本机的 `~/.suiming`，结果随本机配置变。渲染层报错用 `collectPageErrors` 收、结尾断言为空。等主进程状态用 `eventually` / `waitForSessionIdle`——**`page.waitForFunction` 不 await 异步谓词**，返回的 Promise 是真值，立刻放行，模型选择测试里两处等待因此一直是空等。
- 测试入口经 esbuild 打包相对路径的测试 helper，第三方包与 `../dist/main.js` 保持 external（见 `npm run test:desktop`）。把产品 main 一起打包会改变它的 `import.meta.url`，使 preload / renderer 定位失效；不打包测试 helper 又会让 Electron 找不到仅有 TypeScript 源码的 fixture。
- **失败先查是不是测试没跟上产品，不要默认记成「环境问题」。**2026-09-11 的 `de3ee55` 让模型选择器只列已配置且启用的提供商、把「尚未连接」改成「未配置凭据」，「设置页」E2E 却还要在无凭据环境里先选一个 DeepSeek 模型——之后每次整套跑都失败，被记成「缺凭据、开发 shell 的环境变量漏进来」记了两周多。判别办法：单跑同一条，看失败点是断言文本 / 流程还是时序；稳定失败就是测试或产品真的不对。
- **选元素用语义属性（`data-beat`、`data-volume`、`data-axis-band` 这类），不要按样式值。**故事轴 E2E 曾用 `rect[fill="#fafafa"]` 找背景带，2026-09-16 开 `no-raw-colors` 把它换成 `var(--muted)` 后这条 E2E 就一直超时，而那次提交只跑了 check 与单测。改颜色、类名、尺寸后，在受影响的真实窗口验证。
- **缩窗或 reload 之后不要立刻 `count()`。**以前的「提示」用例曾在 `setSize` 到 960×640 后立刻数左栏按钮，拿到的是回流前的快照，负载高时两种导航形态都数不到、或数到缩窗前的旧按钮；「先等三个入口之一出现再分支」也不够，旧布局同样满足那个等待。要先等渲染进程看到新宽度、再等两帧让 ResizeObserver 与重渲染落地，然后才分支（2026-10-02，当时「分栏调宽」那条同形）。
- **会被宿主机的真实光标干扰。**窗口出现、拿到或失去焦点、reload、改大小让光标进出窗口时，macOS 按真实光标的位置给页面送 pointerover / pointerout / pointermove，与 Playwright 经 CDP 注入的事件交错：光标恰好停在带提示的控件上，就多弹一个提示或抢走测试的悬停。「提示」那条两周来的偶发超时就是它，单跑难复现、整套里偶发（2026-10-02 查清，放宽窗口后页面收到的事件坐标与测试鼠标差的正是窗口在屏幕上的偏移）。`setIgnoreMouseEvents` 挡不住；`apps/desktop/test/entry.ts` 把每个测试窗口放到真实光标右侧，测试只从左上角往右下改大小，光标就始终在窗口外。新写的 E2E 若调 `setPosition` / `setBounds` 把窗口挪回光标底下，这类偶发会回来。查悬停类偶发时先在页面上记一份 pointer 事件，看有没有不是测试发的坐标。跑 E2E 时把鼠标移进测试窗口仍会干扰，那是真实操作。
- **长文编辑器里按文字找内容，先滚到那一行。**CodeMirror 只把视口附近的行放进 DOM，`.cm-content` 的 innerText 与 Playwright 的 `hasText` 都只看得到渲染出来的那些。「导航与文件」切回一个标签时恢复了它自己的滚动位置，另一个标签追加的最后一行刚好在视口下面，有时渲染有时没有，被当成偶发失败；改动前的代码连跑 4 次只过 1 次（2026-10-19 查明：编辑器内容是对的，只是那一行不在 DOM 里）。要验证的是内容，就先把 `.cm-scroller` 滚到目标位置再等文字；要验证的是滚动位置，就量 `scrollTop`，不要两件事混在一个文字断言里。
- 宿主屏幕锁定时 macOS 不让窗口进全屏。原生全屏放在独立的 `native-fullscreen.test.ts`，不让它挡住普通窗口的导航与草稿回归；锁屏时仍报失败，不能跳过或伪造窗口状态来宣称通过，解锁后补跑。
- **faux 回复不要用计时器和界面操作赛跑。**「连续对话」曾让被停下的那次回复先睡 1.5 秒、赌「停止」点击先到；负载高时点击晚到，停止落空，两条回复同文，strict mode 报错，被记成偶发失败两周多。它还藏住了一个产品缺陷：停止落在请求记为 `effect_pending`、实际还没发出时，下一句会停在「模型请求结果待确认」（2026-10-01 修掉，回归在 `agent.test.ts`）。要让操作落在请求进行中，faux 回复就等 `options.signal` 的 abort，或者等 `entry.ts` 里的测试闸门（`gate(name)`，测试用 `launch.ts` 的 `openGate` 放行；2026-10-04 把首条回复的 1200ms、对话框测试的 700ms 与 1800ms 三处 sleep 换成了闸门）；要验证某次写入后立即中断的结果，参照 [Pi 恢复测试](../../packages/runtime/test/pi-recovery.test.ts)，在工具或提交边界强杀独立的子进程。
- **交付界面改动时，要确认作者正开着的那个窗口真的更新了。**重新构建不会刷新已经打开的 renderer：先确认作者的输入已保留，再刷新 renderer，并看新分类、主题色与入口在窗口里实际可见；不能只拿隔离测试的截图说作者当前的窗口已经更新。

## 安装包验收

- 图标源文件是 [AppIcon.icon](assets/AppIcon.icon/icon.json)。改图后同步导出 [Suiming.icns](assets/Suiming.icns) 和[工作台 PNG](../workbench/public/suiming.png)，保留 macOS 标准外边距。macOS 26 与 Xcode 26 及以上还会编译分层图标，安装包的 Dock 外观交给系统选择。
- `npm run package:mac` 从 npm 已安装的桌面生产依赖闭包打包；不要把整个仓库交给打包器，那里有 .env、测试入口与本机资料。`ELECTRON_ZIP_DIR` 可复用与版本、架构完全匹配的官方 zip 缓存。
- `npm run test:mac-package` 单独跑 `test/packaged-smoke.ts`，要求 `SUIMING_TEST_MAC_ZIP` 与 `SUIMING_TEST_PREVIOUS_MAC_ZIP`；从 zip 解出完整应用，复用 `launchDesktop({ executablePath })` 启动生产入口，不退回 test-dist。不要与其他桌面 E2E 同时跑，以免窗口焦点相互干扰。
- 新增启动打开错误时同时检查最近作品重开与 `--project` 两条路径。错误须通过现有工作台提示可见，不能只有 console，也不能因为打开失败而不创建窗口。
