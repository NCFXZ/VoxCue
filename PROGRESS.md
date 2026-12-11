# VoxCue 当前进度

## 1.5.6 Codex 与定时公告

- Codex 固定至 0.177.1。Mac arm64 别名、冻结锁和包内断言已同步至 Windows x64 的同版运行时。Copilot SDK 和伴随运行时固定为 2.0.11。正式 Mac ASAR 通过独立客机入口验收。[Windows 包内核对](windows/test/scripts/security-package-smoke.mjs) · [Mac 包内核对](macos/test/fixtures/package-runtimes.cjs)
- 官网新版公告配置提前下发开始时间，客户端在对应时刻显示并在过期时隐藏，保留 v1 回退。官网生成脚本已支持双接口，待部署 v2 后进行线上验收。[公告格式和部署](shared/docs/ANNOUNCEMENTS.md) · [预约公告桌面回归](shared/test/scripts/announcement-ui-smoke.mjs)
- 发布回归补齐了公告响应正文在传输途中断开时的处理。暂时断网时保留最近验证的公告，无效配置及超限正文仍拒绝。[公告传输回归](shared/test/unit/announcements.test.ts)
- 公告日期校验拒绝日历上不存在的日期，带时区的有效日期继续按真实时刻计算。[公告校验](shared/electron/contracts/announcements.ts)

## 1.5.6 共享更新提醒

- 关闭自动下载时，准备页提醒有新版本，用户点击后沿用「关于与更新」的下载按钮和进度。开启自动下载时，准备页和侧栏保持静默，设置仍可查看进度。两种方式均在校验通过后提醒重启安装，并沿用现有保存确认和面试期间安装限制。[更新状态回归](shared/test/unit/update-notice.test.ts) · [通知与侧栏桌面回归](shared/test/scripts/updates-sidebar-smoke.mjs)
- 下载及安装提醒的关闭仅在本次打开期间有效。下次打开时，仍有更新就再次提示，已运行对应或更新版本时结束该提醒。[重开及版本回归](shared/test/unit/update-notice.test.ts)
- Mac 原生更新夹具从后台自动下载开始，按同一主进程时钟核对中断后的一小时冷却，重开仍可手动下载。[更新缓存回归](macos/test/scripts/update-cache-checks.mjs)

## 1.5.6 共享面试修复

- 面板折叠时保留不可见对话的排版尺寸和滚动位置，展开时复用。外观和展开、折叠动画沿用原实现。[面板动效回归](shared/test/scripts/interview-motion-smoke.mjs)
- 发布回归修复了全局隐藏样式清空折叠面板尺寸的问题。整组面板用折叠状态及 `inert` 保留排版，单独关闭转写区仍沿用原行为。
- 自动提问随转写发送当前已暂存的截图，同时沿用静音门槛和语气词过滤。截图归档成功且请求发出后从输入框清除。失败或停止时恢复原图供重试，面试结束或重置后丢弃旧请求的写回。[截图状态回归](shared/test/unit/interview-screenshot-store.test.ts) · [主进程附件验证](shared/test/unit/desktop-ipc.test.ts)
- 自动提问和手动发送均跳过正在移除的截图。移除最后一张时，仍可发送已输入的问题。[截图状态回归](shared/test/unit/interview-screenshot-store.test.ts)
- 改动在共享层，Windows 与 macOS 本机面板、截图回归在可交互且解锁的桌面复验。[面试截图专项](shared/test/scripts/interview-screenshot-smoke.mjs)

## 1.5.6 发行接续

