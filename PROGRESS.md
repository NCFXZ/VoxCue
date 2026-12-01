# VoxCue 当前进度

## 1.5.3 范围与基线

- macOS arm64 正式版 `v1.5.3`（`71bc39f`）从 Windows 正式标签 `v1.5.2`（`5fd7b58`）对齐共享功能。Mac 手测入口为 `macos/VoxCue.app`。应用版本取自 `shared/package.json`，两端发行渠道使用同一份[中英文更新说明](shared/docs/1.5.3_UPDATE.md)。
- 构建使用 Node 24.23.0、pnpm 12.25.1，桌面宿主为 Electron 45.5.0。Codex CLI 使用 0.172.0。Copilot SDK 固定在支持公开 JSON-RPC 编码器及大附件取消的 1.0.28。各平台各自生成并安装冻结依赖。[依赖与验收入口](shared/test/README.md) · [Mac 构建准备](macos/docs/MACOS_PORT.md)

## 本轮实现与验证入口

- 知识库批量追加文件时，先暂存好的文件显示「等待写入索引…」，整批开始提交后显示「正在写入索引…」，提交成功后显示「索引完成」。单文件直接进入写入阶段。用既有库与当次新建的合成资料检查阶段顺序、取消、重试及旧引用。模型和检索参数沿用原值。[阶段回归](shared/test/unit/knowledge-selection.test.ts) · [真实索引与检索](shared/test/scripts/rag-core-smoke.mjs)
- 设置弹窗覆盖侧栏标题时接收自身的原生鼠标点击。自建 AI／语音服务行按可用宽度换行。英文面试记录在最小窗口确认删除时仍可在原处二次点击。Mac 的原生令牌框随字段可见范围裁剪并保留草稿。界面按五档实际设备倍率、默认与最小窗口、同一语言和操作状态复核。[设置关闭](macos/test/scripts/settings-close-native-smoke.mjs) · [服务列表](shared/test/scripts/check-server-list-motion.mjs) · [录音工具栏](shared/test/scripts/recording-smoke.mjs) · [令牌弹窗](macos/test/scripts/api-key-dialog-smoke.mjs)
- 更新最终保存使用 5% 遮罩，锁定输入并保留草稿。Mac 使用 Sparkle 2.10.1，验证已下载包归属、恢复重试、差分与全量回退及重启交接。Electron 的视觉缩放限制在主框架就绪时设置。[保存握手](shared/test/scripts/updates-smoke.mjs) · [Mac 更新路径](macos/docs/UPDATES.md)
- 登录和账号资料清理沿用 VoxCue-server 0.7.0，覆盖临时凭据回执、统计队列重放、两个合成账号的资料隔离，以及组件缺件和已校验缓存两种初态。迁移、语音尾段和设置服务错误沿用当前界面语言。[HTTP 联调](shared/test/scripts/telemetry-v3-http-smoke.mjs) · [原生统计队列](macos/test/scripts/telemetry-queue-native-smoke.mjs) · [组件状态](macos/test/scripts/component-readiness-smoke.mjs) · [英文文案](shared/test/unit/ui-language.test.ts)

- 移动端在无互联网但同一局域网仍可达时，以本次私网 WebSocket 握手判断是否能连接。扫码和桌面批准后可接收面试状态；连接中断沿用既有重试期限和命令限制。[移动端连接](shared/src/mobile/connection.ts) · [局域网联调](shared/test/unit/mobile-lan-integration.test.ts)

## 发行接续

- macOS 1.5.3 的 DMG、ZIP、差分计划与签名清单已同步到 [GitHub](https://github.com/NCFXZ/VoxCue/releases/tag/v1.5.3) 和 [CNB](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.5.3)。应用源码在 [GitHub 标签](https://github.com/NCFXZ/VoxCue/tree/v1.5.3)。两端均已撤下 1.5.0、1.5.1 和 1.5.2 发行条目，并保留相应 Git 标签。CNB 的[公开索引](https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json)保留 1.3.3、1.3.5、1.3.6 及 macOS 1.5.3；Windows 新版发布前，该渠道列出的最新完整 Windows 安装包为 1.3.6。
- Mac 1.5.3 以签名的 1.5.1 ZIP 作为增量基线。可复用的旧版原件按[客机验收](macos/docs/TEST_GUEST.md)准备；1.3.1 原始签名 ZIP 缺失，本轮经确认排除。正式包、签名、双源匿名下载及 CNB 索引的接续顺序见[下载渠道](shared/docs/DOWNLOAD_CHANNELS.md)。
- Windows 在本机同步清单、更新锁与 `windows/node_modules`，核对系统原生窗口、NSIS 差分、1.5.2 签名原件上的覆盖升级和 Store 2.5.3.0。恢复原件和摘要列在交接第 19 项。逐项操作见 [Windows 1.5.3 交接](shared/docs/WINDOWS_1.5.3_HANDOFF.md)。
