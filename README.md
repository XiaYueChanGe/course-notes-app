# 拾页（测试版）· 网络课程笔记助手

Next.js 16 + React 19 的本地课程笔记应用。浏览器 IndexedDB 保存课程、转写与笔记（历史导图数据保留兼容）；Next 服务端与独立 worker 通过 `data/app.db` 的 SQLite 队列通信。

## 启动拾页

Windows 下日常双击 `启动拾页.vbs`（或桌面快捷方式「拾页」），全程无终端窗口地启动同一套 Next 生产服务与 worker。启动日志写入 `logs/app-YYYYMMDD.log`。需要排障时双击 `scripts\诊断启动（会显示终端）.bat`，窗口标题显示「诊断模式」，控制台与当日日志文件会同时记录输出。停止服务请双击 `停止拾页.vbs`。

生产模式仍需在一个终端运行：

```powershell
npm.cmd run build && npm.cmd run start
```

并另开一个终端运行：

```powershell
npm.cmd run worker
```

手动生产启动固定监听 `127.0.0.1:3000`，任务与模型接口不会向局域网开放。

## 启动

使用 Windows PowerShell 时，npm 命令统一使用 `npm.cmd`。

```powershell
npm.cmd install
npm.cmd run dev
```

`npm.cmd run dev` 会同时启动 Next 开发服务和 worker。也可以分两个终端启动，`dev:next` 仅允许本机访问：

```powershell
npm.cmd run dev:next
npm.cmd run worker
```

生产模式仍需单独运行 worker：

```powershell
npm.cmd run build
npm.cmd run start
npm.cmd run worker
```

worker 每 15 秒写入心跳，最多同时处理 3 条任务，超出的排队。公开 B 站字幕优先；没有字幕时才探测并使用 Whisper。任务结果保存 24 小时。活动任务始终保留；每个客户端的终态任务最多显示和保留最近 200 条，且最长保留 30 天，未过期结果不参与数量清理。关联事件随被清理的终态任务删除，临时音频由空闲清理流程处理。

隔离启动实测先保留静态检查，再执行真实 Next 与空测试 worker：

```powershell
npm.cmd run verify:startup
npm.cmd run verify:startup:runtime
```

运行时测试要求已有包含隔离保护的生产构建。它只在系统临时目录创建 SQLite、日志和状态文件，使用动态备用端口，关闭浏览器、Ollama 和真实任务 worker；结束时按 PID/启动时间/命令行核验并清理本次实例。

## 环境变量

复制 `.env.example` 为 `.env.local` 后按本机实际情况填写。没有 DeepSeek Key 时保持为空，任务会如实返回 `AI_NOT_CONFIGURED`，不要填写占位 Key。服务端密钥只能由服务端和 worker 读取，绝不添加 `NEXT_PUBLIC_` 前缀。设置页另支持手填模型测试配置，Base URL、模型名与 API Key 保存在本机浏览器 localStorage；测试请求由本地服务端中转，不进入日志与 JSON 备份。DeepSeek 正确填法：设置页点「DeepSeek 预设」即自动填入 Base URL `https://api.deepseek.com` 与模型 `deepseek-flash`（Pro 账号把模型名改为 `deepseek-v4-pro`）；也可手动填写，Base 允许 `/v1` 结尾或误粘的完整 `/chat/completions` 地址（服务端会自动规范化）。API Key 仅本机保存，请勿在聊天、截图或共享备份中公开。

Whisper 需要可用的 Python、`faster_whisper`、`yt_dlp` 和 ffmpeg。可用 `WHISPER_PYTHON` 指定解释器；缺依赖时详细健康诊断会列出缺失项，无字幕任务会失败为 `WHISPER_UNAVAILABLE`。`/api/health` 只检查实例/构建、数据库和 Worker 心跳，供启动器快速判定；设置页通过 `/api/health?diagnostics=1` 获取 Whisper/Ollama 详细状态。Whisper 探测使用带超时的异步子进程、10 分钟缓存和并发在途去重，不阻塞 Next 事件循环。

`TASK_CONCURRENCY` 控制转写与 AI 笔记共用的任务并发上限，默认值为 3。

`SHIYE_WORKER_SECRET` 由启动器自动生成并写入 `.env.local`，用于 Next 与 worker 互信，请勿手动修改。首次运行任一启动方式（启动拾页、开发启动或分终端 `npm run start` / `npm run worker`）都会自动生成该密钥。

## 本机模型（可选）

