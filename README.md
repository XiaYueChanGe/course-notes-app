# 拾页｜网络课程笔记助手

拾页是一款本地优先的网络课程笔记助手，帮助学习者把公开视频课程整理为可校对、可检索、可导出的学习材料。

从添加课程链接开始，拾页可以获取可用字幕；没有字幕时，可配置本地 Whisper 进行语音转写。用户校对并确认转写稿后，可以生成结构化笔记、整理课程词库，并导出为 Word 或 PDF。

> 当前为测试版，主要面向 Windows 本地使用。功能和运行方式可能随开发持续调整。

## 功能

- 添加和管理网络课程
- 获取公开视频字幕；无字幕时可使用本地 Whisper 转写
- 校对、编辑并确认转写文本
- 根据转写内容生成摘要和分主题笔记
- 管理课程对应的术语与词库
- 使用外部模型 API 或可选本地模型处理笔记
- 导出 Word 和 PDF
- 在浏览器本地保存课程、转写和笔记数据

## 架构概览

```mermaid
flowchart LR
    U[用户浏览器] --> UI[Next.js 页面与交互]
    UI --> IDB[(IndexedDB<br/>课程、转写、笔记)]
    UI --> API[Next.js API 路由]
    API --> DB[(SQLite<br/>任务队列与服务端状态)]
    W[独立 Worker] <--> DB
    W --> B[B站公开字幕]
    W --> WH[本地 Whisper]
    API --> AI[DeepSeek 等模型 API]
    API -.可选.-> LM[本机 Ollama 模型]
    UI --> EX[Word / PDF 导出]
```

### 主要组件

- **前端**：Next.js App Router、React 和 TypeScript，提供课程库、转写校对、结构化笔记、设置与导出页面。
- **浏览器数据层**：IndexedDB 保存课程、转写稿和笔记等主要学习数据。
- **服务端 API**：Next.js Route Handlers 负责课程任务、模型调用、健康检查及相关业务操作。
- **任务与持久化**：独立 Worker 处理耗时任务；服务端与 Worker 通过 SQLite 队列协作。
- **字幕与语音识别**：优先获取公开视频字幕；无可用字幕时，可调用本地 Whisper 转写。
- **模型**：支持配置外部模型 API；本机 Ollama 是可选能力，可用于本地笔记润色。
- **导出**：支持生成 Word 与 PDF 文件。

## 任务处理流程

```text
添加课程
  → 获取课程信息与字幕
  → 必要时进行本地语音转写
  → 校对并确认转写稿
  → 生成摘要和主题笔记
  → 整理课程词库
  → 导出 Word 或 PDF
```

## 技术栈

- Next.js 16
- React 19
- TypeScript
- SQLite（better-sqlite3）
- IndexedDB
- Python、faster-whisper、yt-dlp、FFmpeg（本地转写所需）
- Ollama（可选本地模型）

## Windows 本地运行

需要先安装 Node.js。克隆仓库后，在项目目录运行：

```powershell
npm.cmd install
npm.cmd run dev
```

开发启动脚本会启动 Next.js 开发服务和任务 Worker。日常使用也可以按项目提供的 Windows 启动入口启动应用。

生产构建与启动：

```powershell
npm.cmd run build
npm.cmd run start
```

生产模式还需要单独启动 Worker：

```powershell
npm.cmd run worker
```

应用默认只监听本机地址 `127.0.0.1`。本地 Whisper、Ollama 和模型 API 需要按各自配置单独准备；不配置模型 API 时，相关 AI 功能可能不可用。

## 配置

根据 `.env.example` 创建本地环境配置，并按需填写模型 API 等参数。密钥只应保存在本机配置中，不要提交到 GitHub。

本地 Whisper 转写需要 Python、`faster-whisper`、`yt-dlp` 和 FFmpeg。Ollama 属于可选组件，不使用本地模型时无需安装。

## 数据与隐私

课程和笔记主要保存在运行应用的浏览器 IndexedDB 中；服务端任务与状态使用本地 SQLite。模型 API 功能会按用户配置向对应服务发送请求。请在使用前检查模型服务的数据处理政策，并避免将密钥、私人课程内容或个人信息提交到公开仓库。

## 项目状态

本项目仍在迭代中。建议先在测试环境验证启动、转写、笔记生成和导出流程，再用于重要资料整理。
