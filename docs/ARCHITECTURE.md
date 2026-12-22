# 架构说明

FolioPrism 是一个本地优先的桌面阅读器：Electron 只负责窗口与系统集成，真正的界面是跑在 `127.0.0.1` 上的一个零依赖 Node HTTP 服务提供的网页。因此同一份前端既能在桌面窗口里跑，也能用 `npm run web` 在普通浏览器里跑。

## 分层

```text
src/
  main/index.js        Electron 主进程：窗口、菜单（含 GitHub Releases 检查更新）、单实例、文件关联、PDF 矢量导出（printToPDF）IPC
  preload/index.js     contextBridge 暴露给页面的最小接口（window.readerNative）
  server/              本地 HTTP 服务（零第三方依赖，严格单向分层）
    index.js           薄总装入口：CLI 参数、Map 精确路由 + 前缀表 O(1) 分发、HTTP 服务生命周期与总装配
    db.js              统一内置 SQLite 数据内核（node:sqlite，WAL + 64MB mmap，kv_state / annotations / vocab / pdf_translations 表与 FTS5 检索表，首次打开幂等导入旧 JSON）
    http_utils.js      JSON/纯文本响应、请求体解析、并发限流与批量异步日志
    auth.js            本机访问令牌（TTL / 轮换 / 时钟注入）、HttpOnly Cookie、一次性票据、回环 Host+端口固定、same-site CSRF 防护与日志脱敏
    files.js           safeJoin 路径校验、MIME 策略、Range 传输、mtime/size 指纹头、编码探测与递归找图
    fingerprint.js     统一路径哈希、文件头尾采样哈希、mtime:size 变更指纹与工作区相对路径工具
    backup.js          备份 SHA-256 完整性摘要、JSON 结构安全边界、恢复预览与事务回滚
    zip.js             零依赖 ZIP 读取（Store / Deflate，中央目录校验、Zip Slip 与 Zip Bomb 防护）
    rag_bm25.js        零依赖汉英分离双通道 BM25（Intl.Segmenter 主词 + 2-gram 兜底、英文词干 / 前缀 DisMax），基于 node:sqlite FTS5 虚表（rag_fts 通道列 + title 列、rag_vocab 词表）与共享 folioprism.sqlite，主查询优先 AND / 前缀索引、兜底 OR，支持 fs.watch 增量建索引
    routes/            按业务域拆分的路由处理器（static.js / files.js / epub.js / search.js / translate.js / companion.js / annotations.js / vocab.js / state.js）
  translator/          服务端翻译、查词、语音与 PDF 引擎（工厂装配，严格单向分层）
    index.js           薄总装入口，对外统一导出配置、翻译、语音、PDF 与运行时接口
    http.js            基于 Node 内置 fetch 的请求（AbortSignal 超时/取消）、重试、手动重定向与 Cookie 累计、并发限流
    config.js          数据目录迁移、语言表、配置持久化与 safeStorage 加密管理
    runtime.js         跨平台外部工具探测缓存（where/which、uv tools 与离线语音）、进程树清理、任务进度表与过期缓存清理
    engines.js         Bing/Google/OpenAI 文本翻译、缓存、有道查词与语言检测（查词前优先内置离线词典）
    engines_helpers.js 语言映射、分块与响应解析、语种启发式识别、确定性英语词形还原与内置离线学术词典
    tts.js             语音路由（auto/edge/local）、原生 Edge 连接池、CLI 回退、20MB RAM LRU 与 mp3/wav 流式缓存
    tts_worker.js      原生 Node Edge TTS WebSocket 引擎（RFC 6455 帧编解码、预热连接池、350ms 双探针对冲、IP 冷却）与 edge-tts CLI 回退
    tts_local.js       sherpa-onnx 本地离线神经语音常驻 Worker 守护与空闲自动释放
    pdf.js             纯 Node 原生 PDF 文本 / 版面结构化抽取（pdfjs-dist + shared/pdf_layout，零 Python 依赖）
    installer.js       uv 独立解耦安装 edge-tts 及可选离线语音 local-tts
    python/            独立 Python 脚本（local_tts_worker.py）
  shared/formats.js    前后端共享的格式注册表与格式配色 / 图标元数据（UMD：Node require 与浏览器 <script> 同一份）
  shared/pdf_layout.js PDF 版面引擎单一来源（UMD：字体分类、公式保护 / 占位符、图形算子与表格提取、多栏 X-Y Cut、页眉页脚去除与跨页合并、翻译单元，供原生视口、流式阅读、Node translator 与单测复用）
  shared/glossary.js   个人专业术语表与译文风格预设（UMD：解析、相关性过滤、提示词拼装与指纹计算）
  renderer/            纯前端原生 ES Modules，零构建步骤（严格单向分层 core/ ← renderers/ ← features/ ← app.js）
    index.html         融合顶栏 / 独立标签栏 / 状态栏 / 引导浮片骨架
    logo.svg           棱镜 Logo 与 favicon
    app.js             薄调度入口：文件打开分流、标签/跳转历史装配、Web 本地 File API 预览、启动与 actions 桥接注册
    core/              底座层（dom.js / api.js / libs.js / state.js / state-sync.js / sanitize.js）
    renderers/         渲染层（prose.js / markdown.js / office.js / media.js / epub.js / pdf.js / pdf-viewer.js / pdf-overlay.js / pdf-flow.js / pdf-extract.js）
    features/          交互层（nav.js / lightbox.js / find.js / lookup.js / bilingual.js / settings.js / right-panel.js / companion-note.js / subtitles.js / command-palette.js / annotation-anchor.js / annotations.js / tabs.js / jump-history.js / onboarding.js / vocab.js / workspace.js / auto-reload.js / tts-webaudio.js / tts-audio.js / tts.js）
    assets/onboarding/ 离线上手文档、示意图与演示音频
    style.css
    vendor/            npm run setup 从 node_modules 复制，不入库
```

