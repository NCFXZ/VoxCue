# Mac 安装与免费自动更新

当前源码面向 Apple Silicon arm64、macOS 14.2及以上，使用共用网页控件、Fluent UI Regular 图标和原生侧栏材质，不再要求Liquid Glass。运行时依赖以 `shared/package.json` 与 `macos/pnpm-lock.yaml` 为准；模型与ONNX Web不内嵌，最终用户无需另装Node/Python。首次下载DMG后将VoxCue拖入Applications。应用按本平台最高完整正式资产选择更新，不依赖统一Latest；面试期间禁止安装，重启前等待保存成功，普通退出不触发安装。Mac 1.3.6 的本轮源码实现见 [6615878](https://github.com/NCFXZ/VoxCue/commit/66158781bb67b488d93a5e3b4c87ffb8a100e64a)，源码沿用 `main`，两平台资产共用已有 `v1.3.6` 发行；固定旧版升级基线见 [guest 准备](TEST_GUEST.md)，未发布 Mac 中间版本不作为恢复或测试入口。当前线上发行与任务范围见[进度](../../PROGRESS.md)。

采用 [Sparkle](https://sparkle-project.org/documentation/) 2.10.1 的免费 Ed25519 更新签名。已发布至0.3.1的应用使用ad-hoc代码签名；2026-10-19起的源码打包流程改为复用固定本地自签名证书；0.5.5 再增加独立固定签名凭据助手，保留其代码哈希，修复仅固定应用证书仍反复要求钥匙串授权的问题。首次导入历史密码仍可能需要一次系统授权，详见[凭据与版本升级](CREDENTIALS.md)。未购买Developer ID，也未经过Apple公证。首次打开时macOS仍可能阻止运行，需用户在“系统设置 → 隐私与安全性”明确允许该应用；更新不会替用户关闭系统安全检查或移除隔离属性。现有发行资产没有自动重建。

更新选项位于“设置 → 关于与更新”，自动下载默认开启并保存在本机；关闭后仅检查和提醒。侧栏使用共用36px圆形操作，展开时悬停/键盘聚焦以中性胶囊显示下载、取消或重启，收起侧栏保持图标。前 500 毫秒取消保护、主题色进度环、保存确认和面试禁装保持。更新加载指示使用桌面共用图标和动效。关闭设置不停止进度刷新，关闭自动下载不取消已开始的下载；只有明确安装且保存成功后才进入Sparkle。

## 持久检查与完整包恢复

1.5.7 沿用 `archive-ownership-v1.json` 格式，每页最多 64 项、256 KiB。写入将超限时，先原子保存带内容摘要的旧页，再发布新页。同名 ZIP 通过独立槽和文件身份区分。清理时逐项复核版本、占用、文件身份、签名元数据和内容摘要。当前增量基线、未知文件和无法验证的记录保留，单个旧包删除失败时下次再试。

新 ZIP 从临时文件发布后，先登记并回读归属，再写完成状态。中途失败保留下载日志，重启后复核原件再尝试登记。离线恢复和交给 Sparkle 前再次核对，登记失败不能进入安装。旧版缺少身份的完成记录仅允许验签后复用，不能单独作为删除依据。见[更新驱动回归](../test/unit/update-driver.test.ts)。

0.6.9 的 Mac 适配器复用共享 `UpdateCache`，在 main 受控的 `userData/updates/release-cache.json` 保存检查尝试、成功时刻、下载 journal、冷却及完整包元数据。启动和普通检查共用一小时窗口，失败尝试与时间回拨也保留限频；发网络请求前原子记录尝试，缓存损坏或读写失败明确报错。按钮长按五秒强查绕过 TTL 并清除自动下载冷却，失焦、隐藏、提前松开或移出仍取消计时。

Mac 元数据保留 `edSignature` 与 `voxcueSignature`，常规检查在写入前核对最低系统版本。每次缓存读取重新执行本平台选择及现有公钥认证，绑定版本、文件名、大小、SHA512、归档签名和最低系统版本。完整 ZIP 位于固定的 `userData/updates/archives`，普通退出时保留。恢复时重新核对路径、普通文件、大小与流式 SHA512，错误不会静默显示已下载。相同或更旧的包不阻止到期检查新版本。

启动时先离线恢复已验包的更高版本，设置中只提供「重启并更新」。若距上次成功检查已满一小时，再在后台静默复核公开发行清单。点击按钮时执行[安装前复核](../../shared/docs/UPDATES.md#安装前复核)，线上确认同包或允许离线时，在触发保存前核对最低系统要求、文件身份、归属及摘要。交给安装器前再验一次，期间被替换的包不能安装。已确认撤回、替换或复核结果尚未安全写入时，旧 ZIP 不得通过离线重启恢复安装资格。保留旧包的归属记录，按原有差分和清理规则处理。

全量和差分下载在独占创建 `.partial` 时从打开的句柄记录设备、inode 和创建时间。清理须匹配该身份；旧日志缺少身份或同名文件已被替换时保留原件，再次下载使用独立文件名。发布后的完整 ZIP 经签名清单与 SHA512 校验后可离线恢复，当前运行版本的 ZIP 留作下一次差分基线。退出、取消或超时沿用一小时自动下载冷却，手动重试保持可用。

在「重启并更新」确认后，主窗口先禁用输入并等待最终保存。Mac 将此时附加的 AppKit sheet 不透明度设为 5%。保存失败、超时或安装交接失败时恢复窗口；安装前发现归档丢失或校验失败时回到下载操作。

恢复不启动安装。只有显式安装且通过原有面试限制和保存握手后，才重验归档、创建随机 token 的本地 feed，继续 `begin → ready → commit → quit`；Sparkle 的归档验签保持。验证入口为 Mac `update-driver.test.ts`、共享 `update-cache.test.ts`、`updates-smoke.mjs` 与本机 `updates-native-smoke.mjs`，后者包含真实 Electron 传输的 owner loopback 缓存矩阵及原生安装流程。

若主归属文件内容损坏、超限或未通过签名校验，更新器只在确认它是身份与版本未变化的私有普通单链接文件后，将原件改名为带随机标识的 `.recovery` 文件。损坏记录不授予任何删除权限。恢复下载仍须独立核对下载日志和 ZIP。读写错误、链接或归属异常会中止本次操作并保留日志。

## 网络增量与全量兜底

Mac 1.5.9 使用 [1.5.6](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.6) 和 [1.5.5](https://github.com/NCPub/VoxCue-release/releases/tag/v1.5.5) 两个 Mac 正式版生成增量计划。`latest-mac.yml` 的 `delta` 和 `VoxCue-1.5.9-arm64.zip.delta.json` 对应 1.5.6。第二份计划通过 `olderDelta` 声明，文件名为 `VoxCue-1.5.9-arm64.zip.from-1.5.5.delta.json`。两份计划各自通过 Ed25519 签名绑定计划文件、旧版 ZIP 及目标 ZIP。完整 ZIP 继续使用 v1 签名。

支持两份计划的更新器按当前运行版本选择计划，先核对 `userData/updates/archives` 中旧 ZIP 的大小和 SHA512，再从所选发行源获取匹配计划并直接组装目标版本。只识别兼容字段的旧版更新器若无法匹配基线，走签名全量 ZIP。

增量计划列出可从旧 ZIP 复制的相同字节区间，其余区间由支持双源续传的 HTTP Range 请求取得。下载器校验每次响应的 206 状态、`Content-Range` 和长度。拼出的 ZIP 必须与目标的签名清单长度和 SHA512 完全一致，才进入原有缓存与 Sparkle 安装流程。旧包缺失、不可读或不匹配、计划未提供或认证失败、Range 失败及组装摘要错误会改走已认证的全量下载。新归档写入遇到空间不足或权限错误时直接报错。用户取消时停止传输并清理半成品。

检查更新与实际下载分别按出口 IP 选源。下载前使用已认证的目标 ZIP 并行测速一次，差分计划、增量区间和全量兜底复用这次选择。正常传输不因速度波动切换来源。网络中断时可跨源续传同一签名 ZIP，进度保留。无法安全续传或最终摘要不符时，重新创建受控临时文件并全量重取。增量校验失败转全量时重置进度。历史完整包匹配当前可信候选且归属、文件身份和摘要复验通过时可重新登记，仍等待用户确认。详见[启动测速和跨源续传](../../shared/docs/DOWNLOAD_CHANNELS.md#启动测速和跨源续传)。

当前运行版本的已验证 ZIP 保留作下一次更新的基线。由 DMG 首装且没有旧 ZIP 时，先用全量下载建立基线。已发布的 1.3.2 客户端仍用原有全量更新流程，增量能力随新版客户端生效。

在 `macos/` 执行 `pnpm package:installer --delta-from=/绝对路径/上一版发行目录 --delta-from=/绝对路径/上上版发行目录`。每个目录提供该版原始签名 ZIP 和 `latest-mac.yml`。打包器使用固定公钥认证两个旧包，再按版本排序。镜像准备和索引验证会纳入清单声明的两份增量计划。

`node test/scripts/updates-differential-smoke.mjs` 用两个合成签名基线验证真实 Electron 回环传输、双向换源、全量回退、两源均失败及取消。正式归档验收可以重复传入 `--base`，为两个基线分别执行同一组回环测试：

```sh
node test/scripts/updates-differential-smoke.mjs \
  --base=/绝对路径/1.5.6/VoxCue-1.5.6-arm64.zip \
  --base=/绝对路径/1.5.5/VoxCue-1.5.5-arm64.zip \
  --target=/绝对路径/1.5.9/VoxCue-1.5.9-arm64.zip
```

每个 ZIP 同目录需保留正式 `latest-mac.yml`，目标目录还需相应的原始增量计划。脚本用项目固定公钥认证清单及计划并核对 ZIP 摘要，通过当前更新器验收两条增量路径。原版应用的清单兼容和资料保留在客机单独验收。

## 历史发行

0.5.9、0.5.10和0.5.11的当时验包与发行证据分别保存在对应交接/验证记录中，不作为当前下载或系统要求。2026-10-27 Windows任务已将旧应用发行转为可恢复草稿，模型资源保持公开；不得为恢复Mac下载而自行公开旧版。当前版本沿用原代码签名、凭据助手与Ed25519身份。

### 0.5.9历史验包（当时macOS26.0）

以下为2026-10-24的当时记录；其中公开下载、Latest与AppKit表述只按历史理解，不是当前状态。

正式三项保留在 `macos/release/0.5.9`，使用既有固定签名与Ed25519。最终ZIP的ASAR运行时新增实测：`node test/scripts/package-runtimes-smoke.mjs`以无登录Copilot ping、断网Codex空账户RPC确认两个固定进程均可启动；曾复现并修复Copilot SDK对虚拟ASAR路径chmod失败，现通过官方stdio连接指定真实unpacked路径。没有修改供应商SDK、版本、模型或账户边界。

`package-smoke.mjs --install-archive`已通过最终归档/元数据签名、SHA512、固定凭据助手、arm64/macOS26.0、DMG同一签名应用/Retina布局、实际AppKit/40px输入、临时薄包下载与离线E5/ASR，并在临时旧版副本让Sparkle校验生产ZIP后取消。2026-10-24 16:58 UTC正式发布v0.5.9，之后`--online`通过：实际安装版适配器选中公开0.5.9、认证清单、下载完整586,515,108字节ZIP并校验SHA512；未替换真实安装。GitHub资产大小/SHA256与本地一致，原16个发行及其资产、Latest v0.5.8保持。Windows逐项待办与任务见[0.5.9交接](../../shared/docs/WINDOWS_0.5.9_HANDOFF.md)及[Codex prompt](../../shared/docs/WINDOWS_0.5.9_CODEX_PROMPT.md)。

最终三项：DMG 631,051,074字节（SHA256 `e771b873e7e6437378f5f91dbd2495562174aa84fa8b70f831ba7375904d6713`）；ZIP 586,515,108字节（`9f1207b9458d88ef715e195b5cea9df1090a952c9ad4614e69efd72d1607c397`）；清单490字节（`dadc15153a5ce5a7703b0d6a315763aa15bf9761404ae7ec51eda33595fa5984`）。这些是正式发行资产元数据，不是测试报告/真实资料。

## DMG 窗口与本地预览

0.2.2 起的 DMG 使用 600×400 浅色品牌背景、左右排列的 VoxCue/Applications 图标、主题色箭头及简短安装说明，背景含普通和 Retina 两种分辨率。布局写入镜像内 `.DS_Store`，不修改用户 Finder 全局偏好；图标仍是真实可拖拽文件和 Applications 链接。

`scripts/dmg-layout.json` 是背景和图标坐标的唯一配置，`native/DmgArtwork.mm` 用 AppKit 离屏绘图。构建端使用 Command Line Tools 的 Python 3（3.7+）及两份固定 SHA-256 的 MIT 纯 Python wheel（[ds_store](https://github.com/dmgbuild/ds_store)、[mac_alias](https://github.com/dmgbuild/mac_alias)）；仅缓存在 `macos/.cache/dmg-tools` 并直接 zip 导入，不用 pip、不全局安装、不进入应用，最终用户无需开发工具。

在 macos/ 执行 `node test/scripts/dmg-smoke.mjs`，仅用自有系统临时目录核对压缩镜像内布局、拖拽目标和签名副本，结束卸载并清理。加 `--preview` 时通过内存输出共用素材与坐标的内容预览；它不是 Finder 截图，系统标题栏、选中态等仍由 Finder 渲染。该入口不读取发行私钥，不生成正式 release，也不上传。

## 本地发行

代码签名必须复用`macos/.tools/development-signing/`内的固定私密身份，并匹配`macos/local-signing-public.json`公开指纹；该目录不进入Git、安装包或上传。请自行安全备份，缺失时恢复，禁止重新生成证书代替旧身份。开发和正式构建共用证书，各自bundle ID、应用名、登录密文与Safe Storage项保持；仅保护已发行 `credential-helper-v1` 的旧正式恢复副本与现用 `credential-helper-v11` 规范副本，不保留候选构建／测试入口。生产只认证复制 v11，缺失或错配不得重建、重签或轮换；首次迁移旧授权可能需要一次系统确认。凭据规范见 [CREDENTIALS.md](CREDENTIALS.md)。

通用 Node/npm/Corepack/pnpm 工具、包管理及 Electron 下载缓存按 [Mac 构建准备](MACOS_PORT.md) 由当前用户共用；应用依赖、其他辅助缓存、编译输出、专用运行时与签名身份仍在 `macos/`。先在当前平台按仓库入口同步配置和安装冻结依赖；安装包不嵌入模型，独立模型资源保持原发行。执行：

```sh
# 在 macos/ 内，使用本工作区的 corepack/pnpm 环境
corepack pnpm check:architecture
corepack pnpm typecheck
corepack pnpm test
corepack pnpm build
corepack pnpm build:updater
corepack pnpm test:updates
corepack pnpm package:installer
corepack pnpm test:package
```

发行打包必须已有 `macos/.tools/update-signing/ed25519.key`（0600）与公开 `macos/update-public-key.json`，不在打包时创建密钥。**保管并自行备份该私钥；每次更新必须使用同一私钥。** 私钥不提交 Git、不上传 GitHub、不进入应用。缺失/错配私钥时打包失败，禁止自动轮换。公钥需随源码保留，安装包 Info.plist 与运行配置均固定该公钥。

签名材料检查 owner、0700／0600、普通节点、单链接与真实路径。持有人可用 `node scripts/update-key-backup.mjs --backup=/绝对私有离线路径` 创建 scrypt＋AES-GCM 加密更新身份备份，或以 `--verify=/绝对备份路径` 交互认证同一公钥；口令只在本机隐藏输入，不进入参数、环境或输出。工具拒绝覆盖与身份不符，备份不轮换密钥，验证不读取现用私钥。

`macos/release/<版本>/` 包含以下发行资产。

- `VoxCue-<版本>-arm64.dmg`：首次安装。
- `VoxCue-<版本>-arm64.zip`：完整应用更新包。
- `VoxCue-<版本>-arm64.zip.delta.json` 对应上一版并兼容旧客户端。`VoxCue-<版本>-arm64.zip.from-<旧版本>.delta.json` 对应第二个基线。
- `latest-mac.yml` 包含版本、文件名、大小、SHA512、归档签名及可选的增量签名。

当前更新与组件使用公开发行仓库 GitHub `NCPub/VoxCue-release` 和 CNB `voxcue-release/voxcue-release`。按用户当次授权向指定正式 Release 追加本平台资产，保留已发布的 Windows 和旧版本资产。先上传 DMG、ZIP 和已有的增量计划，再上传 `latest-mac.yml`。按[下载渠道](../../shared/docs/DOWNLOAD_CHANNELS.md)同步 CNB。两个平台按各自完整资产的最高正式数字版本选版。发行与源码推送按当前用户授权执行。打包脚本拒绝覆盖现有发行目录。

## 信任与隔离

共享 Provider 匿名访问固定 GitHub 和 CNB 发行源。包内 `voxcue-update.json` 与运行时校验共用 `releaseRepository`。两源镜像使用同一原始文件和签名；清单签名认证 `voxcue-macos-update-v1`、版本、文件名、大小、SHA512、归档签名和最低系统版本。下载流有大小和时间限制，安装前重新核对文件。只有显式安装才创建短期随机 token 的 127.0.0.1 feed；Sparkle 再验归档签名并负责替换、重启，失败保留原应用。

共享 `test:updates` 覆盖界面、IPC、面试限制与保存握手，其外部更新器是夹具，不能单独作为原生安装证明。独立合成原生更新专项使用临时密钥和旧／新测试应用，不使用真实资料或发行私钥；`CFFIXED_USER_HOME` 不能保证 Sparkle／Launch Services／cfprefsd 的全部偏好都写入临时目录，严格隔离任务应放在可丢弃 guest 内执行。

`test:package` 统一通过 [guest runner](TEST_GUEST.md) 验证最终 ZIP 的固定公钥、Ed25519、签名元数据和 SHA512，以及 DMG 内同一签名应用、布局、资源和凭据助手原字节。认证的公开组件只读复制到来宾临时 profile，再断网复用。实际正式产品正常启动／退出、独立开发宿主内的最终 ASAR 检查、所选固定旧版的资料覆盖升级与 Sparkle 认证各有不同证明范围，按该入口执行，不能改写旧包或最终产品开启调试。`--online` 产品探针已退役；发布后使用无产品启动的匿名资产与清单回读。
