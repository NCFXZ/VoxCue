# Windows 1.5.2 → 1.5.3 更新交接

对比起点是 Windows 正式标签 `v1.5.2`（`5fd7b58`）。目标是 Windows x64 桌面客户端 1.5.3 和商店包 2.5.3.0。共享代码随源码交付，Windows 维护者需要在 Windows 上验证共享行为，并用现有原生适配器补齐平台行为。两个发行渠道沿用 1.5.2 的中英文更新日志；本文件记录实际工程差异及验收方法。[公开文案](1.5.3_UPDATE.md) · [上一轮跨平台对齐清单](MACOS_1.5.2_HANDOFF.md)

## 版本和测试环境

1. 在 Windows 的 `main` 合入本版源码，运行 `pnpm run sync:workspace`，对照 `shared/package.json`、根和 Windows 生成清单。进入 `windows/`，运行 `pnpm run check:workspace`、`pnpm run check:architecture`、`pnpm run typecheck`。商店脚本将应用版本 1.5.3 映射到 AppxManifest 的 2.5.3.0。分别检查「关于与更新」、独立安装包、商店清单中实际使用的版本。[清单生成](../scripts/sync-platform-manifests.mjs) · [商店版本](../../windows/scripts/package-store.mjs)
2. 桌面验收固定五档设备显示倍率，分别为 100%、125%、150%、175%、200%。每档独立启动合成测试进程，传相应的 `VOXCUE_TEST_SCALE_FACTOR`，读取实际 `devicePixelRatio`。网页缩放保持 1，在相同窗口逻辑尺寸、语言、主题和操作状态下对比。现有正常尺寸以修改前的实际界面为基线。原生密码框另外保留其已有的页面缩放专项。[UI 规范](UI_GUIDELINES.md)

## 共享界面与原生交互

3. **自建服务器列表。** 设置中 AI 与语音服务器共用列表布局。长名称、地址、英文 `Remove server` 和进入确认后的操作组可按内容区宽度换行。操作组靠右，名称可以在长串内部换行。分别从空列表添加两项，操作首项与末项的编辑、移除、取消和确认。检查整体宽度、按钮命中、进退场动画与行高，确认宽度充足时仍是原布局。[列表样式](../src/styles.css) · [列表验收](../test/scripts/check-server-list-motion.mjs)
4. **面试记录工具栏。** 在英文最小窗口打开有录音、转写和回答的记录，再展开删除确认。可用宽度不足时，同行导出与回答按钮允许收缩。确认与取消仍可点击，工具栏在确认前后都在窗口内；逐个操作导出并检查取消删除后记录还在。[记录验收](../test/scripts/recording-smoke.mjs)
5. **设置窗口的 X。** 设置弹窗明确占用自身矩形的鼠标点击。打开设置后缩小窗口，或先缩小再打开。分别点击 X 的中心和内侧边缘，设置应关闭，主窗口边界和焦点应保持，关闭后侧栏标题恢复可拖动。Windows 用自有测试窗口的实际鼠标消息或 `WM_NCHITTEST` 验证可点击区域为 `HTCLIENT`。DOM 点击不能证明 Win32 边框会将真实鼠标交给按钮。[Mac 复现场景](../../macos/test/scripts/settings-close-native-smoke.mjs) · [Windows 原生命中夹具](../../windows/test/scripts/window-probe.mjs)
6. **自建服务的安全令牌框。** Windows 1.5.2 已将字段位置和可见裁剪范围传给原生窗口。以本次 Mac 修复的行为复核 Windows。部分露出时点击可见部分，遮挡区应将点击交给表单；字段完全滚出时，页脚和关闭按钮可以操作。滚回后草稿仍在。中英文分别切换流式／按句协议，检查名称输入、Tab、Shift+Tab、取消和重新打开。令牌仅使用合成值。空地址的示例依次为中文或英文的 WSS／HTTPS 占位文字。[Windows 原生适配器](../../windows/electron/apiKeyPrompt.ts) · [原生回归](../../windows/test/scripts/api-key-dialog-native.mjs)
7. **更新最终保存时的输入锁。** 用户确认重启更新后，公共保存流程禁用主窗口。Mac 将所属 sheet 的不透明度调为 0.05。Windows 使用 `BrowserWindow.setEnabled(false)` 的原生禁用状态。核对浅色／深色、鼠标、键入、快捷键、重复安装、窗口销毁和保存回执超时。在确认页取消或最终保存失败后，应能继续编辑原草稿。单独检查登出、切换账号和删除账号的保存流程。[共享保存握手](../electron/main.ts) · [平台契约](../electron/platform/types.ts) · [更新 UI 专项](../test/scripts/updates-smoke.mjs)

