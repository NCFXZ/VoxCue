<p align="center">
  <img src="./assets/voxcue-logo.png" alt="VoxCue logo" width="112" height="112">
</p>

<h1 align="center">VoxCue</h1>

<p align="center">
  <strong>VoxCue 是一款 Windows / macOS 桌面面试准备助手。</strong><br>
  围绕简历和职位描述整理资料、准备面试技能，通过实时语音转写、AI 回答与面试记录辅助练习和复盘。
</p>

<p align="center">
  <strong>VoxCue is a desktop interview preparation assistant for Windows and macOS.</strong><br>
  Organize materials around your résumé and job description, prepare interview skills, and use live transcription, AI answers, and interview history to support practice and review.
</p>

# 简体中文

## 负责任使用

> [!IMPORTANT]
> VoxCue 旨在帮助用户准备面试、整理知识，并在获得授权的场合提供实时 AI 辅助。
>
> 使用实时建议、音频录制、系统音频采集或屏幕截取前，请确认符合适用的规则、法律和第三方服务条款，并取得必要的许可。请勿将本项目用于欺骗、冒充他人、规避考核规则或未经授权收集数据。

## 主要功能

- **面试准备**：添加简历、职位描述和附件，与 AI 讨论个人经历、项目和目标岗位。
- **技能生成与更新**：根据简历和 JD 整理面试知识与回答要点，逐项查看、选择并保存修改；参考知识与真实个人经历分开处理。
- **AI 服务**：支持 ChatGPT 和 GitHub Copilot 账号授权、服务商 API 密钥，以及兼容 OpenAI 接口的自建模型服务器。网页搜索取决于所选连接和模型。准备聊天仅在用户明确要求时检索所选知识库。
- **实时面试辅助**：分别转写系统音频和麦克风，在置顶浮窗中查看问题与回答，也可输入问题或截图提问。
- **屏幕共享隐藏**：开启保护后，面试悬浮窗在本机保持可见，并可从屏幕共享画面中隐藏，让对方看不到窗口内容。此功能需要操作系统和共享软件支持。
- **面试记录**：查看转写、回答与截图，支持定位、重命名和导出，方便复盘。
- **个人资料与知识库**：管理个人信息和文档原件，按需进行本地检索；个人资料、面试记录和知识库可分别开启云备份。
- **界面与内容显示**：支持简体中文与 English、浅色与深色及系统外观；聊天和面试回答支持 LaTeX 公式与矩阵。

## 注意事项

- **系统要求**：Windows 10 / 11（64 位）或 macOS 14.2 及以上（Apple Silicon）。
- **账号与用量**：VoxCue 免费提供，AI 功能需要连接相应服务，账号权限与用量限制由该服务决定。可跳过 VoxCue 登录使用本地模式；云备份需要登录 VoxCue。
- **本地组件**：本机语音识别与知识库检索的组件可在设置中按需下载。选择语音 API 或自建语音服务器后即可使用远程转写。开始面试前请确认音频设备和相关权限可用。
- **数据与隐私**：选用本机语音模型时，音频在本机转写。选用语音 API 或自建语音服务器时，音频会发送至所选服务。自动录音默认关闭，手动开录或开启自动录音后，WAV 文件保存在当前账号的本机面试记录中。录音不参与云备份。AI 请求会向所选 AI 服务发送任务所需的文字、相关资料片段，以及主动提交的附件或截图。
- **本地存储**：登录凭据和 API 密钥使用系统加密。个人资料、记录、导入原件、录音和保存的截图未做应用层静态加密。来源图标会向固定图标服务请求引用网站的域名，不发送网页路径、查询参数或聊天正文。
- **Copilot 退出**：官方 SDK 的系统凭据可能与独立 Copilot CLI 共享。VoxCue 退出只结束本应用会话，不删除共享凭据；撤销 GitHub 授权需在 GitHub 设置中操作。
- **使用统计**：基础统计仅包含有限的操作类别、时间和数值等信息，不包含聊天或转写正文、原始文件、音频、截图或访问令牌。
- **内容核对**：AI 生成的资料和回答可能存在错误，请核对后再保存或使用，避免将参考知识写成自己的真实经历。

## 许可证

Copyright 2026 VoxCue contributors.

VoxCue 的原创软件代码按 GNU Affero General Public License，版本 3（AGPL-3.0-only）授权，仅适用该版本，不含“或更高版本”授权。

