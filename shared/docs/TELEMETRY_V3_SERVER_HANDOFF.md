# VoxCue 1.5.1 统计与安全事件服务端交接

VoxCue 1.5.1 沿用已发布的 v2 基础统计，另以统一 v3 传送面试、模型调用、语音及更新明细。2026-11-30 核对私库 `NCFXZ/VoxCue-server` 的 `main` 为 `ac89b06f7d67f753d80c09cab5e127835cd953e8`，对应 0.6.3、SQLite schema 12。1.5.1 使用同一 v3 生产实现，本次私有完整补丁同时更新备份测试夹具及说明。运维在部署时核对实际镜像和数据库版本。[接收入口](https://github.com/NCFXZ/VoxCue-server/blob/ac89b06f7d67f753d80c09cab5e127835cd953e8/src/usage-ingestion.ts) · [服务端 API](https://github.com/NCFXZ/VoxCue-server/blob/ac89b06f7d67f753d80c09cab5e127835cd953e8/API.md)

## 一、交付范围

| 补丁内容 | 维护者上线时需要完成的工作 |
|---|---|
| v3 接收、校验、回执和独立队列健康；v2 保持原协议 | 在数据库副本确认 schema 12 升至 13，为 v3 配置可信入口和容量告警 |
| 面试、AI、语音、组件及更新事实，近期聚合与长期去标识日报 | 选择统计时区并固定，通过受保护管理 API 获取报告 |
| IPv4／IPv6 离线地域解析、小样本抑制 | 配置可信代理和本地国家前缀文件；空配置会产生来源不可用的覆盖记录 |
| 独立的加密安全证据、查询审计、恢复及水位核查工具 | 准备恢复密钥、查询卷、独立归档及外部水位保存位置，再按私有运维说明启用 |
| 用量、耗时、失败和覆盖率字段 | 报表维护者另行配置价格、显示名称、订阅及通知，注明缺失样本 |

## 二、接口与兼容

| 客户端 | 现有服务器 | 适配后的服务器 |
|---|---|---|
| 只支持 v2 的旧版 | 继续执行原协议 | 原 URL、状态码、字段、票据、回执和 26 项统计原样工作 |
| VoxCue 1.5.1 | 基线对匿名 v3 能力查询返回 401。v2 照常上报，v3 保留原事件 ID，约 24 小时后重新探测 | v2 提供原有计数，v3 一次接收全部明细。两者各有回执和健康计数 |

账户和备份 v1、既有 `/v2/telemetry/{capabilities,identity,events}`、旧后台查询均不需要修改。v3 新增 capabilities 和 events 两条 HTTPS 路由并单独配置反向代理允许的方法、正文上限、速率与监控。先完成存储迁移和接收器，再开放能力声明。管理端的新版查询也请新开路径。

**`GET /v3/telemetry/capabilities`**。匿名、禁止缓存。返回下面的能力值，`serverTime` 用服务器当前 UTC 毫秒，`serverVersion` 取已部署的服务端版本。旧 v2 能力响应不能代替该声明。

```json
{"schemaVersion":3,"versions":[3],"serverTime":1795996800000,"serverVersion":"0.6.3","anonymous":true,"accountAttribution":"event-time-ticket","receipt":"per-event-terminal-rejections","limits":{"batchEvents":50,"bodyBytes":131072,"pendingEvents":2000,"eventProofTtlMs":2592000000,"deliveryTtlMs":2592000000}}
```

**`POST /v3/telemetry/events`**。匿名传输 JSON，无 Authorization 或 Cookie。下例为一条本地模式的合成事件。生产时间由发送端填入。

```json
{
  "schemaVersion": 3,
  "installationId": "6872bf53-e5f3-4a29-8a1d-f33d1404ddaa",
  "runId": "19049469-6d11-48f4-bd4b-4bf3377a9377",
  "sentAt": 1795996810000,
  "events": [{
    "schemaVersion": 3,
    "id": "c3407e80-776c-4cca-8be5-859b64ee4bee",
    "installationId": "6872bf53-e5f3-4a29-8a1d-f33d1404ddaa",
    "firstSeenAt": 1795996700000,
    "runId": "19049469-6d11-48f4-bd4b-4bf3377a9377",
    "occurredAt": 1795996800000,
    "version": "1.5.1",
    "platform": "macos",
    "accountMode": "local",
    "data": {"type":"service_configuration","target":"speech_server","action":"add","outcome":"success"}
  }],
  "health": {"counterId":"40b61fff-17ce-4946-90ad-e240e0a6ec2f","sequence":1,"attempts":1,"failures":0,"pendingEvents":1,"oldestPendingAt":1795996800000,"droppedEvents":0}
}
```

成功示例为 `{"schemaVersion":3,"acceptedIds":["c3407e80-776c-4cca-8be5-859b64ee4bee"],"rejected":[],"healthAccepted":true}`。客户端验证整个回执后仅移除已确认或永久拒绝的事件。永久拒绝形如 `{"index":0,"id":"原事件UUID","code":"invalid_event"}`，下标从零起，id 可省略。可用 code 为 `invalid_event`、`invalid_identity`、`identity_proof_required`、`invalid_identity_proof`、`event_expired`、`event_conflict_or_account_unavailable`。保留部分回执与空健康批；未提及项会重试。临时故障返回 429/503 及合适的 Retry-After。超时或错误版本回执可导致整批重投。

- 每批最多 50 条、131072 字节，回执最多 16 KiB。发批前队列落盘。v3 客户端明细队列上限为 2000 条、4 MiB、30 天，独立于 v2；长期离线或旧服务器超出窗口会损失普通明细。正式 v2 基线对匿名 v3 能力查询返回 401，已适配服务端关闭 v3 后返回 404。客户端收到这些状态或 405、501 时按 v3 未开放退避约 24 小时，跨重启保留。安全调查记录由服务器直接产生并持久保存。
- 使用既有 v2 身份票据。账户事件附 `identityProof`，服务端依照既有 HS256 签名、issuer、audience、安装绑定、事件时间、投递截止及账户状态验证；仅授予统计归属。匿名和本地事件无票据。禁止信任客户端 userId，禁止将票据写入日志／事实表。无法证明归属的账号事件不能转成匿名事件。事件的 runId 可以属于之前的进程，重启后投递合法。[既有票据与时间语义](CLIENT_TELEMETRY.md)
- 以协议、安装及 event.id 建唯一约束，重复相同载荷幂等确认，内容冲突只拒绝该项。用于比较的摘要取验证后的事件语义与服务端解析的归属，避开票据原文。接收事务提交业务事实、去重凭证和本批健康水位后发 ACK。长期日报由单独的封存任务生成。跨协议同一业务请求用业务 ID 关联。地域取第一次成功接收时的结果，重传时不覆盖。
- 健康 `sequence` 在 v3 的 counterId 内有序；消费键应含协议、installationId、counterId。队列重建可出现新 counterId。绝对 attempts、failures、droppedEvents 取单调增量，pendingEvents 取最新快照。健康批不产生用户活跃记录。使用服务器接收时间记录输送延迟，操作发生时间用于历史报表。
- 对未知字段、非枚举文本、非法计数、错误身份、超大载荷及时间窗独立校验，不信任客户端校验。可复用 v2 验证函数，但应有独立 v3 入口、事件字典、计数器和写入事务。桌面端的本地信封含不透明 `identityRef`，这个字段禁止出现在 HTTP 中。[传输与回执](../electron/backend/telemetry/protocol.ts) · [明细契约](../electron/contracts/telemetryDetails.ts)

## 三、面试与服务数据字典

| 事件与粒度 | 主要字段 | 用途和计算规则 |
|---|---|---|
| v2 面试尝试、开始、进度、结束 | interviewId、startedAt、activeMs、effective、sequence、outcome、stage | 漏斗的权威分母。每场快照取最高有效序号，activeMs 为绝对值。尝试按 interview_attempt.occurredAt 入组，已开始场次另可按 startedAt 统计。保留预检失败和异常结束 |
| v3 `interview_context`，每次进入面试启动流程 | interviewId、inputMode、audioSources、autoAnswer、autoRecord、knowledgeBase、language | 说明预检前选择。inputMode 为 remote/transcription，音源为 none/microphone/system/both；语言是固定代码或 other。结合实际服务事件分析设置到实际使用的转化 |
| v3 `ai_service_usage`，每次有实际服务路由的用户回答请求 | requestId、interviewId?、context、trigger、connection、provider、model、effort、outcome、errorCategory?、elapsedMs、firstAnswerMs?、inputTokens?/outputTokens?/totalTokens? | 用 requestId 与 v2 ai_request 关联，整体请求数只计一次。区分准备聊天和面试、手动和语音自动触发，无法在主进程关联的自动来源单列 unknown；供应商给出的 token 单独算覆盖率。首次回答为主进程收到首段可输出文字 |
| 同一 AI 事件中的可选语音关联 | speech?、speechFinalToFirstAnswerMs?、speechEndToFirstAnswerMs? | 同一场、可对应的自动问题分别测“最终转写→首段回答”和“说完→首段回答”。只用有配对观测的样本。手动输入保持独立；无原生句尾信号时不能补算 |
| v3 `speech_recognition`，每段识别器生命周期 | interviewId、segmentId、startedAt、recognition、trigger、endedBy、outcome、failureSource?、elapsedMs、startupMs?、firstFinalMs? | 每段可按 start/switch/reconnect 识别启动和切换，用 segmentId 去重；同场多服务可分别使用。恢复、暂停和切换分别分析。firstFinalMs 从该段开始算 |
| 同一识别段的质量和音频 | finalSegments、failedSegments、gaps、automaticReconnects、failures、endToFinalBuckets、endToFinalUnknown、audioMs | failures 按固定故障族；说完→最终转写为直方图，非累计毫秒上界依次为 250、500、1000、2000、5000、10000，末桶无上界。只合并各桶计数再求分位；未知样本单列。audioMs 是各音源确认处理的音频总量，含静音、双音源可重叠 |
| v3 `speech_api_transfer`，官方 API 的传输增量 | interviewId、segmentId、recognition、requests、sentAudioMs | 同一段可收到多条增量，用 event.id 幂等后求和；晚到归原段。用于估算发送音频，不作供应商结算凭证。自建与本机识别没有此官方 API 指标 |
| v3 `service_configuration`，一次配置操作 | target、action、outcome | 按 AI／语音目标及 configure/add/edit/validate/enable/disable/select/remove/clear_token 等有实现的操作看转化。自建保存可产生 validate 和 add/edit 两个阶段，切换服务可产生 disable 和 enable。按阶段计数，再按主体和目标统计采用人数；官方密钥新增和替换都记 configure。自建无法识别具体服务器 |
| v3 `component_operation` | component、action、outcome | 分 speech/qwen/rag 看下载、移除和失败，取消单列 |
| v3 `update_operation` | action、outcome；download 另有 method | 检查、下载和安装交接分别计数。method 为 cached/delta/full/full_fallback/unknown。check 成功包含无更新。cached 复用已验证归档，排除出网络下载量；驱动未报告方式时用 unknown。安装 handed_off 表示安装交接。采用率按 update_delivery 的目标版本归组 |
| v3 `copilot_call_usage` | 同一 requestId 下，按 SDK 报告的实际模型和推理档位分组，calls 含 count、failedCount（其中失败的调用数）、tokenCount（返回完整用量的调用数） 以及可得的 token 合计。未知与私有标识归固定类别，达到有界上限显示 truncated | 用安装、已验证归属和 requestId 关联 v3 请求。请求选择仍取 v3。调用次数和有 token 的调用次数分别作分母，不再把这些 token 与 v3 重复相加 |
| v3 `speech_recognition_checkpoint` | 同一 interviewId、segmentId 的累积识别段快照，含 sequence 和 phase。运行期间约每 15 秒产生检查点 | 按识别段的 startedAt 归统计日，取最高序号，v3 终态优先。只有检查点时标为“未观测到终态”。被强制终止时可恢复已落盘快照，最后一个采样及落盘窗口仍可能缺失 |
| v3 `speech_api_transfer_slice` | 官方 API 实际发送时间所在的 UTC 分钟，含 minuteAt、segmentId、sequence、requests、sentAudioMs。流与迟到回报保留其原始归属 | 同一安装、归属、场次、识别段和分钟取最高序号，按固定统计时区分日。v3 transfer 继续按结算日提供历史基线，两个来源独立展示 |
| v3 `update_delivery` | 检查结果区分 available、up_to_date、failure、cancelled，来源区分 network、cache、unknown。实际 offer、下载和交接记录规范化的目标版本 | 以实际收到 offer 的安装为分母，按目标版本看下载、交接及同一安装后续目标版本 app_ready。后续启动是观察到采用，不能证明某一次点击导致该次启动 |

AI 的 connection 含 account、api、self_hosted；provider 含 chatgpt、copilot、openai、gemini、deepseek、kimi、self-hosted。模型只收客户端允许的公开请求模型标识，其他归 other；Copilot 的 auto 表示用户请求自动选择。实际调用以同一请求的 copilot_call_usage 记录。已发布的 v2 历史只展示当时已采集的维度。reasoning effort 取客户端实际可知值。语音 recognition.source 为 local、self_hosted、openai、aliyun、volcengine 或 unknown。自建只发可确定的 sentence / funasr 协议；官方语音模型按固定目录，百炼的 beijing/singapore 是服务端点区域。它和用户上报出口地区是两个维度。

收到的字段按版本和契约做白名单校验。区分不适用、未观测和已观测为零。AI model 必填，未命中目录用 other；三个 token 字段同时出现或同时缺省。自建语音无模型字段；本机语音无服务地区，只有百炼填 region。查询接口要返回有效样本数、缺失数、样本覆盖率。详细枚举及组合约束在客户端契约中。[AI 明细](../electron/contracts/telemetryAi.ts) · [语音明细](../electron/contracts/telemetrySpeech.ts) · [配置与运维明细](../electron/contracts/telemetryOperations.ts)

AI 的 elapsedMs 包含资料准备与重试，firstAnswerMs 忽略推理过程中的文字。人工输入、编辑及重试没有语音等待值。effort=auto 表示客户端未明确选择档位。Token 汇总同一请求中可取得的供应商响应，用响应 ID 在进程内去重；后台标题和意图查询排除在外。完整回答伴随本地用量写入告警、搜索降级或省略过长的知识库上下文时，v3 仍计为回答成功，v2 继续沿用历史口径。按版本分别计算失败率，不能混算。

## 四、地域与安全排查

**地域分析。** 地域解析与安全证据共用 `evidenceAddress`。直连时取规范化的 socket peer 地址；直连代理命中 `TRUSTED_PROXY_IPS` 时仅接受其覆盖的单个合法 `X-Real-IP`，缺失或无效时来源为未知。运维应清空外来 `X-Forwarded-For` 并按实际拓扑验证每一跳。本地前缀库支持 IPv4、IPv6 和映射 IPv4。v3 事实保存国家代码、解析状态及库版本。后台 `geography` 按 `country` 返回达到最少安装数的国家；`geoCoverage` 按 `status`（matched/private/unknown/unavailable）和 `edition` 返回事件数。报表名称使用“上报出口地区”。离线补传、旅行和 VPN 均会影响该地区。v2 历史请求没有相应地域字段。

**安全事件。** 由服务端在可信鉴权、限流、访问和管理操作发生时写账。先登记事件目录，例如异常登录／速率限制、凭据／会话撤销、敏感账户操作、后台敏感查询／导出。查询返回证据流序号 `seq`、服务器时间 `at`、`kind`、`outcome`、原始规范化出口 `ip`、`ipSource` 和 `requestId`。同一请求的尝试及终态共用 requestId，各有独立 seq。适用时附 actorId、failure、caseId。未认证请求的主体保留未知。依据明确的调查用途划定范围，普通面试行为不自动生成永久原始 IP 访问史。客户端报错仅作产品诊断，不可单凭上报封禁或认定安全事实。

**安全事件永久保留，直至明确的人工处置。** 建独立 security_events 存储与归档，保留完整字段及原始 IP。禁用 TTL、按行数淘汰、定期删旧、账户外键级联删除和覆盖式轮转。普通统计清理、账号注销、扩容、版本迁移、数据库回滚与备份轮替均需有隔离检查。可以转加密冷存，查询须能定位并恢复原始记录；冷存对象和加密密钥的生命周期须匹配。达到容量预警后扩容或安全归档，不能通过删除最老事件解除告警。关键后台操作无法先持久化审计时阻止该操作；网络接入的故障处置需提供持久缓冲、明确告警和缺口记录。

**权限及人工处置。** 普通统计角色仅可见聚合地域；原始 IP 单独授权、近期强认证、带案件／理由、限定时间与数量。查看、检索、导出、权限和保留策略变更均写追加审计。人工销毁须有明确授权、复核、原因、覆盖主库／冷存／恢复副本的处置记录；案件保全优先。注销个人统计时剥离非必要关联，独立安全证据保留。监控容量、备份、密钥可恢复性、归档索引和完整性；定期验证跨代备份中最老事件可恢复。入口／应用日志默认不记录请求体、票据、URL 查询串或 API 密钥。发布前按实际字段、用途和留存在网站隐私说明及后台访问政策同步披露。

## 五、长期运营和可配置报表

补丁直接提供聚合查询、日报、地域阈值、容量状态及受控的安全查询。后台 `GET /admin/api/usage/details` 需要有效登录及十分钟内的重验。传 `days=1…30` 查询最近统计日（默认 7），或单传 `day=YYYY-MM-DD` 查询指定统计日。封存边界之前没有观测的日期返回 404。历史入口 `GET /admin/api/usage/details/history` 每页返回一个有观测的封存日，用响应的 `nextBefore` 作为下一次的 `before`。AI、Copilot 调用和更新原始分组各最多返回 1000 组，更新采用漏斗最多 250 组，发生截断时返回 `limitedGroups`。国家维度默认要求查询期内该国至少有 5 个独立安装，可用 `TELEMETRY_GEO_MIN_INSTALLATIONS` 配为 2 至 1000。

下表是运营维护范围。计价目录、可编辑指标、订阅和汇总导出需由运维在报表工具中配置。

| 配置／报表 | 维护者能改什么 | 口径 |
|---|---|---|
| 服务与模型目录 | 显示名、供应商分组、模型家族、能力、别名、生效区间 | 保留原枚举和目录版本。other、unknown、缺字段独立呈现，不能还原已抑制的私有模型名 |
| 面试漏斗与服务组合 | 查询周期、过滤条件、维度和分母 | 尝试 → 实际开始，再分别观察有最终转写、有首答、达到有效阈值、保存完成。有效和完成可独立发生；手动请求、未观察到识别段／最终转写分列，后者包含缺报。多种服务同场时按场去重，按请求／语音段计算工作量 |
| 趋势、留存、地区和版本 | 日／周／月、队列起始日、同比／环比、分组和可见范围 | 使用发生时间及固定业务时区；DAU/WAU/MAU、跨设备账户、跨日退出及回访用集合去重。重装可产生新的安装。地区未知、旧版本和离线覆盖单列 |
| 可靠性和等待时间 | 分组、阈值、最少样本数、P50/P95、基准窗口、告警静默 | 请求失败率明确成功／失败／取消分母；区分预检、识别与回答。延迟用单次样本或可合并直方图／分位摘要，跨天不平均每日 P95。开口末桶只报下界 |
| 用量及成本估算 | 有效日期、币种、输入／输出 token、语音发送时长单价、供应商计费单位、套餐例外 | 请求与传输分开定价。欠缺用量／价格显示未估算并给覆盖率；本机、自建、账号套餐可单列。保留计价版本以重算历史，第三方实际账单独立核对 |
| 查询、导出、计划报表与告警 | 保存视图、允许的维度／聚合、时间窗、导出列、订阅对象、静默和告警阈值 | 仅服务端配置。限制高基数查询的窗口、分页、最小展示人数和导出权限。告警带分母、覆盖率、去重键及恢复通知，避免小样本误报 |

保留现有 26 项统计定义。v3 回执按安装及 event.id 去重，事实按业务键保存，检查点和分钟分片按递增序号替换。服务端基线的普通原始事件约 35 天、回执等约 40 天、安装约 400 天，账户日汇总由 `TELEMETRY_ACCOUNT_RETENTION_DAYS` 配置。补丁封存每日可观测的分子、分母和各服务的用量。跨日独立人数需额外的跨日去重数据源。历史上未采集的字段显示“未采集”。普通数据期限不得套用到安全事件。[现有汇总实现](https://github.com/NCFXZ/VoxCue-server/blob/ac89b06f7d67f753d80c09cab5e127835cd953e8/src/usage-store.ts)

各发布版本登记支持的事件和字段；看板显示客户端版本构成、v3 覆盖率、unknown/other、缺 token／时延、普通队列丢弃、部分拒绝、重复率、处理延迟与最近成功接收时间。主表允许按 install 或 account 去重，匿名设备不可逆推出真实人数。配置变更带版本、审计、预览及可回滚的生效日期。日常调报表、阈值、目录和价格无需发桌面版；采集新信号、识别新的原始模型标识或改变传输语义，需要更新相应契约及采集端。客户端没有自由透传字段或远程脚本入口，不采集反馈表、语音／文本／截图、面试问答、服务器名称／URL、用户自定义语言文本或供应商错误正文。

## 六、上线顺序与验收

1. 取实施时的服务端 revision 与数据库快照，在副本执行追加迁移、容量检查和恢复演练。确认现有 v1/v2 调用与 26 项报表基线。为 v3 设置独立接收开关；回滚优先关入口并保留已写入的事实与安全证据。
2. 用合成凭据、本机测试服务和新旧客户端跑四种组合。测试 v3 404、429/503、超时、回执版本错误、部分回执、相同 ID 重试、永久拒绝、重启补传、账户切换与混合归属清理。模拟提交后断线；重发时 v2 请求数、v3 明细、语音时长、成本和日汇总均只增加一次。
3. 造两场合成面试，覆盖手动、自动、切换识别服务、跨午夜场景、缺少 token／句尾、首答前取消、晚到音频结算和未通过预检。从聚合追到合成事件，核对计数、漏斗、缺失值和分位区间。使用此前的旧客户端确认未知维度仍显示“未采集”。
4. 用测试代理和文档示例地址验证可信链、非可信头、IPv4、IPv6、私网和 GeoIP 未命中。检查普通事件、聚合、API 回执及错误日志均无原始 IP／鉴权票据。用独立的合成安全事件验证只有授权调查者可带理由查询。
5. 把合成安全事件的时间设在所有普通 TTL 之前，执行正常清理、容量阈值、账户注销、冷归档、升级及备份恢复。逐项比对证据流 seq、requestId、原始 IP、时间、完整性和访问审计；任何自动消失都阻止上线。验证未授权删除被拒绝、人工处置保留批准及审计。
6. 先在测试环境开放 v3，再小范围启用接收、聚合与管理查询。核对旧报表趋势、拒绝原因、队列延迟与存储增长，再扩大流量。按实际部署重新核对权限、隐私说明和安全容量告警。客户端合成回归入口为 [telemetry.test.ts](../test/unit/telemetry.test.ts)，服务端应在自己的仓库保留相应协议与保留策略回归。

## 七、运行与恢复

- **队列与归属。** 单独损坏的队列保留原件，其他健康队列照常投递。凭据库暂不可读时跳过需要该票据的已入队事件，恢复后用原 ID 和归属补投，匿名事件可先发。账户擦除尚待完成时暂缓其归属记录。旧回执只确认已发出的健康快照，在途新丢弃继续上报。
- **语音与 AI。** 暂停后仍使用相同官方语音配置时复用识别线程，新句按新段计数，旧流结算归原段。故障期间的手动问题不附失效的识别源，恢复后清除旧终态故障标记。面试 AI 使用开场绑定身份。Copilot 的过滤、截断与空回答独立于 token 是否齐全，按固定原因计入失败。
- **覆盖率与时区。** 以实际接收的 v3 事件计入明细覆盖，分母取同期可观测的 v2 安装，离线补传后重算。查看配对的 AI 请求、未完成语音段及实际 token 返回率。既有 TELEMETRY_TIME_ZONE 初始化后固定；变更历史统计日需显式迁移，按日独立人数不可跨日相加。
- **证据与原始 IP。** 当前补丁使用两个独立持久文件、加密记录、连续水位和带案件号的受控查询。发布前在快照前后各生成合成事件，恢复旧业务库／证据查询库后，使用独立归档比对已确认水位；双方均被回退时要能检测到缺口。普通报表、代理日志和导出只处理允许的维度；CDN、负载均衡及外部日志平台须在实际部署逐层核查。

- **实际调用与归属。** 每个实际路由到 Copilot 的用户请求结束时产生一条 `copilot_call_usage`。无可观测调用时 `calls` 为空，网络重投复用同一事件 ID。分组的 failedCount 在 0 到 count 之间，每个请求最多记录 1024 个调用、64 个模型／档位组合，发生截断时标记 truncated。账本、回答和实际服务用量用相同的供应商调用标识去重。系统凭据暂不可用时，归属引用留在本机，恢复后使用覆盖发生时间的票据投递。新 v3 使用独立队列，未发布草案的本机数据不导入。
- **长期报表。** 保存输入／输出 token 及样本数，联合汇总实际 Copilot 模型、档位和语音模型。更新漏斗从收到特定目标版本的安装开始追踪。观察窗口为 30 天，之后再允许 30 天晚到。按天查临时与封存结果，`coverage.v2Requests` 取长期去标识汇总，包含账号和匿名请求；`matchableV2Requests` 统计仍保有可配对 v2 事实的请求，`pairedRequests` 统计已按身份配对的请求。封存日报附 `reportVersion` 标记口径。
- **容量。** v3 分别限制事实、回执及健康记录。后台显示占用、上限与延期次数。默认事实 100 万、回执 200 万、健康计数器 20 万，任一项达 80% 报 high，达上限报 full。容量受限的混合批可先确认已完成的事件，客户端保留未提及项；全部暂缓时按 503 和 Retry-After 重试。
- **证据。** 敏感变更与待归档结果在同一业务事务持久化。证据库恢复后按请求 ID 幂等补写。首次查询将案件号绑定到最多七天的时间窗，后续只能在原窗口内查询。归档保存地址来源及限流类别，与普通统计清理隔离。独立归档、密钥和外部水位可以重建已丢失的查询副本。

## 八、交付与联调

完整补丁 `VoxCue-server-1.5.1-telemetry-v3.patch` 基于服务端 `ac89b06f7d67f753d80c09cab5e127835cd953e8`。用 `git apply --check` 核对后应用，一次从正式数据库 schema 12 升至 13。随附的 `TELEMETRY_ADAPTATION.md` 说明配置、报表、容量及安全证据恢复。完整服务端 `npm test` 在 Linux 运行，三项备份故障恢复场景依赖 `flock` 和 `/proc`。

补丁 SHA-256 为 `8d31e360e1061ad192cf1fae60ec6801e0c7575dd5db91b6c5ba69cd829a3947`。服务器签出中执行 `node scripts/sync-usage-contracts.mjs /path/to/VoxCue --check`，可验证校验器与 1.5.1 契约一致。服务端测试先运行 `npm run build:admin` 准备管理页面。备份夹具验证超限请求在正文发送完毕之前返回 413／`body_too_large`，并以实际超限数据流检查零对象、零分片。生产分块上限沿用 1 MiB。

在已构建共享 Electron 代码的平台目录运行两条联调命令。两份服务端签出均使用临时 SQLite、回环服务和合成账号。

```sh
VOXCUE_TEST_SERVER_ROOT=/absolute/path/released node ../shared/test/scripts/telemetry-v3-http-smoke.mjs --v2-only
VOXCUE_TEST_SERVER_ROOT=/absolute/path/adapted node ../shared/test/scripts/telemetry-v3-http-smoke.mjs
```

旧端验收检查 v2 回执及 v3 原 ID 留队，新端验收检查两版回执、事件发生时的归属和重复投递。v3 本机队列最多 2000 条、4 MiB、30 天。运维按实现顺序完成服务上线，并在该窗口内观察客户端补传。