## 知识库追加与索引状态

8. **区分等待、写入和可检索。** 同一知识库内一次添加多份新文件，逐份解析并计算向量，当前文件暂存完成且还有同批文件未就绪时，由后端发出 `waiting-to-write`。中文显示「等待写入索引…」，英文显示「Waiting to write the index…」。实际开始整批构建全文索引时，各成员转入 `indexing`；成功提交后才发出 `ready`。单个文件直接写入，最后一个就绪的文件可以跳过等待。整批复用已有索引时跳过实际写入。[索引引擎](../electron/backend/knowledge/service.ts) · [公共阶段](../electron/contracts/knowledge.ts) · [行文案](../src/services/knowledgeIndex.ts)
9. **总进度、取消和重试。** 等待中的文件继续贡献已完成的向量进度，同时保持活动请求，刷新列表时应继续等待。先放一份可检索旧资料，再一次追加两份合成原件。让第二份保持处理中，核对第一份等待、旧资料可检索、新文件尚未发布。随后完成整批、读取引用；另起一批取消已暂存的一份，检查取消归属，再单独重试。测试同名替换、删除、重启后检索和旧引用失效。模型、阈值和检索参数沿用现值。使用本轮新建合成文本，运行 `rag-core-smoke.mjs`、`rag-ui-smoke.mjs` 和选择回归。[索引状态存储](../src/stores/knowledgeIndex.ts) · [逐阶段回归](../test/unit/knowledge-selection.test.ts)

## 更新缓存、差分与安装交接

10. **下载中断与文件归属。** 在创建临时文件后记录文件身份。取消、退出、崩溃恢复和清理都要核对所属文件。Windows 用本机文件身份与现有日志核对；同名用户文件、链接、重定向目录、缺少身份记录的旧文件均须保留。目标名称冲突后，可换独占位置重试；验证最终文件后才向客户端报告已下载。[Windows 驱动入口](../../windows/electron/updates.ts) · [Mac 归属与恢复用例](../../macos/test/unit/update-driver.test.ts)
11. **已完成缓存的恢复与重下。** 下载后退出，再在关闭自动下载、无网络或检查冷却期间启动，验证已认证安装包仍可用。分别模拟大小变化、内容损坏、同名替换、已发布文件但日志未完成、归属记录暂时写失败。应能在同一窗口恢复或重新下载，成功恢复的文件可直接复用。坏包不得进入原生安装器。
12. **连续升级与清理。** 保留仍可用于差分的已安装版本基线。两次连续更新后，只收回已被替代且归属可验证的安装包。覆盖文件正在读取、权限暂时不足、外部替换、链接和中途取消；恢复权限后可再清理。Windows 的 EXE／blockmap 与 Mac ZIP 各按本地格式验证。[更新缓存设计](../../macos/docs/UPDATES.md) · [Windows 差分回归](../../windows/test/scripts/updates-differential-smoke.mjs)
13. **下载方式统计。** 分别测正常全量、有可用基线的增量、基线预检失败直接全量、开始差分传输后失败再全量。只有最后一种记 `full_fallback`。恢复已认证的本地缓存应保留下载来源。按每次请求核对 v3 上报的版本、阶段和归属，失败／取消不得记成成功。
14. **安装前及交接时再认证。** 显式重启前重新核对已下载文件，同一次交接继续使用已经验证的文件身份；模拟验证后目标文件被换掉、原生安装器拒绝、重复通知与过期退出通知。失败要恢复当前窗口并能重试。Windows 接受 NSIS 的既有 `before-quit-for-update` 后才报告交接；真正采纳以同一安装启动目标版本的事件为准。商店版走 Store。[Windows 签名验收](../../windows/test/scripts/update-signing-smoke.mjs) · [原生更新验收](../../windows/test/scripts/updates-native-smoke.mjs)

