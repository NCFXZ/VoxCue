# macOS 1.5.1 → 1.5.2 更新交接

起点是已签名发布的 macOS arm64 `v1.5.1`（源码 `d82975d`），目标是同一应用身份的 macOS arm64 1.5.2。本文以该标签为基线。公开的中英文发行说明涵盖用户从更早版本升级时能看到的功能，其中的自建服务、三家语音 API 和新增面试语言已在 Mac 1.5.1 提供。[发行说明](1.5.2_UPDATE.md)

## 版本与界面

1. **生成 Mac 版本清单。** 在 Mac 的 `main` 合入本次共享源码，从仓库根目录运行 `pnpm run sync:workspace`。核对 `shared/package.json`、根清单和生成的 `macos/package.json` 均为 `1.5.2`。打包后从应用的 `Info.plist` 和「关于与更新」再次读取版本。Microsoft Store 的 `2.5.2.0` 仅标识 Windows 商店包。
2. **自建 AI 地址示例。** 在「设置 → AI 服务 → 自建服务器 → 添加」中，空字段显示 `https://主机:端口/v1`，英文为 `https://host:port/v1`。示例是占位文字，输入框的实际值仍为空。打开已保存的一项应看到原来配置的完整地址。[共享表单](../src/components/SelfHostedServerDialog.tsx) · [中英词条](../electron/contracts/uiMessages.ts)
3. **自建语音地址示例。** 在「设置 → 语音服务 → 自建服务器 → 添加」中，选择「按句上传」得到同一个 HTTPS 示例。「实时流式」沿用 `wss://主机:10095`，英文为 `wss://host:10095`。在中英文各执行一次快速协议切换、编辑现有配置和取消操作，核对原生令牌框的焦点、对齐及草稿。已有真实地址的协议、端口、路径、访问令牌和校验规则均按 1.5.1 处理。
4. **明文提示和新增回归。** 在临时配置分别输入非回环的 `ws://speech.invalid:10095` 和 `http://speech.invalid/v1`，检查对应协议下的明文音频提示或 HTTPS 提示。改成 WSS／HTTPS 后提示消失。检查空地址和回环地址，再输入服务名称，避免名称校验挡住地址场景。共享双语单测新增了两个 HTTPS 入口的断言，桌面列表回归新增了输入、切换协议及警告出现／消失的断言。[双语单测](../test/unit/speech-service-ui.test.tsx) · [实际输入回归](../test/scripts/check-server-list-motion.mjs)
5. **面试浮窗。** 展开态的默认共享尺寸在 Mac 1.5.1 已为 1060 × 686 逻辑像素，本轮同步了 Windows 两处仍期待 682 的测试。Mac 在 100% 和高倍缩放下检查首次展开、收起再展开和顶部位置，核对状态区前两条完整可见、第三条可部分露出且能滚动查看。按既有 Mac 宽度策略再看英文状态文字和滚动槽。[上版几何交接](WINDOWS_1.5.1_HANDOFF.md)

## 更新期间的 Mac 半透明窗口