- 首次使用：双击 `scripts\安装本机模型.bat`，自动下载（如缺失）并导入约 2.5GB 模型文件，无需打开终端或手动设置环境变量；需要 7B 版本时运行 `scripts\安装本机模型.bat --seven-b`。
- 日常使用：双击 `scripts\启动本机模型.bat`，服务已运行时会直接提示，不会重复启动。
- 本机模型只用于“本地整理后的润色”，不影响 DeepSeek 通道。
- Ollama 服务自身的日志由 Ollama 写在 `%LOCALAPPDATA%\Ollama\server.log`，不在项目目录内；项目目录只存放程序与模型。

## 数据与安全

- IndexedDB 库：`shiye-course-notes`，备份导入/导出入口在设置页。
- SQLite：`data/app.db`，开启 WAL 和 10 秒 busy timeout。
- 临时文件：`data/tmp/`，成功、失败时清理由 Python worker 创建的临时目录；取消后由空闲清理在 1 小时内回收。
- B 站请求不携带 Cookie，只允许白名单域名；短链手动跟随最多 3 跳。
- 转写任务不按天限制创建数量；`client_usage` 仅用于统计，重试不重复计数。
- `/dev/seed` 仅开发环境可访问，自检记录始终带“自检数据”标记，生产路由返回 404。
- 浏览器写请求要求 loopback Host 与同源 Origin；无 Origin 且没有浏览器 fetch 元数据的本机 CLI/自动化请求保留兼容入口。浏览器任务另由 HttpOnly、SameSite=Strict 会话绑定内部所有者，`clientId` 本身不是认证凭据。
- 任务 GET 拒绝跨站来源且完全只读。同源浏览器和 CLI 可读取尚未迁移的旧 `clientId` 记录；只有任务创建、删除、取消、重试或受保护的术语核查写操作才会一次性迁移旧归属。
- 导出阻断优先级固定为：未保存修改（UNSAVED）→ 笔记过期（STALE）→ 草稿类（DRAFT_AFTER_REPLACE / UNCONFIRMED）。STALE 是终态，优先于一切草稿类原因，不会归为 UNCONFIRMED。

## 删除清理与开发验收

- 课程/笔记删除失败时，仅将本次删除涉及的 `{taskId, courseId, mode, at}` 写入 `localStorage["shiye-pending-task-cleanup"]`（去重，最多 50 个非 dead 条目）。课程库挂载后只重试该清单；不得拉取并清扫全部 cancelled 任务，队列页取消的存活课程任务仍可用于重试。重试时若课程仍存在，只删任务行并跳过术语清理；课程不存在才同时清理术语核查记录。待清理清单只保存在当前浏览器，**不在 JSON 备份内**；条目保留 7 天，4xx 或响应结构永久失败会标记 `dead` 并停止重试。
- 清单条目必须保留原始 courseId，用于清理对应术语核查记录。历史条目缺 courseId 时记录警告并显式跳过术语清理，不得用 taskId 代替 courseId 查询 note_id。`pendingRetry` 为内部标志，不构成权限，生产环境不得由外部构造。
- 创建入口审计：`saveNewCourse` 直接写 courses/categories 事务；`importBackup` 直接写备份事务；`/dev/seed` 经 `lib/dev-seed.ts` 的专用事务；`scripts/verify-delete*.mjs/ts` 使用合成数据。它们均不通过 putRecord 创建课程。
- `window.__shiyeDeleteTest` 只允许在非 production 且显式设置 `localStorage["shiye-delete-test"]="1"` 时挂载，用于开发验收。生产部署不得设置该开关；生产构建不会挂载此钩子。

## 发行包检查

```powershell
npm.cmd run package -- --dry-run
npm.cmd run package -- --dry-run --list
```

`--dry-run` 只输出白名单摘要，不构建、不下载、不写入发行目录。依赖按 `package-lock.json` 的生产闭包收集，不包含 TypeScript/ESLint 等纯开发依赖。输出包含文件数、总字节数、最大目录、重复依赖实例及超过 4GiB 的明确警告。正式打包保留运行源码、生产构建、运行依赖与许可证、Ollama 和已导入模型；排除环境文件、SQLite/WAL/SHM、日志、缓存、临时媒体、用户备份以及重复的 Ollama ZIP 和独立 GGUF。

安装脚本调用本地快捷方式 PS1 时使用 `-ExecutionPolicy Bypass`，仅绕过当前进程对本地脚本的执行限制，不修改系统或用户级执行策略；快捷方式已存在时会覆盖同名 `拾页.lnk`。

## 校验

```powershell
npm.cmd run build
npm.cmd run lint
npm.cmd run verify:structure
```