## 账号、资料、组件和稳定性

15. **资料删除预检。** 在清浏览器会话或删除首份资料前，先遍历本次将删除的目录树。拒绝重定向目标和无法读取的子目录；浏览器关闭后，再检查父路径和目标。Windows 以两个合成账号覆盖目录访问拒绝、junction、文件占用、重试及另一账号资料隔离。复查旧单账号标记、新账号专属标记、独立录音目录、共享会话开关、待完成删除标记和公开模型。[账号清理](../electron/backend/accountErasure.ts) · [Windows 卸载资料回归](../../windows/test/scripts/installer-data-smoke.mjs)
16. **统计队列与账号回执。** 用相邻仓库发布的 VoxCue-server 0.7.0，在临时目录创建两个合成账号。检查未确认事件的重放、部分逐事件回执、v2/v3 归属、临时文件访问失败后重试及账号删除后来源队列回收。Windows 使用隔离测试凭据验证锁定、恢复和跨用户隔离。[HTTP v3 联调](../test/scripts/telemetry-v3-http-smoke.mjs) · [Windows 原生队列](../../windows/test/scripts/telemetry-queue-native-smoke.mjs)
17. **组件双通知。** 用缺少组件和固定摘要缓存齐备两个独立初态打开登录后的主界面、知识库及面试设置。初始扫描期间不抢先显示缺件；就绪后按识别方式分别显示语音或知识库提示。切换到远端识别并重复打开页面，检查跳转分类、关闭和恢复；使用相同组件目录的两次测试要隔离状态。[组件专项](../../macos/test/scripts/component-readiness-smoke.mjs)
    组件删除还需验证三种结果。在合成模型目录加入一份由测试持有的未知文件，移除操作应报告删除失败、保留原件及已认证模型；只撤掉该合成文件。组件恢复就绪会触发知识库后台校对，校对进行时允许显示「组件正在使用」。等校对结束后重试，确认组件目录被删除、状态变为待安装，再从已校验缓存恢复。Windows 同时检查推理进程已释放模型句柄。
18. **语音、录音与浮窗。** 用项目固定的公开音频或当次合成输入，等识别线程就绪后再按实时节拍送入。覆盖启动、暂停、恢复、结束、切换服务、尾句、连续面试及资源释放。检查展开和收起后的顶部位置、首屏状态行、最小／默认窗口的录音工具栏与稳定滚动槽；CPU 与目标机实际支持的加速路径分别确认。重启夹具单独转译源码时，把 `speechApi.ts` 和导入它的 `speechSettings.ts` 一起转译，再用真实 Worker 与合成采集子进程验证恢复、暂停和权限失败。[语音长稳](../test/scripts/speech-soak.mjs) · [面试生命周期](../test/scripts/interview-stability-smoke.mjs) · [Mac 重启夹具](../../macos/test/scripts/audio-restart-smoke.mjs)

## Windows 安装、更新与交付顺序

