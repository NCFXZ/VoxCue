# Mac 开发与发行：原生音频、窗口与启动入口

## 2026-10-25 当前共用界面

Mac 已撤除原生展示适配，直接使用与 Windows 相同的 shared按钮、Radix下拉菜单、毛玻璃及页面布局；通用应用图标共用 Fluent UI Regular；不再存在原生控件/材质几何投影、macOS26启动门槛。新构建最低为 Apple Silicon/macOS 14.2，系统音频、权限、凭据、Dock/窗口生命周期与更新保留。详见 [共用桌面界面](../../shared/docs/PLATFORM_UI.md)。以下历史原生展示描述均已被此项替代，不能继续作为当前实现或测试入口。


当前源码版本0.5.10，最低系统14.2，固定Qwen/CPython、Electron及凭据助手保持既有身份和运行时版本。此前发布的macOS 26+安装包与签名清单不会因源码修改而改变。内部控件及材质参数由shared提供；Mac主窗口恢复适配Liquid Glass前的Electron sidebar vibrancy/followWindow，网页底板透明以透出系统毛玻璃。聊天与面试均按旧滑块100%设置，面试大背景保留完整曲线60%的透视底色，内部玻璃最终统一聊天输入框网页材质。系统音频和权限仍由Mac专属助手提供。

## 双击启动

双击项目中的 `macos/VoxCue.app` 或执行 `pnpm start`，都将打开同一个本机签名应用（`com.voxcue.app`）。项目入口指向 `~/Library/Developer/VoxCue/` 中当前检出目录的最新构建，以免文件同步服务改写包内元数据。可以将项目入口拖到 Dock，重复打开会聚焦已有窗口。修改源码后运行 `pnpm build` 更新此入口。正在运行的版本可正常退出，再次双击即使用新构建。后续构建会清理已退出的旧副本。

开发工具按用户安装，由 nvm 管理 Node；仓库根的 `.nvmrc` 固定 Node 24.23.0，`packageManager` 固定 pnpm 12.25.1。当前工具链使用 npm 11.21.3、Corepack 0.36.0，不因目录迁移升级版本。已有 nvm 后，在仓库根准备：

```sh
nvm install
nvm use
npm install --global corepack@0.36.0
corepack enable pnpm
corepack install --global pnpm@12.25.1
pnpm --dir macos install --frozen-lockfile
```

Node 工具链位于 `~/.nvm/versions/node/`，Corepack 缓存默认位于 `~/.cache/node/corepack/`。pnpm 使用用户级 store/cache（以 `pnpm --dir macos store path` 为准，默认分别为 `~/Library/pnpm/store`、`~/Library/Caches/pnpm`），Electron 下载缓存使用 `~/Library/Caches/electron`。不把项目的 `node_modules` 放到全局，根和 `shared` 也不安装依赖。

