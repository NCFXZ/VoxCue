# VoxCue 当前进度

## 1.5.9 Windows 发行

- 本轮按[技术交接](shared/docs/1.5.9_UPDATE.md)从 Windows 1.5.7 对齐 macOS 1.5.9，保持 `macos/` 只读。以 `shared/package.json` 为准，Windows 平台声明、锁和验包入口同步 Codex 0.179.0、GitHub Copilot SDK 与运行时 2.0.16。
- 1.5.8 保持撤下，保留原标签 `e5ba8a3`、GitHub 草稿和本地签名原件。对外仅使用交接文档首个分隔线前的中英文说明。
- Windows 独立版在缓存候选前检查最低系统版本，在选源和测速前登记下载，取消、退出、中断或超时后限制一小时内自动重下。差分转全量时重置进度，[安装前复核](shared/docs/UPDATES.md#安装前复核)和 NSIS 交接前均复验已选 EXE。商店版沿用 Microsoft Store。
- 共享端覆盖[界面反馈](shared/docs/UI_GUIDELINES.md)、弹窗与滚动跟随、附件校验、英文用量、截图与自动提问的归属、云同步浮窗及聊天退出终审。录音播放器按实际边框内高度计算按钮间距，数字字段优先使用仅覆盖 0–9 的等宽字形。重载回归同时检查已确认回答、未完成的问题及未终审片段的隔离。
- 手机端按同场清空快照恢复下一题编辑，保留未决提问的重复发送保护和输入法组字期间的新草稿。同步关闭的静态徽标提供分类设置入口。删除空库前重新核对云端文件，导出中断时独立回收仍能确认归属的临时明文。

## 验证与接续

- Windows 验收入口包括全量功能、原生和五档 DPI 矩阵、长稳、对抗、成品验包及[禁网 Sandbox](windows/test/scripts/store-sandbox-smoke.mjs)。保留 1.5.7 EXE、blockmap、`latest.yml` 和 APPX 原件作差分和覆盖升级基线。签名演练、商店验包均从各自隔离副本加载所需模块，桌面测试等原生位置和渲染状态分别就绪后检查交互与对齐。
- Windows 源码沿用 NCFXZ/VoxCue 的 main，保留既有 `v1.5.9` 标签。[双渠道流程](shared/docs/DOWNLOAD_CHANNELS.md)使用 CLI 先将独立版三件套追加至 CNB，匿名读回核验后复制至 NCPub/VoxCue-release，合并公开索引时保留 Mac 文件和历史版本。商店包为 2.5.9.0，认证与上架状态以 Partner Center 为准。
- [验收入口](shared/test/README.md)使用 [server-reference.mjs](shared/test/scripts/server-reference.mjs) 指定的 0.7.0 只读服务端。仅用新合成资料验收 RAG 全流程，保留模型与检索参数，跳过准确率集。
- [Mac 客机](macos/docs/TEST_GUEST.md)与[双渠道发布](shared/docs/DOWNLOAD_CHANNELS.md)以 Mac 1.5.6、1.5.5 原版 ZIP 为基线，核对两条增量、签名全量回退和镜像，更新索引时保留历史与另一平台。
- 既有独立待办沿用[公告说明](shared/docs/ANNOUNCEMENTS.md)，官网 v2 部署及线上验收另行处理。