依赖方向是单向的，不要反向引入：

```text
main ──▶ server ──▶ translator ──▶ shared/glossary, shared/pdf_layout
  │         │
  └─────────┴──▶ shared/formats
renderer ──(HTTP / IPC)──▶ server / main
  │
  └──(/shared/*.js)──▶ shared/formats, shared/pdf_layout, shared/glossary
```

`renderer` 不 `require` 任何 Node 模块，只通过 HTTP 接口和 `window.readerNative` 与后端通信；`shared/` 下的共享模块（`shared/formats.js`、`shared/pdf_layout.js`、`shared/glossary.js`）均刻意写成 UMD，Node 侧通过 `require` 加载（如主进程、服务端与单元测试），浏览器侧由服务端 `/shared/<path>` 路由提供并经 `<script>` 加载。

## 内置数据内核

`src/server/db.js` 基于 Node.js 内置的 `node:sqlite`（要求 Node.js 22.5+，零第三方依赖）为每个数据目录维护一个 `folioprism.sqlite`：

- 启用 `WAL`、`synchronous=NORMAL`、64 MB `mmap` 与 `busy_timeout=5000`；按数据目录缓存 `DatabaseSync` 句柄，服务关闭时释放。
- 统一承载 `kv_state`（界面状态 22 键 + 版本/墓碑）、`annotations`（按路径哈希）、`vocab`（按规范化词键）、`pdf_translations`（按文件采样哈希 doc_sig + 目标语言 + block_id 的 PDF 译文与手工编辑，带 src_hash 校验）与 `meta` 表；schema 中预留 `text_cache` / `dict` 表，当前文本与词典缓存仍写入 `text-cache.json`。
- 首次打开在单个事务内幂等导入旧版 `state.json`、`vocab/vocab.json` 与 `annotations/*.json`；`state.json` 仍作为兼容镜像原子写出，备份导出 / 恢复预览 / 事务回滚语义保持不变。
- 全局检索索引并入同一数据库的 FTS5 虚表 `rag_fts`（`zh_w / zh_b / zh_c / en / title_zh / title_en`）与 `rag_vocab` 词表；旧版 `APP_DIR/rag/lexical/index.json` 不再读取，索引在共享库中按需重建（独立 `createBm25Index({ indexDir })` 模式仍以 `index.sqlite` 落盘并兼容旧版 `index.json`，由单测覆盖）。批注 / 生词本写入与恢复通过 `notifySearch` 即时同步索引，索引目录由 `fs.watch` + 350 ms 防抖增量更新。

## 界面外壳

- **主进程**：`titleBarStyle` 在 Windows/Linux 使用 `hidden` + `titleBarOverlay`（浅色 `#ffffff / #1f2330`，深色 `#1a1d28 / #e6e8f0`，高度 43px），macOS 使用 `hiddenInset`；`autoHideMenuBar` 隐藏原生菜单栏，由顶栏 ☰ 通过 `reader:popup-app-menu` 弹出应用菜单，主题切换通过 `reader:set-titlebar-theme` 同步窗口控制区配色。
- **渲染层外壳**：`#topbar`（44px 融合顶栏，左中右三段 flex 不重叠，Electron 右侧预留窗口控制区）→ `#tabbar`（独立标签栏，含 `+` / AI 起草动作）→ `#sidebar`（可拖拽调宽 180–420px，持久化 `media-reader/sidebarWidth`）与 `#content` → 固定 `#statusbar`（26px，文件名 / 大小 / 编码 / 格式 / 附加信息）。
- **格式配色**：`shared/formats.js` 导出 `FORMAT_STYLES` / `FORMAT_META` / `formatStyleOf()`（PDF 红、Markdown 蓝、EPUB 绿、视频紫、代码橙、音频青，各带明暗两套色）；`core/dom.js` 的 `applyFormatStyle` / `createFormatIcon` 用 CSS 变量 `--fmt-color` / `--fmt-color-dark` 驱动标签页与工作区文件行的内联 SVG 图标；`setButtonLabel` 只更新 `.tb-btn-label`，不会覆盖按钮内联 SVG。

## 原生 PDF 双语工作台

