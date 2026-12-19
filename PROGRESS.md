# VoxCue 当前进度

## 1.5.9 双渠道发行

- 以 `shared/package.json` 的 1.5.9 为准，源码仓与两站发行仓统一使用 `v1.5.9`。内置 Codex 0.179.0，GitHub Copilot SDK 与 Mac 运行时对齐 2.0.16。沿用[双渠道流程](shared/docs/DOWNLOAD_CHANNELS.md)，CNB 直接上传，GitHub 同步相同原件，双站匿名核验后更新索引。
- 1.5.8 保持撤下，原源码标签指向 `e5ba8a3`，保留 GitHub 草稿和本地签名原件。Windows 直接从 1.5.7 升级。技术路线、测试期间的修复与 Windows 专属待办见[逐项交接](shared/docs/1.5.9_UPDATE.md)，对外仅使用首个分隔线前的中英文说明。
- [安装前复核](shared/docs/UPDATES.md#安装前复核)双源共用 3 秒，短于 200 毫秒跳过中间态。无法放行时回到「检查更新」。Mac 先核对最低系统版本，再登记候选。整包回退重置进度，历史包须与可信候选匹配并重新验证。保留[历史恢复](macos/docs/UPDATES.md)和安装前保存保护。
- 共享端同步调整[界面反馈](shared/docs/UI_GUIDELINES.md)、弹窗与滚动跟随、附件校验、英文用量、截图与自动提问的归属、云同步浮窗及聊天退出终审。Windows 本机还需同步平台依赖和锁、补独立版更新取消与超时冷却和保存前本地验包、回归原生签名和增量，再完成双站及商店交付。

## 验证与接续

- Mac 1.5.9 发行范围为 Apple Silicon 的 DMG、签名 ZIP、更新清单和两份增量计划。Windows 沿用同一标签追加独立版资产，需保留 Mac 文件及历史索引。
- [验收入口](shared/test/README.md)使用 [server-reference.mjs](shared/test/scripts/server-reference.mjs) 指定的 0.7.0 只读服务端。仅用新合成资料验收 RAG 全流程，保留模型与检索参数，跳过准确率集。
- [Mac 客机](macos/docs/TEST_GUEST.md)与[双渠道发布](shared/docs/DOWNLOAD_CHANNELS.md)以 Mac 1.5.6、1.5.5 原版 ZIP 为基线，核对两条增量、签名全量回退和镜像，更新索引时保留历史与另一平台。
- 既有独立待办沿用[公告说明](shared/docs/ANNOUNCEMENTS.md)，官网 v2 部署及线上验收另行处理。
