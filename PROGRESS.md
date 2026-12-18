# VoxCue 当前进度

## 1.5.8 Mac 发布与 Windows 交接

- 以 Windows 1.5.7 的 `74c6ac9` 为基线。源码 `v1.5.8` 指向 `e5ba8a3`，Mac 签名包已发布到 GitHub 和 CNB，CNB 更新索引已合并。Windows 仍为 1.5.7，接续时在 Windows 本机同步平台清单并复核旧包占用重试与原生升级。发布时向两端已有的 `v1.5.8` 追加 Windows 附件，保留 Mac 附件和索引记录。
- 1.5.8 覆盖导出目标与截图回收、组件暂存身份、回答终审与草稿、更新记录恢复、令牌轮换、模型目录绑定、语音与 API 计量、识别取消与末段回执顺序、移动端首次配对和连续输入、知识库批次重试。Mac 精简调试映射及重复的 ONNX 动态库，DMG 改用 LZMA，保留 ZIP 增量格式。重点入口见[架构说明](shared/docs/ARCHITECTURE.md)、[历史归档](shared/docs/HISTORY_AND_BRANDING.md)、[更新缓存](shared/docs/UPDATES.md)和 [Mac 更新恢复](macos/docs/UPDATES.md)。

## 验证与接续

- [Windows 1.5.7 → 1.5.8 逐项交接](shared/docs/1.5.8_UPDATE.md)包含共享改动、Mac 专项与 Windows 本机待验项。对外仅使用首个分隔线前的中英文更新说明。[上版对齐说明](shared/docs/1.5.7_UPDATE.md)保留历史细节。
- [验收入口](shared/test/README.md)使用 [server-reference.mjs](shared/test/scripts/server-reference.mjs) 指定的 0.7.0 只读服务端。仅用新合成资料验收 RAG 全流程，保留模型与检索参数，跳过准确率集。
- [Mac 客机](macos/docs/TEST_GUEST.md)与[双渠道发布](shared/docs/DOWNLOAD_CHANNELS.md)以 Mac 1.5.6、1.5.5 原版 ZIP 为基线，核对两条增量、签名全量回退和镜像，更新索引时保留历史与另一平台。
- 既有独立待办沿用[公告说明](shared/docs/ANNOUNCEMENTS.md)，官网 v2 部署及线上验收另行处理。