- `renderers/pdf-viewer.js` 负责按页槽虚拟滚动（`IntersectionObserver`，渲染半径 ±2 / Canvas 淘汰半径 ±4）、DPR Canvas 渲染、缩放与页码导航、PDF 大纲目录、视口优先翻译队列、单块重译 / 行内编辑 / 透视原文，以及与流式阅读共享当前页。
- `renderers/pdf-overlay.js` 负责透明文本层（`.pdf-text-block`，承接划词、查词、批注与查找）、页面背景采样配色、公式白名单 HTML 与 Canvas 裁剪芯片、防溢出字号缩放，以及导出 `@page` 布局。
- `renderers/pdf-extract.js` 的 `openPdfSession()` 提供按页懒解析的共享会话（页面缓存、并发去重、3 路并发全量抽取、大纲解析），并维护带 `mtime:size` 校验的 PDF 字节 LRU 缓存（4 篇 / 32 MB 单篇 / 64 MB 总量）。
- 译文通过 `GET/POST/DELETE /api/pdf-blocks` 持久化至 SQLite `pdf_translations` 表；Electron 通过 `reader:export-pdf` → `webContents.printToPDF` 原子导出矢量双语 / 译文 PDF，Web 模式回退浏览器打印。

## 运行方式

- **桌面**：`npm start` → `src/main/index.js` 调 `server.start()` 拿到端口，窗口指向 `http://127.0.0.1:<port>/?token=…`。
- **纯浏览器**：`npm run web`（或双击 `start.bat`）直接运行 `src/server/index.js`，服务自己打开系统浏览器。
- **打包**：`npm run dist` → `scripts/pack.js`（支持 `--platform=win32|darwin|linux` 与 `--arch=x64|arm64`）产出 `dist/FolioPrism-<platform>-<arch>/`，Windows 再用 `iscc installer\FolioPrism.iss`（或 GitHub Actions `release.yml`）编出 `setup.exe`，macOS 通过 `hdiutil` 封装 `.dmg`。

## 安全边界

服务只监听 `127.0.0.1`，但「本机」不等于「本应用」，所以：

- 除 `/api/health` 外都要求 128 位随机令牌；首次带 `?token=` 的访问会 302 并换成 `HttpOnly` Cookie。
- `isLocalHostHeader()` 只接受 `127.0.0.1` / `localhost`，`isCrossSiteRequest()` 拒绝跨站 `Origin` 与 `Sec-Fetch-Site`，抵御 DNS 重绑定。
- `safeJoin()` 做目录前缀校验；`/api/asset` 先 `realpath` 解开符号链接再卡扩展名白名单；`/api/raw` 对非白名单类型强制下载并加 sandbox CSP。
- 备份恢复先走只读的 `POST /api/state/backup/preview`；`restore` 校验 SHA-256 完整性、JSON 结构边界（深度 / 键数 / 字符串长度 / 总节点数）与滑动窗口速率限制，失败时按回滚快照整体还原。
- `POST /api/state` 支持按键级乐观并发（`baseRevision`，冲突返回 `409 state-conflict`）；客户端 `core/state-sync.js` 在 409 后重读服务端状态、异键重提、同键结构化并集合并，并通过 `folioprism:state-external-sync` 事件把结果同步到标签栏、收藏夹与工作区等内存状态。HTTPS 下鉴权 Cookie 自动附加 `Secure`。

## 打包白名单

`scripts/pack.js` 用白名单而不是黑名单：只有 `package.json`、`src/`、`build/` 会进包。新增的调试脚本、`.env`、临时笔记默认进不去；如果漏掉了 `src/` 里的运行时代码，打包版启动会立刻报错，而不是悄悄发布一个坏包。

## 发布门禁

`scripts/verify-release.js` 在打 tag 前跑，检查版本号同步、`app.asar` 与源码的 SHA256 一致（遍历 `src/` 全部文件，不写死清单）、旧崩溃代码不存在、文件对话框筛选器覆盖全部可打开扩展名，以及 `dist/release/` 里安装包与 SHA256SUMS 的一致性。

`.github/workflows/ci.yml` 在每次 PR / push 时在 Windows 与 Ubuntu 双端跑完整单元测试、Python 语法校验与 `npm run verify`；`.github/workflows/release.yml` 在打 tag 时自动产 Windows 便携包、`setup.exe`（含可选代码签名钩子）、`SHA256SUMS.txt`、9 项发布门禁校验以及 macOS `arm64` `.dmg`。


## AI / RAG 演进

`docs/AI_RAG_ARCHITECTURE.md` 记录 Local-First + 零构建 + 数据主权前提下的 AI / RAG 分阶段路线：统一文档抽取与溯源锚点、零依赖 BM25 起步、可插拔 Embedding / 向量索引适配器与隐私审计边界。自 1.16.0 起 L0 词法检索已落地：基于 `node:sqlite` FTS5 的共享 `folioprism.sqlite` 索引（`rag_fts` / `rag_vocab`），不引入任何第三方运行时依赖。
