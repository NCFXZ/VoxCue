# 下载仓库、分流与镜像发行

## 公开下载仓库

Windows 与 macOS 的本地组件和客户端更新包共用以下两个仓库。组件附件使用 `models-v1.0.0` 标签，客户端更新附件使用正式发行标签，如 `v1.5.5`。

| 渠道 | 仓库 | 发行附件地址 |
| --- | --- | --- |
| GitHub | `NCPub/VoxCue-release` | `https://github.com/NCPub/VoxCue-release/releases/download/<tag>/<filename>` |
| CNB | `voxcue-release/voxcue-release` | `https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/<tag>/<filename>` |

- GitHub 更新检查使用分页的 `https://api.github.com/repos/NCPub/VoxCue-release/releases`。
- CNB 更新检查使用公开索引 `https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json`。

版本索引、清单和附件均使用匿名请求。客户端内置仓库地址、平台文件名规则和验签公钥，索引只提供选版元数据。

## 选源与本地组件下载

实际需要下载组件或联网检查更新时，客户端通过 Cloudflare 中国站的公开 trace 查询网络出口国家代码。`loc=CN` 优先 CNB，港澳台和其他地区优先 GitHub。三秒内无法确定地区时选 GitHub。同次操作换源沿用该次判断，查询结果只用于选源。

组件目录固定每个归档的标签、文件名、大小和 SHA256。两端共用 `VoxCue-Models-Speech-1.0.0.zip`、`VoxCue-Models-RAG-1.0.0.zip`、`VoxCue-Qwen-ASR-1.0.0.zip` 和 `VoxCue-Qwen-Aligner-Q8_0-1.0.0.zip`。Windows 的 Qwen 组件另有 `VoxCue-Qwen-Windows-x64-Runtime-1.0.1.zip`，macOS 的签名运行时随应用提供。

已就绪的组件直接复用本地文件。每批仅用第一个达到测速下限的待下载分卷选源，后续分卷沿用上次成功的来源。断线后优先从备用源续传。同一次操作保留已校验的分卷，若需重下只重取当前归档。解包后逐文件校验，再完成安装。取消立即停止，磁盘写入或解包失败直接报错。

## 客户端更新下载

联网检查从首选源挑选本平台资产完整的最高正式版本。选版失败时再读备用索引，已选定版本的清单读取、解析或验签失败时，只向另一来源请求同一标签和文件名的清单。普通检查复用小时级缓存，强制检查重新联网。

**检查和下载分别选源。** 命中本机已验证的完整包时离线复用。需要联网下载时，即使检查结果仍在缓存期内，也会重新按出口 IP 选一次首选源。换源只改变固定仓库地址，保留已验签的版本、文件名、大小和 SHA512，同次传输不再探测出口。