Rust/Cargo 同样由当前用户共用，使用 [Rust 官方 rustup](https://rust-lang.org/tools/install/) 管理，沿用 Rust 1.94.0：

```sh
rustup toolchain install 1.94.0-aarch64-apple-darwin --profile minimal
rustup default 1.94.0-aarch64-apple-darwin
```

命令入口为 `~/.cargo/bin`，工具链位于 `~/.rustup/toolchains/`，Cargo 下载缓存使用 `~/.cargo/`。在 `~/.zshenv` 和 `~/.profile` 中加入 `[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"`，让新开的登录 shell 及非交互 zsh 都能找到工具；现有终端执行 `. "$HOME/.cargo/env"` 即可生效。不再安装项目内或测试临时目录内的 Rust 副本；构建输出和测试资料仍按原入口隔离。

打包在临时目录中，从同一用户级 store/cache 离线安装冻结的生产依赖。如果缓存已清理，先执行 `corepack pnpm --dir macos fetch --frozen-lockfile`，按当前锁文件、包摘要和供应链策略重新填充缓存。Sparkle、DMG 公开辅助包、固定公开测试模型/音频缓存保持本平台原位置；编译缓存、图标修订记录、原生二进制、私有 CPython/MLX、签名开发宿主及签名身份也保留原位。

之后在仓库根执行：

```sh
corepack pnpm build
corepack pnpm start
# 使用已编译的资源重建本机签名 App
corepack pnpm build:launcher
# 实际设备与窗口验证（会请求系统音频/麦克风权限）
corepack pnpm test:audio:native
corepack pnpm test:window:native
corepack pnpm test:launcher
```

Mac build包括Core Audio助手、屏幕权限绑定、固定Qwen运行时、共用Electron/Renderer及VoxCue.app。build:shared 编译共用 Electron、桌面和移动界面；不生成平台内容控件、Liquid Glass或局部系统背景绑定。除主窗侧边栏保留sidebar vibrancy外，内部玻璃使用shared聊天输入框的网页材质；Windows无局部原生模糊接续任务。最低14.2保持。需要已安装的Command Line Tools，不需要完整Xcode或虚拟声卡。Node/Corepack/pnpm、Rust/Cargo 工具及下载缓存由当前用户共用；依赖、编译缓存、开发宿主及构建留在macos，shared/local-models仍是下载脚本的可移植权重目标。原生重建可通过 `VOXCUE_CARGO` 显式选择固定用户级工具链，CMake 和开发 Python 仍由调用者指定，不以系统 Python 替换应用私有运行时。

## 界面图标

桌面界面通过 `shared/src/components/icons.tsx` 使用共用 Fluent UI Regular 图标，手机页面使用共用移动图标。品牌 Logo、应用 ICNS 与 AppKit 系统控件各自保留原有资源。

## 原生音频

1.5.7 的 Mac 采集适配器继续负责设备和音频帧，回声消除由[共享实现](../../shared/electron/backend/speech/echoCancellation.ts)处理。远程识别由主进程持有服务地址和凭据，通过初始化时传入的专用端口收发。Silero ONNX 和许可证在本机目录缺失时可复用[按摘要校验的公共缓存](../../shared/scripts/public-model-cache.mjs)，`npm_config_offline=true` 时缺件直接报错。

在已解锁的本机控制台，从 `macos/` 串行运行 `node test/scripts/account-network-smoke.mjs`、`node test/scripts/audio-restart-smoke.mjs` 及 `node test/scripts/echo-cancellation-smoke.mjs --runtime-bundle`。脚本使用临时配置、回环服务、合成音频或固定公开样本。真实设备采集和正式包验证另行执行。

屏幕捕获权限独立于音频检查：开场只读显示屏幕权限，未获授权仍可开始纯语音面试；截图发送前仍实时检查。设置 → 面试设置 → 允许捕获屏幕可点击申请、打开系统设置或重新检查，返回焦点自动刷新。状态来自系统而非本地保存的开关；未生效时正常退出再打开，不能自动改 TCC 或替用户开启权限。

macos/native/ScreenPermission.mm 为 Node-API 8 绑定，在 Electron 自身身份下使用 [CGPreflightScreenCaptureAccess](https://developer.apple.com/documentation/coregraphics/cgpreflightscreencaptureaccess%28%29) 查询、[CGRequestScreenCaptureAccess](https://developer.apple.com/documentation/coregraphics/cgrequestscreencaptureaccess%28%29) 申请，不读取图像或录屏。申请仅由用户点击触发，异步执行；已拒绝/未生效时可打开固定隐私页面。Mac build 包含 build:permissions，头文件复用本机 Node.pkg 并缓存在 macos/.cache/node-api-headers；绑定在 native/bin，SDK/厂商依赖不修改。开发宿主/启动器带 NSScreenCaptureUsageDescription，更新宿主时保留旧副本供仍运行的应用，不强行退出用户窗口。

权限专项为 corepack pnpm test:screen-permission：真实原生查询与已授权幂等请求，加隔离合成 UI 授权/拒绝/撤销；不会自动点击真实 OS 新授权或保存真实屏幕像素。新授权弹窗由用户正常使用验证。

平台边界：Mac 只能读取 windows；同步、构建、格式化与图标工具不写另一平台。Electron 编译只生成 shared/macos，拒绝 Windows 输出，启动回归检查实际加载模块。Windows 旧配置及旧 dist-electron/macos 保留，交由 Windows 本机同步/重建；厂商跨平台资料与受保护恢复档案保留。

macos/native/AudioCapture.mm 使用 Core Audio。系统音频是绑定所选输出设备的私有 process tap；麦克风使用所选输入设备的 HAL IOProc。仅聚合 tap，不把双向物理设备的麦克风混入系统音源；不改变默认设备、采样率、硬件音量或播放静音状态。两个音源各自输出已有 Float32 PCM 包协议，经 utilityProcess 送入唯一共用 Paraformer/Silero Worker，没有新增推理后端。

面试采集控制器在本机加载固定的 WebRTC AEC3 0.3.0。所选输出设备的播放声为参考，即使系统转写静音也可供麦克风消回声。麦克风重采样至 48 kHz，按 10 ms 分帧，使用两路的 Core Audio 主机时钟对齐，最多等待参考 80 ms。录音取得可靠参考下的残差，转写取得同时间轴的原声或纯外放对应的等长静音。缺少可靠参考时保留原声。独立听写保留原采样率。暂停与停止时排空滤波延迟和最后短帧。

用户打开面试准备后可预览获准设备的电平。启用面试录音时，应用把单声道 16 kHz WAV 保存于当前账户本机目录。本机模型在此 Mac 上转写。选用语音 API 或自建语音服务器时，应用使用随音频助手分发的 Silero 模型在本机分句，并把音频发送给所选服务。系统设备或默认路由变化时，控制器排空旧助手的两条管道，再有界重试。权限、损坏的 PCM 与队列背压会保留具体故障。HAL 支持小端 Float32/Float64 与有符号 Int16/Int32 紧密 PCM，按通道转单声道。无锁单生产者/单消费者队列上限为 32 包或 1.5 秒。写线程只复制有效包头与样本，再归还槽位。旧 Qwen 的 500 ms 静音检测可使用随应用分发、按大小与 SHA-256 校验的 Silero ONNX，安装该模型时可单独使用多语言识别组件。

Apple 没有公开的系统音频授权状态查询。按照[官方 Core Audio taps 文档](https://developer.apple.com/documentation/coreaudio/capturing-system-audio-with-core-audio-taps)，首次从 tap 聚合设备启动时系统才询问授权。Mac 检查因此短暂启动零采样 IOProc 后立即释放，用于请求授权和验证原生初始化结果；它不读取缓冲、不返回音频、不加载 ASR，不拿 screen 或 microphone 的状态替代系统音源。真正的音源可用性还依赖后续采集帧和运行错误。禁用麦克风时不请求其权限。

macos/.tools/electron-dev 是带 VoxCue 名称和明确用途说明的本地 Electron 宿主副本；厂商 node_modules 不修改。热重载宿主与封装后的应用共用固定本地自签名证书，不等同 Developer ID 分发签名或公证。正常系统权限由用户决定，应用不修改 TCC 数据库或自动开启权限。

0.6.7 的开发宿主与正式应用在签名前共用 `localize-usage-descriptions.mjs` 生成权限用途的 `InfoPlist.strings`；简体中文取自原 Info.plist，英文作为其他系统语言的回退。系统权限面板按 macOS 语言选择，不受应用内手动界面语言影响；启动器只负责 exec 到开发宿主。

## 固定本地签名与登录保留

本机构建将当前前端、主进程和原生组件一起封装并签名，云账号和密钥可直接通过 `macos/VoxCue.app` 使用。冻结的 v11 助手在访问钥匙串前校验父进程的产品标识 `com.voxcue.app`、固定证书与 Hardened Runtime。`pnpm dev` 使用独立的 `com.voxcue.development` 热重载宿主，供本地账户和界面调试使用。

2026-10-19起，源码的开发和正式打包入口复用同一证书；已发布的旧安装包仍保留原ad-hoc签名。公开指纹在`macos/local-signing-public.json`，身份与口令仅保存在被Git忽略的`macos/.tools/development-signing/`专用钥匙串目录，目录0700、文件0600，私钥不可导出。构建只解锁此专用钥匙串，按证书指纹与原bundle ID签名并核对资源，不修改登录钥匙串的现有项或ACL，也不将自签名证书加入系统信任。Sparkle既有Ed25519密钥及公钥不变。

首次准备身份的显式入口是仓库根的`node macos/scripts/setup-development-signing.mjs`。本机身份已建立，后续构建无需重新创建；该入口重复运行也只复用原身份。**请保管并自行安全备份整个私密目录，禁止在清理缓存时删除，不上传或打包。** 新机器或目录丢失时需恢复原身份；有公开指纹后setup拒绝生成替代证书，构建缺失/错配也不会回退ad-hoc。

应用名、bundle ID、userData 路径、登录密文和现有 `VoxCue Safe Storage` 项保持，不重置登录。仅固定应用证书不能证明历史钥匙串项授权和自签名代码的 partition identity 会跨版本保持。0.5.5 改由独立固定签名的 `VoxCue.Credentials` 执行加解密，原字节随应用复用；首次从旧项读取同一密码后创建助手自有保护项，不删除或修改旧项/ACL，不改变原 v10 密文格式。首次迁移仍可能需要系统授权，拒绝时保留原资料；不自动输入密码或点击授权，不承诺系统永不提示。机制及固定副本保护见 [Mac 凭据说明](CREDENTIALS.md)。

Mac目录运行`node test/scripts/development-signing-smoke.mjs`检查开发/正式两组不同构建的稳定身份、嵌套助手和开发权限声明保留、替代签名拒绝；追加`--packaged`会在系统临时目录构建实际正式应用并核对证书和密钥排除，不生成DMG/更新ZIP或发布。临时文件退出清理，输出仅终端，不访问现有登录资料。

## macOS 窗口

清单 1–10 的页面、设置和通用交互已按用户确认共用；置顶、穿透和图标隐藏保持自动，不新增开关。Mac 的 Dock/应用原生主题/原生穿透调用在 macos/electron/presentation.ts，通过共享 NativePresentation 类型端口连接 main；主进程仍负责面试生命周期、授权和恢复竞态。纯布尔展示能力经可信窗口参数传给沙箱 preload，Renderer 只按就绪状态启用效果。Windows 文件只读，未接入能力显示待适配，实际效果与验收留待 Windows 本机。

开发宿主的 CFBundleIconFile 指向包内 voxcue.icns，与现有 Mac 应用图标同源；宿主缓存纳入 ICNS 内容摘要。结束面试恢复 Dock 时，在显示前后重设 VoxCue 图标，避免回退到 Electron 默认图标。宿主通过暂存生成、保留旧运行副本后切换，不原地改写正在运行的宿主。

Mac 图标使用本平台 IconBuilder 从共享高分辨率原图生成：1024px 画布内素材832px、四边各96px透明留白，配套全尺寸ICNS。Dock与启动器共用macos/public衍生图。2026-10-19用户最终提供新的PNG，当前仅缩放并保留其轮廓和透明通道，不再叠加前一版自绘连续圆角或白色底板；共用原件原字节保留，两平台图标由同一源派生。原生检查入口为`node test/scripts/app-icon-smoke.mjs`，以临时透明合成图检查不增加底板/裁切、各尺寸与ICNS结构，退出清理。正常退出再双击VoxCue.app使用新的本地开发图标，无需重启Dock或清理系统缓存。

主窗口和登录窗口使用macOS原生红绿灯、隐藏标题栏与系统圆角；共享页面为红绿灯避让，不绘制Windows式窗口按钮。内部按钮、下拉菜单、输入框和材质与Windows共用。macOS系统菜单栏保留应用/文件/编辑/窗口角色，以支持系统快捷键。Dock继续使用VoxCue应用图标；面试浮窗的双面板布局与结束确认交互保持。

进入面试、浮窗准备显示时自动隐藏本应用 Dock 运行图标及主窗口，结束面试后恢复；不修改系统 Dock 偏好或手动固定的启动项。浮窗使用 floating 层级，在所有桌面和全屏应用上可见，失焦不抢键盘焦点，显示/恢复或置顶意外关闭时重新应用。重复启动优先聚焦当前面试浮窗；正常退出应用时不重新显示 Dock 图标。生命周期在当前完整矩阵中通过隔离合成窗口验证。

浮窗透明画布默认鼠标穿透，只有工具栏、双面板、缩放热区和提示卡保留鼠标交互；面板间隙、外圈和空提示区可操作后方应用。Electron setIgnoreMouseEvents 配合 forward 鼠标移动恢复可见区域命中，拖动期间不切换；失焦不重复设置置顶或抢焦点。该控制只由当前浮窗主 frame 发送单个布尔值，不开放任意原生窗口控制；Windows使用其平台适配器。需要正常结束面试、退出并重开以加载 main/preload/Renderer 更新，验收使用隔离合成窗口。

关闭主窗口先保存，随后驻留 Dock；激活 Dock 根据当前账户恢复主窗口或登录窗口。取消退出不会让后续关闭误退出；Cmd+Q 会在保存完成后真正结束。已有 userData、凭据、聊天和个人资料路径/存储键保持。Renderer只接收不可变系统能力，不访问Node或process.platform。

## 共用窗口布局与外观

内部应用控件、菜单和材质以[共用桌面界面](../../shared/docs/PLATFORM_UI.md)为准。当前产品只有一套shared Renderer，不存在AppKit控件/玻璃或旧Mac回退。侧栏、聊天、个人信息、知识库、记录、面试和所有弹窗均使用共用布局。原生系统窗口生命周期继续由Electron适配，快捷键、Dock恢复、音频权限、凭据和更新保持。

## 验证与边界

当前验证入口见[测试说明](../../shared/test/README.md)。使用隔离合成账户、资料和公开固定音频/模型测试完整功能、对抗输入、20轮面试与10分钟双路转写；不读取真实账户或采样硬件。测试输出仅终端/临时目录，退出清理。macOS 14.2编译和包声明仍需旧系统实机复验，Windows DPI/系统集成由Windows本机执行。

在macos目录执行：

```sh
corepack pnpm typecheck
corepack pnpm check:architecture
corepack pnpm check:workspace
corepack pnpm build
corepack pnpm test
node ../shared/test/scripts/functional-suite.mjs
node test/scripts/ui-refinement-matrix.mjs
```

默认完整矩阵使用临时签名薄包核对新构建；不会改写历史发行资产或替换真实安装；0.5.10发行须另外验证最终安装包。旧系统不能通过只改包声明获得保证，仍须检查所有固定运行时的部署目标并在对应系统验证。
