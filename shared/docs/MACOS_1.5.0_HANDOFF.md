# macOS 1.3.6 → 1.5.0 更新交接

## 接续范围与基线

本清单面向 macOS 从正式 1.3.6 接续 1.5.0，完整移植范围为 `v1.3.6..v1.5.0`，包括共享产品、后台、界面、测试及 Windows 平台修复。[正式源码标签 v1.5.0](https://github.com/NCFXZ/VoxCue/tree/v1.5.0) 对应提交 `3465ba8`。**两端均须提供本清单中的产品行为，macOS 须在本机完成原生适配、签名安装和升级验收。** 版本唯一来源为 `shared/package.json`。Microsoft Store 的 `2.5.0.0` 为 Windows 渠道版本。

接续先读根目录 `AGENTS.md`、`PROGRESS.md` 和本清单，确认本机 `git status` 并保护本机改动，再核对正式标签及 `git diff v1.3.6..v1.5.0`。`v1.3.6` 指向 `6246268aada6e8a554eb46539018af058502f4c5`；Mac 1.3.6 本机实现随后提交于 `6615878`，源码及发行状态又有记录提交。`v1.3.6` 之后已提交的 Mac 1.3.6 修复属于现有基线，不能把它们当作本次 Windows 改动覆盖或撤回。旧版的原生密钥绘制就绪、Google 子 frame 导航围栏、已就绪面试窗口复用、Kimi/Gemini 及严格资料恢复继续有效，详见 [1.3.6 交接](MACOS_1.3.6_HANDOFF.md)。

新功能涉及 `selfHosted/`、`speech/remote.ts`、`speech/usage.ts`、两个 application 服务、两个公开契约、设置面板、原生密钥共用 Hook、滚动条工具和相关测试。最后一节保留主要路径清单，接续时与正式 `v1.5.0` 标签核对，不按文件作者或平台整份覆盖共享实现。

Windows 本轮始终保持 `macos/` 只读。本清单是 Mac 本机实施和验证要求，不表示下列 Mac 待办已完成，也不延续历史发行授权。接续在 `main` 工作，保留用户和其他协作者的改动；Mac 上 `windows/` 全树只读，不运行会改写另一平台的同步、安装或生成脚本。

对外六项更新及英译见 [1.5.0 更新说明](1.5.0_UPDATE.md)：自建 AI 与语音服务器、三家语音 API、八种新增面试语言、页面／图标／布局／动画整理、滚动条显隐稳定和语音尾句修复。以下是实施细节，不额外承诺搜索、任意语音协议或模型准确率。

## 一、Mac 必须先补齐的适配

| 编号 | 现状、要求和实施位置 | 本机验收 |
|---|---|---|
| M01 | **同步当前平台生成配置。** 从共享 `package.json`、平台 `package.platform.json` 经 `shared/scripts/sync-platform-manifests.mjs` 生成根与 Mac 配置；只在 Mac 安装依赖。现有 Mac 生成清单仍是旧版本，Windows 没有代写。不要在根或 `shared/` 安装 `node_modules`，不借本次升级更换模型／依赖。 | `sync:workspace` 后检查差异、`check:workspace`、类型检查及架构检查；确认 `windows/` 无变更。 |
| M02 | **通用图标改为共享 Fluent UI Regular。** 当前 `shared/vite.config.mjs` 的 `macos-symbol-icons` 插件仍把共享桌面图标和移动图标导向 `macos/src/icons.tsx`、`macos/src/mobile/MobileIcon.tsx`。`macos/src/icons.tsx` 继续依赖 `symbols.json`、`sf-symbols` 图片与 CSS；只修改共享图标不会改变 Mac 结果。调整实际解析入口，让通用应用图标使用共享实现；保留平台依赖解析及原生系统控件。不要通过会再次命中重定向的共享 re-export 形成循环。 | 补齐 `Server`、`ServerLink`；`CircleHelp` 使用信息图标；登录／退出使用共享开口圆角框与向右箭头。更新 `macos/test/unit/icons.test.tsx`、`macos/test/scripts/icons-smoke.mjs`、`shared/test/scripts/local-mode-smoke.mjs` 的旧 SF 断言；检查静态和动态导出、打包后图形、18／16／14px 尺寸及浅深主题。 |
| M03 | **只清理确认无消费者的旧符号链路。** M02 完成后再核对 `build:symbols`、`scripts/build-symbols.mjs`、Mac 图标资源、移动入口及测试消费者；无用项才移除。不删除原生 AppKit 控件仍使用的系统图标或应用品牌图标。 | Mac 开发、共享构建、移动 bundle 和签名应用均不缺图标；不能仅通过删掉 SF 测试宣称迁移完成。 |
| M04 | **原生令牌框可选初始焦点及焦点通知。** `shared/electron/platform/types.ts` 的 `promptApiKey` 现有可选 `focused` 回调；`ApiKeyField.focus` 可为 `false`。`macos/electron/apiKeyPrompt.ts` 当前仍无条件执行 `focus`，原生通知类型也没有焦点事件。按请求 ID 接入 AppKit 焦点通知，`focus:false` 保留名称字段焦点；普通 API 默认仍聚焦密钥。保留 1.3.6 布局／主题就绪后才显示的行为。 | `macos/native/SecureInput.mm`、`macos/electron/apiKeyPrompt.ts`、原生输入夹具：名称→令牌、Shift+Tab 返回上一可用字段、Tab、显示／隐藏、Enter、Esc、关闭、主题和缩放；失效请求不能重新抢焦点或提交。Windows 专有失焦命令不能照搬为不存在的 AppKit 命令。 |
| M05 | **原生 Enter 与 Renderer 提交状态一致。** `useSecretPrompt.ts` 依靠主进程按请求 ID 的已提交通知锁定表单快照；`shared/electron/preload.ts` 和主进程已接线。Mac 原生 Enter 同样必须进入共用提交路径，不能在网络验证期间继续修改名称／地址／模型，或在旧请求结束后锁住新弹窗。 | 对照 `windows/electron/apiKeyPrompt.ts`、`windows/native/ApiKeyPrompt.cs` 的行为实现等效流程，而非移植 WinForms。Mac 普通 API、自建 AI、自建语音和语音 API 四类输入均需验证。测试只用隔离合成助手，不调用真实 Keychain。 |
| M06 | **远程识别只依赖独立分句模型。** `speech/models.ts:loadEndpointModel` 校验固定 Silero 模型，`controller.ts` 从原生 helper 同级寻找；开发位于 `native/bin`，安装包位于 `Resources/native`。Mac 现有 `scripts/prepare-silero.mjs` 和 `package-app.mjs` 已有固定来源／摘要准备逻辑，须核对新远程 worker 实际路径；无需本机完整 ASR 权重。 | 没有 Paraformer／Qwen 转录组件时，远程 API 和两类自建语音均能启动；缺失／错误 Silero 须明确报错。准备模型遵守固定来源、大小、摘要和许可证，不下载新模型替代。 |
| M07 | **Worker 物理解包闭包是发行阻断项。** 新依赖为 `speech/recognizer-worker → speech/remote → selfHosted/transcription → boundedJson → cancellable`。`macos/scripts/package-app.mjs` 当前只额外解包 `cancellable`、`atomicFile`，不能满足新路径；须补 `backend/boundedJson.js` 与 `backend/selfHosted/transcription.js` 的物理解包规则。Windows 修复见 `windows/scripts/package-portable.mjs`。 | 复用 `windows/test/scripts/worker-module-closure.mjs` 的递归相对依赖校验思想，对 `knowledge/process.js`、`macos/electron/speech/process.js`、`speech/recognizer-worker.js` 从 `app.asar.unpacked` 实际解析，不能只检查文件存在于 ASAR。开发态和两个旧 `require.resolve` 检查不足以证明闭包。 |
| M08 | **签名包中重验远程 worker。** M07 之后，在正式签名安装应用中以合成音频验证无本机 ASR 时的按句上传与 FunASR 流式，两类 worker 的启动、错误和退出均需走实际安装路径。 | 安装包验收及运行态验收均覆盖物理文件；原生进程、recognizer worker、socket／HTTP 取消后无残留。不要用开发源码目录作为依赖回退来掩盖漏包。 |
| M09 | **真实 1.3.6 升级基线。** 当前 `macos/test/scripts/package-upgrade-baselines.mjs` 固定 ZIP 目录只到 1.3.5。本次须登记正式发布的 1.3.6 arm64 ZIP 的大小、SHA256 和源，扩展 `package-upgrade-data.mjs`／`package-guest-smoke.mjs --from=1.3.6`，并验证 1.3.6→1.5.0 的签名增量计划和完整 ZIP 回退。 | 必须使用未改动的正式 ZIP，不能重建旧版代替；验证原资料、RAG 分库 revision、附件、历史、快捷键和组件保留，正常产品启动与归档检查分开。Windows 已增加固定 1.3.6 EXE／APPX Sandbox 升级入口，Mac 不运行 Windows 入口。 |
| M10 | **多产物工作流的临时目录隔离。** Windows 同时生成不同渠道包时，Packager 共用临时目录清理曾使另一任务出现 `ENOTEMPTY`／清单丢失；`windows/scripts/package-portable.mjs` 已将 `tmpdir` 限定到各自 output staging。Mac 当前 `scripts/package-app.mjs` 已使用 `path.join(output, 'packager-temp')`，保留该隔离，继续核对安装器、归档、签名及验证调用方是否提供独立 output 和正确消费者次序。 | 按 Mac 实际串／并行拓扑验证，不照搬 Windows 渠道目录。目录须有明确 owner、输出范围和退出清理，最后消费者完成前不删除；签名、清单、原始 ZIP／DMG 的消费者不能读到被另一任务移除的路径。已隔离且无缺陷时不额外改实现。 |

聚焦 ASAR 音频夹具也须包含实际依赖闭包。`windows/test/scripts/echo-cancellation-smoke.mjs --runtime-bundle` 已补 `qwenLegacyEndpoint`、`speech/remote`、`selfHosted/transcription`、`boundedJson`、`cancellable`、`contracts/speechApi` 和 `ws`，并让相关后台模块实际从解包位置加载；这和正式安装包 M07 是两个消费者，不能只修生产打包而让聚焦夹具仍缺依赖。`macos/test/scripts/echo-cancellation-smoke.mjs --runtime-bundle` 当前已整目录复制 speech／contracts 并复制 cancellable，但仍缺 `selfHosted/transcription.js`、`boundedJson.js` 和 `ws`，须本机补齐并运行等效 ASAR 音频回归。保留平台原生 AEC 适配和固定依赖，不拷贝 Windows 原生模块。

## 二、共享职责与安全边界

沿用 Renderer 展示／状态、受控 services、公开 contracts、IPC、application、backend 和平台适配器的分层。新功能不在 Renderer 导入 Node／Electron／凭据或后台模块；预加载运行时仍只导入 Electron，其他引用为类型。保留 `contextIsolation:true`、`sandbox:true`、`nodeIntegration:false`，正式打包拒绝隔离夹具入口。

| 编号 | 共用实现与必须保留的行为 | 主要验证入口 |
|---|---|---|
| A01 | `contracts/selfHostedServers.ts`、`contracts/speechApi.ts` 为唯一服务／协议／地域类型来源，`contracts/desktop.ts`、`preload.ts`、IPC、main 和 Renderer 同步。服务 URL、UUID、名称、模型、长度、额外字段、协议组合均严格校验；URL 不允许内嵌账户、查询或 fragment。远程明文 HTTP／WS 的公开风险提示保留。 | `desktop-ipc.test.ts`、`self-hosted-servers.test.ts`、`speech-remote.test.ts`、架构检查。 |
| A02 | `application/selfHostedServers.ts` 协调账户、原生令牌会话、草稿与配置，`application/speechApiKeys.ts` 协调语音 API 密钥。每次保存／删除／启用均复核账户、请求和面试状态；配置验证绑定提交时目标，不允许迟到草稿将忙保护转移到别的服务器。 | `main-connection-guards.test.ts`、`self-hosted-servers.test.ts`、`speech-api-key-models.test.ts`、`speech-owner.test.ts`。 |
| A03 | `backend/selfHosted/store.ts` 将令牌和对应配置一起系统加密；公开元数据只返回 `hasToken`。读取时密文中的目的地必须和外层配置匹配，防止修改 URL 后把旧令牌发送到别处。空令牌也有加密记录；编辑空输入保留原令牌，显式 `clearToken` 才移除。写入串行、原子且可取消，关闭后不得迟到落盘。 | `self-hosted-servers.test.ts`、`self-hosted-credentials.test.ts`；合成配置、篡改目的地、坏密文、空令牌、并发写和关闭。 |
| A04 | 系统凭据维护必须用**候选解密函数**读取全部已存账户：`api/credentials.ts:readApiKeyRecords` 包含普通 API 与 `speech-api-keys`（含百炼新加坡独立 ID）；`selfHosted/store.ts:readSelfHostedServerRecords` 遍历 `storedProfileDirectories`，校验所有配置及空令牌密文。`application/credentialMaintenance.ts` 的端口由 main 实际装配。未知／损坏／重定向记录失败闭合，保留历史系统凭据副本。 | `api-credentials.test.ts`、`self-hosted-credentials.test.ts`、`credential-maintenance-application.test.ts`；inactive profile、目的地绑定、坏版本／链接、候选密钥不匹配。Mac 维护／Keychain 路径需本机等效，不能以只读当前账户代替全量扫描。 |
| A05 | 令牌仅经主进程系统加密和原生输入管理，不进入 DOM value、localStorage、状态事件、日志、URL 或 `VITE_*`。原生输入会话与 owner 绑定，重载、销毁、退出、取消、换账户时关闭；主帧导航围栏不因合法子 frame 误杀任务。 | 旧 1.3.6 API 输入／导航回归，加新 `secret-prompt-tab.test.ts`、原生合成助手和签名包检查；不访问真实 Keychain。 |
| A06 | `boundedJson.ts` 的有界流式读取与取消用于模型目录、验证、按句转录等；不是读完整 body 后再检查。协议累计文本、二进制声明长度和解压后大小也有上限，错误仅返回受控文案，不泄漏服务端原始 body、令牌或账户信息。 | `speech-protocol-safety.test.ts`、`self-hosted-servers.test.ts` 及相关取消／超大分片负例。 |

## 三、自建 AI 服务与资料协议

| 编号 | 行为、实现路径与兼容边界 | 验证 |
|---|---|---|
| L01 | `backend/selfHosted/service.ts` 使用 OpenAI 兼容 `GET /models` 与 `POST /chat/completions`。未手填模型时读取有界目录；手填时可跳过目录发现，但“验证并保存”仍发送一次固定公开短提示、`max_tokens:1`、非流式的受控 POST 校验地址／令牌／模型。没有 `/models` 的兼容服务可使用手填模式；401／404／非法响应明确失败，不自动重试或猜成功。 | `self-hosted-servers.test.ts`；无目录、有目录、手填、鉴权／型号错误、取消、body 释放。状态卡是按协议检查的连接状态，不承诺当前模型的推理质量。 |
| L02 | 启用后服务模式为 `self-hosted`；目录缓存身份含实际服务器配置，编辑当前服务器须刷新会话、目录与模型选择。无关服务器（含语音）新增／编辑／删除不得取消当前 LLM 回答；当前服务器变更及真正切换保留忙保护和旧任务失效。 | `application/selfHostedServers.ts`、`accountProfile.ts`、`self-hosted-refresh.test.tsx`、`main-connection-guards.test.ts`；换地址但同名、更新当前／非当前、验证期间改草稿。 |
| L03 | `list` 和 `select` 的选择缓存有版本约束，旧列表迟到不得把 B 改回 A。模型偏好覆盖自建服务与面试中换模型；`src/services/serviceModelPreferences.ts`、`src/stores/interview.ts` 与后台纯 modelId 规则一致。 | 自建服务器测试、模型偏好与 `api-connection-ui.test.tsx`；重载、空目录、手填、切服务及并发 list/select。 |
| L04 | 自建兼容模型当前提供基本文本聊天和文档转文本上下文，不提供官方联网搜索、思考强度调整或由型号名称猜出的图片能力。准备聊天、正常面试、最小多轮和附件仍复用共用输入验证及编码；不要为扩大能力绕过模型 capability 检查。 | `backend/api/messages.ts`、`chat/models.ts`、`api/service.ts`、相关 API／附件测试；面试不得新增搜索。 |
| L05 | 每台模型服务器可独立设置 `allowProfileChanges`；缺省 `undefined` 与 `true` 均允许，`false` 关闭。`createServerChatService` 的只读分支保留完整资料作为回答背景，但移除 `request.profile`／`profileTask` 的操作协议；不解析修改、不请求结构补全、不生成可保存 changes。语音服务器和官方 API 不受此项影响。 | `self-hosted-profile-permission.test.ts`、`self-hosted-profile-settings-ui.test.tsx`。旧记录、显式 true／false、修改／恢复请求、资料引用及取消均需覆盖。 |
| L06 | 开启提案时沿用既有资料协议和严格 parser／`resolveProposal`。最多一次有界结构跟进；`api/messages.ts` 的自建 lenient 配置以**连续 120 秒没有正文或思考增量**为期限，有效输出可超过总 120 秒，纯保活、role 或空 delta 不续期。传输层不得先于该语义期限误截断。DeepSeek 等云服务默认行为保持。 | `self-hosted-profile.test.ts`；持续思考／正文、空 SSE、失败、缺 intent／proposal、附件／多轮、取消及服务器切换。不恢复已经删除的机械示例值拦截，也不为特定模型名称改提示词／参数。 |
| L07 | 自建模型结构最终不合规、跟进失败或空闲超时时保留已显示正文，返回独立 `profileWarning`，不伪造可靠 `none`，不保存资料。真正的用户取消、切服务和账户失效仍中止，不降级为成功。原有 generic `warning` 的搜索／用量语义不变。 | `self-hosted-profile.test.ts`、`profile-warning-storage.test.ts`、`preparation-warning-ui.test.tsx`；不可保存提案、消息归属、迟到数据、用量按实际请求归属。 |
| L08 | 警告与回答、服务器身份绑定，保存／读取／后台完成／切会话／重载后保持。黄色资料警告位于正文后、复制与时间前；真实失败仍红色。自然换行的“服务器设置”链接按 `provider.serverId` 打开对应服务器并定位开关，不自动换服务或更改设置；已删除服务器留在列表提示。 | `self-hosted-navigation.test.tsx`、`profile-warning-storage.test.ts`、`provider-ui-smoke.mjs --profile-warning`。 |
| L09 | 个人信息在准备聊天的 Renderer profileBase→service/store→IPC→后台 body 传递；开启和关闭提案均保留合成姓名、岗位、背景、指令及技能。保存后的 `background` 文本、原始简历文件与当前／历史附件是不同来源；资料已保存不等于每轮自动重传原始二进制简历。 | 以本轮新合成值逐字段检查 POST 前 payload，再观察 HTTP 和模型输出；不读真实资料。Windows 对照已能排除该次客户端漏传，但未取服务器日志，不能证明用户旧当轮实际收到的 payload 或保证模型正确复述。 |

## 四、语音服务、协议与用量

所有远程识别继续由本机 Silero VAD 分句，转录放在 worker／独立进程。原生采集、AEC、权限及窗口仍由平台适配器完成；不把网络请求塞进 Renderer 或原生音频回调。

| 来源 | 当前协议／模型 | 必须保留的细节 |
|---|---|---|
| 自建按句上传 | `POST /audio/transcriptions`，HTTP／HTTPS；可选手填模型 | 每句一次有界上传与响应，WAV／multipart 沿当前实现；超时包括响应读取，取消释放 reader 和请求，不重试真实用户音频。 |
| 自建实时流式 | FunASR runtime 2pass，WS／WSS，`binary` 子协议 | 每句独立会话；支持文本及兼容二进制结果；在线 `is_final` 不是整句结束；保留提前到达的 offline，收尾后等待离线修正；允许明确的无模式空文本结束确认。 |
| OpenAI API | Realtime transcription，`gpt-live-transcribe` | 连续 16k→24k PCM16 重采样；`session.update`／`session.updated` 后 append，本机断句后 commit；delta／completed 按 item ID 归属，初始化、缓存、音频边界有界。旧 `gpt-transcribe`／`gpt-4o-mini-transcribe` 偏好归一到当前实时模型，保留服务与密钥。 |
| 阿里云百炼 | DashScope `run-task`／`finish-task` | `beijing`：`fun-asr-realtime`、`paraformer-realtime-v2`；`singapore`：仅 `fun-asr-realtime`，使用国际端点。地域目录、密钥验证和识别共用契约 helper。 |
| 火山引擎 | 大模型流式二进制协议 | 控制台 `X-Api-Key`；资源 ID 选 1.0 或 2.0；`X-Api-Request-Id` 与兼容连接标识共用本会话随机 UUID。声明长度须等于实际负载；压缩前后和累计文本分别有界。 |

| 编号 | 生命周期与状态要求 | 代码／验证入口 |
|---|---|---|
| S01 | 语音 API 凭据位于每账户 `auth-data/speech-api-keys/`，使用现有系统加密 store 的 scope；不混入普通 AI API keys。百炼两地域独立密钥，旧记录归北京。`speechKeys.list/configure/remove/open/usage` 的可选 region 贯穿 contracts／preload／IPC／application。 | `contracts/speechApi.ts`、`application/speechApiKeys.ts`、`api/credentials.ts`、`speech-api-key-models.test.ts`、`desktop-ipc.test.ts`。 |
| S02 | 未启用百炼也记住地域；启用状态切到无密钥地域时恢复可用本机模型，不把北京密钥带到新加坡。异步结果不得覆盖新地域；删除确认 revision 包含 provider／region／saved，切区撤销旧确认，避免跨区误删。 | `src/stores/interviewSettings.ts`、`SpeechServicePanel.tsx`、`speech-service-ui.test.tsx`、`interview-settings.test.ts`、`provider-ui-smoke --speech-api`。 |
| S03 | 密钥验证在当前服务／地域允许的模型内检查可用权限，必要按同一总期限尝试其他已支持模型；不因默认模型无权限误拒所有模型，也不改实际已选识别模型。验证不上传音频、不计用量；校验后保存前再次复核 owner／权限。 | `speech-api-key-models.test.ts`、`speech-remote.test.ts`。 |
| S04 | `speech/usage.ts` 按物理账户、provider 和地域持久化；卡片只显示“本机请求”“识别时长”，不冒充服务商账单或处理耗时。仅按真正提交 WebSocket 的 PCM 计时，连接预检不计；失败／取消保留已提交部分。 | `speech-usage.test.ts`、`speech-remote-usage.test.ts`；合成 PCM 样本量、重复 finish、失败和原子落盘。 |
| S05 | 用量 session 身份不可变；切账户或关闭后可以完成原归属的统计收尾，但不得向新账户／Renderer 写回旧状态。用量损坏／关闭／保存失败明确显示受控错误。 | `speech-usage-owner.test.ts`、`speech-owner.test.ts`、`speech-service-ui.test.tsx`。 |
| S06 | `speech/engine.ts`、`controller.ts`、`recognizer.ts` 的中间／终稿、确认进度和自动提问必须按片段、源和版本隔离。远程等待时不提前确认；迟到旧句保留文本，但不重启新句静音期限；空终稿撤回相应临时草稿，失败只退役该片段，真实音频断点才隔断整源。 | `speech-engine-remote.test.ts`、`speech-recognizer.test.ts`、`speech-store.test.ts`；两源、连续说话、中间结果、旧 final／旧失败、mute／discontinuity。 |
| S07 | 源切换、暂停、结束与重连保持 tail 等待及取消；单句 30 秒包括排队，远程停止／暂停预算 35 秒。积压和并发有界，先前已送片段可完成，失效请求不写回或触发新自动回答。`pendingUploads` 等后台任务在 stop／quit／owner reload 后释放。 | `speech-owner.test.ts`、`speech-engine-remote.test.ts`、`speech-recognizer.test.ts`、`application/speech.ts`。Mac 原生进程退出与 AppKit 关闭场景单独验证。 |
| S08 | `speech/remote.ts` 在完成／错误／取消时关闭 socket、listener、计时器和 abort 注册；异常断线不能成功返回空串。响应 body、压缩帧和跨帧文本总量有界；只读连接状态按实际协议握手，不上传音频。 | `speech-remote.test.ts`、`speech-openai-realtime.test.ts`、`speech-protocol-safety.test.ts`，包括不结束、空心跳、超大帧、乱序 item、提前 offline 和取消。 |
| S09 | 远程来源无需本地转录组件，启动、预检与重连共用判断。`ComponentsNotice` 分离语音和知识库缺失；语音链接到“语音服务”，选远程后不继续提示下载本机 ASR。模型组件下载／取消／删除不改写已选 API／服务器及持久化。 | `speech-remote-components.test.ts`、`components-notice.test.tsx`、`renderer/stores/components.test.ts`、[组件边界](COMPONENTS.md)。 |
| S10 | 语音模型设置只使用当前服务器 ID 的公开元数据；切换先清旧值，丢弃迟到读取，失败回退通用名称。开始面试摘要显示自建 LLM／语音服务器名称、语音 API 服务商加 API，不显示远程来源的本机推理设备或“用量不可用”。 | `speech-model-settings-owner.test.tsx`、`interview-service-summary.test.ts`、`useInterviewServiceSummary.ts`。 |

真实服务范围需如实区分：Windows 使用 WSL Ollama `qwen2.5:1.5b`、Whisper Base Q5 和 FunASR INT8 验证实际后台配置／请求／取消等逻辑；不读取真实账户密钥、不修改模型、不采集物理音频。真实 vLLM、OpenAI、百炼、火山授权账户及 Mac 原生采集／权限仍待本机或明确授权环境验证。低能力模型错答与程序漏传／串包／错误成功是不同问题，不为让样本回答正确而调现有提示词或模型。

## 五、界面与视觉同步（单独核对）

### 设置组织、语言与服务详情

| 编号 | Mac 应获得的共同界面行为 | 重点入口 |
|---|---|---|
| U01 | 设置分类依次为账号、通用、面试设置、快捷键、AI 服务、语音服务、本地组件、关于与更新。账号分云同步与资料管理；同步／刷新容量同在卡片标题行，状态在标题下，冲突／失败在开关前。面试设置依次为面试方式、音频设备、模型设置、权限与连接、显示设置。 | `SettingsDialog.tsx`、`SyncSettingsPanel.tsx`、`CloudStorageSummary.tsx`、`InterviewSettingsPanel.tsx`、`settings-smoke`、`settings-location-smoke`、云同步／冲突入口。 |
| U02 | 语音服务有 API、自建、本机模型入口；本机页签直接提供语音组件下载／删除，本地组件页仍保留全部组件。面试中“更改”定位正确语音服务。设置持久化失败沿用可见提示，保持原选择，重试成功清错。 | `SpeechServicePanel.tsx`、`SpeechModelSettings.tsx`、`ComponentsPanel.tsx`、`speech-service-ui.test.tsx`、`provider-ui-smoke --speech-save-error`。 |
| U03 | 关于页首行合并版本、更新状态和检查更新；更新日志、GitHub、两项许可集中到相关链接。“自动下载更新”和“相关链接”在均为单行时等高；其中任一换行时各行按各自内容自然增高，不强制拉平另一行，此特例与 AGENTS 一致。“关于与更新”使用圆圈信息图标，旧 `github.svg` 已无消费者删除。新版不恢复旧行或重复链接。 | `UpdatesPanel.tsx`、设置／更新相关测试、`updates-smoke`、`client-update-ui-smoke`；中英文、宽窄与高倍缩放，分别核对单行等高与换行自然增高。 |
| U04 | 面试语言增加 `繁體中文`、`日本語`、`한국어`、`Deutsch`、`Français`、`Español`、`Português`、`Русский`，始终显示原生名称。界面语言仍仅简体中文／English；保留旧自定义语言与任意合规 string 保存／传递，不按界面 locale 改语言。 | `PersonalInfoPanel.tsx`、profile 校验／持久化、准备与正常面试指令；截图专用既有上下文策略不因此扩展。 |
| U05 | 自建服务器详情状态卡叫“服务器状态”，已添加项用 `Server`，添加项用 `ServerLink`。URL／协议／模型资料提案开关状态只读在上；底部复用 API footer：左侧令牌 mask／未设置与独立移除确认，右侧唯一“编辑服务器”文字按钮 Edit14。模型 true／缺省显示已开启、false 已关闭；语音不显示资料状态。 | `SelfHostedServerPanel.tsx`、`self-hosted-profile-settings-ui.test.tsx`、`self-hosted-removal-ui.test.tsx`、`provider-ui-smoke --servers`；不恢复重复 URL／令牌编辑入口。 |
| U06 | 自建弹窗默认名称焦点；模型字段下资料开关使用同输入框宽度／底色／边框／圆角，说明和标题为一组与开关居中。验证期间字段锁定。协议说明直接切换、没有动画；令牌和模型字段在普通 block 中，以实际间距控制揭示区，不用负 margin 造成收缩提前停止。 | `SelfHostedServerDialog.tsx`、`SecretField.tsx`、`useSecretPrompt.ts`、`provider-ui-smoke --profile-warning` 及 Mac 原生输入夹具。 |
| U07 | 语音 API 用量卡位于密钥操作上方；百炼先地域行，再卡片，再密钥／官方链接。地域行无底部分隔线、无普通 settings-entry 的额外最小高度／上下 padding，展开内容沿 8px gap。浅深色、100／200% 均紧凑，无横向溢出。 | `SpeechServicePanel.tsx`、`ApiUsageValues` 共用 metrics、`provider-ui-smoke --speech-api`；不能用空卡或三列处理耗时替换已确认设计。 |
| U08 | 所有 API 密钥输入／更换共用 Edit14。移除令牌只删令牌，保留服务器／URL／选择且不需在线；仍两次点击、Esc／失焦取消、3 秒过期。行内按钮使用单个固定图标和两层文字同步交叉淡化，无空白闪烁，两态 hover 文字均下划线；其他胶囊确认动画不变。 | `components/ui/confirm-delete-button.tsx`、令牌按钮局部样式、删除相关单测和 `provider-ui-smoke --servers`；Mac 键盘／焦点变化亦需等效。 |
| U09 | 准备聊天用户／助手复制按钮保持 26×26 圆形纯图标，成功只换勾；浮窗成功只显示勾与屏幕阅读器播报，真实复制失败仍保留底部提示。组件下载点击即显示本次检查状态，贯穿缓存预检及源选择，随后接真实进度；无“尚未下载”闪回或短暂可重复点击。 | `ChatMessageActions.tsx`、`FloatingAnswer.tsx`、`copy-actions-ui.test.tsx`、`components-panel-download.test.tsx`、`composer-smoke`、`ui-ux-smoke`。 |

### 统一几何、滚动与动效

`AGENTS.md` 的 UI 规范为本轮准则，令牌在 `shared/src/styles.css`、材质在 `shared/src/platform/webMaterials.css`；移动页有独立紧凑规范。Mac 不自行套回旧字号、SF 尺寸或平台专属间距。

| 编号 | 要求 | 回归重点 |
|---|---|---|
| U10 | 桌面字号 18／15／14／12，展示文字 26，字重只用 400／500／600；字号及行高来自 `--type-*`／`--line-*`。设置组标题 15／600，行标签 14／500、控件行高 1.4；正文 1.75、说明 1.6。Markdown 粗体为 600。 | 设置、组件、个人信息、准备聊天、面试预览／实际浮窗、记录详情／导出、知识库、登录、移动页；`typography-smoke`、`ui-alignment-smoke`、`interview-typography-smoke`。 |
| U11 | 图标按 18（导航／设置类别／列表／服务商）、16（常规按钮含关闭、菜单、选择框、标题）、14（12px 操作行、复制／清除／通知关闭／勾选）取档；品牌插画按既有例外。登录／退出图形 24×24 是坐标规格，显示仍按控件取 16。 | Mac 迁移图标后重新核对消费者，而非改变所有 SVG 的全局 width；状态、暗色、disabled 及屏幕阅读器名称保持。 |
| U12 | 常规控件高 36，紧凑 32／26；开关 48×22，设置值宽 240，侧栏 230／68。圆角、阴影、颜色统一令牌：新增 small6、卡片20、对话框32等按 AGENTS 使用；磨砂／连续圆角及无透明度／高对比降级保持。 | 列表、输入、菜单、播放器、登录、截图查看器；`prefers-reduced-transparency`、contrast／forced-colors，不能只测浅色默认。 |
| U13 | 弹窗标题区：按钮距上／右14，标题高36并与按钮居中；标题左、正文左右／下、底部按钮右／下24；标题与首字段16，带分隔线时上14／下16。设置 X 上距等于左距，桌面14、窄屏6，与分类图标同列且同高。开始面试弹窗局部 no-drag，关闭按钮真实可命中。 | `components/ui/modal.tsx`、`styles.css`、`webMaterials.css`、`profile-selection-smoke`、`typography-smoke`、`provider-ui-smoke --interview-close`；Windows 命中验证不能代替 Mac NSWindow。 |
| U14 | 设置行去掉旧72px最小高度，上下 padding16；分隔线两侧到最近**可见**内容留白相等，差≤2px，同级一致，不按透明点击区计算。账户／面试小节、个人信息节尾、提案保存态、记录元信息／转录、设备教程、冲突组、API详情及移动断开区按当前共享布局同步。 | 保留 Claude 新设置组织，不按旧截图整页回退；共享 `assert-settings-heading-gaps.mjs`、设置／资料／记录／移动相关入口检查展开、错误和窄窗特殊态。 |
| U15 | `lib/scrollbarGutters.css` 为纵向滚动区稳定预留；`scrollbarGeometry.ts` 实测轨道，`webMaterials.ts` 与移动 `main.tsx` 各自安装 observer 并释放。预留从原留白消化，**正常无滚动时也保持此前内容宽度、起点、最大宽与居中**，不能只保证外框不跳。 | 经典／overlay 滚动条，100／125／150／200%，反复打开关闭、缩放与变窗；`provider-ui-smoke --scrollbars`、`mobile-ui-smoke --scrollbars`、`mobile-bundle-smoke`。 |
| U16 | 已测量面板保留单侧，未测量居中阅读区用 both-edges；不对 hidden 裁切壳或纯横向内容全局占位。模型目录仅实际滚动层预留，外壳不重复；普通菜单用实际单侧 gutter 的负 margin 借用原6px padding，并在 dropdown `pinReveal` 前同步，模型／思考菜单保留原规则。 | 菜单胶囊、文字和勾选留白；聊天／浮窗／记录 max-width、management 工具栏、设置侧栏、弹窗／图片查看器；overlay 的实际 gutter=0，不能硬编码补偿6。 |
| U17 | 多行输入与错误说明同样保留有效文字宽度：有边框 textarea 从旧 padding 消化；无边框预览、audio-recovery、failure reason、录音导出列表及移动 error 借已有父层留白容纳轨道。移动新滚动层显式轨道与标准 fallback 控制嵌套占位，旧 transcript 规则不改。 | 实测 `clientWidth-paddingLeft-paddingRight`，不要重复扣轨道；双层 overflow 时 error 的轨道不能盖住 composer 轨道。移动 reveal 高度 WAAPI 期间 X visible、Y clip，提示轨道不能被动画裁切。 |
| U18 | 弹窗 header 高度稳定，scrollable 标记只绘制分隔线、不加减 header 间距；server 表单普通块布局收缩到0不停顿。标准240ms、退出180ms、按钮220ms，曲线来自共享变量；动画可打断续播，反向短行程不突变；减少动态效果直接终态。 | `ContentReveal`／`useHeightTransition`、菜单入场、模式切换、下载状态、删除确认、截图／录音播放器；浅深主题、200%及 reduce，不用取消整组动画掩盖局部布局错误。 |
| U19 | `InterviewReadiness.tsx` 的 `InputWave` 两个入口共用 14×14 SVG。每根宽 2px，圆帽半径 1px。将标称 3px 的中心距一次取整到最近的设备像素，五根线按该步长居中排列。跨屏时重新读取像素比例，允许首尾抗锯齿边缘完整绘制。电平和错相动画只改变高度。 | 同时核对浮窗音频徽标和 `InterviewAudioPreview.tsx` 设备预检，在 100% 至 200% 缩放及跨屏拖动时比较五根线的宽度、四个间隙和图标占位。浅深主题、无输入、输入及减少动态效果均须验收。 |

## 六、Mac 验证次序与入口

所有命令由 Mac 本机执行。先确认当前 UID 已登录并解锁控制台；GUI／原生任务串行，锁定或未知状态停止，不能改锁屏／辅助功能权限绕过守卫。只使用 owner 系统临时目录中的合成账户、资料、图片、公开音频与隔离凭据助手；普通 UI 不调用正式 Keychain。固定公共测试模型／音频先校验摘要，可复用本平台缓存，但资料、数据库、截图、trace、报告和测试成绩不写入工作区。

1. **读差异并核对 M01–M10，完成必要源码适配。** 记录当轮范围到 `PROGRESS.md`，详细理由留本清单／对应文档，不填测试分数。Mac 上不安装或生成 Windows 内容；不要直接复制整个平台目录。
2. **分层静态检查和定向单测。** 以下为入口示例，工作目录先切 `macos/`；新图标解析适配完成后再判断相应构建结果。根命令 `pnpm sync:workspace` 由本机分派生成当前平台，执行前后核对差异。

   ```sh
   pnpm typecheck
   pnpm check:architecture
   pnpm check:workspace
   node node_modules/vitest/vitest.mjs run --config ../shared/vitest.config.mjs ../shared/test/unit/self-hosted-servers.test.ts ../shared/test/unit/self-hosted-profile.test.ts ../shared/test/unit/self-hosted-profile-permission.test.ts ../shared/test/unit/self-hosted-credentials.test.ts
   node node_modules/vitest/vitest.mjs run --config ../shared/vitest.config.mjs ../shared/test/unit/speech-remote.test.ts ../shared/test/unit/speech-openai-realtime.test.ts ../shared/test/unit/speech-protocol-safety.test.ts ../shared/test/unit/speech-engine-remote.test.ts ../shared/test/unit/speech-owner.test.ts ../shared/test/unit/speech-usage-owner.test.ts
   pnpm build:shared
   ```

   按改动再覆盖 `desktop-ipc`、凭据维护、语音设置／地域、模型偏好、资料警告和存储测试；相关项完成后执行本机完整 unit。以上不是完整测试成绩或已执行声明。不要用 `pnpm test -- ...` 让选项失效跑错范围，也不能把 Windows focused 通过当作 Mac 原生通过。

   发行接续另保留 `profile-import-removal.test.ts` 的资料迁移上限及 `interview-recording.test.ts` 的设备时钟负漂移用例。并发负载下若触发测试超时，先在低负载、单 worker 下独立复核，分开判断业务断言、后台清理和执行资源；不能仅延长生产期限或放宽上限／同步断言。Windows 的隔离复核不能替代 Mac 本机执行，测试成绩不写入交接。

3. **共享 GUI、原生安全输入和平台行为。** 使用当前构建与 TEMP owner profile；先做新功能定向，再做设置重组、统一规范及旧服务回归，避免同一桌面并行操作。

   ```sh
   node ../shared/test/scripts/provider-ui-smoke.mjs --servers
   node ../shared/test/scripts/provider-ui-smoke.mjs --speech-api
   node ../shared/test/scripts/provider-ui-smoke.mjs --speech-save-error
   node ../shared/test/scripts/provider-ui-smoke.mjs --profile-warning
   node ../shared/test/scripts/provider-ui-smoke.mjs --scrollbars
   node ../shared/test/scripts/mobile-ui-smoke.mjs --scrollbars
   node ../shared/test/scripts/mobile-bundle-smoke.mjs
   pnpm test:icons
   ```

   这些共享脚本如仍存在平台专属假设，应在 Mac 按真实 DOM／受控平台接口补等效断言；不得删除焦点／几何／取消断言或改成未命中的 selector。原生安全框从 `macos/test/scripts/api-key-dialog-smoke.mjs`、`macos/test/fixtures/secure-input-probe.mm` 接续，覆盖 M04–M05。主窗口、浮窗、快捷键说明和原生点击区仍需本机验证。

   本轮界面重组后的夹具假设也须同步，不能用旧 selector 误判产品后整页回退：

   - `ui-ux-smoke.mjs`：浮窗复制成功只有勾；成功播报查 `.sr-only[role=status]`，可见的 `.floating-answer-copy-feedback` 仅对应真实失败。
   - `composer-smoke.mjs` 和 `chat-progress-smoke.mjs`：用户／助手复制按钮为 26×26 正圆，图标保留可访问名称。失败消息的重试按钮高 36px、字号 14px，与复制按钮垂直居中，间距 8px。
   - `language-smoke.mjs`：宽／窄设置分类包含 Speech services，宽屏依次检查 API key／Self-hosted／On-device model；不因检查页签开启真实密钥 helper。
   - `settings-location-smoke.mjs`：音频定位高亮每侧仍至少12px，且与相邻 `cardGap` 一致；对175% DPI浮点量化按1/64 CSSpx比较，不放宽设计间距。
   - `components-ui-smoke.mjs`：语音／知识库通知独立且目的地准确；`ragReady` 后先等待通知退出 hidden 状态，再严格确认已移除，避免把 IPC 与退出动画次序误当遗留通知。下载首笔使用可控 preflight，分别检查下载→检查、检查→5%两段宽度动画的端点、中间帧、范围、单调和完成；源选择 pending 仍显示检查且阻止其他操作，取消／重试保护保留，finally 释放 latch。前景 owner 守卫阻断后的后续步骤不算完成，不绕过守卫继续原生悬停。
   - `components-panel-download.test.tsx`：选中组件的 pending／checking 桥接共用 DownloadButton，覆盖 download／verify／ready、cancel／error，不允许预检间隙闪回未下载或重新启用操作。
   - `interview-chrome-smoke.mjs` 与 `web-materials-smoke.mjs` 分别核对面试浮窗和预览中的 16px 发送箭头，继续测量圆形按钮外框、位置及点击区域。Mac 的同类测试应使用同一图标尺寸。
   - `web-materials-smoke.mjs` 的悬停背景按当前前景色的 13% 独立计算预期。在两种强调色下分别核对实际填充、前景和胶囊边缘，避免把旧固定灰色作为 Mac 对齐目标。
   - `ui-material-refinement-smoke.mjs` 中的面试记录搜索框按 `AGENTS.md` 的控件高度 36px 验收，保留左内边距 20px，并验证点击清除按钮的中心能够清空搜索内容。
   - `history-branding-smoke.mjs` 按记录面板两侧可见边界的中点检查空状态居中。两侧都预留滚动槽时，用 `clientWidth / 2` 加外框左缘会漏算左槽。Mac 在滚动条显示和隐藏状态下均需保留原居中容差。
   - `interview-screenshot-smoke.mjs` 按 16px 图标验收截图按钮。图标变窄后仍按原总宽预算检查两侧留白，同时测量按钮高度、左右对称和横向溢出。
   - Windows 的 `interview-access-smoke.mjs` 读取五个 SVG `rect` 的实际几何尺寸。Mac 验收同一波纹时，检查每根宽 2px、圆角半径 1px、各间距相等、整体在 14px 槽内居中。共享 `interview-ux-smoke.mjs` 在减少动态效果场景先确认五根实际线条都存在，再逐根检查动画已停用。旧的 HTML 选择器会得到空集合，使逐项检查直接通过。
   - `api-interactive-preview.mjs`：服务商标识的手工 Enter 子场景先等待语音就绪，并仅在该合成场景关闭自动回答、等待发送可用，避免50ms合成转写先触发生成后因 busy 拒绝手工提交。四家服务标识、历史、Enter和owner生命周期断言保留；不改变正式产品的自动回答行为。
   - `account-transfer-smoke.mjs` 逐帧核对迁移错误弹窗退场时的文字布局。比较 Chromium 测量值时按 1/64 CSS 像素归一化宽度与文字范围尺寸，字体、行高、行数和各帧布局仍需一致。
   - `cloud-account-smoke.mjs` 按本版设置中的八个分类及其顺序核对账户入口。警告行的间距测量到可见文字的边缘，段落自身的上内边距也计入留白。`free-service-smoke.mjs` 在前两行完整可见时，按 CSS 像素比较第三行的实际可见高度与行高的 40%～60%，仅容许 1/64 CSS 像素的布局量化误差。

   原生脚本的失败诊断只能记录无秘密的状态；增加诊断不等于修复键盘问题，失败不得计作通过。Mac 按 M04–M05 的实际 AppKit 路径验收，不复制 Windows 对 HWND／WinForms 的命中假设。

4. **语音、资料与 RAG 功能。** 合成 WebSocket 单测之外，用可用的隔离真实服务器经当前应用 backend 检查配置、模型目录／手填验证、普通／多轮聊天、文档附件、取消／切换、只读背景和本机用量；不取代真实云 API 授权账户。语音用固定公开音频，验证两源隔离、连续片段、静音／暂停／结束尾句、失败／重连及退出释放；本轮测试不采物理音频。若需检验采集设备或权限，单列本机授权范围与尚未覆盖部分。

   RAG 继续使用本轮新建合成文档，验证导入→索引→检索→引用→替换→删除→重启一致性；含首次索引取消及旧资料迁移。入口 `knowledge-smoke.mjs`、`knowledge-host-smoke.mjs`、`knowledge-removal-smoke.mjs`、`rag-core-smoke.mjs`、`rag-ui-smoke.mjs`。保留模型、阈值、检索参数；不把历史 `rag-unseen`／colloquial／oral 准确率样本当本轮验收，也不因本轮跳过准确率删除有历史消费者的夹具。

5. **正式签名、安装、升级与更新。** 先完成物理解包闭包，再按 `macos/docs/TEST_GUEST.md`、`macos/docs/UPDATES.md` 和平台脚本构建签名包。既有 `macos/test/scripts/package-guest-smoke.mjs` 支持安装／运行／升级分支及显式 TEMP Tart owner 输入；不能随意挂载活跃用户 VM。增加固定 1.3.6 基线后执行该版本升级，不以当前重新构建的旧版本代替正式原件。

   验签后的安装应用须实测：新远程 worker、独立 VAD、无本机 ASR、退出资源；从正式1.3.6 ZIP替换及增量更新，保留旧版索引 revision／资料／组件；签名缓存 offer、错误资产／错误身份拒绝、取消及完整包回退。正常产品启动和隔离注入验收分开，正式应用没有测试入口。原签名指纹及私钥位置遵守 AGENTS，缺失／错配失败，不轮换、不生成、不回退 ad-hoc。

## 七、待办、边界与发行

| 项目 | 接续要求 |
|---|---|
| Mac 平台差异 | M01–M10 均需本机核对并完成必要适配；重点是共享 Fluent 入口、可选原生焦点、实际 worker 物理解包闭包、正式1.3.6升级及多产物临时目录消费者。Mac 开发、原生和签名包验证分层，不由 Windows 代验。 |
| 真实云服务 | 真实 vLLM、OpenAI、百炼、火山授权账户仍待验证；不要把合成 socket 或 WSL 三服结果称作云服务授权成功。只能在用户当轮明确允许的账户／凭据范围操作。 |
| 模型内容质量 | 不对 `qwen2.5:1.5b` 或其他低能力模型做名称／参数量特判，不改现有提示词／模型求通过。资料提案由用户校对并确认保存；无法遵循协议有可见降级，用户可按服务器关闭提案。固定轻量语音对极短语气词的误识别仍是已知模型边界。 |
| 资料传递证据 | 可用合成 payload 排除本轮客户端漏传；无服务端日志不能追溯旧当轮或宣称服务端解析、模型理解必然正确。原始简历附件与已保存背景分开说明。 |
| 官网公告 | `shared/docs/ANNOUNCEMENTS.md` 的欢迎公告须在另一台电脑的 EdgeOne Pages `voxcue-website` 发布并核对 `/app/announcements.json`；不在桌面仓库偷偷新增部署产物或本机发布。 |
| 历史云竞态 | 云端0.6.1跨设备并发新增截图引用与删除的既有竞态保留，见 `WINDOWS_1.3.0_HANDOFF.md`。未在本轮修复，不因桌面回归通过宣称已消除。 |
| Windows 发行与 Mac 接续位置 | Windows 安装器、blockmap 与 `latest.yml` 已在 GitHub 和 CNB 的 `v1.5.0` 发布；CNB 公开索引提交 `c9bb2966` 仍将 macOS 指向 1.3.6。Mac 本机验收后将 Mac 原件补入同一版，并在索引保留三个 Windows 附件。Windows 的 Microsoft Store Submission 15 已提交 2.5.0.0 x64 和重新实拍的中英文商品图。 |
| 用户隐私说明 | 双语 `README.md`／`README.en.md` 已移除“语音识别都会在本机运行”的旧描述，明确本机模型本地转写、远程 API／服务器会接收所选音频；AI 资料及附件发送到所选服务。Mac 沿用同一说明，不能只同步功能而保留相反的隐私承诺。 |
| 发行资产 | 两端按本机完成后，按当轮授权上传 GitHub `NCFXZ/VoxCue` 和 CNB `voxcue-release/voxcue-release`。Mac DMG／ZIP／增量计划／清单按现有格式，两个源原始字节、文件名、签名、摘要完全相同；先核验匿名下载与附件完整，再改 CNB `main/releases.json`，保留另一平台和历史版本。 |
| 更新与组件镜像 | 出口IP中国大陆用CNB，其余GitHub，不按语言／时区或要求登录分流；客户端不带仓库令牌。组件仍为现用固定 `models-v1.0.0`，模型／索引／对齐／运行时及全部现用分卷按固定摘要／许可证镜像；不只发布客户端包。保留旧增量所需资产和完整下载回退。 |

`PROGRESS.md` 的待办与本清单按下表接续；根进度更新发行状态时，仍保留尚未完成的本机／真实账户边界，不把历史状态当作新任务结果。

| PROGRESS 来源项 | 本文映射与完成条件 |
|---|---|
| 自建／语音服务待办：真实 vLLM、OpenAI、百炼、火山授权账户 | L01–L09、S01–S10及本节“真实云服务”；本机 WSL／合成测试只能覆盖相应逻辑，真实授权账户单列验收。 |
| 自建／语音服务待办：低能力模型和资料提案准确性边界 | L05–L09及本节“模型内容质量”“资料传递证据”；不改特定模型提示词求通过，开关和严格失败／降级行为保持。 |
| Mac 待办：生成配置、共享 Fluent、旧 SF 消费者及测试迁移 | M01–M03、U10–U12；按实际导出和动态消费者迁移，开发、移动及签名包本机核对。 |
| Mac 待办：可选焦点、原生输入颜色、设置重组和语音回归 | M04–M08、U01–U19及第六节；原生 Enter／Tab、主题、DPI、远程无本机 ASR、退出均有本机证据。 |
| 发行接续：最终源码重新构建／验包、1.3.6升级、剩余UI与两组超时复核 | M07–M10、第六节；复核 `profile-import-removal`／`interview-recording` 的低负载条件，保留严格断言，最终包与源码一致。Windows EXE／APPX流程由 Windows 完成；Mac 独立签名包、ZIP／增量及UI验收。 |
| 发行状态：1.3.3／1.3.5／1.3.6正式恢复原件和另一平台记录 | M09及本节“旧发行状态”“发行资产”“更新与组件镜像”；保护原件与身份，区分上传、认证和上线，不重复提交另一平台资产。 |
| 官网公告待另一台电脑的 EdgeOne Pages 项目部署 | 本节“官网公告”；不由桌面源码提交替代站点发布。 |
| 已知轻量语音极短语气词及历史云截图并发竞态 | 本节“模型内容质量”“历史云竞态”；明确已知边界，不把本轮桌面验收当修复证明。 |

## 八、清理审计与源码索引

发行前 Windows 清理审计依据源码的静态引用、动态入口、构建与测试消费者；不能只因文件名带 `temp`、旧版本号或不在菜单里就删除。`shared/test/temp.ts` 是仍被账户归档、组件等测试导入的 owner 临时目录 helper；`shared/src/services/mock.ts` 有显式隔离消费者；共享锁文件及历史测试／升级基线继续保留。Vitest 同时收录平台和共享 `test/{unit,renderer}/**/*.test.{ts,tsx}`，因此不要求每个 unit 文件再有一条 package script。

脚本消费者还包括 `functional-suite.mjs`、`windows-suite.mjs` 按短名称动态拼接的 `*-smoke.mjs`，以及省略扩展名的 TypeScript fixture 导入；未找到完整文件名字面值不等于失效。`interview-badge-layout`、`shortcut-settings`、`utility-retirement`、Windows `account-network`／`screenshot-monitor` 和 `fixtures/codex-access.ts` 均有这类真实消费者，继续保留。

确认退役的共享图形消费者已迁移到统一 `icons.tsx`：旧 `components/LoginIcon.tsx`、`LogoutIcon.tsx` 与 `assets/github.svg` 已移除，相关导入／README随之同步，不恢复重复实现。没有为凑清理数量删除功能；已忽略的依赖、模型、公共认证缓存、固定工具、当前构建、签名／更新身份、全部发行与恢复资产和历史明确跳过目录继续保护。Windows 发行／安装暂存可能仍有实际消费者，本清单不授权 Mac 或后来清理脚本删除。接续者本机改动、仍有恢复用途的 `refs/backup/settings-layout-2026-11-29` 和现用素材同样保护。

未使用声明审计另移除两个无消费者的实例字段：`SpeechEngine` 的 `directory`、`VolcengineStream` 的 `access` 仍保留为构造参数并按原逻辑使用，仅不再以参数属性存到实例；不改请求／音频／模型行为。接续若在 Mac 看到旧字段，不需要另外恢复。只读扫描没有据此批量删除测试或构建文件。

英文服务品牌统一使用 `Volcengine`，与本版更新说明和图形名称一致；已撤回的机械示例值拦截及其专用翻译不再保留。既有资料协议提示词、模型参数和严格解析规则不因此改变。

新功能主要源码入口：

- **契约与协调**：`shared/electron/contracts/{selfHostedServers,speechApi,chat,speech,speechSettings,presentation,desktop}.ts`、`application/{selfHostedServers,speechApiKeys,speech,credentialMaintenance}.ts`、`accountProfile.ts`、`main.ts`、`preload.ts` 及受控 IPC。
- **后台**：`backend/selfHosted/{store,service,transcription}.ts`、`backend/speech/{remote,usage,engine,controller,recognizer,recognizer-worker,worker,host,models}.ts`、`backend/api/{credentials,messages,deepseekProfile,service}.ts`、`backend/boundedJson.ts`。
- **Renderer**：`SelfHostedServerDialog.tsx`、`SelfHostedServerPanel.tsx`、`SpeechServicePanel.tsx`、`SpeechModelSettings.tsx`、`SecretField.tsx`、`ServiceLabel.tsx`、`useSecretPrompt.ts`、`useInterviewServiceSummary.ts`、对应 services／stores、`components/ui/confirm-delete-button.tsx`、`contracts/uiMessages.ts`。
- **视觉及移动**：`src/styles.css`、`platform/webMaterials.{ts,css}`、`lib/scrollbarGeometry.ts`、`lib/scrollbarGutters.css`、`components/ui/dropdown-motion.ts`、`mobile/{main.tsx,styles.css}`；通用图标仍统一由 `components/icons` 导入。
- **新测试**：`self-hosted-*`、`speech-remote*`、`speech-openai-realtime`、`speech-protocol-safety`、`speech-engine-remote`、`speech-owner`、`speech-recognizer`、`speech-usage*`、`speech-api-key-models`、`speech-service-ui`、`speech-model-settings-owner`、`main-connection-guards`、`profile-warning-storage`、`preparation-warning-ui`、`secret-prompt-tab`、`copy-actions-ui`、`components-panel-download`、`interview-service-summary`。具体文件以 `v1.5.0` 标签的 `shared/test/unit/` 为准，旧通用测试同样参与回归。

后续若发现确实无消费者的文件，先形成精确候选、确认实际绝对路径／重定向／占用及恢复边界，再最小删除；不执行整库 clean／reset、不清理未知 TEMP 或别人的活跃测试。每组测试在退出／失败／取消时关闭自己的进程并清理 owner TEMP，不把测试成绩、截图或报告写入本清单。