- **macOS arm64** 使用 `latest-mac.yml`、`VoxCue-<版本>-arm64.zip` 和清单声明的最多两份签名差分计划。客户端按运行版本和旧 ZIP 校验结果选择计划。上一版保留旧客户端读取的 `.zip.delta.json`。差分缺口与全量 ZIP 共用下面的传输策略。本地旧包或计划不可用、差分无法完成时回退完整 ZIP。安装前重新校验 SHA512，Sparkle 再验归档签名。DMG 用于手动安装。[Mac 更新设计](../../macos/docs/UPDATES.md#网络增量与全量兜底)
- **Windows x64 安装版** 使用 `latest.yml`、`VoxCue-Setup-<版本>-x64.exe` 和 `.exe.blockmap`。NsisUpdater 优先尝试可用的差分，缺旧安装包、blockmap 不可用、Range 请求失败或组装摘要不符时改为同源全量安装包。原生差分由 NSIS 管理。独立版的全量 EXE 接入共享传输，重用 SDK 的进度、SHA512 校验与安装流程。安装前重新验证 Ed25519 清单签名及清单绑定的文件大小和 SHA512。**Microsoft Store 版**通过商店更新应用，本地组件沿用上述公开仓库。

### 启动测速和跨源续传

[共享下载器](../electron/backend/transfer.ts)对至少 16 MiB 的文件并行读取两源相同的首段，每源最多 1 MiB，任一侧收足或满 2 秒即停止。比较同一时段内收到的有效字节，备用源领先至少 10% 时选择备用源。两侧都无进度或速度相近时沿用出口地区的首选源。小文件跳过测速。见[选源参数](../electron/backend/transferPolicy.ts)。

每次下载只比较一次。网络正常时保持原连接，后续带宽变化不触发换源。测速可能选中仅在开始时短暂提速的源。测速耗时计入启动等待，测速流量不计入文件进度。更新与组件下载按钮显示 500 毫秒后可取消。

换源等待当前写入完成，用下一未写入字节作为 Range 起点。仅接受与请求完全一致的 206、区间、总大小和无压缩响应，测速字节不会写进文件。双源短时中断时保留已写前缀并有限退避。服务器忽略续传或摘要不符时，清除本次受控半成品并完整重下。收满预期字节后连接异常中断或收到额外字节时，改从另一源从头重试一次，仍须通过原验签和摘要检查。磁盘写入失败直接报错。续传只限本次下载，取消、退出和进程重启仍遵守[更新缓存规则](UPDATES.md)。

本地组件每卷连接和无进展的等待均限制为 45 秒，有效字节持续到达时不限制总时长。批量下载由主窗口调用 `{ op: 'download' }`，整个任务的 `downloadId` 为 `batch`，通过 `{ op: 'cancel', id: 'batch' }` 取消。单项下载仍使用对应的组件 ID，两种取消请求互不影响。

在仓库根目录用 Node 24 执行 `node shared/test/scripts/update-transfer-sim.mjs` 可复跑离线调参及验证。模拟按虚拟时间对比固定地区源和启动测速，报告完成耗时、额外流量及选源后反而更慢的次数。独立反转场景检验测速结束后带宽突变的局限。真实流的中断、迟到响应、取消与写入顺序见[异步测试](../test/unit/update-transfer.test.ts)。

## 发布顺序

正式客户端从 `1.3.3` 开始同步 GitHub、CNB；Windows 另提交 Microsoft Store。CNB 的测试 `1.3.2` 已撤下，不为验证差分而重建；正式 `1.3.3` 的安装包和 blockmap 是该渠道后续增量更新的首个基线，旧基线缺失时保留全量兜底。版本仍以 `shared/package.json` 为唯一来源。以下命令从当前平台目录执行；生成文件仅位于系统临时目录。准备工具不发布、不读取令牌、不生成安装包。

### 从 CNB 向 GitHub 同步

1. 在本机完成签名、验包和升级验证。核对两站已有标签、附件和草稿。先用 `cnb releases` 在发行仓创建对应标签的草稿，直接上传原件。核对文件名、大小和摘要后发布。已有另一平台正式版本时只追加当前平台附件，保留原标签和另一平台文件。
2. 匿名下载 CNB 的附件，逐份与本地原件比对大小和 SHA256。通过 `gh release` 将核验后的附件和同一份公开说明同步到 GitHub。新版本先核对草稿再发布，已有版本用 `gh release upload` 追加。`git clone` 只包含 Git 跟踪的内容，发行附件需单独同步。不得用发行仓覆盖源码仓或另一发行仓的 Git 历史。
3. 匿名下载 GitHub 附件，核对原件摘要和两站清单签名。检查现用组件目录中各分卷在两站的大小与摘要。执行下方第 5、6 步合并并验证索引。Windows 另行提交 Microsoft Store。

### 从 GitHub 向 CNB 同步

1. 完成本平台正式签名和验包，上传 GitHub 原始发行资产。Windows 保留 EXE、blockmap 和清单。Mac 保留 ZIP、DMG、签名清单和清单声明的增量计划。两个渠道沿用相同的文件名、原始字节和签名。
2. 在 CNB 创建相同 tag 的发行条目。运行 `node ../shared/scripts/prepare-cnb-mirror.mjs --tag=v1.3.3`，将输出的临时 `.cnb.yml` 上传到 CNB 仓库 main。追加单个平台时传 `--platform=macos-arm64` 或 `--platform=windows-x64`。该配置让 CNB 官方 Node 容器从 GitHub 复制公开资产，逐文件校验大小和 SHA256／SHA512，然后通过官方 attachments 插件上传到本仓库的对应发行。仅使用 CNB 自带的临时构建身份，不建立个人令牌或把凭据放入配置。
3. 本地组件有新增或改变时，同步运行 `node ../shared/scripts/prepare-cnb-mirror.mjs --components`。工具从现用组件目录读取 Windows／Mac 需要的归档和分卷、版本与固定摘要，去重后生成同样的临时复制配置。必须先创建对应组件 tag。当前组件统一位于 `models-v1.0.0`；以后目录跨多个 tag 时工具明确停止，应分别发布，不能把资产放错 tag。
4. 复制构建成功后移除临时 `.cnb.yml`，避免后续索引或说明提交重复搬运大文件。保留对应原始文件和模型许可证。
5. 运行 `node ../shared/scripts/prepare-cnb-index.mjs --tag=v1.3.3`。工具读取现有公开索引，核对两边的清单、镜像完整包的大小和 SHA512，以及 Windows blockmap 或 Mac 增量计划。Windows blockmap 和 Mac DMG 须匹配 GitHub 公布的大小和 SHA256。历史索引读取失败、同标签既有附件缺失或大小改变时，脚本报错退出。复核完成后生成合并的 `releases.json`，保留原发布时间、其他平台和历史版本。
6. 资产就绪后将生成的 `releases.json` 更新到 CNB main，匿名读回验证。Windows 依赖旧版 blockmap 和旧安装包缓存，Mac 依赖与增量计划匹配的旧 ZIP 缓存。基线缺失时客户端走全量下载。
7. Windows 提交 Microsoft Store。区分“已上传”“已提交认证”和“已正式上架”，不将待认证状态写成发布完成。Mac 不执行微软商店步骤。

公开索引的 `assets` 列出已验证的更新资产。Windows 一组包含 EXE、blockmap 和 `latest.yml`。Mac 一组包含原生 arm64 ZIP、`latest-mac.yml` 及清单声明的可选增量计划。客户端按数字版本选择最高的完整稳定发行。

生成镜像配置和更新索引前，两端清单和 Mac 声明的增量计划均由各自的固定公钥认证。发布工具在当前平台内存中编译只读的 Mac 验签源码，无需在另一平台目录安装依赖。索引须为 `schemaVersion: 1` 且包含非空的正式发行历史。标签重复、标签和附件版本不一致、历史资产不完整时停止。生成索引时逐一比对两个来源的历史 Windows blockmap。旧索引尚无摘要时，根据同一正式标签和文件名读取 GitHub 发布的 SHA256，核验通过后写入索引，后续沿用这个摘要。

CNB main 仅保留 README、公开索引和必要发布配置；不复制 VoxCue 应用源码。仓库标签自动生成的 Source code 归档是 CNB 平台功能，其内容只来自该发行仓库。

## 验证入口

- `download-sources.test.ts`：CN／HK／MO／TW／海外、超时、取消、异常响应、固定地址边界。
- `update-releases.test.ts`、`update-cache.test.ts`、`windows-update-signature.test.ts`：未来版本、平台完整性、缓存源归属及签名认证。
- `components.test.ts`：CNB 组件下载保留归档／解包内容摘要与现有安全缓存行为。
- Windows `test/scripts/updates-differential-smoke.mjs`：生产分流和更新适配器、真实 NsisUpdater；海外增量与大陆增量／全量故障矩阵。用两份已签名发行目录作为只读输入，不安装。
- 公网验收用 `--mirror-base` 指定 GitHub 下载目录 `https://github.com/NCPub/VoxCue-release/releases/download/`，或 CNB 下载目录 `https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/`。保留旧图的版本用 `--mirror-case=incremental` 验证真实 Range 增量。已撤下旧图的版本用 `--mirror-case=missing-old-blockmap` 验证上游实际返回 404、一次全量下载及最终签名摘要。两种用例都需要本地保留的原版安装包和清单、blockmap。
- Mac `test/scripts/updates-differential-smoke.mjs` 通过本机回环服务验证两个发行源的增量请求、全量回退、双向换源与取消。可传入实际旧、新 arm64 ZIP 核对传输字节和新版归档摘要。
