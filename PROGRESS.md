# VoxCue 当前进度

## 1.5.7 Windows 发布与 Mac 接续

- Windows 1.5.7 基于 1.5.6，发布回归覆盖账号、网络、安全、界面、英文、面试长稳与语音连续运行。账号测试的 `VOXCUE_TEST_SERVER_ROOT` 采用 [server-reference.mjs](shared/test/scripts/server-reference.mjs) 指定的只读基线。RAG 仅用新的合成资料验证完整流程，保留模型与调优参数。源码与双镜像统一使用 `v1.5.7`，独立版沿用原更新签名，商店版 `2.5.7.0`。

- 资料和账号（H01–H09、A01–A04）：迁移恢复保护残存原件，聊天及历史标题绑定原服务和模型，云覆盖时清空失效资料。同步取消保留已轮换令牌，开始面试前等待在途同步结束并复核账号，导出与面试启动互斥。凭据故障时仍撤销失效密码，注销回执待核实时禁止旧会话离线恢复。临时导出在资料清理完成后才移除归属标记。入口见 [资料迁移](shared/test/unit/account-import.test.ts)、[云账号](shared/test/unit/cloud-account.test.ts)、[导出](shared/test/unit/account-archive.test.ts)。
- 面试与录音（H10–H14、I01–I14）：后台模型刷新和额度查询限时等待 Copilot 回答完成，拒绝内容清空，断线保留可用正文，截图以归档成功为准，取消时检查落盘原件归属。重连期间隔离旧转录，恢复草稿保留回答进度及标题目标。草稿、重连、标题取消及记录来源见[历史记录说明](shared/docs/HISTORY_AND_BRANDING.md)。录音导出在同目录完成暂存后替换，迁移按归属清理。Windows 识别器处理残帧与长段静音，回声消除算法移到共享模块。入口见[面试重试](shared/test/scripts/interview-retry-smoke.mjs)、[录音](shared/test/unit/interview-recording.test.ts)、[语音端点](shared/test/unit/speech-endpoint.test.ts)。
- 准备聊天与知识库（D01–D08）：先校验整轮附件，失败且未收到回答的历史上传只在主动重试时发送。取消过期选择，云同步失败后按归属重建索引，回滚未发布的写入。单文档删除及迁出按操作日志重写受影响的 Lance 历史版本，保留其他文档和标签。大库需额外临时空间。入口见[知识库回归](shared/test/unit/knowledge-core.test.ts)、[合成资料原生回归](shared/test/scripts/rag-core-smoke.mjs)。
- 更新及组件（U01–U03、U05、P01–P10、T06–T07）：独立版保留增量基线，回收已核验旧包。卸载及商店版迁移在确认独立版已移除后，仅按安装回执或已核验的历史摘要回收固定缓存。安装回执按页保存，失败可重试。组件临时 ZIP 按标记与内容回收，无法核实来源的旧包保留。商店版目录映射及独立版卸载迁移仅在隔离安装环境验收。两镜像独立核对大小、签名及增量资产，开发缓存按固定摘要离线复用。见[更新说明](shared/docs/UPDATES.md)、[安装缓存](windows/test/scripts/installer-cache-smoke.mjs)、[原生更新](windows/test/scripts/updates-native-smoke.mjs)。
- Mac 本机待办（U04、I14、T01、P09/P10）：补齐 Mac Silero 公共缓存恢复，在 `macos/electron/updates/archives.ts` 与 `driver.ts` 处理 ZIP 登记上限和失败重试，防止未登记即交给安装器，保留增量基线和未知文件。将 Mac 回声消除适配器接入共享算法，验证失败后重新加载、原生采集与打包路径。Windows 工作区不改动 `macos/`。

- 侧栏收起和展开时，账号卡片保留上下内边距，高度跟随侧栏宽度的过渡进度。[侧栏逐帧回归](shared/test/scripts/ui-alignment-smoke.mjs)
- 面试窗口收起和展开共用提示区，胶囊下方保留全部提示和滚动位置，最多显示两行半。入口见[窗口状态与定位](shared/test/scripts/floating-smoke.mjs)和[面试动画](shared/test/scripts/interview-motion-smoke.mjs)，Mac 原生窗口待本机核对。
- 网络（N01–N15、T02–T05、T08）：ChatGPT、API、自建服务、公告和语音按目标使用系统代理。自建服务器启用后首次状态检测复用目录结果，响应中断、证书错误及错误标注的 SSE 分别处理，收到正文后不再自动重发。Codex 在路由变化后更新空闲进程，模型查询前后的身份校验均允许慢速续期，Copilot 按序处理 PAC。语音 Worker 经专用端口使用主进程网络，限制队列，按发送确认计量，取消时有界等待在途确认。见[网络与运行时边界](shared/docs/ARCHITECTURE.md)、[现场编译的 Windows 代理回归](windows/test/scripts/account-network-smoke.mjs)、[Codex 回归](shared/test/unit/codex-usage-runtime.test.ts)、[单次登录回归](shared/test/scripts/chatgpt-single-login-smoke.mjs)及 [Copilot 路由回归](shared/test/scripts/copilot-runtime-smoke.mjs)。真实账号、用户现场代理及 Mac 原生网络仍需在相应环境验收。

## 发布前复核与基线

- 本版使用 Codex 0.178.0 和 Microsoft Copilot SDK 2.0.15。Copilot 通过浏览器授权，控制会话与回答会话分别确认账号，模型与额度查询绑定当前身份。Mac 平台声明、锁文件及 ASAR 断言按交接文档在本机更新。

- 终审覆盖历史标题刷新竞态、云端 401 的单次撤销、临时导出目录身份、流式终态与取消计量、安装缓存占用隔离和 CNB 历史版本下限。Windows 安装器通过 `customHeader` 等待插件注册后再展开卸载回调。间接依赖 semver 按原主版本固定到获批的安全补丁。

- [1.5.7 中英文更新日志与 Mac 分项核对](shared/docs/1.5.7_UPDATE.md)包含各服务、数据恢复、组件、历史 ZIP、平台差异和回归修复。对外发行说明仅用文档开头的中英文用户更新部分。Mac 端逐条复现后决定适用性，平台实现留在本机。
- 1.5.6 基线为 Windows 源码 `d282812`、Store `2.5.6.0` 和 Mac 源码 `4352619`，最终发布记录 `06a0824`。Windows 使用原包和 [Sandbox](windows/test/scripts/store-sandbox-smoke.mjs) 的 `--nsis-upgrade-1.5.6`、`--appx-upgrade-1.5.6`，Mac 参照 [1.5.6 交接](shared/docs/MACOS_1.5.6_HANDOFF.md)与[客机验证](macos/docs/TEST_GUEST.md)。
- [验收入口](shared/test/README.md)与[发布渠道](shared/docs/DOWNLOAD_CHANNELS.md)分别说明隔离测试、签名、增量与全量回退、公开镜像及合并索引。保留两端旧基线、授权、账号与模型。旧版发行详情见各版更新文档与 Git 记录。
- 既有独立待办沿用[公告说明](shared/docs/ANNOUNCEMENTS.md)，官网 v2 部署及线上验收另行处理。