19. 使用 Windows 1.5.2 发行机保留的原始签名 EXE、清单和 blockmap，在隔离 Windows 中先建立合成资料，再升级到 1.5.3。检查资料、聊天草稿与待发送附件、面试记录、录音原件、知识库 revision 和引用、更新偏好，再重启复查。桌面 EXE 与商店 AppX 分开安装／升级／卸载。缺少旧线上 blockmap 时核对签名全量兜底；另以保留的真实旧基线验证差分成功。[Windows 安装器升级](../../windows/test/scripts/installer-upgrade-smoke.mjs) · [商店与桌面沙箱](../../windows/test/scripts/store-sandbox-smoke.mjs)
    在 Windows 本机的网络差分专项用两个发行源分别复测连续升级。让第一轮因新版 blockmap 缺失而转为全量下载，确认 electron-updater 6.8.11 清除过期的 `current.blockmap`。安装后检查下一轮从所选源对应的旧版本标签取回旧图，用 `installer.exe` 完成差分，并把新图留作再下一轮的基线。同步核对下载方式上报和未知文件保留。[网络差分专项](../../windows/test/scripts/updates-differential-smoke.mjs)
    从 `windows/` 执行 `node test/scripts/updates-differential-smoke.mjs "--from-release=$from" "--to-release=$to"`。PowerShell 变量 `$from`、`$to` 分别指向 1.5.2 原件与 1.5.3 候选的目录，两处都要有同版 EXE、同名 `.blockmap` 和 `latest.yml`。该入口用签名清单验证 EXE，并通过本机 HTTP 夹具运行双源下载。连续三版复用由 `update-cache.test.ts` 的真实 `NsisUpdater` 用例覆盖。Windows Sandbox 已登记 `--nsis-upgrade-1.5.2` 和 `--appx-upgrade-1.5.2` 两个入口。恢复原件的 SHA-256 分别为 EXE `530f39812fb2e9a14f81ed040227d44959f22771337ee645a36d07025667e184`、blockmap `9cef79bbad87761603dc54cdc9138130556268169d40aa0768a9ea3c72939464`、AppX `bbba01135ca7e7dffcf82b79753bc444dfbb0de1de17917817c288dfe7aa5eac`。[连续升级用例](../test/unit/update-cache.test.ts) · [沙箱基线登记](../../windows/test/scripts/store-sandbox-smoke.mjs)
20. Windows 发行时向 GitHub `NCFXZ/VoxCue` 和 CNB `voxcue-release/voxcue-release` 的同一 `v1.5.3` 添加 Windows EXE、blockmap 和 `latest.yml`；保留已经认证的 Mac 附件及公开模型标签。先验匿名下载和 SHA512／清单签名，再合并 CNB 的 `main/releases.json`。旧版本的源码标签与本地升级基线供恢复使用。按 Windows 发行授权向 Microsoft Store 提交 2.5.3.0，并分别记录提交、认证、上架状态。[双渠道发布](DOWNLOAD_CHANNELS.md)

## 本轮回归发现与 Windows 复验

21. **账号迁移的两条英文提示。** 切到英文，在合成资料中分别触发账号资料等待清理、迁移清理记录无效两种错误。界面应分别显示 “Data for this account is pending removal.” 和 “The migration cleanup record on this device is invalid.”。中文保留原有提示。[双语文案与回归](../test/unit/ui-language.test.ts)
22. **尾段语音错误。** 让隔离测试中的识别进程在尾段处理失败，英文提示应指明最后一段音频未能处理，并提示重新开始面试。与初始化退出、尾段确认前退出两个既有错误分别验证。[文案表](../electron/contracts/uiMessages.ts)
23. **两个设置列表的错误处理。** AI 自建服务器和语音 API 密钥的列表接口，在桌面桥接不可用时返回被拒绝的 Promise。面板可通过已有的异步错误路径显示本语言提示。回归同时断言两个服务不会在调用现场抛错，两个请求各自返回对应的英文提示。再通过正常桌面桥接打开这两个列表，验证读取、添加、修改和移除。[自建服务器](../src/services/selfHostedServers.ts) · [语音密钥](../src/services/speechApiKeys.ts) · [回归](../test/unit/ui-language.test.ts)
24. **聊天链接的光标验收。** 测试普通链接与引用链接的悬停、失焦和键盘焦点时，将真实指针移回输入框。原测试移到窗口的 (0, 0)，此处由原生窗口改变大小的光标接管，会误报内容区的光标断言。分别验证浅色、深色和五档 DPR 的内容光标，另由原生窗口用例验证四边四角。这个变更只涉及测试夹具。[聊天链接回归](../test/scripts/chat-response-smoke.mjs)
25. **全页字体与控件光标。** 排版专项同样把指针停在实际可见的输入区，然后查菜单、按钮和内容的光标。Windows 保留边角的原生命中断言，并检查正常尺寸与最小窗口里的字体、行高和文字基线。在侧栏显示单周期剩余额度，按五档 DPR 分别比对标题与数值的行框顶边、文字顶边。两组偏差均须在 1 CSS px 内，文案应完整单行显示。[排版回归](../test/scripts/typography-smoke.mjs) · [用量回归](../test/scripts/free-service-smoke.mjs)
    中文快捷键帮助窗在 175% 的 DOMRect 边缘相减有浮点尾差。确认 CSS 的最小列间距为 16px，实际标签与按键的间距按千分之一 CSS px 复核 16–24px，并验证面板底部留白。[快捷键帮助窗](../test/scripts/interview-shortcuts-smoke.mjs)
    历史页切换早段的旧页迅速淡出，新页稍后淡入。逐帧复核至少两帧的两页不透明度均处于 3%–97%，并核对旧页淡出、新页淡入的方向。低刷新率环境先检查原生两页快照的动画、实际时长、延时和曲线，再以较低播放速度采样真实绘制帧。继续检查前进／返回的位移及静止的窗口标题和侧栏。[历史页切换](../test/scripts/history-branding-smoke.mjs)