> 思维导图功能已取消：不再生成导图；仅在转写再次确认/术语替换导致笔记变化时同步 stale 派生标记（树内容不变，撤销替换会写回 contentHash，属既有例外）。历史导图数据仍保留在本地与备份中（可读、随课程删除清理）。`verify:mindmap` / `verify:mindmap-page` 及相关浏览器回归脚本已退役，不再作为回归门槛（文件保留仅作历史参考，请勿再运行）。
>
> 备份合并规则：词库编辑不修改 `updatedAt`；合并导入时 notes 记录时间戳相同以本地为准（local wins），其他 store 按“取新”规则不变。
>
> `verify:delete` 会对其运行所用的真实库先做一次一致性快照、结束后恢复并校验（与快照 counts 一致、integrity ok）；**运行前必须停止 3000 端口应用与 worker**（脚本预检会拒绝活动任务/最近心跳/3000 占用）。**3001 端口由脚本强制预检**（探测 `/api/health`，有响应即非零退出，不会快照、不做实验）——若提示 3001 有响应，请先停止占用 3001 的服务（上一次 verify:delete 残留的 dev server 或共享 dev server）。Ctrl+C 中断不会自动恢复；恢复失败或中断后，请用 `_review-backup/<批次>/db-before-*.db` 快照在停止服务后手动覆盖 `data/app.db`。**手动恢复前必须先核 counts=19/101/integrity ok**，优先使用 `_review-backup/batch7r3/db-before-2026-11-30T00-23-50-162Z.db`（已核验）；`_review-backup/batch7r4/` 内标注 `.POLLUTED` 的快照（counts=20/102，源自一次 3001 被占的运行）**勿用于恢复**。
>
> 测试 profile 门禁：`verify-batch7` / `verify-batch9` / `capture-screens-*` 会清空 IndexedDB 并写入种子数据，运行前必须在**测试专用浏览器 profile** 设置标记，否则脚本拒绝执行：
>
> ```powershell
> # verify:batch7（3001 端口服务）：
> node scripts/init-test-profile.mjs http://127.0.0.1:3001 --cdp=http://127.0.0.1:9444
> # capture-screens（3100 端口服务）：
> node scripts/init-test-profile.mjs http://127.0.0.1:3100 --cdp=http://127.0.0.1:9444
> # 期望输出 {"origin":"...","marker":"authorized"}
> ```
>
> 已知例外（821–1024 转写页头）：该宽度为单行布局，`.transcript-head-actions` 使用 `display:contents` 参与页头 flex 排布——该元素无 role/label、不是 landmark（Chromium 目标无障碍树中不生成节点）；**视觉顺序 = 标题 → 操作 → 布局簇，DOM/Tab/读屏顺序 = 标题 → 布局簇 → 操作簇**；布局控件在此宽度为禁用态（aria-pressed 保留选中态）。焦点顺序与视觉顺序不同为已知并接受，不改 DOM。
>
> 浏览器验收环境：verify:batch7 / verify:replace 浏览器段 / capture 脚本需要 CDP（默认 127.0.0.1:9222 或 9444）与独立测试 profile；验收后请重启机器或手动结束残留 chrome 进程并删除 `C:\shiye-batch8-chrome` 之类的临时 profile 目录（勿打包进发行包）。
>
> 发行包回滚注意：`scripts/安装.bat` 为 GBK+CRLF 编码，diff 对其有损；字节副本与 SHA-256 见交付包 `binary/安装.bat`（回滚该文件请用字节副本覆盖，不要反向应用 diff）。
>
> 发行包交付形态为 zip（`npm.cmd run package`）；exe 安装包由 iexpress 生成，可能因构建环境缺失失败——此时 zip 完整可用，以 zip 为准。
>
> 截图口径：`screens-batch7r3/` 共 21 个文件 = **19 张 PNG + README.md + measurements.json**（不写“21 张截图”）。1440 转写页 T1/T2/T3 的 `centerDiff=91.79` 为上下两行布局的块中心差，不参与 D26 中心差断言；注记见交付包 `measurements-amendment.json`。

笔记章节可选 `level`：0=章、1=节、2=点，缺省按 0；`uncertain:true` 表示证据不足，缺省为 false。页面和打印页显示 `⟨证据不足⟩`，Word 在标题保留该后缀，正文不重复括注；这两个字段不进入 contentHash。`verify:structure` 覆盖结构校验、hash 不变、本地整理和旧数据兼容。

`verify:term-check` 的本机假模型 fixture 已显式设置 `allowLocal:true`，直接调用路由的 fixture 补 Host 请求头；修复仅限验收脚本，不改变生产鉴权、地址安全边界、并发或租约默认值。