6. **将覆盖层的不透明度从 50% 调为 20%。** 目标值是 AppKit 的 `alphaValue = 0.20`，使后面的原界面更清楚。共享 `prepareMainWindowClose('update')` 在最终保存前调用 `win.setEnabled(false)`。项目固定的 Electron 44.10.0 在 macOS 上会附加一个与父窗口等大的 sheet，默认 `alphaValue = 0.5`。这是 Mac 本机待实现项。修改点是本次更新在主窗口创建的禁用 sheet，父窗口、普通设置弹窗、确认对话框、下载进度及重新启动时的启动页各自沿用原有外观。[共享关闭握手](../electron/main.ts) · [Electron 44.10.0 的 AppKit 实现](https://github.com/electron/electron/blob/v44.10.0/shell/browser/native_window_mac.mm#L466-L483)
7. **保持保存及退出顺序。** 需要确认时，用户仍先看到可操作的「取消／重启并更新」确认框。选择重启后才进入禁用阶段。通过现有主进程平台适配器对当次更新的 sheet 调节 alpha，限定主窗口、所属操作及有效期；账号切换、退出账号也会使用同一保存函数，应按 `purpose` 隔离。禁用阶段要继续阻止鼠标、键盘和重复安装。保存成功后才允许安装交接，保存失败或超时要恢复交互并显示原有错误。确认后被取消、窗口销毁、安装器拒绝交接等分支也要释放此次持有的状态。[Mac 平台入口](../../macos/electron/platform.ts) · [安装及失败状态](../electron/backend/updates/service.ts)
8. **验证实际可见的覆盖层。** 在 Mac 已解锁的桌面上用合成聊天草稿分别测试浅色与深色。对比下载前、下载中、确认框、最终保存、恢复五个状态；原生夹具在暂缓保存回执时读取本次 sheet 的实际 alpha。原页面仍可辨认，点击、键入或快捷键不能写入新草稿。再测试取消确认、保存超时、重试成功和正常重启，检查 sheet 随所属操作退出，取消后可以继续编辑。使用系统减少透明度或增强对比度时另核对文字清晰和输入阻止。共享更新 UI 测试用模拟驱动，可在 Mac 现有原生夹具中补测 AppKit 属性。[原生窗口夹具](../../macos/test/scripts/window-native-smoke.mjs) · [共享更新回归](../test/scripts/updates-smoke.mjs)

## 更新包、缓存与遥测

9. **下载方式按实际执行路径上报。** Windows 更新适配器已经区分已认证本地缓存 `cached`、差分 `delta`、直接全量 `full`、差分后转入全量 `full_fallback`。Mac 1.5.1 的驱动已有对应回调，在 1.5.2 用下载夹具记录实际归档／计划／Range 请求和最终事件。检查自动与手动下载、无基线、命中缓存、差分成功、回退和取消；取消差分时不应发起全量请求。下载目标是所选发行版本。[Mac 驱动](../../macos/electron/updates/driver.ts) · [差分回归](../../macos/test/scripts/updates-differential-smoke.mjs)
10. **中断下载要按文件身份清理。** 共享更新缓存新增可选的半成品身份记录，完成、清除或开始下一任务时更新该记录。Windows 在独占创建时记录文件身份；发生同名冲突时使用独立本地文件名，并保留既有文件。Mac 1.5.1 的完整 ZIP 已有归属记录，但 `removePartial` 对单链接、相同属主和权限的同名普通文件仍可能直接删除。Mac 需把等效保护接到差分与全量两条路径，在创建文件时从打开的句柄取得并持久化身份，恢复、取消或清理时核对。已存在、后来替换以及旧日志没有身份证据的文件都应保留。若继续下载需另选独占的位置，用已验证的新文件完成安装或明确提示冲突。保留目录、属主、链接和签名校验以及原有的冷却与手动重试行为。[共享下载日志](../electron/backend/updates/cache.ts) · [Mac 全量写入](../../macos/electron/updates/download.ts) · [Mac 差分写入](../../macos/electron/updates/differential.ts) · [已完成 ZIP 归属](../../macos/electron/updates/archives.ts)
11. **恢复与重试。** 用临时目录验证中断的原半成品、同路径同权限但已替换的半成品、无身份的 1.5.1 日志、已存在的最终 ZIP、损坏归档以及同名目录／链接。分界点覆盖创建后退出、差分失败转全量、原子发布后尚未完成日志写入、断网重启和再次下载。对保留的原件比对操作前后字节。确认签名匹配的完整缓存能离线恢复，替换或损坏的文件不会被交给安装器。更新现有按路径手工写入半成品的崩溃夹具，分别建立有身份和无身份的两种历史状态。[共享缓存测试](../test/unit/update-cache.test.ts) · [Mac 驱动测试](../../macos/test/unit/update-driver.test.ts) · [Mac 原生缓存夹具](../../macos/test/scripts/update-cache-checks.mjs)
12. **安装交接与真实采纳。** Windows 现在在原生安装器确认接受时记录 `handed_off`。Mac 的等效时机是 Sparkle 报 `ready` 且 `native.commit()` 成功返回。复核失败、取消、重复通知和结束后的回调各只结算一次；成功事件的 `targetVersion` 为 1.5.2。下次实际运行 1.5.2 的 `app_ready` 单独验证。若正式归档已替换或损坏，校验失败应保护现有应用。[Mac 安装桥](../../macos/native/Updater.mm) · [Mac 原生更新夹具](../../macos/test/scripts/updates-native-smoke.mjs)
13. **同一批事件的重放。** 客户端与服务端 0.7.0 沿用已发布的 v2/v3 接口。新增共享回归会重发实际序列化的 v3 批次，核对回执接受同一组事件 ID，前后 `coverage`、`copilotCalls`、`updates`、`offerFunnel` 汇总相同。使用本机 0.7.0 代码启动测试自有回环服务，运行两合成账号及离线补传用例。账号明细展示的最后一次成功登录 IP、登录时间和按模型统计由服务端归户。[共享 HTTP 夹具](../test/scripts/telemetry-v3-http-smoke.mjs) · [服务端契约](TELEMETRY_V3_SERVER_HANDOFF.md)
14. **删除账号时的临时文件与隔离。** Windows 新增对未完成写入、释放占用后重试，以及 A、B 两个账号在 v2/v3 队列中独立保留的测试。Mac 1.5.1 的原生队列夹具已有 POSIX 打开句柄、权限拒绝和合并写入用例。Mac 1.5.2 应补齐合成账号删除场景：让 A 的一次删除因临时文件清理失败，检查已经提交的两个队列；恢复临时目录权限后重试两次，确认可归属于 A 的数据和残留临时文件都清除，B 的队列记录逐字节保留。使用本轮创建的临时目录及资料。[Mac 队列夹具](../../macos/test/scripts/telemetry-queue-native-smoke.mjs)
15. **数据清理必须先检查完整范围。** 这次 Windows 卸载修复将正常枚举结束与权限／I/O 错误区分，两棵应用数据目录都检查成功后才执行用户选定的删除。Mac 拖走应用包与应用内「删除账号」是不同操作。复核实际的 Mac 资料清理入口和更新缓存维护入口，在临时目录设置不可枚举的子目录或链接，检查失败会明确返回、受保护原件及其他账号记录仍可恢复，并能在解除阻塞后重试。无需给 DMG 新增卸载器。[Windows 修复来源](../../windows/scripts/installer-data.nsh) · [共享账号清理](../electron/backend/cloud/eraseOwnerDeviceData.ts)
16. **统一客户端联调基线。** 原先的连接和账号夹具分别依赖服务端 0.5.3、0.6.1。现在使用同一个 0.7.0 参考入口，清理重复的 0.6.1 脚本及账号迁移的版本开关。Mac 指向独立的干净 0.7.0 工作区，脚本校验发行提交 `9ba19505d113c995a298f5c6107c85c290742b39`，也接受仅变更 `OPERATIONS.md` 或 `PROGRESS.md` 的干净后继。账号连接、会话失效、备份、删除回执、迁移和 v2/v3 统计均使用临时服务和数据库。迁移输入错误密码再输入正确密码，应得到 401、200 且来源账号未被额外登录；回执丢失、重启及重复提交后核对结果。测试针对 0.7.0，正式客户端接口沿用已有契约。[参考版本校验](../test/scripts/server-reference.mjs) · [连接](../test/scripts/server-connection-smoke.mjs) · [迁移](../test/scripts/account-transfer-smoke.mjs) · [删除回执](../test/scripts/account-erasure-receipt-smoke.mjs)
17. **更新 Mac 原生凭据回归的启动参数与输出。** `cloud-native-vault-smoke.mjs` 在 Mac 1.5.1 用 `--server-061` 选择遗失回执的恢复场景，输出也固定显示 0.6.1。该场景调用的共享函数现已连接 0.7.0。请在 Mac 将场景名称改为按行为命名（例如 `--erasure-receipt`），核对调用方和使用说明；输出实际参考版本。继续通过 v11 专用测试助手和本次临时钥匙串验证重启后解密恢复。共享联调命令可用 `node ../shared/test/scripts/account-erasure-receipt-smoke.mjs` 单独执行。[Mac 原生凭据回归](../../macos/test/scripts/cloud-native-vault-smoke.mjs) · [当前测试说明](../test/README.md)
18. **已下载的安装包失效后可原地重下。** 本轮回归发现 Windows 在点击「重启以更新」时会重新验证安装包，但若文件已丢失或被替换，失败后原界面仍只给出重启按钮。现已将安装前的缓存校验失败通知现有更新服务，回到可下载状态；重新验证通过后才交给安装器，单纯的安装交接失败仍可直接重试。新增回归从更新服务的正式操作入口验证文件缺失、同大小不同内容、保留替换件、重新下载和交接重试。Mac 1.5.1 已在安装前因 ZIP 缺失或摘要异常发出 `download-invalidated`。请在 Mac 从「已下载」状态分别验证这两条路径，并与第 10、11 项的归属保护合测，确保保护替换件后用户仍能在同一进程下载并安装。[共享更新服务](../electron/backend/updates/service.ts) · [Windows 端回归](../test/unit/update-cache.test.ts) · [Mac 端回归](../../macos/test/unit/update-driver.test.ts)
19. **连续更新后回收已安装的完整包。** Windows 的待安装目录曾在连续升级后累积完整 EXE。本轮从独占创建的下载记录保留文件身份及更新元数据，能恢复已改名但原生缓存清单尚未落盘的中断。后续检查用实际运行版本筛选已安装的目标，验证文件身份、单链接、尺寸和签名清单中的摘要，只移除匹配且未被当前更新器使用的待安装副本。文件被占用或发生 I/O 错误则下次再试，用户替换件、无归属的历史文件以及独立差分基线得以保留。Mac 的 `MacArchiveOwnership.collect()` 已跟踪最终 ZIP，当前运行版本的 ZIP 本身就是差分基线，应保留到下一版实际运行后再回收。请覆盖连续两次升级、活动 feed、归档被另一个同名文件替换、同一文件内容改变、清理失败后重试；若下载已发布但归属记录中断，复用第 10、11 项的身份证据恢复。用真实旧 ZIP 验证增量仍能使用当前版本的基线。[Windows 所有权缓存](../electron/backend/updates/cache.ts) · [Mac 归档回收](../../macos/electron/updates/archives.ts)

20. **语音长稳的采样时钟。** 识别线程初始化后才会收到首个音频包。旧夹具把模型加载时间也计入送包时钟，在冷启动时会一次追发这段时间的音频，误报队列超限。共享夹具已改为收到 worker 的 ready 回执才开始播放，单独报告初始化耗时。Mac 使用已校验的中英文公开样本按真实节拍送入双路音频，运行完整 600 秒，检查队列不超过 2 秒、停止时已收齐所有包的回执及最终识别结果。[语音长稳夹具](../test/scripts/speech-soak.mjs)

21. **同步原生组件专项的双通知检查。** Mac 的 `components-smoke.mjs` 在缺件场景仍查找旧的合并提示。请在 `.chat-settings-notices` 中按「语音组件提示」和「知识库组件提示」分别核对文案。点击知识库通知的「前往设置」应打开「本地组件」并高亮知识库检索行。安装 RAG 后，知识库通知消失，语音通知仍可操作；点击它应打开「语音服务」并选中「本机模型」。安装语音组件后两条通知均应消失，开始面试可用。知识库管理页和个人信息的缺件快捷键也要实际点击，保留组件移除、重新校验、缓存复用、索引和受保护原件检查。分别从缺件与已校验缓存两个初始状态运行。[共享通知实现](../src/components/ComponentsNotice.tsx) · [Windows 对应测试](../../windows/test/scripts/components-check.mjs) · [Mac 本机测试](../../macos/test/scripts/components-smoke.mjs)

22. **高倍缩放时将原生密钥框裁剪到对话框的滚动区域。** 在 200% 缩放下，自建服务器表单中的令牌行可以滚到固定页脚后面。Windows 原生回归会在部分与完全遮挡时，分别检查可见位置和页脚位置的命中目标。Mac 1.5.1 把 `NSTextField` 直接加到窗口顶层视图，布局时只检查窗口边界。字段、插入光标和鼠标响应区域因此无法随网页正文一起裁剪。以下改动须在 Mac 实现并实测。[Windows 对照用例](../../windows/test/scripts/api-key-dialog-native.mjs) · [共享字段契约](../electron/contracts/presentation.ts) · [共享布局](../src/components/useSecretPrompt.ts) · [Mac 适配器](../../macos/electron/apiKeyPrompt.ts) · [AppKit 输入控件](../../macos/native/SecureInput.mm)

    - **读取可见边界。** `ApiKeyField` 的可选 `clip` 包含 `left`、`top`、`right`、`bottom`，均为相对完整槽位左上角的 CSS 像素坐标。可见宽高分别为 `right - left` 和 `bottom - top`。省略表示全可见，四项为零表示全遮挡。未裁剪的槽位原点须非负，部分裁剪时原点可在视口外，共享 IPC 接受的下界是 `x = -1024`、`y = -128`。全遮挡时共享界面会把原点规整为非负值。Mac 适配器把槽位和四条边界各乘一次 Chromium 缩放系数，传入以 AppKit point 为单位的布局。调整当前原生入口对原点一律非负的校验，使合法负原点能还原整行几何，同时继续校验边界顺序、尺寸和有限数值。Retina 像素比只在核对物理像素时使用。原有 `visibility` 命令继续表示明文显示或掩码。[共享 IPC 边界校验](../electron/ipc/apiConnections.ts)
    - **保留完整输入行。** 将现有原生字段放入能裁剪子视图与命中区域的容器，容器只占可见矩形。用完整槽位计算字段宽度、字号和垂直中心线，再将其转换到容器坐标；上沿或左沿被遮住时，子视图对应位置可以为负。处理 `owner.isFlipped` 的两种坐标方向。窗口边界校验针对可见区域。全遮挡时隐藏容器，恢复可见时更新同一容器；输入草稿继续由原生字段持有。掩码切换替换字段时，将新字段也装入这个容器。[原生字段布局与掩码切换](../../macos/native/SecureInput.mm)
    - **校验输入与关闭。** 名称字段在自建服务器弹窗首次打开时获得焦点。令牌滚出后，固定标题和页脚应能正常点击，原生插入光标不会绘制到遮挡区域。滚回时保留合成令牌，名称或其它网页控件上已有的焦点保持在原处。通过点击或 Tab 再次进入令牌，检查 Shift+Tab 返回上一控件、Tab 到显示按钮、指针和键盘切换掩码以及 Enter 提交。检查取消、Esc、入场期间立即关闭和渲染进程退出，确认对应原生视图和请求回调均被释放，再打开后得到空字段。
    - **扩充 Mac 原生回归。** 现有探针按字段的直接父视图读坐标。引入容器后应把字段完整边框转换回窗口所有者坐标，单独读取容器可见矩形和祖先隐藏状态。共享布局保留分数 CSS 像素，将旧几何断言中的 `Math.round(slot.x)` 等改为原始坐标乘实际 zoom，在 AppKit 最终对齐中心线处保留既有误差约束。在浅色和深色主题、100% 和 200% 缩放下，用合成资料分别打开 AI／语音 API 密钥、自建 AI／语音令牌四个弹窗。在可滚动表单逐一制造底边部分裁剪、完全遮挡、顶边部分裁剪及重新完整可见，比较原生可见边界与网页正文交集，核对行宽、中心线、文字颜色和字号。在露出部分点击可编辑，在遮挡部分点击应交给对应网页控件。沿用既有动画、合成草稿和进程清理断言。[Mac 对话框回归](../../macos/test/scripts/api-key-dialog-smoke.mjs) · [Mac 几何与焦点探针](../../macos/test/fixtures/secure-input-probe.mm)

## Mac 本机验证顺序

在仓库根目录同步清单后，从 `macos/` 运行下列入口。测试数据使用新建的临时 profile；GUI 与原生窗口测试在同一已解锁桌面串行执行。

```sh
pnpm run check:workspace
pnpm run check:architecture
pnpm run typecheck
pnpm exec vitest list --filesOnly --config ../shared/vitest.config.mjs --exclude ../shared/test/unit/rag-accuracy.test.ts
pnpm exec vitest run --config ../shared/vitest.config.mjs --exclude ../shared/test/unit/rag-accuracy.test.ts
pnpm run build
node ../shared/test/scripts/provider-ui-smoke.mjs --server-list-motion
node test/scripts/api-key-dialog-smoke.mjs
node ../shared/test/scripts/language-smoke.mjs
pnpm run test:updates
pnpm run test:window:native
pnpm run test:updates:native
node test/scripts/updates-differential-smoke.mjs
node test/scripts/telemetry-queue-native-smoke.mjs
export VOXCUE_TEST_SERVER_ROOT="/absolute/path/to/VoxCue-server"
node ../shared/test/scripts/telemetry-v3-http-smoke.mjs
node ../shared/test/scripts/functional-suite.mjs
node test/scripts/ui-refinement-matrix.mjs
```

- **界面和翻译。** 对照上面两个地址入口、明文告警、原生确认与失败提示，切换中英文、浅深主题与减少动画。Mac 矩阵支持 100%、125%、150%、175%、200% 缩放。检查标题、英文长文本、弹窗边距、滚动条显隐及列表增删时水平位置；用原生窗口验证 20% 覆盖效果。
- **稳定性与数据。** 重复打开／取消表单、切换识别、暂停／结束时保留尾句，连续下载、取消、重试且退出能释放任务；用临时账号验证重启后设置、草稿和知识库仍可用。安全检查聚焦受信签名、主窗口／主框架权限、凭据隔离、文件归属和失败后数据完整性。
- **RAG。** 每次运行新建有唯一标识的合成资料，用完整入口验证导入、建索引、检索、引用、同名替换和删除。核对新旧引用与文件归属，使用现有公开组件及已经调好的模型和阈值。跳过既有准确率评测集。[RAG 界面功能夹具](../test/scripts/rag-ui-smoke.mjs)

## 正式 1.5.1 → 1.5.2 升级与发行

1. 撤旧前已从 `NCFXZ/VoxCue` 的正式 `v1.5.1` 发行取得原 DMG、ZIP、ZIP 的 `.delta.json` 和 `latest-mac.yml`，四件均已与 GitHub 发布的 SHA-256 核对。原件保存在 Windows 发行机的项目目录 `windows/release/1.5.1/macos-arm64/`，该目录受 Git 忽略。请由机主将四件原样传至 Mac 的受保护发行归档；若原发行机已保存 `macos/release/1.5.1/`，可直接核验并使用。已发布 ZIP 长度为 `625188595` 字节，SHA-256 为 `d5aa8f5b8d984c2ef98906c0ed4270b28a32e98fbc8e57e34215827426779561`。用固定公钥认证旧清单及归档，然后在 Mac 的 `package-upgrade-baselines.mjs` 登记原始 ZIP。重编译得到的旧版本不能充当正式升级基线。[基线清单](../../macos/test/scripts/package-upgrade-baselines.mjs)
2. 补齐 guest 升级用例中按版本选择的现行资料布局、分库 revision、待发送附件和已签名缓存 offer 条件。使用正式 1.5.1 创建合成资料和草稿，升级后比较原文、附件、分库检索及引用 revision，确认缓存、自动下载偏好和检查时间按原语义保留。覆盖正常启动退出、旧版本读取新清单及新版再次检查。原归档的数据覆盖升级、Sparkle 独立夹具的 commit／重启和实际正式进程启动分别记录。[资料升级脚本](../../macos/test/scripts/package-upgrade-data.mjs) · [guest 验收说明](../../macos/docs/TEST_GUEST.md)
3. 使用现有固定代码签名、受保护的凭据助手及 Ed25519 更新身份，从 `macos/` 执行 `pnpm run package:installer --delta-from=/absolute/path/to/1.5.1`。基线目录应包含上一步认证的旧 ZIP 与清单。生成 1.5.2 的 DMG、ZIP、`.zip.delta.json` 和 `latest-mac.yml` 后，运行 `pnpm run test:package`，并在已登记基线后可用 `node test/scripts/package-guest-smoke.mjs --upgrades-only --from=1.5.1` 定向重测。再以真实旧、新 ZIP 各自绝对路径运行 `node test/scripts/updates-differential-smoke.mjs --base=/path/to/old.zip --target=/path/to/new.zip`，分别验证成功的差分和 Range 失效后的全量回退。[Mac 更新与签名](../../macos/docs/UPDATES.md)
4. Mac 维护者完成本机验收并获发布授权后，将相同原始资产补充到 GitHub `NCFXZ/VoxCue` 和 CNB `voxcue-release/voxcue-release` 的 `v1.5.2`。保留同一版本已发布的 Windows 文件。分别匿名核对下载、字节数、摘要、清单签名与平台选择，再合并 CNB 索引中的 Mac 资产。用户要求撤下的 1.5.0、1.5.1 公开更新不重新列入索引。旧包本地恢复基线与仍需的增量输入按既有发行约定保留。[下载渠道](DOWNLOAD_CHANNELS.md)
5. **撤旧后的过渡期。** 用户已确认在 Windows 1.5.2 发布后撤下 GitHub 的 1.5.0、1.5.1 两个完整更新，在 CNB 删除对应版本。在 Mac 1.5.2 附件补齐前，两个渠道上最新的完整 Mac 发行因此暂时是 1.3.6。已装 1.5.1 的 Mac 应保持当前版本；待完整的 Mac 1.5.2 上线后再选中 1.5.2。Windows 1.5.0 客户端如果本地缺少旧版 blockmap，且旧版在线资源已撤下，则改走签名校验的全量下载。Mac 的增量输入是本地已认证的 1.5.1 ZIP，基线缺失时使用已认证的完整新 ZIP。

本交接由 Windows 工作区编写。Mac 原生更新 sheet 的 20% 调整、半成品身份保护、AppKit 密钥框滚动裁剪和实际签名包升级的结论以 Mac 上的实现与验收为准。