允许商业使用、修改和分发。分发本程序或其衍生版本时，须按许可证向接收者提供对应源码；修改后的版本通过网络供用户交互时，须向这些用户提供该版本对应源码。个人本地运行、私人修改或单纯使用程序，不因此要求公开个人资料、输出内容或无关代码。程序按“原样”提供，不附带任何担保，具体权利与义务以许可证全文为准。

第三方依赖、模型、系统符号、品牌标识及插画保留各自的许可证和权利，不因本仓库开源而改为 AGPL。VoxCue 名称、Logo 和用户提供的插画不在本次软件代码授权范围内。详见第三方与素材说明。

---

# English

## Responsible Use

> [!IMPORTANT]
> VoxCue is designed for interview preparation, knowledge organization, and real-time AI assistance in authorized settings.
>
> Before using real-time suggestions, audio recording, system audio capture, or screen capture, ensure compliance with applicable rules, laws, and third-party terms of service, and obtain any necessary permissions. Do not use this project for deception, impersonation, circumvention of assessment rules, or unauthorized data collection.

## Features

- **Interview preparation:** Add your résumé, job description, and attachments to discuss your experience, projects, and target role with AI.
- **Generate and update skills:** Build interview knowledge and talking points from your résumé and job description. Review and save changes individually, keeping reference knowledge separate from your actual experience.
- **AI services:** Sign in with ChatGPT or GitHub Copilot, use a provider API key, or connect a self-hosted model server with an OpenAI-compatible API. Web search availability depends on the connection and model. Preparation chats use selected knowledge bases only when explicitly requested.
- **Live interview assistance:** Transcribe system audio and microphone input separately. View questions and answers in an always-on-top window, or ask questions using text and screenshots.
- **Hidden from screen sharing:** With capture protection enabled, the interview window stays visible to you while being hidden from the shared screen, so other participants cannot see its contents. This requires support from the operating system and sharing software.
- **Interview history:** Review transcripts, answers, and screenshots, with navigation, renaming, and export tools.
- **Profile and knowledge bases:** Manage personal information and source documents, use local retrieval when needed, and enable cloud backup separately for your profile, interview history, and knowledge bases.
- **Interface and content display:** Choose Simplified Chinese or English and light, dark, or system appearance. Chat and interview answers support LaTeX equations and matrices.

## Notes

- **System requirements:** Windows 10 / 11 (64-bit) or macOS 14.2 or later (Apple Silicon).
- **Accounts and usage:** VoxCue is free to use. AI features require a connection to a supported service, which determines account eligibility and usage limits. You can skip VoxCue sign-in to use local mode; cloud backup requires a VoxCue account.
- **Local components:** Download components for on-device transcription and document retrieval in settings as needed. For remote transcription, select a speech API or self-hosted speech server. Check audio devices and required permissions before starting an interview.
- **Data and privacy:** Local speech models transcribe audio on your device. When you select a speech API or self-hosted speech server, VoxCue sends audio to that service. Automatic recording is off by default. Starting a recording manually or enabling automatic recording saves WAV files in the current account’s local interview history. Cloud backups exclude these recordings. AI requests send the text and relevant excerpts needed for the task to your selected AI service, along with attachments or screenshots you choose to submit.
- **Local storage:** Login credentials and API keys use system encryption. Personal information, interview records, imported originals, recordings and saved screenshots have no application-level encryption at rest. Source icons request the cited website's hostname from a fixed icon service, without page paths, query parameters or chat text.
- **Copilot sign-out:** The official SDK may share system credentials with the standalone Copilot CLI. Signing out of VoxCue ends its local session without deleting shared credentials. Revoke GitHub authorization separately in GitHub settings.
- **Usage statistics:** Basic statistics contain limited information such as action categories, timestamps, and numeric values. They exclude chat and transcript content, source files, audio, screenshots, and access tokens.
- **Content review:** AI-generated materials and answers may contain errors. Review them before saving or using them, and avoid presenting reference knowledge as your own experience.

## License

Copyright 2026 VoxCue contributors.

VoxCue's original software code is licensed under the GNU Affero General Public License, version 3 only (AGPL-3.0-only). No permission to use a later license version is granted.

Commercial use, modification, and distribution are permitted. When distributing the program or a derivative version, provide its Corresponding Source to recipients under the license. If users interact with a modified version over a network, offer those users the Corresponding Source for that version. Local use, private modifications, or merely using the program do not by themselves require publishing personal data, output, or unrelated code. The software is provided without warranty; the full license governs the exact rights and obligations.

Third-party dependencies, models, system symbols, brand assets, and illustrations retain their respective licenses and rights. They are not relicensed under AGPL by this repository. The VoxCue name, logo, and user-supplied artwork are outside this software-code license grant. See third-party and asset notices.
