# 下载分流与 CNB 发行

客户端更新和本地组件共用 `shared/electron/backend/downloads.ts`。每次远程检查／实际组件下载前，使用匿名 HTTPS 查询网络出口的国家代码：`loc=CN` 选择 CNB，其余地区选择 GitHub。使用 Cloudflare 中国站的公开 trace，仅提取国家代码；不使用 `colo` 节点位置，不记录、持久化或向 Renderer 传递 IP。三秒内无法确定地区时沿用 GitHub，用户取消仍立即终止。组件已在本机就绪时不查询地区。

- GitHub：`https://github.com/NCPub/VoxCue-release/releases/download/<tag>/<filename>`。
- CNB：`https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/<tag>/<filename>`。
- 大陆公开版本索引：`https://cnb.cool/voxcue-release/voxcue-release/-/git/raw/main/releases.json`。

CNB 文件直链和 raw 索引允许匿名读取，客户端不使用要求登录的 CNB 版本列表 API。索引只提供选版元数据，不能替换客户端内的固定仓库、平台文件名、摘要和签名校验。大陆优先使用 CNB 索引、清单和附件，其他地区优先使用 GitHub API 分页和对应附件。首次请求失败后直接尝试另一来源，同次操作不重新检测 IP。已选版本的清单只从另一来源查找同一标签，持久更新缓存记录成功取得清单的来源。

Windows 继续运行原有 NsisUpdater。缺少旧安装包、缺少新旧 blockmap、Range 请求失败或差分组装摘要不符时，由原生更新器改为从当前来源下载全量安装包。当前来源仍无法下载时，换源重试同一版本、文件名和签名摘要。完整包仍核验 SHA512、固定 Ed25519 清单签名及安装包签名，安装前重新认证。Microsoft Store 版由商店管理应用更新。

本地组件在当前文件下载失败时，换源重试当前文件，保留已通过校验的分卷。取消立即停止。界面继续使用现有的下载、校验和错误状态。

Mac 已接入共用的选版和清单换源。现有 Mac 下载器使用签名增量计划复用旧 ZIP，失败时从该来源下载签名全量 ZIP。跨源 ZIP 下载重试及 Mac 本机验收在 macOS 侧接续。[Mac 更新设计](../../macos/docs/UPDATES.md#网络增量与全量兜底)

## 发布顺序

正式客户端从 `1.3.3` 开始同步 GitHub、CNB；Windows 另提交 Microsoft Store。CNB 的测试 `1.3.2` 已撤下，不为验证差分而重建；正式 `1.3.3` 的安装包和 blockmap 是该渠道后续增量更新的首个基线，旧基线缺失时保留全量兜底。版本仍以 `shared/package.json` 为唯一来源。以下命令从当前平台目录执行；生成文件仅位于系统临时目录。准备工具不发布、不读取令牌、不生成安装包。

1. 完成本平台正式签名和验包，上传 GitHub 原始发行资产。Windows 保留 EXE、blockmap 和清单。Mac 保留 ZIP、DMG、签名清单和清单声明的增量计划。两个渠道沿用相同的文件名、原始字节和签名。
2. 在 CNB 创建相同 tag 的发行条目。运行 `node ../shared/scripts/prepare-cnb-mirror.mjs --tag=v1.3.3`，将输出的临时 `.cnb.yml` 上传到 CNB 仓库 main。追加单个平台时传 `--platform=macos-arm64` 或 `--platform=windows-x64`。该配置让 CNB 官方 Node 容器从 GitHub 复制公开资产，逐文件校验大小和 SHA256／SHA512，然后通过官方 attachments 插件上传到本仓库的对应发行。仅使用 CNB 自带的临时构建身份，不建立个人令牌或把凭据放入配置。
3. 本地组件有新增或改变时，同步运行 `node ../shared/scripts/prepare-cnb-mirror.mjs --components`。工具从现用组件目录读取 Windows／Mac 需要的归档和分卷、版本与固定摘要，去重后生成同样的临时复制配置。必须先创建对应组件 tag。当前组件统一位于 `models-v1.0.0`；以后目录跨多个 tag 时工具明确停止，应分别发布，不能把资产放错 tag。
4. 复制构建成功后移除临时 `.cnb.yml`，避免后续索引或说明提交重复搬运大文件。保留对应原始文件和模型许可证。
5. 运行 `node ../shared/scripts/prepare-cnb-index.mjs --tag=v1.3.3`。工具读取现有公开索引，核对两边的清单、镜像完整包的大小和 SHA512，以及 Windows blockmap 或 Mac 增量计划。Windows blockmap 还须符合 GitHub 公布的大小与可用摘要。历史索引读取失败、同标签既有附件缺失或大小改变时，脚本报错退出。复核完成后生成合并的 `releases.json`，保留原发布时间、其他平台和历史版本。
6. 资产就绪后将生成的 `releases.json` 更新到 CNB main，匿名读回验证。Windows 依赖旧版 blockmap 和旧安装包缓存，Mac 依赖与增量计划匹配的旧 ZIP 缓存。基线缺失时客户端走全量下载。
7. Windows 提交 Microsoft Store。区分“已上传”“已提交认证”和“已正式上架”，不将待认证状态写成发布完成。Mac 不执行微软商店步骤。

公开索引的 `assets` 列出已验证的更新资产。Windows 一组包含 EXE、blockmap 和 `latest.yml`。Mac 一组包含原生 arm64 ZIP、`latest-mac.yml` 及清单声明的可选增量计划。客户端按数字版本选择最高的完整稳定发行。

```json
{
  "schemaVersion": 1,
  "releases": []
}
```

CNB main 仅保留 README、公开索引和必要发布配置；不复制 VoxCue 应用源码。仓库标签自动生成的 Source code 归档是 CNB 平台功能，其内容只来自该发行仓库。

## 验证入口

- `download-sources.test.ts`：CN／HK／MO／TW／海外、超时、取消、异常响应、固定地址边界。
- `update-releases.test.ts`、`update-cache.test.ts`、`windows-update-signature.test.ts`：未来版本、平台完整性、缓存源归属及签名认证。
- `components.test.ts`：CNB 组件下载保留归档／解包内容摘要与现有安全缓存行为。
- Windows `test/scripts/updates-differential-smoke.mjs`：生产分流和更新适配器、真实 NsisUpdater；海外增量与大陆增量／全量故障矩阵。用两份已签名发行目录作为只读输入，不安装。
- 公网验收用 `--mirror-base` 指定 GitHub 下载目录 `https://github.com/NCPub/VoxCue-release/releases/download/`，或 CNB 下载目录 `https://cnb.cool/voxcue-release/voxcue-release/-/releases/download/`。保留旧图的版本用 `--mirror-case=incremental` 验证真实 Range 增量。已撤下旧图的版本用 `--mirror-case=missing-old-blockmap` 验证上游实际返回 404、一次全量下载及最终签名摘要。两种用例都需要本地保留的原版安装包和清单、blockmap。
- Mac `test/scripts/updates-differential-smoke.mjs` 从两个发行源到本机回环服务验证增量请求、全量回退与取消。可传入实际旧、新 arm64 ZIP 核对传输字节和新版归档摘要。