## Windows 依赖安装与运行时迁移

26. **本机安装依赖。** 安装 Node 24.23.0，在 `windows/package.platform.json` 将平台可选包分别设为 `sherpa-onnx-win-x64@2.0.3`、`@github/copilot-sdk-win32-x64@1.0.28` 和 `npm:@openai/codex@0.172.0-win32-x64`（别名 `@openai/codex-win32-x64`）。检查 Windows 发行工具，Mac 本轮用到的 `@electron/packager` 为 20.3.1。Windows 专用 `electron-builder` 和 `@electron/fuses` 分别有 26.18.0 和 2.1.3 稳定版，须用 Windows EXE、AppX 和实际 fuses 验证其兼容性。在 Windows 重新生成平台配置与 Windows 锁，实际更新 `windows/node_modules`，最后用冻结锁重装。两端锁文件分别解析本地原生模块。 [版本来源](../package.json) · [平台依赖](../../windows/package.platform.json) · [固定版本、安装脚本及供应链策略](../pnpm-workspace.yaml)

    从仓库根目录开始，用 PowerShell 执行：

    ```powershell
    node shared/scripts/sync-platform-manifests.mjs
    Set-Location windows
    $env:COREPACK_HOME = "$PWD\.tools\corepack"
    New-Item -ItemType Directory -Force .tools/bin | Out-Null
    corepack enable --install-directory "$PWD\.tools\bin" pnpm
    $env:PATH = "$PWD\.tools\bin;$env:PATH"
    corepack pnpm install
    corepack pnpm install --frozen-lockfile
    corepack pnpm run check:workspace
    corepack pnpm run check:architecture
    corepack pnpm run typecheck
    corepack pnpm exec vitest run --config ../shared/vitest.config.mjs --exclude '../shared/test/unit/rag-accuracy.test.ts'
    corepack pnpm run build
    ```

    源码中的 `package-portable.mjs` 和 `security-package-smoke.mjs` 均以默认导入使用 `@electron/fuses@1.8.0`。2.1.3 提供 ESM 具名导出，升级时在这两处改为按需导入 `flipFuses`、`getCurrentFuseWire`、`FuseVersion`、`FuseV1Options`。对最终 `VoxCue.exe` 回读五个值：禁用 RunAsNode、NODE_OPTIONS、CLI inspect，启用内嵌 ASAR 完整性和仅从 ASAR 加载。保留逐位断言。[Windows 封包](../../windows/scripts/package-portable.mjs) · [验包入口](../../windows/test/scripts/security-package-smoke.mjs) · [fuses 2.1.3](https://github.com/electron/fuses/releases/tag/v2.1.3)
27. **Electron 与本机库。** Electron 从 44.10.0 更新至 45.5.0，内置 Node 24.22.3，模块 ABI 为 150。在开发宿主和正式包分别核对 `process.versions`，重编 Windows 窗口、音频和安全输入绑定。逐一加载 LanceDB、Sherpa、ONNX Runtime、Sharp；从最终 ASAR 的解包目录核对 x64 DLL 与 Node 插件。验证沙箱 preload、截图 Worker、辅助进程退出、局域网 HTTPS 配对和系统高对比模式。Electron 内置 Node 包含 2026 年 11 月 Node HTTPS 安全修复。[Node 官方安全说明](https://nodejs.org/en/blog/vulnerability/november-2026-security-releases/) · [Electron 45.5.0](https://releases.electronjs.org/release/v45.5.0)
28. **Codex 认证和模型目录。** `@openai/codex` 0.171.0 → 0.172.0，同时固定源码守卫、JavaScript 包和 win32-x64 二进制别名。在冻结安装目录及最终 ASAR 中读取 CLI 版本，实际启动 `app-server`。用隔离合成资料复测空账号、会话恢复、已过期令牌、拒绝访问、取消、退出和模型目录版本失效。Windows 的验包脚本要更新旧版断言。验证已登录资料时只使用测试专用凭据库。[实际运行时](../electron/backend/chat/codexUsage.ts) · [隔离验收](../test/scripts/chatgpt-usage-runtime-smoke.mjs) · [Windows 验包](../../windows/test/scripts/security-package-smoke.mjs)
29. **Copilot 登录、会话与附件。** JS SDK 和对应的原生运行时从 1.0.21 升至 1.0.28。检查平台包版本、子进程物理路径和账号归属。新版使用 JSON-RPC 的公开入口 `vscode-jsonrpc/node`。用有／无附件、较大附件、中途取消与重试验证写入一帧、取消归属、连接继续可用。保持本地子进程与拒绝本机工具的策略。新版通过显式 `cloud` 请求建立云会话，远程控制也须显式启用；开发宿主与最终包的握手都要核对 `getRemoteControlStatus().status.state` 为 `off`。更新 Windows 安装包和凭据探针中的废弃 `enableRemoteSessions` 设置及旧版本断言。1.0.29 至 1.0.34 改用 SDK 自有编码器，绕过可取消的大附件写入路径；1.0.34 的真实 stdio 回归出现发送操作在取消后成功。本次固定在保留该语义的最新版本 1.0.28。厂商 v2 改用 `@microsoft/copilot-sdk`，重设连接、会话、权限和认证 API。[SDK 迁移说明](https://github.com/microsoft/copilot-sdk/blob/main/docs/v2-breaking-changes.md) · [运行时](../electron/backend/copilot/runtime.ts) · [附件验证](../test/unit/copilot-attachments.test.ts) · [Windows 凭据探针](../../windows/test/scripts/copilot-vault-probe.mjs)
    Windows 的包内子进程夹具 `package-native-check.cjs` 和隔离凭据夹具 `copilot-vault-probe.mjs` 都使用旧选项。两处分别验证 `client.rpc.sessions.getRemoteControlStatus()`，再执行各自已有的 ping／账号归属断言。`store-sandbox-smoke.mjs` 中的子进程版本也应更新为 1.0.28。[包内子进程夹具](../../windows/test/scripts/package-native-check.cjs) · [商店沙箱](../../windows/test/scripts/store-sandbox-smoke.mjs)
30. **知识库与语音。** LanceDB 0.40.0 → 0.42.1，Transformers 4.3.1 → 4.3.2，Sherpa 1.13.8 → 2.0.3。Transformers 固定依赖 ONNX Runtime Node 1.30.0，要保留与它匹配的 common 版本。用真实旧版生成临时索引，升级后查询、追加、重建全文索引，再打开历史 revision。使用原 SHA-256 的向量和语音模型，在 CPU 及 Windows 实际启用的后端复测批处理与实时尾段。模型、数据格式、阈值和检索参数沿用原值。新旧 Sherpa 对同一公开样本可能产生不同的语气词。验收检查分段、终稿、时间戳、暂停结束和资源释放。[索引引擎](../electron/backend/knowledge/service.ts) · [语音长稳](../test/scripts/speech-soak.mjs)
31. **共享渲染与网络。** React／React DOM 19.3.1，Radix 菜单 2.2.1、Slot 1.5.0，Fluent 图标 2.0.347，Zustand 5.1.0，Tailwind 4.3.5、tailwind-merge 3.7.2，KaTeX 0.19.1。用真实五档 DPR 验证中英文菜单、选择器、设置、数学公式和移动端文本。更新器 electron-updater 6.8.11、局域网 ws 8.23.1、JWT 库 jose 6.2.19、chardet 2.2.0 及 Sharp 0.35.6 各须走各自入口。Windows 还应覆盖旧编码文档导入、远程配对断线重连、合成截图编码、授权会话恢复及桌面更新差分回退。[共享依赖](../package.json) · [Windows 更新器](../../windows/electron/updates.ts)
32. **开发与打包工具。** 使用项目清单固定的 pnpm 12.25.1。Vite 8.4.0、React 插件 6.3.0、Vitest 5.1.2、TypeScript 6.0.3 和 esbuild 0.28.2 需要共同验收。检查桌面与移动入口均被打包、开发服务从回环地址可访问、预加载文件保留沙箱 CommonJS 输出。平台生成的 tsconfig 显式解析共享源码使用的 `vscode-jsonrpc/node`、`mammoth`、`sharp` 类型，保持根与 `shared/` 无 `node_modules`。检查普通和生产锁树的安全公告，复核 glob、minimatch、cross-spawn、ASAR、zod 等安全覆盖。使用 Windows 自己的 x64 安装脚本白名单和完整性摘要。[生成器](../scripts/sync-platform-manifests.mjs) · [主进程编译](../scripts/build-electron.mjs)
    Vitest 5 的 `fsModuleCachePath` 指向当前平台的 `node_modules/.vitest-cache`。在 `windows/` 运行常规测试，并用 `corepack pnpm exec vitest run --root ../shared --config ../shared/vitest.config.mjs test/unit/components.test.ts` 检查按共享源码根定向运行的路径。两种入口均应保持仓库根和 `shared/` 无 `node_modules`；随后从仓库根运行 `corepack pnpm check:workspace`。[Vitest 配置](../vitest.config.mjs)
33. **原生更新的路径与时机。** Mac 的 Sparkle 更新至 2.10.1，校验官方归档 SHA-256。上游修复了 Unicode 路径可能使更新提前安装的问题。Windows 使用自己的更新器实现等效验收：分别从含中文、组合字符或空格的安装／下载路径暂存更新，确认在用户同意重启、最终保存完成后才安装，并验证取消、重下和再次启动。[Sparkle 2.10.1 说明](https://github.com/sparkle-project/Sparkle/releases/tag/2.10.1)
34. **新窗口与缩放初始化。** Electron 45 创建 BrowserWindow 后，主框架可能尚未建立。在构造阶段设置视觉缩放边界会抛出 `Render frame was disposed`，导致登录窗无法显示。共享窗口改在 `dom-ready` 设置缩放边界，保留初始 zoomFactor 和键盘缩放限制。在 Windows 分别冷启动登录、进入主界面、创建浮窗和重新加载。确认每次导航后边界仍有效，五档设备倍率都可以正常点击按钮。[窗口实现](../electron/window.ts)
35. **依赖安装与无网络封包。** pnpm 12 的生产依赖暂存会检查锁及供应链元数据。工作区安装与封包需指向同一平台缓存。用正常发行入口离线封包，核对 tarball 完整性、年龄策略、可选原生包和 ASAR 内的实际运行版本，再运行已安装程序。下载依赖和编译期间不读取产品账号。Windows 将包内 `ws`、`zod`、Sharp、Codex、Copilot 和 Electron 的旧版断言同步到本次锁定值，检查 x64 安装器与商店包各自的物理二进制。[生产依赖暂存](../../macos/scripts/runtime-dependencies.mjs) · [Windows 商店测试](../../windows/test/scripts/store-sandbox-smoke.mjs)
    `security-package-smoke.mjs` 另有 `chardet@2.1.1`、`ws@8.22.2` 和 `zod@4.6.6` 的旧断言，目标分别是 2.2.0、8.23.1、4.6.7。Windows 封包由 `package-portable.mjs` 从实际 `windows/node_modules` 选取依赖并复制原生 DLL。依赖缓存清理后先执行 `corepack pnpm fetch --frozen-lockfile`，再用 `corepack pnpm install --offline --frozen-lockfile` 验证可离线重建。首次准备还应填充平台脚本另行使用的 Electron、NSIS、VC 运行库与固定模型缓存。[Windows 运行库](../../windows/scripts/vc-runtime.mjs) · [Windows 打包器](../../windows/scripts/package-portable.mjs)
    Mac 在多客机负载下遇到离线复制持续推进、却被原三分钟总限中止的情况。暂存工具现以三分钟无进展和十五分钟总时限分别控制。Windows 若复用此工具，或自己的暂存步骤也设有固定总限，在低速磁盘分别验证持续取得进展的复制能完成、停滞和达到总限的子进程会退出并清理本轮暂存目录。[Mac 冻结暂存](../../macos/scripts/runtime-dependencies.mjs)
36. **菜单磨砂的像素回归。** 在五档 DPR 下分别截取同一位置的磨砂菜单和清晰对照。旧夹具的 3px 横／竖纹与设备像素有时恰好对齐，导致同一菜单在两个 Electron 版本间出现相反的测量偏差。夹具改用同样明暗的斜向细纹，保留原有 15% 上限和清晰对照。Windows 复测实际菜单、材质降级和录音记录的删除确认行，并核对 100% 与用户原正常尺寸；这项修改只改变测试图案。[材质回归](../test/scripts/assert-menu-backdrop.mjs)
37. **从仓库根运行命令。** pnpm 12 使用原生可执行文件，根目录转发器要按工具实际类型启动。根项目只转发任务，不安装依赖，也不应在运行检查时生成根锁。Windows 同时从根运行 `corepack pnpm check:workspace`、`corepack pnpm check:architecture`，再从 `windows/` 运行冻结安装和正式构建。检查两种入口得到相同的目标平台和锁。[根命令转发](../scripts/run.mjs)
38. **历史资料面板的升级夹具。** 旧版有展开动画的资料面板必须先等到初始动画完成、输入字段可编辑，再填入本轮合成简历并保存。Mac 的 1.3.3 基线据此修正并重跑。Windows 在 1.5.2 的真实旧应用里准备对应资料，升级后读回并校验；等待条件应来自旧版的实际界面。覆盖升级后先等原生主窗触发的首次更新检查完成，再比对缓存的检查时间戳、可用版本、更新阶段和自动下载开关。刚开窗时的初始空状态不能证明缓存丢失。[旧版资料与验证](../../macos/test/scripts/package-upgrade-data.mjs)
39. **无互联网的局域网配对。** Windows 桌面与另一台手机或平板连接同一私网，断开路由器的互联网出口，同时保留设备间局域网通信。桌面开始远程面试，让手机扫本次二维码；在桌面批准前手机应停在等待批准，批准后应显示当前面试，可同步一条合成草稿。浏览器报告离线时，移动端现在用私网同源 WebSocket 的握手结果判断可达性。再断开局域网，检查断线后命令受限、恢复连接只提交一次。用过期二维码重新扫码，验证原有过期、节流和同源检查，并在桌面结束会话后确认手机失去控制。开发回归从 `windows/` 运行 `corepack pnpm test ../shared/test/unit/mobile-lan-integration.test.ts`。[移动端连接](../src/mobile/connection.ts) · [真实 HTTP 与 WebSocket 回归](../test/unit/mobile-lan-integration.test.ts)
    最终 Windows 安装包还要从其自带的 `app.asar` 提供移动页面。在无互联网路由的私网上，核对浏览器实际报告的 `navigator.onLine`、两端的六位码、批准前后两端状态、已连接控制以及拒绝访问桌面私有文件。桌面 EXE 与商店包分别验证。[正式包移动端验收](../../macos/test/scripts/package-smoke.mjs)
