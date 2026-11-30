# VoxCue 当前进度

## 当前版本与范围

- Windows 1.5.2 已在 [GitHub](https://github.com/NCFXZ/VoxCue/releases/tag/v1.5.2) 和 [CNB](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.5.2) 发布，源码标签指向 `5fd7b58`。Microsoft Store 2.5.2.0 已提交，Submission 16 已进入认证流程。自建 AI 服务器与语音「按句上传」的地址占位符改为 `https://主机:端口/v1`，英文为 `https://host:port/v1`。详见[双语更新日志](shared/docs/1.5.2_UPDATE.md)和 [macOS 1.5.2 逐项交接](shared/docs/MACOS_1.5.2_HANDOFF.md)，其中包含更新窗口不透明度调至 20% 的 Mac 本机任务。
- GitHub 已将 1.5.0 和 1.5.1 的发行撤回为草稿。CNB 已删除这两个发行并更新 `main/releases.json`。公开下载的最新完整 Mac 版本暂为 1.3.6。已装 1.5.1 的 Mac 等待下一版更新。Windows 1.5.0 在本地保有升级基线时使用差分，缺少旧 blockmap 时使用经签名清单校验的全量更新。发行机在 `windows/release/1.5.2/` 保留本次 Windows 原件。
- 发行回归修复了两个更新缓存问题：安装前再次验证发现文件失效时，可在当前窗口重新下载；新版运行后按下载记录和摘要回收自己的已安装 EXE，保留差分基线与用户替换件。Windows 入口为 `update-cache.test.ts` 和实际安装包的差分／全量回退验收。共享账号、注销及迁移集成已统一使用服务端 0.7.0 的发布源码；语音长稳在识别线程就绪后开始按实时节拍送入公开样本。
- 自建 AI 与语音服务器弹窗滚动时，原生令牌输入框按字段实际可见区域裁剪，缩放后仍可操作页脚按钮，滚回可继续编辑草稿。定向入口为 `api-key-dialog-native.mjs --server --zoom=2`。Mac 的 AppKit 适配和验收见交接第 22 项。
- Windows 1.5.1 基线已对齐 macOS `v1.5.1`。当前联调以私有 VoxCue-server `0.7.0`（SQLite schema 14）为服务端，沿用已发布的 macOS v2/v3 契约。设置 `VOXCUE_TEST_SERVER_ROOT` 指向新版服务端，从 `windows/` 执行 `node ../shared/test/scripts/telemetry-v3-http-smoke.mjs` 可核对实际 HTTP 回执、离线事件归属、重复投递及后台汇总。管理前端接续见服务端根目录的 `ADMIN_FRONTEND_0.7.0_HANDOFF.md`。
- Windows 原生卸载器先完整枚举两棵数据目录，再按用户选择清理。NTFS 权限、枚举中断及 junction 的隔离入口为 `windows/test/scripts/installer-data-smoke.mjs`。浮窗展开尺寸沿用共享 1060 × 686。两种正式包的隔离升级以 Windows 1.5.0 为基线，入口为 `store-sandbox-smoke.mjs --nsis-upgrade-1.5.0` 和 `--appx-upgrade-1.5.0`。Mac 1.5.1 的正式 DMG、ZIP、清单和增量计划保存在发行机的 `windows/release/1.5.1/macos-arm64/`。
- Windows 更新驱动使用实际缓存恢复、差分及全量传输路径填写 v3 下载方式，只有差分尝试后的全量传输计入 `full_fallback`。NSIS 更新器接受安装后发出 `before-quit-for-update`，此时记录安装交接，下次启动独立记录实际运行版本。中断下载按文件身份清理，遇到同名的既有安装包或临时文件时保留原件。定向入口为 `update-cache.test.ts`、`updates-native-smoke.mjs` 和 `updates-differential-smoke.mjs`。
- macOS arm64 的 1.5.1 源码基线是 `d82975d`，该版增量升级基线是 1.3.6，共享功能与发行文案源自 Windows `v1.5.0`（`3465ba8`）。
- macOS 1.5.1 兼容已发布的 v2 统计协议，面试、Copilot 实际调用与失败次数、语音检查点、发送分钟和目标版本更新漏斗统一为 v3。两个版本独立协商、排队与重试。凭据暂不可用时按原归属和发生时间补传。验证入口为 `telemetry.test.ts`、`telemetry-ai.test.ts`、`speech-measurements.test.ts`、`copilot.test.ts` 和 `telemetry-v3-http-smoke.mjs`。
  - 私有 VoxCue-server 0.7.0 已上线，发布源码为 `9ba1950`。离线 GeoIP 和独立安全证据归档按服务端部署启用。账号归属和 v2/v3 双协议的约定见[服务端适配交接](shared/docs/TELEMETRY_V3_SERVER_HANDOFF.md)。
  - 删除账号时等待在途的相关原子写入，并清理强制退出留下的队列、票据和会话临时文件。Windows 独占句柄释放后的重试、两个账号在 v2/v3 队列中的数据隔离，使用 `windows/test/scripts/telemetry-queue-native-smoke.mjs` 复核。

- macOS 1.5.1 本轮在 `main` 对齐共享正式标签 `3465ba8`，范围包括生成清单、共享图标、原生安全输入、语音 worker、1.3.6 升级夹具及合成数据回归。正式包验收入口与升级资料覆盖范围见 [Mac 隔离测试说明](macos/docs/TEST_GUEST.md)。
  - 自建服务器变更接收方时需重新提供或清除令牌。外观设置的 IPC 统一核对活动窗口和主框架。展开面试浮窗底部多留 4 个逻辑像素，默认保留约两条半提示。面试期间可从浮窗回答打开普通网页链接，调用仅接受活动浮窗或主窗口的主框架。
  - 主窗口四边四角提供方向光标反馈；AppKit 处理原生标题栏和窗口拖动，内容区恢复各控件自身的光标。模型列表区分正在读取、暂时无法验证和已确认缺失，保留现有请求超时。
  - Mac 旧更新缓存依据持久化文件身份清理；签名工具通过私有输入传递临时钥匙串解锁参数，Sparkle 消费固定归档在独占目录中展开的可信字节。
  - 本机手动测试入口为 [macos/VoxCue.app](macos/VoxCue.app)，已用当前工作区和项目固定签名构建为 1.5.1。
  - AI 和语音设置的自建服务器复用知识库资料行增删动画，新增在表单退场后展开。`provider-ui-smoke.mjs --server-list-motion` 验证两个入口，`--servers --interactive` 打开可手动增删的离线模拟窗口。
  - Mac 桌面和移动端使用共享图标入口。原生令牌框保留名称或令牌的初始焦点，按活动请求报告焦点与提交，并按当前主题绘制。入口为 `icons-smoke.mjs`、`api-key-field-smoke.mjs` 和 `api-key-dialog-smoke.mjs`。
  - 音频构建准备独立 Silero，系统权限说明区分本机转写与远程音频去向。打包及 ASAR 音频夹具核对物理解包依赖，`echo-cancellation-smoke.mjs --runtime-bundle` 使用本机合成 HTTP／WebSocket 服务。
  - 自建服务器的资料开关按当前字体的标签留白对齐，英文面试浮窗在默认宽度保留单行状态标签。共享界面入口为 `provider-ui-smoke.mjs` 的 `--servers`、`--speech-api`、`--speech-save-error`、`--profile-warning`、`--scrollbars` 和 `--interview-close`，以及 `mobile-ui-smoke.mjs --scrollbars`、`language-smoke.mjs` 和 `interview-badge-layout-smoke.mjs`。升级基线与执行方法见 [Mac 正式包隔离验收](macos/docs/TEST_GUEST.md)。

- Windows 桌面 1.5.0 和 Store 2.5.0.0 作为本次 Windows 升级验收基线。macOS 1.5.2 从已发布的 Mac 1.5.1 继续适配。
- 本版的[中英文更新说明](shared/docs/1.5.1_UPDATE.md)用于发行渠道。[相对 Windows 1.5.0 的差异与本机验收](shared/docs/WINDOWS_1.5.1_HANDOFF.md)供 Windows 接续。[macOS 1.3.6 → 1.5.0 逐项交接](shared/docs/MACOS_1.5.0_HANDOFF.md)列出共享功能、界面变化、本轮修复及 Mac 本机待办。
- macOS 1.3.6 已完成本机回归、最终签名包安装／升级验收，并将原始 DMG、ZIP、增量计划和清单发布到 GitHub `NCFXZ/VoxCue` 与 CNB 的现有 `v1.3.6`；CNB `main/releases.json` 已在附件完整并核验后同步。源码已推送 `main`，本轮 Mac 实现提交为 `6615878`；现有版本标签、Windows 资产及更新说明内容保持，不另设平台发行。
- Mac 原生密钥字段在主题、字体、位置和布局就绪后显示；补齐真实弹窗、崩溃清理、Google 光学／实际缩放检查与失败诊断，以及资料面板、账号状态异步等待的测试同步。真实 1.3.5 升级基线已登记，区分保留分库 revision 与更早布局重建，并覆盖旧版签名缓存 offer。详细实现与入口见 [Mac 交接](shared/docs/MACOS_1.3.6_HANDOFF.md)。
- 1.3.6 发行收尾已清理 Finder 元数据、无引用构建副本、合成资料及临时镜像配置。现用依赖、认证公共缓存、签名材料及发行恢复基线保留。
- RAG 仅使用本轮新建合成资料验证完整功能，模型、阈值及检索参数保持。真实 Kimi／Gemini 服务组合未使用实际账户密钥验收，物理音频不采样；交付明确这些覆盖边界。
- Windows 1.3.6 已发布到 GitHub 与 CNB，正式源码标签 `v1.3.6` 指向 `6246268`。Microsoft Store 的 Submission 14 已上线。本轮从该版本验证升级，Mac 原生适配交由 Mac 本机执行。

## 自建服务器与语音服务

- 共享桌面弹窗仅在同一次指针操作从遮罩按下并在遮罩点击结束时关闭；从表单内拖选文字到窗外保留当前输入和选区。语音服务器回归入口为 `provider-ui-smoke.mjs --server-list-motion`。
- 语音和知识库缺件提示使用最近一次完成校验的组件清单。首次检查期间保持隐藏，检查完成后分别显示已确认的缺项。回归入口为 `components-notice.test.tsx`。
- 自建语音服务器的实时流式地址示例为 `wss://主机:10095`。输入远端 `ws://` 时在地址下面提示音频将以明文传输，按句上传的远端 `http://` 显示 HTTPS 提示。空地址、加密地址及本机回环地址沿用 macOS 发布行为。中英文与已保存地址由 `speech-service-ui.test.tsx` 覆盖，实际输入和协议切换由 `provider-ui-smoke.mjs --server-list-motion` 覆盖。
- 「关于与更新」的「相关链接」在单行时与「自动下载更新」等高，换行后按内容独立增高。规则见 `AGENTS.md`，回归入口为 `client-update-ui-smoke.mjs`。
- 面试开始前的设备预检和面试浮窗共用 14px 音量指示器。五根线各宽 2px，使用同一设备像素步长居中排列，音量只改变高度。验证入口为 `interview-ux-smoke.mjs`。
- 发行验包发现语音识别线程从物理目录加载远程转写模块。Windows 安装包与商店包补齐 `selfHosted/transcription.js` 与 `boundedJson.js`，两类验包均递归检查知识库进程、语音进程和识别线程的物理依赖。1.3.6 升级采用固定正式 EXE、APPX 与签名清单，Mac 包需验证同等依赖与升级路径。
- 打包工具启动时会清空临时目录。各发行渠道现使用各自的暂存目录，避免同时生成安装包和商店包时互相删除正在复制的文件。

- **审查后修复范围**
  - 接续核对 Claude 最新界面及 `AGENTS.md` 规范，调整准备聊天／浮窗的复制反馈，并解除语音 API／自建服务器对本地转录模型整包的依赖；语音与知识库缺失提示独立显示，语音提示引导至语音服务。以本轮新建合成资料检查个人信息请求链路，保留既有模型与提示词，不读取真实账户资料。
  - 本轮已完成自建服务器与语音 API 的配置、调用、取消、切换及归属复核，修复审查发现的逻辑遗漏，并使用 WSL 中的 Ollama、Whisper 和 FunASR 复测；只验收调用逻辑，不按低性能模型的回答质量调整提示词或协议。
  - 凭据维护的候选密钥校验覆盖所有账户的语音 API 密钥（含百炼独立地域）及自建服务器加密记录；复用既有解析和注入解密接口，损坏、目的地不匹配或路径重定向时保留历史系统凭据。对应入口为 `api-credentials.test.ts`、`self-hosted-credentials.test.ts` 与 `credential-maintenance-application.test.ts`。
  - 火山结果／错误帧的声明长度须与实际剩余负载一致，截短或额外字节均按协议异常结束，保留序号、压缩和正常终态处理；回归入口为 `speech-protocol-safety.test.ts`。
  - 采用最小改动修复语音密钥保存、异步识别的自动回答／切换／尾句等待、FunASR 终态与流资源释放、语音服务器删除保护、模型偏好和校验，以及按协议检查连接状态。
  - 语音密钥操作由 application 层保持互斥，保存前只复核账户及面试状态；删除服务器先读取已保存类型并复核归属，再应用相应保护。
  - 远程识别等待期间限制确认进度与安全交接；迟到旧句保留文本但不重启后续句的静音期限。逐源取消与有界积压保留，单句 30 秒期限包含排队，远程暂停／停止尾段预算为 35 秒。
  - FunASR 区分在线结果、离线修正与异常关闭，流完成后释放监听与缓冲；连接状态按 WebSocket 握手或无音频 HTTP 探测检查。自建 LLM 模型名与目录／请求共用校验，准备与面试模型偏好均保留自建服务。
  - 启动／切换识别绑定可取消操作及账户归属，取凭据、进程初始化与实际分发前均复核；关闭、暂停、停止及重连撤销旧操作。识别器明确的忙状态不能被缺失进度覆盖。
  - 空终稿撤回对应临时草稿，不进入提问；单句失败按片段 ID 退役，保留较新句及独立音源，真实音频断点仍隔断整源。临时片段删除后仍保持持久化位置稳定。
  - FunASR 验证与识别使用 `binary` 子协议；协议解析失败只返回固定错误。火山引擎仅忽略无音频校验码，压缩响应限制解压后大小；跨帧累计文本也受字节上限约束。按句上传的响应按字节限流，并共用请求与读取期限。
  - 无关服务器变更保留当前 LLM 回答；编辑当前服务器后同步刷新会话、目录和模型选择。手填模型的「验证并保存」发送一次固定公开提示的最小请求，校验地址、令牌与接口，不依赖模型目录接口。
  - 自建 LLM 最多补充一次资料结构；跟进连续 120 秒没有正文或思考增量才超时，有效输出可持续更久，纯保活不续期。跟进仍无法确认、请求失败或空闲超时，保留正文并将个人信息未修改的警告绑定到该条消息，不当作可靠的 `none`。取消与服务器切换仍中止且不写回迟到数据；DeepSeek 保持原严格失败行为。沿用既有资料协议提示词，移除机械的示例值拦截，资料内容由用户校对并在卡片中确认保存。
  - 每台自建模型服务器可独立关闭资料修改提案，旧记录及新建默认允许；关闭时后台仅把资料作为回答背景，不发送资料提案协议、不请求结构补全、不生成可保存的提案。官方 API 与语音服务不受此设置影响。
  - FunASR 保留提前到达的离线结果；本机收尾后接受明确的无模式空文本结束确认，不将在线分块终态误作整句结束。
  - 服务器选择缓存以版本约束旧列表读回；配置验证绑定提交时的服务器身份。忙保护区分当前服务器更新与真正的服务器切换，无关服务器可独立维护。
  - 删除当前语音服务器成功后才调整语音选择，删除被拒或失败时保留原设置；模型服务器继续遵守先禁用的删除保护。
  - 语音密钥在同一地域、同一服务商的既有模型中验证可用权限，共用一次验证期限，保留实际识别模型选择；火山引擎补齐 `X-Api-Request-Id`，同会话与兼容连接标识共用随机 UUID。
- **本轮 UI 调整**
  - 语音设置的服务器元数据只用于当前语音服务器 ID，切换时清理旧值并丢弃迟到读取；读取失败时使用通用名称，不展示上一台服务器的地址、名称或推断模型。自建服务器表单在验证提交期间锁定待保存字段；按钮及原生 Enter 提交共用按请求 ID 归属的已提交通知，不向 Renderer 传密钥，显示值与提交快照一致。原生令牌框的 Shift+Tab 返回前一个可见可用字段，普通 API 弹窗仍返回关闭按钮。
  - 开始面试弹窗局部标记为不可拖拽，避免顶部关闭按钮在不同窗口尺寸／缩放下被底层工具栏识别成原生拖拽区，保持原布局及关闭逻辑；定向入口为 `provider-ui-smoke.mjs --interview-close`。
  - 自建模型服务器的添加／编辑弹窗在模型字段下提供「允许生成资料修改提案」开关，整组沿用输入框的宽度、底色、边框及圆角，开关与左侧标题及说明的整个文字组垂直居中，上方视觉留白与相邻字段一致。模型服务器展开详情显示该开关已保存的开启／关闭状态。资料降级警告显示于对应回答正文后、复制和时间之前，沿用浅深主题的黄色 `--warning`，后台完成、切换会话及重载后仍归属原消息；真正的失败仍使用红色错误提示。自建服务警告末尾用短引导与自然换行的「服务器设置」文字链接，按回答携带的服务器 ID 打开对应编辑窗口并定位开关，不自动切换服务或改值；服务器已移除时留在列表提示。
  - 自建模型资料开关的定位高亮仅在开关所在圆角框内变色，沿用既有提示动效及辅助功能降级，外侧留白不着色。
  - 语音 API 复用 AI 服务的点击展开方式，展示密钥输入／更换与固定官方密钥、账单入口；用量卡保留右上角「刷新」，与 AI 用量和服务器状态卡共用标题行、按钮及间距。
  - AI／语音 API 的「输入 API 密钥」与「更换密钥」共用 14px 编辑图标；自建模型／语音服务器详情中的重复编辑入口合并为底部右侧唯一的「编辑服务器」文字按钮（14px 图标），同一行左侧显示访问令牌状态并保留独立移除令牌确认，沿用 API 的布局。地址、协议和模型资料提案状态在上方只读展示，状态卡统一称「服务器状态」。
  - 开始面试摘要在使用自建 LLM 时以服务器名称代替用量不可用提示；远程语音 API 显示服务商加 API，自建语音显示服务器名称，两者均不展示本机推理设备。本机语音模型标签及设备、官方 AI 服务的用量／余额展示保持原逻辑；服务器名称只查询公开元数据并隔离迟到结果。
  - 已添加的自建服务器使用 Fluent Server 图标，添加入口使用 Server Link 图标，AI 与语音服务共用。
  - 自建服务器默认聚焦名称，令牌框保留安全原生输入及双向焦点同步；沿用共享底色／边框，焦点通知绑定当前请求，原生失焦命令仅在 Windows 执行。
  - 自建服务器的令牌行提供独立「移除令牌」确认操作，沿用行内文字操作样式；切换确认时图标固定，文案同步交叉淡化以消除空窗，两态悬停均显示下划线。保留服务器、地址和选择，移除仅更新本机加密记录，不依赖服务器在线。百炼地域行不绘制分隔线，去掉普通设置行的额外高度与上下内边距，沿用 API 展开区的紧凑间距。
  - 协议说明改为简洁正式文案，示例地址移入地址栏占位文字，并同步英文；说明文字随协议直接更新，不使用动画。令牌与模型字段共用普通块布局，间距置于折叠区域外，消除负边距导致的收缩提前停顿；沿用非线性折叠与原生输入框实时定位。移除火山引擎额外的控制台提示。禁用远程语音时按已安装组件恢复可用的本机模型。
  - 服务器弹窗沿用个人信息的稳定滚动条预留与右侧留白补偿，滚动条显隐不改变字段宽度，未滚动时左右留白一致；固定标题区的占位高度，溢出分隔线仅绘制，不让滚动状态切换打断高度过渡。
  - 桌面与移动界面的纵向滚动区共用滚动条占位规则，覆盖对话框、设置、聊天／面试、记录、列表、下拉和多行输入。已有测量补偿的面板保留单侧预留，居中阅读区使用对称预留；模型目录只由实际滚动层预留，裁切层与纯横向内容不额外占位。
  - 滚动条占位按实际尺寸从既有留白消化，常态下保留原菜单胶囊、侧栏、浮窗、阅读列与文本输入区的边距、宽度和居中上限；嵌套提示与录音列表沿用原留白，记录区仅纵向滚动。普通菜单在入场测量前先同步占位，模型菜单保留原实现。设置关闭按钮与分类图标共用横向几何参数，窄屏同步对齐。
  - 弹窗标题区统一边距：设置关闭按钮的上边距等于其左边距（桌面 14px、窄屏 6px），分类标题与其同高并垂直居中，分类列表与首行内容对齐。其他弹窗右上角按钮距上、右 14px，标题上边距 14px 并与按钮居中；标题左边距、正文及底部按钮为 24px（截图查看器不再单独使用 20px）；出现分隔线时标题到分隔线 14px；弹窗与设置的关闭图标均为 16px（截图查看器原生点击检查同步）。服务器弹窗表单的上边距恢复为 0。`typography-smoke`、`profile-selection-smoke` 的弹窗边距断言已同步。整套桌面 UI 规范（字号、图标、尺寸、间距、材质、动画及降级）已写入 `AGENTS.md`。
  - 按该规范统一共享界面：图标只用 18（侧栏导航、设置分类、列表行首、服务商标识）、16（所有按钮含纯图标与关闭按钮、菜单、标题）、14（紧凑按钮、次要文字、勾选）及插画尺寸，面试窗口预览与实际工具栏一致，删除确认按钮的图标默认按按钮类型取值，仅 12px 操作行传 `iconSize={14}`；字号全部改用变量并新增 `--type-display`（登录页主标题、配对码），Markdown 加粗为 600；圆角改用变量并新增 `--radius-small: 6px`，个人信息／回答面板、拖放提示改为卡片 20，登录页按钮改为胶囊；零散过渡改用动画变量，录音播放器 340ms 改为 240ms；展开开关 28px 改为 26px。相关 smoke 的图标尺寸断言已同步。
  - 规范复查：行高全部改用 `--line-*`（12px 文字补 1.6，单行控件 1.4），去掉继承正文 1.75 的情况；修正未定义的 `--type-caption` 回退；复制、清除、代码块、通知关闭等 24／28px 按钮改为 26，记录搜索框 44px 改为 36；字面颜色和阴影收进令牌（新增 `--success`、`--on-fill`、`--thumb-fill`、`--chart-*`、`--backdrop`、`--selection`、`--shadow-thumb`、`--image-control-*`），头像、本机提示、时间轴点和打字光标改用中性色或强调色，未定义的 `--destructive` 改为 `--danger`。`typography-smoke` 的菜单滚动层与记录列溢出检查已按借用滚动槽的现行设计更新；界面回归入口为 `typography-smoke`、`ui-alignment-smoke`、`provider-ui-smoke --scrollbars`。
- **设置布局重组**
  - 分类改为账号、通用、面试设置、快捷键、AI 服务、语音服务、本地组件、关于与更新。账号页分「云同步」（「立即同步」与「刷新容量」同在容量卡标题行，正在同步／同步错误显示在标题行下方，资料冲突与同步失败行紧随容量卡、位于各类同步开关之上）与「资料管理」（迁移、导出、删除账号）；面试设置依次为面试方式、音频设备、模型设置、权限与连接（屏幕捕获、远程连接）、显示设置；语音服务「本机模型」页签直接列出语音识别组件的下载／删除，本地组件页保留全部组件；关于页把版本、更新状态与检查更新合为首行，更新日志、GitHub 仓库及两项许可合为「相关链接」，GitHub 图标资源随之删除；「关于与更新」分类换用圆圈信息图标。面试中设置面板标题统一为「音频设备／模型设置／显示设置」，组件卡片分组标题改为 15px/600。按「分隔线上下到最近内容留白相等」统一：普通设置行去掉 72px 最小行高，改由内边距 16 决定高度；账号与面试设置的小节标题距上方分隔线约 18，面试方式、远程连接等小节末尾内容与语音识别组上下同取约 18；ChatGPT 用量卡底部内边距由 18 改为 14。麦克风设备提示改为从行标签左缘起横跨整行。设置行标签补上控件行高 1.4（原继承正文 1.75）。全部界面按同一规则核对（登录三种模式、聊天与回答、资料提案待保存／已保存、个人信息收起／展开／有资料、开始面试、面试浮窗与快捷键说明及面试中设置、面试记录列表／详情／重命名／导出录音、知识库列表／详情／创建、设置宽窄两种窗口及各页签与展开态、服务器／API 密钥／删除账号／数据迁移／连接设备／退出登录弹窗、同步各状态与冲突／失败弹窗、组件缺失提示、菜单、移动端欢迎／配对／已连接／设置），需特殊状态才出现的提示与弹窗按样式确认无单边分隔线。据此修正（同时核对上下对称与同一界面同级分隔线是否一致）：面试中设置「面试方式」下方与音频设备上方由 7／6 改为 18，远程连接下边距 18；面试记录元信息分隔线上下由 24／28 改为 17／20；开始面试底部说明下边距 14；个人信息展开节尾与基本信息末项各补 6；面试记录「面试转录」标题下边距 19、带回答链接的转写行下边距 15；连接设备弹窗教程区上边距 19；API 展开详情下边距 16；语音服务本机模型下的组件卡上边距 18；资料冲突弹窗后续分组上边距 12；已保存提案的结果说明上边距 9、技能行上边距 12；移动端断开区上边距 14 并去掉提示默认上外边距，转写区下边距 14。代码块标题栏与移动端顶栏／输入区属于栏内居中，不按分隔线留白处理；个人信息节尾在带标签标题与纯文字标题之间折中，差值分别为 1.8 与 2.2。本地组件说明精简为：轻量语音识别「支持中英文，资源占用低。」、多语言语音识别「支持30种语言，建议启用硬件加速。」、知识库检索「用于知识库索引与语义检索。」，英文同步。跳转定位目标、设置值与数据不变；规则写入 `AGENTS.md`「设置分组」。
  - 回滚基线：`refs/backup/settings-layout-2026-11-29`（本地 Git 引用，含重组前的 `shared/src`、`shared/test`、`uiMessages.ts`、`AGENTS.md`、`PROGRESS.md`、`THIRD_PARTY_NOTICES.md`）。按文件回滚用 `git restore --source=refs/backup/settings-layout-2026-11-29 -- <路径>`；新增或删除的文件（如 `shared/src/assets/github.svg`）同样可恢复。
  - 接续复核保留新布局及既有后台保护；`shared/test/renderer/stores/components.test.ts` 覆盖本机组件下载、取消、恢复和删除不改写 API／自建服务器选择及持久化。`provider-ui-smoke --speech-api` 同时检查本机页签只列语音组件、原本地组件页保留全部组件、面试“更改”正确回到语音 API，以及新分类顺序与小节标题层级。
  - 语音服务页复用现有提示组件展示面试设置的存储错误，避免启用、禁用或切换地域保存失败时无反馈；失败保留原选择及持久化，成功重试后清错，常态布局保持。回归入口为 `speech-service-ui.test.tsx` 与 `provider-ui-smoke --speech-save-error`，后者仅对合成设置记录注入写失败。
  - 准备聊天的用户与助手复制按钮统一为原高度 26×26 的圆形纯图标，成功只显示勾，保留无障碍名称；浮窗成功仅保留勾与屏幕阅读器播报，底部仍显示真实复制失败。回归入口为复制反馈相关单测、`composer-smoke` 与 `ui-ux-smoke`。
  - 面试语言在简体中文与 English 基础上增加繁體中文、日本語、한국어、Deutsch、Français、Español、Português、Русский，选项始终显示原生名称；保留历史自定义语言与现有资料保存／模型请求链路，界面语言选项保持简体中文／English。
  - 本地组件点击下载后立即显示本次操作的检查状态，贯穿缓存预检与下载源选择，避免“尚未下载”闪回和按钮短暂重新可用；开始传输后衔接真实进度，完成／取消／失败后恢复正常状态。后台文件校验与下载源策略保持，回归入口为 `components-panel-download.test.tsx`。
  - 登录／退出登录共用图标按最终确认图改为开口圆角框与向右箭头，分别表示进入／离开，保留 24×24 SVG 坐标规格，显示按按钮／菜单规范取 16px；共享同一图形封装，取代旧的两套独立图标文件。Mac 通用图标迁移 Fluent UI 的规则与本机待办同步登记，此对图标复用共享参考图形。
  - 语音 API／自建服务器不再要求本机转录组件；准备页预检、启动及重连共用语音来源判断。远程 worker 只校验随应用提供的独立 Silero 分句模型，本机识别仍保留原组件校验。语音与知识库缺失各用独立通知和动效槽，语音入口转向“语音服务”，选用远程识别后隐藏本机语音缺失提示。回归入口为 `speech-remote-components.test.ts`、`components-notice.test.tsx`、组件状态测试与 `components-ui-smoke`；资源边界见 `shared/docs/COMPONENTS.md`。
  - 界面入口：`settings-smoke`、`settings-location-smoke`、`updates-smoke`、`client-update-ui-smoke`、`account-erasure-smoke`、`local-mode-smoke`、`cloud-account-smoke`、`interview-typography-smoke`、`components-ui-smoke`、`chatgpt-single-login-smoke`、`typography-smoke`、`profile-ui-smoke`、`profile-selection-smoke`、`sync-conflict-workspace-smoke`、`history-scroll-smoke`、`history-branding-smoke`、`mobile-ui-smoke`、`provider-ui-smoke --speech-api`；单测入口为 `speech-service-ui.test.tsx`、`cloud-storage-summary.test.tsx`、`ui-language.test.ts`。
- **AI 自建服务器**
  - 支持 OpenAI 兼容接口（GET /models、POST /chat/completions）；手填模型可跳过目录获取。不提供联网搜索和思考强度调整。
  - 地址和令牌保存在 `auth-data/self-hosted.json`，令牌与配置一起经系统加密。
  - 令牌通过原生安全输入框录入（`useSecretPrompt` + `SecretField`，与 API 密钥共用 IPC 会话）。弹窗字段以 draft 同步到主进程。
  - 启用即 AI 服务模式 `self-hosted`。
- **语音识别都由本机 Silero VAD 切句**
  - 自建服务器「按句上传」：每句一次 `POST /audio/transcriptions`。
  - 自建服务器「实时流式」：FunASR runtime 2pass，每句一个 WebSocket 会话。
  - 阿里云百炼：run-task / finish-task 协议，模型 fun-asr-realtime 或 paraformer-realtime-v2。
  - 火山引擎：大模型流式识别的二进制协议，使用新版控制台 X-Api-Key，资源 ID 选择 1.0 或 2.0。
  - OpenAI：Realtime 实时转写，默认模型 `gpt-live-transcribe`；沿用本机 VAD 分句，每句建立一个 WebSocket，输入由 16 kHz 连续重采样为 24 kHz PCM16，配置确认后分块发送，断句提交并按 item ID 匹配中间结果与终稿。两种旧 OpenAI 模型设置统一归一到实时模型，保留已选服务和已存密钥；界面组件及布局沿用现状。
  - 结果按顺序回写，识别失败以 gap 提示。
  - 语音 API 密钥存放在 `auth-data/speech-api-keys/`（复用 `ApiCredentialStore` 的作用域参数）。
  - 百炼可选择北京或新加坡；模型目录、密钥验证与识别共用地域配置，新加坡仅列出 Fun-ASR-Realtime。两地密钥独立加密保存，旧百炼记录继续归北京，不跨地域复用；未启用时也保留地域偏好，切换到尚未配置密钥的地域时退回可用本机模型。
  - 三种语音 API 的展开区复用 AI 服务用量卡，显示本机请求与识别时长并可刷新；本机统计按账户资料、服务商和地域隔离。仅按实际提交到 WebSocket 的 PCM 样本计时，失败或取消保留已提交部分，连接验证不计；内部统计带不可变会话归属，关闭或切换时仍可完成原请求统计，但不向新账户或 Renderer 写回。
  - 选择保存在面试设置（`speechModel` 为 `server` 或 `api`）。主进程在开始或切换时附上地址和密钥，不进入状态事件。
  - 面试设置「语音模型」按当前来源列出模型，显示音频去向，并可点「更改」跳到语音服务。
- **验证入口**
  - 原生关闭区域：`provider-ui-smoke.mjs --interview-close` 以合成账户检查开始面试关闭按钮的 DOM 与本机原生命中，macOS 使用 AppKit，Windows 使用原生窗口命中测试。Windows 键盘及提交状态入口为 `windows/test/scripts/api-key-dialog-native.mjs --server --keyboard-only --zoom=1` 和不带 `--server` 的普通 API 路径，macOS 使用 `api-key-dialog-smoke.mjs`，均使用临时合成助手。
  - 地域与用量：`speech-remote.test.ts`、`desktop-ipc.test.ts`、`interview-settings.test.ts`、`speech-service-ui.test.tsx`；统计持久化、实际音频计量与账户归属分别为 `speech-usage.test.ts`、`speech-remote-usage.test.ts`、`speech-usage-owner.test.ts`。界面定向入口为 `provider-ui-smoke.mjs --speech-api`，核对地域选择、模型筛选、用量卡与浅深主题／高倍缩放；`--servers` 核对自建服务器独立移除令牌及配置保留。
  - 补充回归：`self-hosted-profile.test.ts` 用合成响应覆盖普通问答、明确修改、撤销与多轮、结构缺失／错误、请求失败、合法翻译与附件、持续输出和无输出超时、取消及服务器切换；`self-hosted-profile-permission.test.ts` 验证服务器关闭提案后仍保留问答资料且不生成可保存变更。资料警告的消息归属、保存读取及展示沿用消息与资料存储测试；导航由 `self-hosted-navigation.test.tsx` 覆盖。界面定向入口为 `provider-ui-smoke.mjs --profile-warning`，核对黄色警告的消息位置、浅深主题、高倍缩放、后台完成和重载，以及设置链接与服务器独立开关；附加 `--interactive` 可在独立合成窗口手动体验，关闭主窗口后清理临时资料。`speech-api-key-models.test.ts` 覆盖模型权限、验证总期限和保存前权限复核。服务器选择竞态、删除失败和忙保护沿用自建服务器及主进程保护测试，FunASR 无模式结束确认及火山会话请求头沿用语音协议测试。
  - 单元测试：`self-hosted-servers.test.ts`、`self-hosted-refresh.test.tsx`、`speech-remote.test.ts`（FunASR／阿里云百炼／火山引擎合成 WebSocket 服务）、`speech-openai-realtime.test.ts`（OpenAI 配置确认、24 kHz 音频、中间结果、提交乱序、取消与响应边界）、`speech-protocol-safety.test.ts`、`speech-engine-remote.test.ts`、`speech-owner.test.ts`、`speech-recognizer.test.ts`、`main-connection-guards.test.ts`、`desktop-ipc.test.ts`；模型偏好与自动提问沿用 `api-connection-ui.test.tsx`、`speech-store.test.ts`，语音设置入口为 `speech-service-ui.test.tsx`，旧设置兼容入口为 `interview-settings.test.ts`。
  - 界面入口：`provider-ui-smoke.mjs --scrollbars` 检查主要界面在 100%／200% 下的滚动条占位、原布局对照、菜单留白及关闭图标对齐；移动入口为 `mobile-ui-smoke.mjs --scrollbars`、`mobile-bundle-smoke.mjs`。Windows 原生安全输入框使用 `windows/test/scripts/api-key-dialog-native.mjs --server --zoom=1`、`--speech-server`、`--speech-api`，普通 API 模式检查共用输入流程。`--speech-server --protocol-only --zoom=1.25` 定向检查协议动效、焦点和缩放定位。夹具在系统临时目录编译本轮原生源码，核对 helper 路径与 owner，避免覆盖正在使用的开发实例。
- **待办**
  - 真实 vLLM、OpenAI、阿里云百炼、火山引擎授权账户实测仍待完成。本轮本机复测范围为 WSL Ollama `qwen2.5:1.5b`、Whisper Base Q5 与 FunASR INT8，未采样物理音频，未读取真实密钥。
  - 不针对 `qwen2.5:1.5b` 调整模型或既有资料协议提示词，该模型仅作真实兼容性样本。回答和资料内容的准确性仍取决于模型；用户可按服务器关闭资料提案，开启时须自行校对并在卡片中确认保存。
  - Mac 正式签名包与来宾升级的回归入口使用本机 1.3.6 正式 ZIP 和目标签名清单运行增量／全量回退，在隔离来宾执行 `package-guest-smoke.mjs --from=1.3.6`，核对安装路径的远程转写、资料、待发送附件、快捷键、组件及原分库索引 revision。

## 1.3.6 实现摘要

- API 服务新增 Kimi 与 Gemini，顺序为 OpenAI、Gemini、DeepSeek、Kimi；沿用验证、启禁、更换、移除、模型目录和独立用量流程。Kimi 余额保留两位小数，两家服务均可用于准备聊天和面试回答。
- 准备聊天仅用当前服务商自己的官方搜索，面试不启用联网搜索。Google 官方建议位于用时分割线下方，使用透明、紧凑、浅深色对齐的隔离展示；搜索元数据仅在内存，联网历史文本不进入后续模型上下文。
- 保留 Kimi 严格资料解码及可见恢复、Gemini 3 及以上原生资料 schema、可取消的短重试与搜索额度降级；仅隐藏指定的底部额度提示，保留其他警告及后端状态。
- 动画复用共享参数并支持打断续播；聊天和面试气泡统一为上下 8px、左右 12px。原生 API 密钥框在弹窗入场和主题绘制就绪后显示。
- 清理输入区上方旧简历条、专用动作／样式／翻译，保留原件与同步、导入兼容；Google 预览统一使用实际消费的官方完整 HTML 夹具，移除旧简化展示。
- 修复 Google 子 frame 加载被误判为主页面重载而取消回答等 owner 任务的问题；导航围栏仅接受主帧跨文档事件，保留真实重载、跳转、销毁及原生密钥／快捷键录入／面试启动的取消与清理。
- 面试“快捷键”说明普通隐藏改为复用同场已就绪窗口，避免重开时重建 Renderer 和重复握手；结束、失败及 owner 重载仍销毁，入口为 `interview-shortcuts-smoke.mjs`，Mac 按交接 T18 本机验证。
- 逐条实现、测试修复、退役说明与 Mac 等效工作见 [macOS 1.3.5 → 1.3.6 交接](shared/docs/MACOS_1.3.6_HANDOFF.md)和 [双方联合交接](shared/docs/MOTION_KIMI_GEMINI_HANDOFF.md)。

## 1.3.5 升级与恢复基线

**2026-11-24 · macOS 和 Windows 1.3.5 已在 GitHub 与 CNB 正式发行。** 版本唯一来源为 `shared/package.json`，平台配置分别由本机同步。

- 侧栏、聊天记录、知识库卡片和文档、待发送附件及两个面试输入框采用非线性动画。跨行补位时在行边缘淡出和淡入。知识库详情平滑调整高度，到达上限后文档区滚动，关闭时原地淡出。
- 知识库按库使用独立索引目录和写进程。后台删除可跨重启恢复。由旧共享布局升级时先清理旧生成索引，再从保留的原件按库重建，沿用现有索引进度。现有分库索引继续使用。
- 开始面试时按本场音源预检权限。Mac 在首次使用时请求系统授权，拒绝后可从弹窗打开对应系统设置。同步了设备区域间距、录音波形和确认按钮宽度。
- Windows 接续修复了知识库归属记录写入中断、首次索引提交与删除并发、删除确认期间的文档或库变更，补齐知识库异常英文文案，校正英文面试记录的单数计数及「个人信息」的 16 × 16 px 图标。

## 实现与验证入口

- [1.3.6 中英文更新说明](shared/docs/1.3.6_UPDATE.md)及 [macOS 1.3.5 → 1.3.6 逐条交接](shared/docs/MACOS_1.3.6_HANDOFF.md)；此前升级细节见 [Windows 1.3.3 → 1.3.5 交接](shared/docs/WINDOWS_1.3.5_HANDOFF.md)。
- [动画优化与 Kimi、Gemini 联合交接](shared/docs/MOTION_KIMI_GEMINI_HANDOFF.md)：双方修改边界、技术路线、分层验证矩阵及待办；旧夹具错配先核验，不据此回退已有修复。
- [RAG 存储与迁移](shared/docs/RAG_ARCHITECTURE.md)。仅使用新建合成资料验收导入、查询、引用、替换、并行删除／索引和重建。验收入口为 `rag-core-smoke.mjs`、`knowledge-removal-smoke.mjs` 和 `knowledge-core.test.ts`。
- [共享测试](shared/test/README.md)、[Mac 正式包隔离验收](macos/docs/TEST_GUEST.md)及 [Mac 增量和全量回退](macos/docs/UPDATES.md#网络增量与全量兜底)。
- [下载渠道与发布顺序](shared/docs/DOWNLOAD_CHANNELS.md)。大陆出口使用 CNB 匿名索引，其他地区使用 GitHub。两边使用相同的正式原件、摘要和签名。现用组件位于两边的 `models-v1.0.0`。

## 发行状态与接续待办

- Windows 1.5.0 已发布到 [GitHub](https://github.com/NCFXZ/VoxCue/releases/tag/v1.5.0) 和 [CNB](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.5.0)，正式源码标签对应 `3465ba8`。CNB 在核验原始附件后发布索引 `c9bb2966`，Windows 最新版为 1.5.0，当次索引的 macOS 版本为 1.3.6。
- Microsoft Store Submission 15 已提交 2.5.0.0 x64，2026-11-29 提交后进入 Pre-processing。中英文更新说明和两组各六张的 1600×900 新版实拍均已保存，图片沿用上次提交的顺序与图注。后续上架状态以 Partner Center 为准。
- 两平台 1.3.6 的正式安装包与更新资产已在 GitHub、CNB 同步，原始字节、签名和摘要保持一致；CNB 公开索引包含两平台 1.3.6，并保留两端的 1.3.5 和 1.3.3。现用本地组件仍为 `models-v1.0.0`。 [GitHub 1.3.6](https://github.com/NCFXZ/VoxCue/releases/tag/v1.3.6) · [CNB 1.3.6](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.3.6)
- Mac 1.3.5 的签名 DMG、ZIP、增量计划和清单，以及 Windows 1.3.5 的 EXE、blockmap、签名清单与 Store 包继续保留为升级恢复基线。
- [GitHub 1.3.3](https://github.com/NCFXZ/VoxCue/releases/tag/v1.3.3)和 [CNB 1.3.3](https://cnb.cool/voxcue-release/voxcue-release/-/releases/tag/v1.3.3)保留两端正式原件作为升级基线。
- Windows Sandbox 以 `store-sandbox-smoke.mjs --nsis-upgrade-1.3.6` 验证安装包升级，以 `--appx-upgrade-1.3.6` 验证商店包升级。保留历史升级入口和固定摘要的原件，覆盖资料、签名更新缓存和每个知识库的索引版本。
- [官网欢迎公告配置](shared/docs/ANNOUNCEMENTS.md)待在另一台电脑的 EdgeOne Pages 项目 `voxcue-website` 发布并核对 `/app/announcements.json`。
- 固定轻量语音模型可能误识别极短语气词。云端 0.6.1 跨设备并发新增截图引用与删除的既有竞态详见 [历史交接](shared/docs/WINDOWS_1.3.0_HANDOFF.md)。