- Windows 1.5.6、Microsoft Store 2.5.6.0，公开 GitHub 与 CNB 共用 `v1.5.6`。按 [下载渠道](shared/docs/DOWNLOAD_CHANNELS.md) 验证签名安装包、更新清单和 blockmap。两端功能范围一致。[中英文更新日志](shared/docs/1.5.6_UPDATE.md) · [Mac 逐项对齐](shared/docs/MACOS_1.5.6_HANDOFF.md)
- Windows 客机用保留的原始 1.5.5 安装包和商店包验证覆盖升级，分别通过 `--nsis-upgrade-1.5.5` 与 `--appx-upgrade-1.5.5` 进入。[客机验收](windows/test/scripts/store-sandbox-smoke.mjs)
- Windows 源码标签 `v1.5.6` 指向 `d282812`。GitHub 与 CNB 上的 EXE、blockmap 和签名更新清单为同一组资产。[源码](https://github.com/NCFXZ/VoxCue/tree/v1.5.6) · [GitHub 发行](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.6) · [CNB 发行](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.5.6)
- Microsoft Store x64 `2.5.6.0` 已在第 19 次提交中送交认证。中英文商店说明使用本版更新日志。[Partner Center](https://partner.microsoft.com/en-us/dashboard/products/9PBBVWZXMBPW/overview)
- Mac arm64 1.5.6 源码位于 `main` 的 `4352619`。GitHub 与 CNB 的 `v1.5.6` 共用原始签名 DMG、更新 ZIP、清单和两份增量计划，基线分别为 1.5.5 与 1.5.3。CNB 公开索引已合并 Mac 更新入口。[Mac 源码](https://github.com/NCFXZ/VoxCue/commit/43526199d8afed95fb0f32923b2a99e8ad8d08ae) · [GitHub 发行](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.6) · [CNB 发行](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.5.6) · [公开索引](https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json)
- Mac 1.5.6 本机手测入口为 `macos/VoxCue.app`。在 `macos/` 运行 `corepack pnpm build` 重建当前签名应用，再正常退出已打开的旧实例并重新打开项目入口。
- Mac 1.5.6 客机入口使用原版 1.5.5 与 1.5.3 的签名 ZIP 覆盖升级，核对索引、原始附件、录音和设置保留。Sparkle 安装与差分传输由本机更新专项补验。[Mac 客机验收](macos/docs/TEST_GUEST.md)

## macOS 1.5.5 接续

- 以 Mac `v1.5.3` 和 `windows-v1.5.5` 为对照，按[Mac 逐项交接](shared/docs/MACOS_1.5.5_HANDOFF.md)对齐功能。Mac 清单和冻结锁同步至 1.5.5，固定 Codex 0.175.0、Copilot SDK 2.0.11 与 Electron 45.5.0。Mac ASAR 把 arm64 运行时及其原厂签名的辅助代码解包至物理目录，Darwin 开发夹具隔离正式凭据进程。
- Mac 更新按当前版本选择签名增量计划。本次只使用公开下载仓仍提供正式 macOS 资产的最近两个版本 1.5.3 和 1.3.6。保留 1.5.3 客户端识别的兼容字段及文件名，1.3.6 原版客户端使用签名全量包。两份计划均纳入 GitHub／CNB 镜像准备和索引校验。已取得签名清单时，下载顺序为所选源的可用差分、同源全量、备用源同一全量 ZIP。[更新设计](macos/docs/UPDATES.md)
- 组件回归使用用户级公开模型缓存，模型及检索参数沿用现有固定目录。接续入口为本平台 `check:workspace`、`check:architecture`、`typecheck`、`build:app-inputs` 和单测（排除 `rag-accuracy.test.ts`）。
- 已沿用 `v1.5.5` 发布 macOS arm64 的签名 DMG、更新 ZIP、清单和两份增量计划。GitHub 与 CNB 提供同一组附件，CNB 的公开索引已合并 macOS 更新资产。发布使用原有签名身份及冻结 v11 凭据助手。[源码提交](https://github.com/NCFXZ/VoxCue/commit/4a2ff8f6be2a4edff2ae81be2e63389e39d61cc7) · [源码仓发行](https://github.com/NCFXZ/VoxCue/releases/tag/v1.5.5) · [公开下载](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.5) · [CNB 公开索引](https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json)
- 正式包运行时、凭据和公开旧版升级的复验入口见 [Mac 客机验收](macos/docs/TEST_GUEST.md)。Qwen 本机构建使用 `~/.local/opt` 下的 CMake 3.31.6、Python 3.12.14 和 `~/.local/share/VoxCue/build-sources` 内的固定 speech.cpp／ggml 源码。

## Windows 1.5.5

- Windows `1.5.5` 与商店 `2.5.5.0` 以 `windows-v1.5.3` 为升级基线。已更新应用内 Codex 0.175.0、Copilot SDK 2.0.11 和构建期 `tar`。RAG 仅做功能回归，保留现用模型与检索参数。验收入口为 Windows 共享／原生矩阵、签名更新专项、安装及商店验包。
- Windows 已完成正式打包、签名更新验证和客机安装／升级主流程。原生设置关闭、登录操作等五档 Windows DPI 复测需要可用的解锁控制台。[中英文更新日志](shared/docs/1.5.5_UPDATE.md) · [Mac 逐项交接](shared/docs/MACOS_1.5.5_HANDOFF.md)
- Windows 源码标签 `windows-v1.5.5` 与发行标签 `v1.5.5` 均指向 `d22e036`。两仓发布同一组 EXE、blockmap 和 Ed25519 签名清单。[源码标签](https://github.com/NCFXZ/VoxCue/tree/windows-v1.5.5) · [源码仓发行](https://github.com/NCFXZ/VoxCue/releases/tag/v1.5.5) · [公开下载](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.5)
- Microsoft Store x64 `2.5.5.0` 已提交认证（第 18 次提交）。CNB 的 `v1.5.5` 公开索引已列出 Windows x64 安装包、blockmap 和签名清单。[商店提交](https://partner.microsoft.com/en-us/dashboard/products/9PBBVWZXMBPW/submissions/1152921505702659096) · [CNB 公开索引](https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json)

## 1.5.3 范围与基线

- macOS arm64 正式版 `v1.5.3`（`71bc39f`）从 Windows 正式标签 `v1.5.2`（`5fd7b58`）对齐共享功能。Windows 手测双击 [Start-VoxCue.cmd](windows/Start-VoxCue.cmd)，它核对本机应用和 Electron 版本后打开已构建的桌面端。Mac 手测入口为 `macos/VoxCue.app`。应用版本取自 `shared/package.json`，两端发行渠道使用同一份[中英文更新说明](shared/docs/1.5.3_UPDATE.md)。
- 构建使用 Node 24.23.0、pnpm 12.25.1，桌面宿主为 Electron 45.5.0。Codex CLI 使用 0.172.0。Copilot SDK 固定在支持公开 JSON-RPC 编码器及大附件取消的 1.0.28。各平台各自生成并安装冻结依赖。[依赖与验收入口](shared/test/README.md) · [Mac 构建准备](macos/docs/MACOS_PORT.md)
- Windows 安装和封包共用 Electron 官方用户级下载缓存，并沿用固定 SDK 摘要。Codex 与 Copilot 从 ASAR 的物理解包目录启动，Windows 超长路径使用系统支持的扩展路径。[安装入口](windows/scripts/install-electron.cjs) · [包内安全与运行时验收](windows/test/scripts/security-package-smoke.mjs)
- Windows 开发工具使用当前用户全局环境，固定 Node 24.23.0、pnpm 12.25.1 和 Rust/Cargo 1.90.0 GNU，并加入用户 PATH；对应局部工具副本已移除。原生 CPU 助手通过 rustup 选择 `1.90.0-x86_64-pc-windows-gnu`，缺件时给出安装命令；冻结依赖仍在本平台安装，公共下载缓存见下方接续。安装包客机验收复用启动该脚本的固定版本 Node，并继续核对官方签名。[原生构建入口](windows/scripts/build-audio.mjs) · [启动回归](shared/test/scripts/login-entry-smoke.mjs)

## 本轮实现与验证入口

- GitHub 正式更新和本地组件使用 `NCPub/VoxCue-release`。CNB 继续使用原附件与公开索引。组件与更新检查先按出口 IP 选择来源，失败后同次操作尝试另一来源。Windows 更新下载保留原生差分与全量兜底，仍失败时换源下载同一签名资产。「关于与更新」显示更新日志、问题反馈和公开第三方许可。[渠道流程](shared/docs/DOWNLOAD_CHANNELS.md) · [更新回归](shared/test/unit/update-cache.test.ts) · [组件回归](shared/test/unit/components.test.ts) · [第三方许可](https://github.com/NCPub/VoxCue-release/blob/main/THIRD_PARTY_NOTICES.md)
- 清理共享层无消费者的旧模型标签函数、统计传输类型及重复图标导出，移除失效的 `macos/VoxCue 2.app` 链接和无消费者的 Finder 元数据。

- UI 规范完整迁至 [shared/docs/UI_GUIDELINES.md](shared/docs/UI_GUIDELINES.md)，`AGENTS.md` 原节保留必读入口；后续 UI 规则集中维护该文件。

- pnpm store/元数据与 Electron 下载归档使用官方当前用户缓存，跨项目复用。公开模型缓存位于 Windows `%LOCALAPPDATA%/VoxCue/Cache/public-models`、Mac `~/Library/Caches/VoxCue/public-models`；组件目录沿用版本与整包 SHA256，原始模型文件按固定文件 SHA256 存储，复用前校验。Windows 原公共缓存已校验导入，冻结依赖切换到用户级 store；已核对路径、共享副本、消费者和占用并移除停用的 `windows/.pnpm-store`、`windows/.cache/pnpm`、`windows/.cache/electron` 和 `windows/.cache/test-components`。`node_modules`、原生输出、开发模型与测试执行副本保持独立；electron-builder、VC 运行库辅助缓存及公开音频保持原位。验证入口为 `pnpm install --offline --frozen-lockfile --yes`、[跨项目文件复用](shared/test/unit/public-model-cache.test.ts)、[模型隔离与校验](shared/test/unit/verify-model-cache.test.ts)及 [Silero 离线准备](windows/test/unit/silero-startup.test.ts)。若其他 Mac 仍持有项目旧模型缓存，按固定摘要检查后再迁移。

- Mac Node/npm、Corepack/pnpm 由用户级 nvm 管理。根 `.nvmrc` 固定 Node 24.23.0，匹配 npm 11.21.3、Corepack 0.36.0 和 pnpm 12.25.1。生产依赖在临时目录使用用户级缓存离线装配。Mac 组件就绪夹具默认使用用户级模型缓存，语音专项可以显式指定缓存。公开音频、Clang、Node-API 头文件、DMG 辅助包、Sparkle 和图标修订缓存沿用本平台入口。[Mac 构建准备](macos/docs/MACOS_PORT.md) · [原生绑定回归](macos/test/scripts/native-build-smoke.mjs) · [安装包静态核对](macos/test/scripts/package-smoke.mjs)

- Mac Rust/Cargo 沿用 1.94.0，由当前用户 rustup 管理，命令入口为 `~/.cargo/bin`，工具链为 `~/.rustup/toolchains/1.94.0-aarch64-apple-darwin`。`~/.zshenv` 和 `~/.profile` 加载 Cargo 环境，覆盖新开的登录 shell 和非交互 zsh。旧项目 Rust 与 Cargo 缓存目录已不存在；移除文档中的旧局部路径，比较夹具改用固定用户级工具链，不再下载或安装临时 Rust 副本，构建输出与合成资料仍隔离在临时目录。[Mac 构建准备](macos/docs/MACOS_PORT.md) · [比较准备入口](macos/test/scripts/qwen-prepare-comparison.py)

- 知识库批量追加文件时，先暂存好的文件显示「等待写入索引…」，整批开始提交后显示「正在写入索引…」，提交成功后显示「索引完成」。单文件直接进入写入阶段。用既有库与当次新建的合成资料检查阶段顺序、取消、重试及旧引用。模型和检索参数沿用原值。[阶段回归](shared/test/unit/knowledge-selection.test.ts) · [真实索引与检索](shared/test/scripts/rag-core-smoke.mjs)
- 设置弹窗覆盖侧栏标题时接收自身的原生鼠标点击。自建 AI／语音服务行按可用宽度换行。英文面试记录在最小窗口确认删除时须可在原处二次点击。原生令牌框随字段可见范围裁剪并保留草稿。按五档实际设备倍率、默认与最小窗口、同一语言和操作状态复核。[Windows 原生命中](windows/test/scripts/settings-close-native-smoke.mjs) · [Mac 原生命中](macos/test/scripts/settings-close-native-smoke.mjs) · [服务列表](shared/test/scripts/check-server-list-motion.mjs) · [录音工具栏](shared/test/scripts/recording-smoke.mjs) · [Windows 令牌弹窗](windows/test/scripts/api-key-dialog-native.mjs)
- 确认重启更新后，两端锁定主窗口输入，保存失败或超时后恢复编辑并保留草稿。Mac 将系统 sheet 的不透明度调至 5%，Windows 沿用原生窗口禁用状态。Windows 认证安装包并记下文件归属后才通知下载完成；本地缺少差分基线时记全量下载，差分请求开始后转全量才记回退。[保存握手](shared/test/scripts/updates-smoke.mjs) · [Windows 更新回归](shared/test/unit/update-cache.test.ts) · [Mac 更新路径](macos/docs/UPDATES.md)
- 登录和账号资料清理沿用 VoxCue-server 0.7.0，覆盖临时凭据回执、统计队列重放和两个合成账号的资料隔离。Windows 组件专项用独立资料验证缺件提示、已校验缓存、删除后模型句柄释放和恢复。迁移、语音尾段和设置服务错误沿用当前界面语言。[HTTP 联调](shared/test/scripts/telemetry-v3-http-smoke.mjs) · [Windows 原生统计队列](windows/test/scripts/telemetry-queue-native-smoke.mjs) · [Windows 组件专项](windows/test/scripts/components-native-smoke.mjs) · [Mac 组件状态](macos/test/scripts/component-readiness-smoke.mjs) · [英文文案](shared/test/unit/ui-language.test.ts)

- 移动端在无互联网但同一局域网仍可达时，以本次私网 WebSocket 握手判断是否能连接。扫码和桌面批准后可接收面试状态。在 `windows/` 运行 `node ../shared/test/scripts/run-electron-node.mjs test/scripts/package-mobile-check.cjs <app.asar绝对路径> --self-lan`，可从实际包读取移动页，在同一台机器的私网地址检查批准与草稿回执。关闭路由器互联网出口后的手机扫码仍需两台设备。[移动端连接](shared/src/mobile/connection.ts) · [局域网联调](shared/test/unit/mobile-lan-integration.test.ts) · [Windows 包内验收](windows/test/scripts/package-mobile-check.cjs)

- 第二场现场面试的快捷键回归等待新浮窗确认原生可见，再检查 `Ctrl+Shift+M` 的麦克风状态。录音播放器同时检查字幕行的播放状态、悬停和键盘焦点。标题栏磨砂以原生设备像素比较标题栏内外的变化。[面试快捷键](shared/test/scripts/interview-shortcuts-smoke.mjs) · [录音播放器](shared/test/scripts/recording-smoke.mjs) · [标题栏材质](shared/test/scripts/ui-material-refinement-smoke.mjs)

## 发行接续

- Windows 1.5.3 与 Mac 共用 `v1.5.3` 发行条目。[Windows 源码标签](https://github.com/NCFXZ/VoxCue/tree/windows-v1.5.3)指向 `7bd8b4c`，[Mac 源码标签](https://github.com/NCFXZ/VoxCue/tree/v1.5.3)指向 `71bc39f`。微软商店 x64 包 `2.5.3.0` 已于 2026-12-01 送交认证（第 17 次提交）。商店与 GitHub 沿用已有 1.5.3 中英文更新说明。极短语气词可能漏识、误转并触发自动提问，固定文件对照见[Windows 语音限制](windows/docs/SPEECH_RECOGNITION.md)。
- 两个英文语音错误提示分别说明尾段处理失败和处理完成前退出。Windows 验收使用真实窗口就绪回执，在浏览器实际可滚动范围内检查字幕跟随。CNB 索引准备时须读到现有索引并完整保留同一标签下已登记的其他平台附件。[界面文案](shared/electron/contracts/uiMessages.ts) · [面试浮窗](shared/test/scripts/interview-motion-smoke.mjs) · [渠道流程](shared/docs/DOWNLOAD_CHANNELS.md)
- [GitHub](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.3) 和 [CNB](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.5.3) 均提供 Windows x64 安装包、blockmap、签名更新清单，以及 macOS arm64 的 DMG、ZIP、差分计划与签名清单。CNB 的[公开索引](https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json)向两端提供 1.5.3，并保留 1.3.3、1.3.5、1.3.6。
- 正式包、签名、双源匿名下载及 CNB 索引的接续顺序见[下载渠道](shared/docs/DOWNLOAD_CHANNELS.md)。
- Windows 平台清单、冻结锁和本机依赖已同步。打包工具使用 Fuses 2.1.3、Packager 20.3.1 和 electron-builder 26.18.0。正式 NSIS 和 AppX 验收覆盖全新安装、从 1.3.6 或 1.5.2 升级、重启、资料与附件保留以及卸载。分发核对使用仍公开的 1.3.6 旧图验证增量，使用已撤下的 1.5.2 旧图验证签名全量回退。[Windows 1.5.3 交接](shared/docs/WINDOWS_1.5.3_HANDOFF.md) · [原生升级夹具](windows/test/scripts/store-sandbox-smoke.mjs)
