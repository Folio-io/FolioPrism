# 更新日志

FolioPrism（棱阅）的版本改动记录。每个版本对应一个 GitHub Release。

## 1.17.0（2026-12-22）

「原生 PDF 双语工作台」大版本：以纯前端的**原生三层 PDF 视口**（PDF.js Canvas 原页层 + 交互透明文本层 + 原位双语覆盖层）取代 `pdf2zh` / iframe 方案，支持并排双语、原位译文与原文三态切换、公式保护与芯片裁剪、背景自适应、视口优先流式翻译与全书预译、逐段重译 / 行内编辑 / 透视原文 / 朗读，以及零依赖**矢量 PDF 导出**（Electron `printToPDF` / Web 打印）；译文与手工编辑通过 `/api/pdf-blocks` 持久化到 SQLite（按文件采样哈希识别，重命名不丢、按目标语言隔离、源文指纹变更自动失效）。同时彻底移除 `pdf2zh` 与 PDF 相关 Python 脚本，PDF 文本抽取改为服务端 / 浏览器共用 `pdfjs-dist` + `shared/pdf_layout`，版面引擎扩展为覆盖字体、公式、图表、表格、代码块、跨页合并的完整 UMD 实现。

### 原生三层 PDF 视口（前端渲染层）

- 新增 `src/renderer/renderers/pdf-viewer.js`（723 行）：按页槽虚拟滚动 + `IntersectionObserver` 视口窗口（渲染半径 ±2 页、淘汰半径 ±4 页释放 Canvas）+ DPR 上限 2.5 的高清 Canvas 渲染与取消在途渲染任务；50%–300% 缩放保锚点、页码跳转与当前页同步；PDF 目录大纲（`getOutline()` 多级解析，缺失时回退标题块生成）；扫描页 / 字体映射异常提示横幅；`原文 / 双语（左右并排）/ 仅译文` 三态切换。
- 新增 `src/renderer/renderers/pdf-overlay.js`（319 行）：交互透明文本层 `.pdf-text-block`（按行定位，支持划词、查词、批注与 `Ctrl+F`）；从已渲染页面 Canvas 边界采样中位数背景色并计算高对比前景色（深色底自动切换浅色字）；公式保护与 `{mN}` 占位符还原，行内公式仅允许白名单标签安全构建（零 `innerHTML` 注入面），复杂公式直接从高 DPI 原页 Canvas 裁剪为图像芯片；按译文长度自动缩放字号（防溢出渐隐，hover 展开）；FNV-1a 源文指纹用于持久化译文校验；`enterPdfExportLayout()` 注入精确 `@page` 尺寸。
- 原位译文块（`.pdf-bi-box`）支持逐块操作：朗读译文、重新翻译本段、行内编辑（Enter 保存 / Esc 取消，持久化为手工译文）、透视原文（peek）；悬停译文块与原文块联动高亮（`.pdf-hover-sync`）。
- 流式翻译调度：视口页与预取页优先，首 8 段小批快发、后续 16 段一批 3 路并发；支持「全书」后台按页预译（当前可视页始终最优先）、暂停保留已完成译文、强制重译清空缓存与持久化记录；切页 / 关闭时递增代次并中止在途请求。

### PDF 版面引擎（`src/shared/pdf_layout.js`，198→694 行）

- **文字与字体**：从 `page.commonObjs` 采集字体真实名称及粗体 / 斜体 / 等宽 / Type3 元数据；上标下标识别、字距粘连片段合并、倾斜与旋转文字分流；双栏 / 多栏 X-Y Cut 与阅读顺序还原、首字下沉、行尾连字符拼接。
- **公式**：行内数学片段分组并转为白名单 HTML（`<i>/<b>/<sub>/<sup>`）、分数检测、独立公式块与公式编号宿主合并、公式占位符 `{mN}` 生成与 `restoreFormulaPlaceholders()` 还原。
- **图形与结构**：`extractPageGraphics()` 解析绘制算子流，提取图片覆盖区域、矢量图元聚类、表格网线（横线 / 竖线）与栏目分隔线；据此隔离图表文字与表格单元格、识别代码块、过滤旋转 arXiv 边注与页眉页脚。
- **跨页与翻译单元**：`analyzeDocumentLayout()` 跨页合并续段（保留占位符与公式映射）、`buildTranslationUnits()` 构建跨页翻译单元、`distributeMergedTranslation()` 将合并译文按源段比例回填；检测扫描图片页（`isScanned`）与 ToUnicode 乱码比例（`garbledRatio`）。
- 全部能力保持 UMD 单一来源：浏览器 `window.FolioPdfLayout`、Node `require('./shared/pdf_layout')` 与单元测试共用同一份实现；密集型双栏学术页基准测试稳定低于 15ms/页。

### 译文持久化与矢量 PDF 导出（后端 / 主进程）

- `src/server/db.js`：新增 `pdf_translations` 表（`doc_sig`、`target_lang`、`block_id`、`page`、`src_hash`、`translated_text`、`is_manual`、`updated_at`，主键 `(doc_sig, target_lang, block_id)`，索引 `idx_pdf_tr_doc(doc_sig, target_lang, page)`）与查询 / 写入 / 按文档或仅自动译文清理预备语句。
- `src/server/routes/translate.js`：新增 `GET/POST/DELETE /api/pdf-blocks`（2 MB 请求体与 2000 条上限校验、鉴权继承）：`doc_sig` 优先用文件采样哈希 `sha256:<sampleHash>`，文件重命名后仍可命中，本地文件回退 `local:<name>:<sig>`；按目标语言隔离；`src_hash` 不匹配的旧译文在加载时自动失效；支持仅清除自动译文（保留手工编辑）。
- 原生视口打开文档即自动水合已存译文（命中后 0 次 `/api/translate` 请求）；自动译文 350 ms 防抖落盘、手工编辑 60 ms、`beforeunload` 使用 `keepalive` 冲刷。
- `src/main/index.js`：新增 `exportCurrentWindowPdf()` 与 `reader:export-pdf` IPC（`preload` 暴露 `window.readerNative.exportPdf`）：原生保存对话框 → `webContents.printToPDF({ printBackground, preferCSSPageSize, 零边距 })` → 临时文件 + `rename` 原子落盘；双语模式按双页宽横向导出、仅译文模式按单页导出；Web 模式回退浏览器打印。
- `scripts/prepare-vendor.js`：新增复制 `pdfjs-dist` 的 `standard_fonts` 与 `wasm`（排除 `quickjs-eval.*`）到 `src/renderer/vendor/`。

### PDF 抽取会话与零 Python 引擎（前端缓存 / 翻译层）

- `src/renderer/renderers/pdf-extract.js`：新增 `openPdfSession()` 按页懒解析会话（单页并发去重 + 页面缓存 + `getPagesRange` / `extractAllPages` 3 路并发 + 文档级版面分析 + PDF 大纲解析 + `dispose`），供原生视口、流式阅读与朗读共享同一 `pdfDoc`；新增 `extractSinglePageLayout()` 并行获取文本流、绘制算子流与字体元数据；PDF 字节 LRU 缓存（最多 4 篇 / 单篇 32 MB / 总计 64 MB，按 `mtime:size` 指纹失效）；加载 pdf.js 标准字体与 wasm 资源。
- `src/translator/pdf.js`：删除 `pdf2zh` 调用链路与 `PDF_CACHE_DIR`，改为纯 Node 原生 PDF 结构化抽取（`pdfjs-dist/legacy/build/pdf.mjs` + 图形算子 + 共用 `shared/pdf_layout`），保留 `extractPdfPages` / `extractPdfText` / `detectPdfLanguage` / `validatePdfLanguages`；打包版不含 `node_modules` 时自动回退到内置 `src/renderer/vendor/pdf.min.mjs` + `pdf.worker.min.mjs` 与已复制的 CMap / 标准字体 / wasm 资源，保证打包后的 `/api/pdf-pages` 与 `/api/pdf-text` 同样可用。
- 删除 `src/translator/pdf_args.js`、`src/translator/python/pdf2zh_wrapper.py`、`src/translator/python/pdf_pages_extract.py`；`config.js` 移除 `pdf.fallbackTimeoutSec` / `pdf2zhPath` / `extraArgs`，`runtime.js` 移除 `findPdf2zh` / `findPdf2zhPython` / PDF 缓存清理，`installer.js` 只保留 `edge-tts` 与可选的 `local-tts`（默认目标 `edge-tts`）；引擎路由迁移为 `/api/engine/install` 与 `/api/engine/status`。
- 翻译设置面板：PDF 引擎状态固定显示「内置就绪」，移除 PDF 引擎安装按钮与 Bing → Google 回退选项；`pdf-flow.js` 与原生视口共享 session 与译文缓存，切换视图保持页码、同步译文并还原公式占位符。

### 阅读链路适配（前端交互层）

- `renderers/pdf.js` 重写工具栏：文件名、页码输入 / 上一条 / 下一条、缩放、双语翻译、全书、原文 / 双语 / 译文、导出 PDF、朗读、流式阅读、新窗口；原生引擎不可用时自动回退 iframe。
- `features/annotation-anchor.js` / `annotations.js`：`.pdf-text-block` 纳入文档锚点索引与批注锚定，支持在原生 PDF 中划词高亮、抓取译文快照，原生 ↔ 流式切换后按 `blockId` / `blockIndex` 重新锚定与跳转。
- `features/lookup.js` / `find.js` / `jump-history.js` / `tabs.js` / `tts.js` / `app.js`：查词上下文与跳过规则覆盖 `.pdf-text-layer` / `.pdf-bi-box`；`Ctrl+F` 在 PDF 滚动容器内滚动定位；跳转历史与标签页快照新增 `pdfViewerPage` / `pdfViewerMode` 并在切换后恢复；整篇朗读使用原生段落分段；视图销毁时释放 `state.pdfViewer`。
- `style.css`：原生三层视口、页面槽、透明文本层、双语覆盖块与工具条、公式芯片、编辑态、扫描提示、响应式双栏折叠，以及 Electron / 浏览器共用的 `body.pdf-exporting` 与 `@media print` 导出样式。

### 测试与工程

- 新增 `test/pdf_layout_engine.test.js`：图形算子提取（图片 / 矢量图 / 三线表 / 线条 / 颜色）、公式与分数 / 编号保护、图表 / 表格 / 代码 / 旋转边注隔离、页眉页脚去除与跨页合并、扫描页与乱码检测、`openPdfSession` 懒解析 / 去重 / 大纲 / 全量缓存、双栏学术页性能基准。
- 新增 `test/pdf_native_viewer.test.js`：虚拟滚动与 Canvas 淘汰 / 缩放同步、背景采样 / 公式芯片 / 公式与代码保护 / 瞬时切换模式、视口优先翻译 / 单块重译 / 行内编辑 / hover 联动、目录大纲 / 扫描提示 / 流式切换 / TTS / Web 本地 PDF、文本层批注与查词、跨视图批注快照与真实双栏样本。
- 新增 `test/pdf_persist_and_export.test.js`：`/api/pdf-blocks` 持久化与鉴权、重命名采样哈希命中、语言隔离、重开自动水合（0 次翻译调用）与 `srcHash` 失效、`printToPDF` 原子保存与取消、双栏 / 单栏 `@page` 导出布局。
- 删除 `test/pdf_translate_fallback.test.js`；同步精简安装器 / 设置面板 / 分发测试断言（移除 `pdf2zh` 目标与 PDF 引擎安装用例）。`npm test` 27 套 221 项全部通过（0 失败 / 0 跳过）；`npm run verify` 9 PASS / 0 FAIL；`scripts/verify-release.js --require-release` 9/9 PASS；版本号同步至 `1.17.0`（`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt`、`README.md`、`docs/ARCHITECTURE.md`、`docs/CHANGELOG.md`）。

## 1.16.0（2026-12-19）

「瘦身重构 + 交互提速 + 界面焕新」大版本：内置 Node.js 原生 SQLite（`node:sqlite`）统一数据内核与 FTS5 检索，原生 Node Edge TTS WebSocket 引擎，前端微内核与渲染器统一，`src/` 自有 `.js` / `.css` / `.html` / `.py` 源码从 81 文件 30,449 行降至 76 文件 15,647 行（**-48.6%**，-14,802 行）；同时重做顶栏 / 标签栏 / 侧栏 / 状态栏与图标配色体系。服务端继续保持零第三方依赖、严格单向分层，单文件不超过 800 行（Node.js 版本要求提升至 22.5+ 以使用内置 `node:sqlite`）。

### 统一 SQLite 数据内核与 O(1) 路由（后端）

- 新增 `src/server/db.js`：基于 `node:sqlite` 的 `DatabaseSync`，启用 `WAL`、`synchronous=NORMAL`、64 MB `mmap` 与 `busy_timeout=5000`；统一承载 `kv_state`、`annotations`、`vocab`、`meta` 表（schema 预留 `text_cache` / `dict`），按数据目录缓存句柄并在服务关闭时释放；首次打开在单个事务内幂等导入旧版 `state.json`、`vocab/vocab.json`、`annotations/*.json`。
- `src/server/routes/state.js`、`routes/annotations.js`、`routes/vocab.js`：状态、批注、生词本读写迁入 SQLite 事务（`/api/state` 按键级乐观并发 409、备份导出 / 只读预览 / 回滚事务，`state.json` 与 `annotations/*.json` 兼容镜像保持写入）；状态白名单新增 `media-reader/sidebarWidth`，共 **22** 个状态键。
- `src/server/rag_bm25.js` + `routes/search.js`：索引并入共享 `folioprism.sqlite` 的 FTS5 虚表 `rag_fts`（`zh_w / zh_b / zh_c / en / title_zh / title_en`）与 `rag_vocab` 词表，标题独立通道；主查询改为「多词 AND 优先 → 单词 OR → 2-gram 兜底」的 CTE 路径并预先编译正则；`fs.watch` 递归监听已索引目录（350 ms 防抖）增量更新，索引范围扩展至 `js/ts/py/go/rs/java/c/cpp/h/css/json/yaml/yml/toml/sh/sql`，批注 / 生词本变更通过 `notifySearch` 实时同步；独立 `indexDir` 模式仍支持 `index.sqlite` 原子落盘与旧版 `index.json`（version 1）忽略重建。
- `src/server/index.js`：`Map` 精确路由 + 前缀表 O(1) 分发，收敛静态 / 文件 / 翻译 / 伴读 / 批注 / 生词 / 状态 / EPUB / 检索 9 组路由；`src/main/index.js`（768→292 行）与 `src/preload/index.js`（75→33 行）瘦身，保持全部 IPC 与安全约束。

### 原生 Node Edge TTS、离线词典与原生 fetch（翻译 / 语音层）

- `src/translator/tts_worker.js`：原生 Node WebSocket 客户端（RFC 6455 帧编解码、掩码、分片、Ping/Pong、握手校验）直连 Edge 朗读服务，维护 2 条预热备用连接、IP 延迟评分与 30 秒惩罚冷却，350 ms 双探针对冲（Hedging）首包竞速与时钟偏移重试，失败自动回退 `edge-tts` CLI；删除 `src/translator/python/tts_worker.py`，流式朗读不再依赖 Python 常驻进程。
- `src/translator/http.js`：改用 Node 内置 `fetch` + `AbortSignal.timeout/any`，手动跟随重定向并累计 Cookie（Bing 跨域跳转），保留重试与并发限流。
- `src/translator/engines_helpers.js` + `engines.js`：新增内置离线学术词典（195 条高频学术词，带音标与词性释义）与确定性英语词形还原（不规则词表 + 规则变化）；英译中查词优先命中离线词典，有道 / 翻译兜底对冲由 450 ms 缩短为 250 ms，词典与翻译缓存继续沿用本地 LRU 与 `text-cache.json`。
- `src/shared/pdf_layout.js` + `translator/pdf.js`：PDF 版面重构收敛为单一 UMD 来源（506→198 行），`pdf_pages_extract.py` 只回传原始文本项，Node 侧与浏览器 PDF.js 共用同一份多栏排序 / 首字下沉 / 断词逻辑。
- `src/translator/config.js`、`runtime.js`、`installer.js`、`tts.js`：配置、工具探测、安装器与语音路由收敛精简；引擎状态新增原生语音 `native` 标记，保留 20 MB RAM LRU 缓存与 60 秒离线熔断。

### 前端微内核与热点链路提速（前端）

- `core/dom.js` / `core/api.js` / `core/state.js` / `core/state-sync.js`：集中 LRU、元素工厂与按钮标签工具（按钮更新不再覆盖内联 SVG）；状态同步桥（735→376 行）保留退避重试、409 冲突结构化合并、BroadcastChannel 跨窗口同步与 `folioprism:state-external-sync` 事件。
- `features/lookup.js`（合并原 `lookup-core.js`）：LRU 500 条词典缓存与 800 ms 合并落盘、配置 / 术语表指纹缓存键、`Intl.Segmenter` 实例缓存、600 ms 预取与 rAF 定位；锁定模式、300 ms 宽限、浮层内拖选与 80 字截断转翻译行为不变。
- `features/tts-audio.js` / `tts-webaudio.js`：L1 解码缓存 LRU(24)、最多 3 路预取并可取消、共享 AudioContext、单槽播放器防速率切换叠音。
- `features/annotations.js` / `annotation-anchor.js`：吸收 Markdown 导出与大纲渲染；大纲渲染 rAF 节流；文档锚点索引预建（`Map` 分桶 + `WeakMap` 片段缓存）；`blockIndex` 精确命中新增 O(1) 邻域快路径（±2 块）。
- `features/bilingual.js`、`find.js`、`settings.js`（吸收 `engine-installer.js`）、`workspace.js`、`companion-note.js`、`tabs.js`、`jump-history.js`、`onboarding.js`、`auto-reload.js` 等模块精简合并，`features/` 删除 `annotation-export.js`、`engine-installer.js`、`lookup-core.js`、`web-local.js`。

### 渲染器统一与 PDF 流式防风暴（前端）

- `renderers/prose.js` 统一收尾管线 `finalizeProseDocument()`（图片 / 链接 / 视频 / 代码增强 / 目录 / TTS 挂载 / 语言检测），`markdown.js`、`office.js` 复用；`epub.js` 改用按需后处理并接入灯箱 `bindZoom`、目录、TTS，不重写 `/api/epub/` 图片地址；删除独立 `pdf-flow-translate.js`，翻译挂载并入 `pdf-flow.js`。
- PDF 流式防请求风暴：首 3 页立即水合、其余页 `IntersectionObserver` 懒加载；切换粒度 / 清空 / 重载 / 退出时递增 `gen` 并 `abort()` 在途请求；逐页翻译单页互斥（`activePageJobs`）与首 16 段优先、首批 8 条的小批并发；`pdf-extract.js` 以 `mtime:size` 签名 + TTL 校验本地 / 远程缓存并限制 30 篇。
- `style.css` 1,634→498 行：CSS 嵌套与变量体系收敛；`.prose img` 自适应宽度、单图居中圆角阴影、表格图片不溢出。

### 界面焕新：融合顶栏、独立标签栏、状态栏与格式配色（前端 + 主进程）

- Electron 主进程：无边框隐藏标题栏（Windows/Linux `titleBarStyle: 'hidden'` + `titleBarOverlay`，macOS `hiddenInset`），`autoHideMenuBar` 隐藏原生菜单栏；新增 `reader:popup-app-menu` 与 `reader:set-titlebar-theme` IPC（preload 暴露 `popupAppMenu` / `setTitleBarTheme`），顶栏 ☰ 弹出原生应用菜单，切换深浅主题时同步窗口控制区配色。
- 融合顶栏 + 独立标签栏：44 px 顶栏整合 ☰ 应用菜单、内联棱镜 SVG Logo、目录开关、后退 / 前进、居中 `Ctrl+K` 搜索胶囊（可点击打开命令面板）、朗读 / 双语 / 收藏、批注 / 生词本 / AI 助手占位与设置下拉（主题、字号步进、阅读宽度、翻译设置、上手指南）；标签栏带 `+` 新标签与「AI 起草」入口；Web 模式在同一顶栏提供下拉菜单与文件选择。
- 左侧边栏与状态栏：移除侧栏内重复的目录按钮，新增 6 px 拖拽调宽分割线（180–420 px，受窗口宽度 35% 限制，双击恢复 240 px，宽度持久化到 `media-reader/sidebarWidth` 并跨窗口同步）；新增固定 26 px 状态栏显示文件名、字节数、编码、格式与附加信息（如 EPUB 当前章节），`doc-meta` 仅媒体卡片保留，主内容 / 侧栏 / PDF 视图 / 提示条 / TTS 条 / 引导浮片布局随状态栏调整。
- 格式识别与图标体系：`shared/formats.js` 新增 `FORMAT_STYLES` / `FORMAT_META` / `formatStyleOf()`（PDF 红、Markdown 蓝、EPUB 绿、视频紫、代码橙、音频青，明暗两套色）；`core/dom.js` 提供 `applyFormatStyle` / `createFormatIcon` / `setButtonLabel`；标签页与工作区文件行渲染内联 SVG 格式图标、格式色下划线与深色模式高亮。
- 品牌与引导：新增 Prism 棱镜 Logo（`src/renderer/logo.svg`、顶栏内联 SVG 与 favicon）及新应用图标（`build/icon.ico` 370 KB→54 KB，新增 `build/icon.png`）；上手引导条改为右下角可关闭浮片。

### 测试与验证

- `npm test` 25 套 216 项全部通过（0 失败 / 0 跳过）；`test/formats_unit.test.js` 新增格式配色 / 图标元数据断言，`test/tabs_and_jump_history.test.js` 新增标签格式配色用例，`test/vocab_and_workspace.test.js` 新增工作区格式图标断言，`test/onboarding_and_settings_tabs.test.js` 新增顶栏 / 标签栏 / 状态栏 / 侧栏拖宽 / 主题同步 / Ctrl+K 胶囊综合用例，`test/epub_and_zip_reader.test.js` 新增 EPUB 灯箱与图片 URL 保留用例，`test/security_and_architecture.test.js` 补充隐藏标题栏与 IPC 断言，`test/open_file_smoke.js` 补充真实 Chromium 布局防重叠、状态栏与媒体笔记按钮检查。
- `npm run verify` 9 PASS / 0 FAIL（无样本时样本项 SKIP）；Electron 源码版 CDP 冒烟 22/22 PASS；`scripts/verify-release.js --require-release` 9/9 PASS。
- 版本号同步至 `1.16.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt`、`README.md`、`docs/ARCHITECTURE.md`、`docs/CHANGELOG.md`、`docs/AI_RAG_ARCHITECTURE.md`。

## 1.15.1（2026-12-13）

本地 HTTP 服务访问控制加固，以及跨文档检索的汉英分离双通道分词与内存倒排重构。服务端继续保持零第三方依赖、严格单向分层，单文件不超过 800 行。

### 本地服务访问控制加固（后端）

- `src/server/auth.js`：
  - `isCrossSiteRequest()` 同时拦截 `cross-site` 与 `same-site` 请求，`Origin` 必须是 `http:` / `https:` 协议加回环主机与**精确监听端口**；缺少 `Origin` 时用同一规则校验 `Referer`，堵住同机跨端口携带 Cookie 的 CSRF。
  - `isLocalHostHeader()` 端口限定 `1..65535` 并拒绝前导零；传入 `expectedPort` 时强制与实际监听端口一致，单参调用保持兼容。
  - `createAuth()`：`setToken` 拒绝空字符串，`tokenMatches` 在空值或过期状态直接返回 `false`；新增 `tokenTtlMs`、`now` 时钟注入、`isTokenExpired()` 与 `rotateToken()`，默认 TTL 为 0（不误踢桌面端长会话）。
  - `redactUrl()` 把 `ticket=` 纳入脱敏正则，与 `token=` 一样替换为 `***`。
- `src/server/index.js`：初始化 `createAuth` 时注入 `{ getPort: () => ACTUAL_PORT }`，入口校验始终按真实监听端口比对 `Host` / `Origin` / `Referer`。
- `src/server/routes/static.js`：首页路由不再以「Cookie 已存在」为前提——URL 带合法 `?token=` 时无条件 `302` 到 `/` 并附 `Set-Cookie` 与 `Cache-Control: no-store`，令牌不残留在地址栏与历史记录。

### 检索双通道倒排重构（后端）

- `src/server/rag_bm25.js`：
  - 新增 `tokenizeDualChannel()`、`stemEnglish()`、`parseQueryLanguage()`，保留原 `tokenizeBilingual` 导出与返回值兼容。
  - 中文通道：按 CJK 字符流复用缓存的 `Intl.Segmenter` 产出主词并过滤 15 个高频虚词；连续汉字（长度 ≥ 2）生成权重 `0.3` 的 2-gram 兜底词；单字单独写入 `zh:c:` 通道，查询端在总汉字数 ≥ 2 时禁止单字召回与计分，仅显式单字查询放行。
  - 英文通道：Latin / 数字流小写化、驼峰与下划线连字符拆分、确定性词干归一；查询端对长度 ≥ 2 的英文词支持前缀匹配，精确 / 词干 / 前缀权重为 `1.0 / 0.85 / 0.65`，同词多变体按 DisMax 取最高分。
  - `createBm25Index()` 内存层维护带通道前缀的 `postings` 倒排表与排序去重的 `enVocab`；英文前缀用二分查找取前 32 个高频词；`load` / `upsertDoc` / `removeDoc` / `pruneMissingFiles` 同步更新内存倒排。
  - 磁盘 `index.json` 升级为 `version: 2`；`load` 读到旧版 `version: 1` 时静默清空并返回 `false`，触发干净重建。
- `src/server/routes/search.js`：`/api/search/query` 接入 `lang=all|zh|en`，并解析查询内联指令 `lang:zh` / `lang:en`，响应同步返回生效的 `lang`。

### 测试

- 新增 `test/p0_http_access_control.test.js`（已接入 `npm test`）：无令牌拦截全部敏感 `/api/*`、令牌 TTL 过期与轮换失效、10 并发抢占同一一次性票据严格 1 次 `200` + 9 次 `403`、Cookie 属性与重复 `?token=` 的 `302` 清洗、跨站与同机跨端口 CSRF 拦截、恶意 Host 与错误端口拦截、日志脱敏核验；同时拉起 Web（`localhost`）与 Electron（`127.0.0.1`）两种监听跑同一套鉴权矩阵。
- `test/global_search_and_palette.test.js` 新增 6 组 P0 验收用例：汉英通道隔离与内联语言指令、中文单字抗噪、英文前缀 / 驼峰 / 连字符拆分与前 32 上限、v1→v2 索引平滑迁移、HTTP 接口语言过滤、2,000 切片性能基线（单次中英混合前缀查询实测 0.86ms）。
- `npm test` 25 套 212 项全部通过（0 失败 / 0 跳过）；`npm run verify` 9 PASS / 0 FAIL。
- 版本号同步至 `1.15.1`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt`、`README.md`。

## 1.15.0（2026-12-12）

P0 三项能力落地：音视频字幕联动与系统媒体键、零依赖 ZIP 与原生 EPUB 阅读、全局 BM25 检索与 `Ctrl+K` 命令面板；同时把 6 个接近 800 行的模块拆薄，为本次功能腾出结构空间。

### 音视频字幕联动与媒体键（前端 + 后端）

- 新增 `src/renderer/features/subtitles.js`：解析 SRT / VTT（含 BOM、双语行、时间轴重叠与空档），字幕文本统一走 `textContent` 与 ASS / HTML 消毒，不注入任何标记；二分查找当前时间对应的字幕条，仅在「用户主动选句」与「播放器 seek」之间做防抖区分，避免自动滚动与手动点选互相打断。
- 媒体播放时挂载 `MediaSession` 元数据与 `previoustrack` / `nexttrack` / `seekbackward` / `seekforward` 动作，系统媒体键与耳机按键可直接控制字幕前后跳转；卸载视图时同步清理 `MediaSession` 与事件监听。
- 伴读笔记（`src/renderer/features/companion-note.js`）新增字幕条「引用入笔记」：把当前字幕与时间戳写入伴读笔记，随视频切换自动挂载 / 卸载。
- 新增 `GET /api/subtitles`（`src/server/routes/files.js`）：鉴权后在同目录发现同名 `.srt` / `.vtt` 轨道，只返回与目标媒体同名的字幕，忽略无关文件。

### 零依赖 ZIP 与原生 EPUB 阅读（前端 + 后端）

- 新增 `src/server/zip.js`：纯 Node 实现的 ZIP 读取，支持 Store / Deflate，读取时校验中央目录与本地文件头一致性，拒绝 `..`、绝对路径与符号链接穿越（Zip Slip），并按解压总量与压缩比上限拦截 Zip Bomb。
- 新增 `src/server/routes/epub.js`：解析 `container.xml` / OPF / NCX 得到目录与章节顺序，按 `mtime:size` 缓存解析结果，把章节内的图片、样式与字体重写到 `/api/epub/...` 资源路由，并剥离脚本与内联事件，链接按书内 / 书外分流。
- 新增 `src/renderer/renderers/epub.js`：章节正文复用 `.prose` 渲染管线，因此原生继承双语翻译、悬停查词、批注锚点与 TTS 朗读；`src/renderer/app.js` 把 `epub` 加入可批注类型并接入渲染分流，`src/shared/formats.js` 注册 EPUB 格式与文件筛选器。

### 全局 BM25 检索与 Ctrl+K 命令面板（前端 + 后端）

- 新增 `src/server/rag_bm25.js`：零依赖的中英双语 BM25 倒排索引（CJK 二元组 + 英文词干化分词、文档长度归一、IDF 缓存），索引以临时文件 + 原子重命名落盘，写入失败不会留下半个索引。
- 新增 `src/server/routes/search.js`：严格 Opt-In——只有显式调用 `POST /api/search/index` 并指定目录后才建立索引，索引范围覆盖 MD / TXT / HTML / SRT / VTT / EPUB 正文以及批注与生词本；`GET /api/search/query` 支持增量跳过未变化文件并清理已删除文件的索引项。
- 新增 `src/renderer/features/command-palette.js`：`Ctrl+K` 打开全局检索面板，`>` 前缀切换为命令模式（打开文件、切换主题、切换双语等），支持键盘上下选择、回车执行与 `Esc` 关闭。

### 模块拆薄（Batch 0）

- `src/renderer/features/lookup.js` → `lookup-core.js`、`src/renderer/features/web-local.js`、`src/renderer/renderers/pdf-flow-translate.js`、`src/translator/engines_helpers.js`、`src/translator/pdf_args.js`、`src/translator/tts_worker.js`：6 个接近 800 行的模块按职责拆出，`src/` 下全部自有 `.js` 保持在 800 行以内。

### 测试

- 新增 `test/subtitles_and_media_session.test.js`、`test/epub_and_zip_reader.test.js`、`test/global_search_and_palette.test.js` 三套测试，覆盖字幕解析与 XSS 消毒、ZIP 穿越 / 炸弹防护、EPUB 路由鉴权与缓存失效、BM25 排序与原子落盘、检索 Opt-In 边界与命令面板交互。
- `test/security_and_architecture.test.js`：`zip.js` / `rag_bm25.js` 纳入 `P1-3` 服务端底座层，`routes/epub.js` / `routes/search.js` 纳入路由层与磁盘模块清单。
- `npm test` 扩展为 24 套、203 项，全部通过（0 失败 / 0 跳过）。
- 版本号同步至 `1.15.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt` 与 `README.md`。

## 1.14.1（2026-12-12）

打通客户端 `baseRevision` 与 HTTP 409 并发冲突恢复闭环，并把状态变化同步到渲染层内存状态；同时把各测试里重复的 DOM 桩代码收敛为公共辅助模块。

### 状态同步并发冲突闭环（前端）

- `src/renderer/core/state-sync.js`：客户端跟踪服务端 `revision`，每次写入携带 `baseRevision`；收到 `409 state-conflict` 后重新读取服务端状态，未冲突键按新的安全 `baseRevision` 重新提交自动合并，同键冲突按结构化并集合并——标签页、收藏夹、工作区、滚动位置、视频进度、生词本、继续阅读各自按时间戳或路径键去重合并（标签页上限 20，保留当前活动页）；无法结构化合并的标量键回退「服务端优先」或用户自定义 `setStateConflictResolver()` 策略。
- 冲突记录写入环形历史（上限 50 条），带 `localValue` / `serverValue` / `resolvedValue` / `strategy` / `baseRevision` / `serverRevision`，可通过 `window.__reader.stateSync.conflicts()` 与 `clearConflicts()` 查看与清空；单次刷新最多重试 3 轮，防止活锁。
- 冲突恢复过程中检测「409 与重新读取之间第三方窗口又推进了 revision」的情况，避免静默覆盖；`keepalive` 写入同样携带 revision，页面卸载前的最后一次写入也参与并发校验。
- 合并结果写回本地时以 `folioprism:state-external-sync` 事件广播，携带键名、值与 revision。

### 跨层内存状态同步（前端）

- `src/renderer/features/tabs.js`：监听 `folioprism:state-external-sync`，标签页键变化时按路径合并持久化记录与内存标签（活动标签不覆盖自身快照），刷新标签栏。
- `src/renderer/features/workspace.js`：收藏夹与工作区键变化时重新加载并刷新星标、收藏列表与工作区栏，不再需要重启窗口才能看到其他窗口的改动。
- `src/renderer/app.js`：`window.__reader.stateSync` 暴露 `conflicts` / `clearConflicts` / `setConflictResolver`。

### 测试

- `test/p0_state_sync_and_reload.test.js` 新增 7 项：跨窗口异键自动合并、409 后结构化合并保留双方数据、标量冲突显式策略与自定义 resolver、在途写入合并、409 与 GET 之间的第三方写入检测、多类集合按时间戳合并与内存状态同步、删除冲突 / 诊断重置 / 旧版无 revision 兼容 / keepalive 与 destroy。
- `test/helpers/mock_dom.js`：新增公共 DOM 桩模块，`glossary_and_style` / `onboarding_and_settings_tabs` / `pdf_view_and_flow` / `tabs_and_jump_history` 及 4 个 harness 改为复用，删除约 2,500 行重复代码，测试数量与断言口径不变。
- 全量 21 套单元测试 194 项全部通过（0 失败 / 0 跳过）。
- 版本号同步至 `1.14.1`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt` 与 `README.md`。

## 1.14.0（2026-12-11）

阅读与翻译链路的第一阶段提速：并发分批翻译、可视区域优先、查词缓存与有道/翻译对冲、PDF 流式懒渲染与可取消，以及标签页 DOM 保活；同时收敛后端重复实现与样式体积。

### 并发翻译与可视优先（前端）

- 新增 `runConcurrentTranslateBatches()`（`src/renderer/core/api.js`）：把待翻译文本按「前段小批（8 句）+ 其余 20 句」切分，3 路并发管线推进，首批快速出字；支持 `AbortController` 取消，按实际成功条数回调 `onBatchDone`。
- `src/renderer/features/bilingual.js`：双语生成改走并发管线，并按视口中心距离重排（可视 ±1 屏优先、无几何信息环境保持原序）；关闭双语 / 切换文档时中止在途批次，不再用 `part.length` 假装完成。
- `src/renderer/renderers/pdf-flow.js`：PDF 流式逐页翻译同样接入并发管线，并引入 `AbortController`——切换粒度、关闭流式、清空重译与同文档重载都会取消在途请求，避免旧结果覆盖新 UI。

### PDF 流式懒渲染（前端）

- 页数超过 6 页时按 `IntersectionObserver`（`rootMargin: 800px`）懒加载页面段落，未进入视口的页只保留占位高度与「共 N 段（滚动加载）」状态；翻页时预热相邻 ±1 页。
- 页码导航改为按实际页码索引（兼容稀疏页号），上一页 / 下一页按真实顺序步进；页面控制器新增 `dispose()`，卸载时断开观察器并取消在途翻译。

### 查词提速与有道/翻译对冲（前端 + 后端）

- `src/renderer/features/lookup.js`：新增按「目标语言 + 服务 + 模型 + 译文风格 + 术语表指纹 + 目录 + 词条」键控的本地查词缓存（上限 500，持久化最近 200 条到 `localStorage`）；未翻译的兜底结果不写缓存，配置变化时清空。
- `src/translator/engines.js`：有道词典与翻译接口对冲——有道超过 450ms 未返回才并发拉起翻译兜底，二者取先可用者；修复双失败时兜底被重复执行、以及未翻译的兜底结果压过有道结果的问题。

### 标签页 DOM 保活（前端）

- `src/renderer/features/tabs.js`：Markdown / HTML / 纯文本标签新增 DOM 视图缓存（LRU 6），切走时把 `#content` 子节点移入 `DocumentFragment` 保活，切回直接还原，避免重解析与闪烁；含媒体、处于双语模式或文档未就绪时不缓存。
- `src/renderer/app.js`：抽出 `teardownView()` 统一收尾（停止朗读、清查找、回收媒体、保存滚动、双语重置、PDF 控制器释放、DOM 缓存写入）；关闭标签导致的切换跳过缓存，避免恢复已关闭标签的视图。

### 后端瘦身与运行时收敛

- `src/server/http_utils.js`：抽出 `readJsonSafe` / `writeJsonAtomic` / `createWriteQueue` / `clampStr` / `readJsonOr400`，`annotations` / `state` / `vocab` 三条路由删除各自重复实现。
- `src/server/routes/companion.js`：抽出 `readObjectBody`，`/api/companion/note` 与 `/frame` 共用请求体解析与 400 / 413 处理。
- `src/translator/config.js`：抽出 `forEachSafeGlossaryDir`，`sanitizePatch` 与 `normalizeGlossaryState` 共用 `byDir` 过滤与规范化。
- `src/translator/runtime.js`：抽出 `findUvManagedTool` / `pyBinNames` / `findSiblingPython`，`pdf2zh` 与 `edge-tts` 查找复用同一套 uv / `~/.local/bin` / PATH 候选逻辑。
- `src/renderer/features/tts.js`：预取从下一块扩展到下两块（分段与长文两处），缩短连续朗读的等待。
- `src/renderer/style.css`：多行选择器收敛为单行、去除冗余空行，规则语义不变。

### 验证

- 新增 `test/p0_speedup_hardening.test.js`（6 项）：关闭末标签中止双语批次、PDF 流式在粒度切换 / 关闭 / 清空重译 / 同文档重载时取消、查词缓存键与未翻译兜底、有道对冲不重复执行、PDF 懒渲染稀疏页号与观察器释放、DOM 保活恢复 TOC 与灯箱。
- 全量 21 套单元测试 187 项全部通过（0 失败 / 0 跳过）。
- 版本号同步至 `1.14.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt` 与 `README.md`。

## 1.13.0（2026-12-11）

状态同步与热重载的可靠性加固，叠加本地状态备份的完整性校验与后端安全硬化；同时沉淀 AI / RAG 本地知识工作台架构设计（本版不引入任何运行时依赖）。

### 状态同步可靠性（P0）

- `src/renderer/core/state-sync.js`：`POST /api/state` 失败按带上限的指数退避自动重试，业务 4xx / 413 立即停止；in-flight 锁合并高频写入，只提交最新值，避免并发覆盖；`destroyStateSync()` 会取消挂起请求。
- 启动水合区分「远端为空」与「服务不可用」：失败后可 `recoverStateSync()` 重新水合；响应返回前被本地修改的脏键不会被旧值覆盖；`runWithoutSyncPush()` 让初始化阶段不回写远端。
- `src/renderer/app.js`：`boot()` 先完成水合并安装状态桥，再在无回写上下文里初始化各功能模块，避免启动瞬间的状态风暴。

### 热重载与批注迁移守卫（P1）

- `src/renderer/features/auto-reload.js`：按 `mtime:size` 指纹发现外部修改并原标签无感重载；新增 `forceReloadCurrentFile()` 绕过「字节数不变且 mtime 未变」的同指纹改写；文件删除或重载失败时保留标签、场景与批注视图，文件重建后恢复；有未保存编辑时延后重载；`focus` / `visibilitychange` 突发去重。
- `src/server/routes/annotations.js`：`sampleHash` 迁移仅在原路径已不存在时执行，打开同内容副本不再误拷贝原文件批注。
- `src/server/fingerprint.js`：补充快速指纹与采样哈希的能力边界注释（同大小 / 保留 mtime 的原地改写需强制刷新兜底）。

### 备份完整性、预览与事务回滚（P1）

- 新增 `src/server/backup.js`：规范化 JSON 的 SHA-256 完整性摘要（兼容无摘要的旧版 v1 备份）、备份结构安全边界（嵌套深度 / 键数 / 数组长度 / 字符串长度 / 总节点数）、恢复前只读预览、恢复事务回滚快照。
- `src/server/routes/state.js`：新增 `POST /api/state/backup/preview`（只读、绝不写盘）；`restore` 增加完整性校验、失败自动回滚、滑动窗口速率限制（默认 10 次 / 60 秒）与 `Retry-After`；导出的快照自带 `integrity` 字段。

### 状态并发与安全硬化（P0 / P2）

- `POST /api/state` 支持 `baseRevision` 与按键 `keyRevisions`：同一键被更新版本修改时返回 `409 state-conflict`（含 `conflictKeys` / `serverValues`），修改互不相交的键安全合并。
- HTTPS 访问时鉴权 Cookie 自动附加 `Secure`；备份恢复校验恶意对象键（`__proto__` / `constructor` / `prototype`）、非法文件名与超限结构。

### AI / RAG 架构设计（P2-2）

- 新增 `docs/AI_RAG_ARCHITECTURE.md`：Local-First + 零构建 + 数据主权前提下的分阶段路线（Phase 0 架构沉淀 → Phase 1 零依赖 BM25 → Phase 2 可插拔 Embedding / 向量索引 → Phase 3 外部向量库适配），统一文档抽取、溯源锚点、隐私授权与审计边界。本版仅沉淀文档，不引入运行时依赖。

### 验证

- 新增 `test/p0_state_sync_and_reload.test.js`（7 项）与 `test/backup_and_security_hardening.test.js`（4 项），均已接入 `npm test`。
- 全量 20 套单元测试 181 项全部通过（0 失败 / 0 跳过）。
- 版本号同步至 `1.13.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt`、`README.md` 与 `docs/ARCHITECTURE.md`。

## 1.12.1（2026-12-10）

修复悬停查词与划词查词偶尔特别慢、静默失灵的问题：查词请求改用短超时并可在浮层关闭时取消，请求发起即显示 Loading，失败可见可重试，超过 80 字的划词自动改走翻译接口。浮层状态机（`locked` / `pendingLocked` / `GRACE_DELAY_MS` / `pointerInTip` / `draggingInTip`）与既有单测行为保持不变。

### 查词后端（`src/translator/engines.js`）

- 有道查词超时由 8000ms 缩短到 3000ms、重试由 2 次改为 1 次，避免慢请求卡住整次查词。
- 有道仅用于英文单词或 2 词以内短语（长度 ≤ 32、目标语言为中文）；3 词及以上英文短语直接走翻译接口。
- 查词翻译回退传入短超时（Bing / Google 5000ms、OpenAI 10000ms，重试 1 次）；`translateTexts` 的 `timeout` / `retries` 贯通到 Bing / Google / OpenAI 各引擎，不传时保持原有默认值，不影响整篇长文翻译。
- 译文与原词去空白、忽略大小写后相同时视为未翻译，不再写入文本缓存，避免脏缓存让「失灵」结果反复出现。
- `/api/dict` 对超过 80 字符仍返回 `bad-request`（400），校验保持不变。

### 查词浮层（`src/renderer/features/lookup.js`）

- 发起网络请求前立即显示 `#word-tip` 的 Loading 态（保留锁定状态），慢请求不再让界面无反馈、锁死悬停。
- 查询失败时在浮层内显示失败原因与「重试」按钮，不再静默隐藏。
- 每次新查词或关闭浮层时用 `AbortController` 取消旧请求；被取消的请求不会回写浮层。
- `Intl.Segmenter` 实例按语言缓存复用；光标落在单词右边缘的空白 / 标点时回退取前一个词；例句提取延迟到真正查词时执行。
- 划词超过 80 字符时不再请求 `/api/dict`（避免必报 400），改走 `/api/translate`，超过 500 字时截断前 500 字并在脚注注明。
- `src/renderer/core/api.js` 的 `api()` / `apiPost()` 支持可选 `AbortSignal` 并原样抛出 `AbortError`。

### 验证

- 全量 18 套单元测试 170 项全部通过（0 失败 / 0 跳过），含 `test/word_tip_hover_lock.test.js` R1~R5、`test/formats_unit.test.js` 与 `test/tts_backend_worker.test.js` 的 `/api/dict` >80 字符返回 400、`test/glossary_and_style.test.js` 的查词短超时 / 跳过有道 / 防脏缓存用例。
- 版本号同步至 `1.12.1`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`、`llms.txt` 与 `README.md`。

## 1.12.0（2026-12-10）

统一本地状态与阅读现场的持久化：21 个前端状态键透明镜像到服务端 `state.json`，窗口重新聚焦或切换标签时按 `mtime:size` 指纹探测外部修改并无感热重载；重写悬停查词浮层的锁定 / 宽限 / 拖拽交互，并补齐便携数据目录、本地状态备份与生词来源路径自愈。

### 统一本地状态同步

- 新增 `src/renderer/core/state-sync.js`：拦截 21 个 `LS` 白名单键的 `localStorage` 读写并防抖镜像至服务端 `/api/state`（`APP_DIR/state.json`），启动时与远端双向水合、仅本地存在的键一次性迁移上传；无后端时优雅降级，页面卸载时以 `keepalive` 冲刷待写队列。
- 新增 `src/server/routes/state.js`：`GET/POST /api/state`（白名单键、原子写入、串行写队列、revision 递增）、`GET /api/state/backup` 与 `POST /api/state/backup/restore`（严格剥离 API Key 密文与本机工具路径，绝不覆盖本机已有加密凭据），并在启动时按日轮转最近 5 份自动备份。

### 外部修改热重载

- 新增 `src/renderer/features/auto-reload.js`：窗口重新聚焦、`visibilitychange` 与标签切换时通过轻量 `GET /api/file/stat` 对比 `mtime:size` 指纹，发现外部修改即失效文本 / PDF 缓存并原标签无感重载，保留滚动位置、双语模式与批注锚定；输入框聚焦或翻译设置弹窗打开时跳过探测。
- 新增 `src/server/fingerprint.js`：`pathHashOf`、文件头尾采样哈希、`mtime:size` 指纹与工作区相对路径工具；`src/server/routes/files.js` 新增 `/api/file/stat`，`src/server/routes/annotations.js` 复用统一的路径哈希 / 采样哈希实现。

### 悬停查词浮层重写

- 重写 `src/renderer/features/lookup.js`：划词或侧栏查词进入锁定模式，背景 `mousemove` 与 12 秒倒计时不再误关浮层；鼠标进入浮层暂停隐藏计时、离开恢复；不同候选词之间增加 300ms 宽限，移回原词或进入浮层即取消关闭；浮层内拖选文本不会触发划词工具栏，也不会被外部 `mouseup` 关闭。
- 浮层内新增 `#wt-save-vocab` 一键收录生词按钮并同步掌握状态；`src/renderer/features/annotations.js` 与 `annotation-anchor.js` 跳过浮层内选区；`src/renderer/features/tts.js` 在点读时重置浮层保持时间。

### 生词来源路径自愈与便携模式

- 生词本新增 `sourceSampleHash` / `sourceRelPath` 字段，`POST /api/vocab/relocate` 在文件移动 / 改名后按头尾采样哈希自动改写来源路径；`src/renderer/app.js` 在打开文档后触发探测。
- `src/translator/config.js` 支持 `FOLIOPRISM_PORTABLE_DIR` 与仓库根 `portable.flag`，将配置、缓存与状态整体重定向到便携目录，并跳过旧目录迁移。

### 验证

- 新增 `test/state_sync_and_autoreload.test.js` 与 `test/word_tip_hover_lock.test.js` 并接入 `npm test`，覆盖 `/api/state` 白名单与备份恢复、状态水合 / 迁移、外部修改热重载、指纹与生词路径自愈、便携模式、悬停锁定 / 宽限 / 拖拽与 `#wt-save-vocab` 接线；`test/helpers/render_harness.js` 补齐事件捕获 / 冒泡、`#word-tip` 真实结构与定时器注入。
- 全量 18 套单元测试 167 项全部通过（0 失败 / 0 跳过）。
- 版本号同步至 `1.12.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss` 与 `llms.txt`。

## 1.11.0（2026-12-09）

完成 P1 阅读工作流增强：多标签页与跨文档跳转历史、离线交互式上手引导、翻译设置三组重构（服务商预设 / 连接测试 / 引擎安装）、悬停查词完整例句，并让 Markdown / HTML / 文本读取结果按标签缓存。

### P1.2 划词生词本与 CSV / Anki 导出（随 1.11.0 发布）

- 新增 `src/server/routes/vocab.js`（`GET/POST /api/vocab`，原子持久化至 `APP_DIR/vocab/vocab.json`）与 `src/renderer/features/vocab.js`。
- 扩展 `src/renderer/features/right-panel.js` 支持 `#rp-tabs`（主工作区面板与生词本多标签共存），扩展 `src/renderer/features/lookup.js` 与 `index.html` 增加 `#wt-save-vocab` 查词收藏按钮与顶栏 `#btn-vocab-panel` 入口；支持掌握状态切换、按当前文档/学习状态过滤、一键升级至个人术语表及 CSV / Anki TSV 导出。

### P1.3 收藏夹、书签置顶与多工作区切换（随 1.11.0 发布）

- 新增 `src/renderer/features/workspace.js`，并在 `index.html` 左侧栏接入「大纲 / 工作区」双视图（`#sb-pane-outline` / `#sb-pane-files`）与「最近 / 收藏」列表切换（`#favorites-list`）、顶栏 `#btn-star-current` 收藏星标与工作区目录树（`#ws-select` / `#ws-tree`）。
- 支持多工作区目录增删切换、同目录文件树懒加载（复用 `/api/browse`）、文件/目录星标固定与失效收藏提示；主进程与预加载新增原生目录选择及「打开文件夹…」菜单（`reader:pick-dir` / `reader:open-folder`）。

### P1 接线与验证（随 1.11.0 发布）

- 补齐 `src/renderer/app.js` 的初始化、文件切换与 actions 桥接（生词收录 / 查词计数 / 查词浮层收藏按钮同步），`src/renderer/core/state.js` 增加生词本、收藏夹、工作区与侧栏视图持久化键。
- 新增 `test/vocab_and_workspace.test.js` 并接入 `npm test`，覆盖生词本规范化/增删/掌握/筛选/CSV 与 Anki 导出、`/api/vocab` 鉴权与持久化、收藏夹与工作区目录树；`test/security_and_architecture.test.js` 将 `routes/vocab.js` 纳入零依赖分层校验。

### P1.1 多标签页与跳转历史

- 新增 `src/renderer/features/tabs.js`：单活动文档容器 + 每标签快照（滚动比例、双语模式、PDF 流式页面/视图/粒度、媒体播放时间），切换标签时恢复原位；解析后的正文数据进入按文件路径键控的 LRU 文本缓存（Windows 路径大小写与斜杠归一化去重），并通过 `localStorage` 持久化标签会话，启动时恢复上次打开的标签。
- 标签栏支持拖拽排序、中键关闭、`Ctrl+Tab` 循环切换、`Ctrl+W` 关闭、`Ctrl+Shift+T` 重开最近关闭、`Ctrl+1…9` 直达；关闭最后一个标签回到欢迎页；「重新载入」会先失效该文件的文本缓存再重读。
- 新增 `src/renderer/features/jump-history.js`：统一记录目录点击、页内锚点、内部文档链接、批注大纲跳转、查找大幅滚动与 PDF 流式翻页，支持顶栏后退/前进、`Alt+←/→`、macOS `Cmd+[ / ]` 与鼠标侧键；同一文档与跨文档跳转均可回退，重复目标自动合并。
- 扩展 `src/renderer/renderers/markdown.js`（Markdown / HTML / 纯文本）：标签切换命中缓存时跳过 `/api/read`，从缓存数据直接重渲染。

### P1.4 离线交互式上手引导

- 新增 `src/renderer/features/onboarding.js` 与 `src/renderer/assets/onboarding/`（`welcome-guide.md` / `guide-diagram.svg` / `demo-clip.wav`）：首次启动自动打开离线演示文档，顶部引导条按「双语对照 → 划词高亮 → 悬停查词 → 朗读/音频打点」四步点亮，完成后写入版本标记不再自动弹出。
- 演示文档与音频通过 `__onboarding__/` 虚拟路径复用现有阅读器，不写入用户目录；新增「体验音频打点」「翻译设置」「跳过」等引导操作，并在「帮助 → 打开交互式上手指南」保留手动入口；欢迎页新增「打开交互式上手指南」按钮。

### 翻译设置重构与引擎安装

- 设置弹窗拆成「快速翻译 / 术语与语音 / 引擎与高级」三个标签页；快速翻译页新增 DeepSeek / OpenAI / 本地 Ollama 一键预设、通道说明与「测试连接」按钮，测试失败给出可读错误且不污染译文缓存。
- 新增 `src/renderer/features/engine-installer.js`，集中渲染 PDF / 语音引擎状态、安装进度轮询与安装按钮禁用；设置页与阅读页状态保持同步。
- 后端新增 `POST /api/translate/test`（临时 OpenAI 覆盖、`noCache`、样例译文与耗时）；`src/translator/engines.js` 支持请求级 `openaiOverride` 与 `noCache`，本地回环地址（Ollama）无 Key 时自动使用占位 Key；设置页支持清除已保存 Key。

### 查词与阅读细节

- 扩展 `src/renderer/features/lookup.js`：悬停/划词查词会从所属段落提取完整例句（跳过译文与按钮，超长按单词居中截断到 280 字符），浮层 12 秒无操作自动隐藏。
- 划词高亮、双语切换与朗读分别触发引导步骤；批注跳转、查找跳转与 PDF 翻页接入跳转历史。
- 样式新增标签栏、顶栏前进/后退、引导条、设置标签页与服务商预设等明暗双主题样式。

### 验证

- 新增 `test/tabs_and_jump_history.test.js`、`test/onboarding_and_settings_tabs.test.js` 并接入 `npm test`，全量 15 套单元测试 148 项全部通过（0 失败 / 0 跳过）；`test/glossary_and_style.test.js` 覆盖跨目录译文缓存回归。
- `npm run verify` 结果与发布产物校验见本次 Release 说明；版本号同步至 `1.11.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss` 与 `llms.txt`。

## 1.10.0（2026-12-07）

完成 P0 伴读工作台闭环：文档与 PDF 流式双语原位高亮批注及 Markdown 导出、本地音视频同屏时间戳伴读笔记与截帧、个人专业术语表与译文风格预设，并引入共享右侧工作区面板。

### P0.1 流式双语与文档原位高亮、批注及 Markdown 导出

- 新增 `src/renderer/features/right-panel.js` 共享右侧工作区槽位（`#right-panel`，支持宽度拖拽持久化与窄屏抽屉，兼容 `body.pdf-view`），由批注大纲与音视频伴读笔记共用。
- 新增 `src/renderer/features/annotations.js`、`src/renderer/features/annotation-anchor.js` 与 `src/renderer/features/annotation-export.js`：复用 CSS Custom Highlight API 零侵入渲染 4 色高亮（`anno-yellow` / `anno-green` / `anno-blue` / `anno-pink` + `anno-active`，适配明暗双主题），不往正文注入 `<mark>`；通过 `#content` 委托 `click` 与 `Range.getClientRects()` 命中检测弹出编辑卡片。
- 双层耐重排锚点覆盖 Markdown、HTML、DOCX 与 PDF 流式视图（PDF 流式视图使用 `page` + `blockId`，各视图均记录 `headingId` / `blockIndex` 与上下文 `prefix` / `suffix`），在双语开关与 PDF 逐段/逐句切换时自动重锚；正文大幅改动后失联条目保留为「已脱锚」不丢失数据；原版 PDF 视图大纲支持一键切到流式阅读并滚动定位。
- 统一划词悬浮条 `#selection-bar`（4 色高亮、批注、查词、朗读、复制），`mousedown` 保护选区并抑制 `lookup.js` 冲突弹窗；新增 `src/server/routes/annotations.js`，按路径哈希主查加快速采样哈希兜底原子持久化至 `APP_DIR/annotations/`，绝不修改原始文档；支持创建当下捕获译文快照并按阅读顺序一键复制或导出 `.md`。

### P0.2 本地音视频同屏时间戳伴读笔记与截帧

- 新增 `src/server/routes/companion.js` 语义收窄写入路由（`GET/POST /api/companion/note` 与 `POST /api/companion/frame`，不暴露通用写文件接口）：服务端校验合法音视频路径并自行推导 `<dir>/<stem>.md` 与 `<dir>/<stem>.assets/`，`lstat` + `realpath` 拦截符号链接逃逸，校验图片魔数（JPEG/PNG/WebP），保存笔记前比对 `expectedMtime` 并在外部修改时返回 `409 Conflict`。
- 新增 `src/renderer/features/companion-note.js` 并扩展 `src/renderer/renderers/media.js`：提供伴读笔记开关、编辑/预览双标签与快捷时间戳跳转条；支持 `Alt+T` 插入时间戳（可选打点自动暂停）、`Alt+S` 截帧（限幅 1920px、JPEG 0.88）、`Ctrl+S` 立即保存与 `Ctrl+Enter` 续播；800 ms 防抖自动保存（大笔记缩短至 200 ms）及切文件/关闭前 flush；Web 本地文件模式降级至 `localStorage` 暂存与 `.md` 导出，截帧在导出时内联为 data URL；顺手补齐 `AUDIO` 断点续播。

### P0.3 个人专业术语表与译文风格预设

- 新增前后端共享 UMD 模块 `src/shared/glossary.js`，提供术语表解析（`原词 = 译法` / `原词 = [不翻译]`）、按批次正文相关性过滤、带防注入数据边界的提示词拼装与确定性指纹计算，并在 `scripts/verify.js` 增加 `/shared/glossary.js` 静态验收项。
- 扩展 `src/translator/config.js` 白名单配置与 `src/translator/engines.js`：支持 `academic` / `technical` / `fluent` 三档译文风格与 `global` / 按目录 `byDir` 两层术语表（不往原目录写隐藏文件）；`cacheKey` 纳入 OpenAI 模型、风格与生效术语表哈希；`dictLookup` 优先命中个人术语表。
- 扩展 `src/renderer/features/settings.js`、`bilingual.js`、`pdf-flow.js` 与 `src/server/routes/translate.js`，透传目录作用域并在风格、模型或术语表变化时使前后端译文缓存失效。

### 验证

- 新增 `test/glossary_and_style.test.js`、`test/companion_note.test.js` 与 `test/annotations_and_export.test.js` 并接入 `npm test`，全量 13 套单元测试 133 项全部通过（0 失败 / 0 跳过）；全部 JS 源码模块严格 ≤ 800 行、零循环依赖、`src/translator` 维持 41 项导出、`src/server` 保持零第三方依赖。
- `npm run verify` 9 PASS / 0 FAIL；源码版与打包版真实 Electron 冒烟 `open_file_smoke` 均 22/22 PASS（0 控制台报错）。
- `npm run dist` 产出 `dist/FolioPrism-win32-x64/`，Inno Setup 6.7.4 编出 1.10.0 `setup.exe` 与 `portable.zip`；`npm run verify:dist -- --require-release` 9/9 PASS（`app.asar` 内全部 56 个 `src/` 文件 SHA256 与源码完全一致，`SHA256SUMS.txt` 与发布说明一致）。
- 版本号同步至 `1.10.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss` 与 `llms.txt`；`docs/ARCHITECTURE.md` 同步更新模块清单与共享模块说明。

## 1.9.0（2026-12-06）

1.7.0 遗留边界修复与体验补全、测试质量与仓库卫生、桌面分发闭环；对外 HTTP API 与 Electron IPC 保持不变。

### P2 边界修复与体验补全

- **P2-1 PDF 缓存文件指纹校验**：`/api/raw` 下发 `X-File-Mtime`、`X-File-Size`、`Last-Modified` 与 `Cache-Control: no-cache`，`/api/pdf-pages` 与 `/api/pdf-text` 补齐 `size`；前端在 `src/renderer/renderers/pdf-extract.js` 统一收口 `pdfPagesCache` 与 `pdfTextCache` 的 `mtime:size` 指纹校验，覆盖同名 PDF 后立即失效重建。
- **P2-2 非正文选择器收口**：在 `src/renderer/renderers/prose.js` 抽出共享 `DOM_UI_CHROME_SELECTOR`，将 `.media-error` 与 `.audio-embed` 补入 `DOM_NON_PROSE_BASE`，并由 `src/renderer/features/find.js` 复用，避免音视频加载失败提示误触发悬停查词。
- **P2-3 Web 本地 File API PDF 流式阅读与朗读**：`extractPdfPagesLocal()` 扩展支持 `File`/`Blob`/`ArrayBuffer`/`Uint8Array` 并隔离 Worker 缓冲转移；纯浏览器模式打开本地 PDF 工具栏补齐「流式阅读」与「🔊 朗读」按钮，支持逐页/逐段翻译与本地全文朗读，零请求后端 PDF 抽取接口。
- **P2-4 PDF 翻译回退可配置、可观测**：新增 `pdf.fallbackToGoogle` 开关与 `pdf.fallbackTimeoutSec`（默认 15 秒）首进度看门狗超时，支持快速中止并细分失败引导；前端进度条实时展示回退阶段，设置页以分组区分「稳定官方 / 本地模型通道（OpenAI 兼容）」与「社区免配免费通道（Bing / Google / Edge TTS）」。
- **P2-5 可选本地离线神经语音引擎**：新增 `src/translator/tts_local.js` 与 `src/translator/python/local_tts_worker.py`，支持通过设置页以 `uv` 按需安装 `sherpa-onnx` 与中英混读模型 `matcha-icefall-zh-en`（零安装包体积增量）；语音通道支持 `auto` / `edge` / `local` 三档，`auto` 模式下断网透明回退本地 WAV 合成，前端 `tts-webaudio.js` 已兼容 WAV 解码。

### P3 测试质量、仓库卫生与桌面分发

- **P3-1 消除 `pdf2zh` 单测伪通过**：将 `test/pdf_translate_fallback.test.js` 中 2 项依赖外部 `pdf2zh` Python 环境的用例从静默 `return` 改为显式 `t.skip('pdf2zh not installed')`，无 `pdf2zh` 环境下清晰报告跳过数而非计作通过。
- **P3-2 拆分 4 个巨型单测文件**：抽出 4 个共享测试夹具到 `test/helpers/`（`install_harness.js`、`pdf_harness.js`、`render_harness.js`、`tts_harness.js`），按业务域将原 4 个 1,900–2,966 行单测文件拆分为 8 个独立套件，连同 `test/formats_unit.test.js` 与新增 `test/distribution_unit.test.js` 共 10 个测试文件。
- **P3-3 仓库卫生与路径解耦**：删除根目录 380 KB 论文 PDF，替换为自制 2 页双栏最小样例 `test/fixtures/sample_two_column.pdf` 并同步所有测试与冒烟脚本；移除 `installer/FolioPrism.iss`、`installer/生成安装包.bat` 中的本机绝对路径 `D:\Claude\...`，批处理改为自动探测 `ISCC`；将 `docs/FIX_SUMMARY_2026-11-28.md` 归档至 `docs/archive/`（两份本地工作笔记 `OPEN_ISSUES_2026-11-30.md`、`THIRD_PARTY_COUPLING_AUDIT_2026-11-29.md` 自 1.7.0 起不再进入公开仓库，本次维持移除）。
- **P3-4 桌面分发闭环与跨平台封装**：
  - `src/main/index.js` 在「帮助」菜单新增「检查更新…」，通过 GitHub Releases API（`Folio-io/FolioPrism`）比对语义版本号并严格校验跳转白名单链接，同时补充 macOS `open-file` 与窗口关闭生命周期适配；
  - `src/translator/runtime.js` 将 `where.exe`、`taskkill` 与 `uv` 工具目录探测改为跨平台封装（POSIX 使用 `which`、进程组 `SIGTERM` 与 `UV_TOOL_DIR`/`XDG_DATA_HOME`/`Library/Application Support` 路径），`src/server/routes/files.js` 在非 Windows 平台 `/api/browse?path=__DRIVES__` 返回根目录 `/`；
  - `scripts/pack.js` 支持 `--platform=win32|darwin|linux` 与 `--arch=x64|arm64`；`.github/workflows/release.yml` 打通 Windows runner 自动编便携 zip 与 Inno Setup `setup.exe`、可选 `WIN_CERT_PFX_BASE64` 代码签名钩子、`SHA256SUMS.txt` + `RELEASE_NOTES_<ver>.md` 生成与 macOS `arm64` `.dmg` 打包；`.github/workflows/ci.yml` 在 Ubuntu 同步启用 `npm run verify`。

### 验证

- `npm test` 单元测试全部通过（无 `pdf2zh` 环境下显式报告 `skipped`）、`npm run verify` 8 PASS / 0 FAIL、源码版与打包版 `test/open_file_smoke.js` 冒烟全部通过、`verify:dist` 逐个校验 `app.asar` 内核心源码 SHA256 一致。
- 版本号同步至 `1.9.0`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`（`AppVersion` / `VersionInfoVersion`）与 `llms.txt`。

## 1.8.0（2026-12-05）

安全加固与核心模块化重构；对外 HTTP API、Electron IPC 与用户可见行为保持不变。

### 安全与依赖

- 渲染进程启用 Chromium 沙箱（`webPreferences.sandbox: true`），preload 仅使用 `contextBridge` / `ipcRenderer` / `webUtils`，无 Node API 依赖。
- `xlsx` 从停止维护且存在已知 Prototype Pollution / ReDoS 风险的 `0.18.5` 迁移至 SheetJS 官方 `0.20.3` tarball；多 Sheet、合并单元格、CSV、旧版 `.xls`、WPS `=DISPIMG(...)` 与浮动图片回归全部通过。
- OpenAI 兼容接口 API Key 在桌面端改用 Electron `safeStorage` 系统级加密落盘，旧明文配置自动迁移；纯 Web 模式降级明文存储并在设置面板明确提示，桌面端密文在 Web 模式只读不覆盖。
- 加固 DOMPurify 不可用时的 `basicSanitize()` 兜底（原生原型 getter 与 `<form>` DOM Clobbering 防御、非 HTML 命名空间拦截、危险标签与 URL 协议白名单收紧），并补齐 XSS / mXSS 矩阵与真实 Chromium 冒烟测试。

### 模块化拆分（零构建、零新增运行时依赖）

- 渲染层：`src/renderer/app.js` 从 6,770 行降至 516 行，按 `core/` / `renderers/` / `features/` 拆为 22 个原生 ES Module，全部 ≤ 800 行，保持 `window.__reader` 公共契约。
- 翻译层：`src/translator/index.js` 从 4,149 行降至 89 行，拆为 `http` / `config` / `runtime` / `engines` / `tts` / `pdf` / `installer` 模块；内嵌 Python 抽离为 `src/translator/python/` 下 3 个独立脚本，CI 增加 `py_compile` 语法门禁。
- 服务层：`src/server/index.js` 从 1,609 行降至 329 行，拆为 `http_utils` / `auth` / `files` 与 `routes/`，保持零第三方依赖；同时修复 `/api/raw` 在同时携带 `path` 与伪造 `ticket` 时可绕过令牌校验的鉴权边界。
- 新增架构守卫与安全边界测试：前端/后端模块零循环依赖、严格单向分层、单文件 ≤ 800 行、磁盘无孤立模块，以及 DNS 重绑定 / 跨站 Origin / 未授权 / 一次性票据 / Range / `safeJoin` 实时 HTTP 用例。

### 验证

- `npm test` 全部通过、`npm run verify` 8/8、源码版与打包版冒烟 21/21；打包版 `verify:dist` 逐个校验 `app.asar` 内核心源码 SHA256 一致。

## 1.7.1（2026-12-04）

降低第三方库耦合导致的连带失效，并修复 v1.7.0 空环境测试报告中的问题。

- 放宽渲染库硬门槛：Markdown 只强依赖 `marked`，HTML 不再强依赖 `highlight.js` / `DOMPurify`，DOCX 只强依赖 `mammoth`。
- `highlight.js` 缺失时代码块按纯文本渲染；`DOMPurify` 缺失时真正启用已有的 `basicSanitize()` 白名单兜底（此前被入口拦截，属死代码）。
- 可选库缺失只在打开文档时提示一次，不再阻断 Markdown / HTML / DOCX 的打开，也不再连带禁用双语、朗读、查词与目录。
- 新增回归测试：`test/renderer_markdown_office.test.js` 覆盖「缺少 highlight.js 时 Markdown 仍可打开」（原 `test/text_render_unit.test.js`，1.9.0 拆分后迁入）。
- Google（clients5）译文不再带源语言代码尾巴（`大家早上好en` → `大家早上好`），`parseGoogleBody` 在多行响应里同样按语言代码裁剪；默认 Bing 不变。
- `/api/read` 对 docx / xlsx / pdf / 图片 / 音视频 / 压缩包等二进制返回 `415`（`code: "binary-file"`）并提示改用 `/api/raw`；未知扩展名按前 8 KB 是否含 NUL 字节判定，不再返回 200 + 乱码。
- `/api/dict` 空词或超长查询返回 `400`（`code: "bad-request"`），错误信息点明参数名 `word`。
- 静态 404 不再回传本机绝对路径；未授权提示与注释里的 `node server.js` 改为 `npm run web`。
- 翻译数据目录在非 Windows 平台改用 XDG（macOS 用 `~/Library/Application Support`），单测依赖 Python 时优先探测 `python3`。
- 版本号同步至 `1.7.1`：`package.json`、`package-lock.json`、`installer/FolioPrism.iss`（`AppVersion` / `VersionInfoVersion`）与 `llms.txt`。
- 仓库门面：README / CONTRIBUTING / llms.txt 与安装包内链接统一指向 `https://github.com/Folio-io/FolioPrism`，并补充 GitHub topics。

## 未发布 · 仓库结构重构

只调整目录与构建脚本，不改任何业务逻辑；对外 HTTP 接口、Electron IPC 接口、渲染行为、安装包内容均保持不变。

- 目录改为 `src/` 分层：`main/`（Electron 主进程）、`preload/`、`server/`、`translator/`、`shared/`（前后端共用）、`renderer/`（原 `public/`，仍是零构建的原生前端）。
- `public/formats.js` → `src/shared/formats.js`：它是唯一一份前后端共用的模块，搬出「静态资源」目录。浏览器端改由服务端 `/shared/` 路由提供，`index.html` 的引用同步改为 `/shared/formats.js`。
- 构建脚本移入 `scripts/`：`pack.js`、`prepare-vendor.js`、`verify.js`、`verify-release.js`，每个脚本自行把仓库根定位到上一级。
- `pack.js` 的打包规则从**黑名单**（`IGNORE` 默认放行）改成**白名单**（只放行 `package.json`、`src/`、`build/`）。新增的调试脚本、`.env`、笔记等文件不会再被悄悄打进安装包；漏掉运行时代码则会在打包版启动时立刻报错。
- `verify-release.js` 不再写死 8 个文件路径，改为遍历 `src/` 全部运行时代码比对 SHA256，以后拆文件不用再同步这份清单。
- `@electron/asar` 补进 `devDependencies`（此前靠传递依赖提升，换机器可能找不到）。
- 新增 `.github/workflows/ci.yml`：Windows 跑 `npm ci → npm run setup → npm test → npm run verify`，Ubuntu 跑单元测试，提前暴露跨平台路径问题。
- 三份「改动总结」合并进 `docs/CHANGELOG.md`。

## 1.6.0

PDF 流式阅读、译文朗读，以及把 PDF 文本抽取从 `pdf2zh` 解耦到本地 PDF.js。

### 新增：PDF 流式阅读器

- PDF 工具栏新增「流式阅读」按钮，与原来的原版 iframe 阅读可随时互切。
- 按页渲染结构化正文：页内导航（上一页 / 页码下拉 / 下一页）、每页「翻译本页」「🔊 朗读本页」。
- 支持三种显示模式（原文 / 双语 / 仅译文）与两种翻译粒度（逐段 / 逐句）；每段可单独点「译」。
- 顶栏「双语」按钮在流式模式下改为循环切换视图；`Ctrl+F` 页内查找自动排除工具栏、页头与朗读按钮等非正文文本。
- 译文与正文共用同一份翻译缓存；切换翻译服务 / 语言后自动清空流式阅读的旧译文。

### 新增：译文朗读

- 译文段落与译文句子都挂上独立朗读按钮，并按目标语言选择音色（如日语用 ja 音色、繁中用 zh-TW）。
- 整篇朗读在「仅译文」模式下朗读译文本身，在「双语」模式下朗读原文。

### 改进：PDF 文本抽取改用本地 PDF.js

- 新增依赖 `pdfjs-dist`（`pdf.min.mjs`、`pdf.worker.min.mjs` 与 `pdfjs-cmaps/` 由 `npm run setup` 从 `node_modules` 拷贝到 `src/renderer/vendor/`）。
- 新增前后端共享模块 `src/shared/pdf_layout.js`（UMD，浏览器与服务端同一份），负责多栏 XY-Cut 排序、去页眉页脚、修复首字下沉、英文断词与中日韩无空格拼接。
- PDF 流式阅读与 PDF 朗读优先在本地用 PDF.js 抽取；抽取失败才回退到后端 `GET /api/pdf-pages`（PyMuPDF）。因此**未安装 `pdf2zh` 也能使用流式阅读与 PDF 朗读**。
- 后端保留 `/api/pdf-pages` 与 `extractPdfPages` 作为回退路径。

### 修复：测试与构建环境

- 单元测试不再硬依赖 `src/renderer/vendor/xlsx.full.min.js`，缺失时回退到 `node_modules/xlsx`。
- `package.json` 增加 `postinstall` / `pretest` / `preverify` 钩子，自动准备 vendor 资源（含新增的 PDF.js 文件与 cMap）。
- 纯 Node.js 环境下加载 `src/main` 不再隐式 `require('electron')`，避免并行测试触发 Electron 二进制下载 / 解压冲突。
- `npm run verify` 增加对 `/shared/pdf_layout.js`、`/vendor/pdf.min.mjs`、`/vendor/pdf.worker.min.mjs` 的静态资源检查。

### 文档

- 新增 `docs/archive/THIRD_PARTY_COUPLING_AUDIT_2026-11-29.md`（该文档曾于 1.7.0 从公开仓库移除，现已不在仓库中）：第三方库与外部引擎的耦合 / 连带失效审计，并据此推进了本次 PDF.js 解耦。

## 1.5.3


PDF 阅读体验与翻译稳定性修复。

- PDF 视图改为铺满窗口，顶栏新增 A- / A+ 缩放（75%–200%，快捷键沿用「视图 → 增大/减小字号」），并跟随 Windows「文本大小」辅助功能缩放。
- 「重新翻译」会真正强制重跑（`force` + `--ignore-cache`）；切换翻译服务 / 语言后自动刷新 PDF 状态。
- Bing 翻译长段落自动分块（≤900 字符、保护 `{vN}` 占位符）；原文与译文语言相同时给出明确提示，而不是静默失败。
- 界面字号改用 `--font-size-base × --text-scale` 计算。

## 1.5.2

修复 Excel 表格内嵌图片无法显示。

- 支持 WPS `=DISPIMG("ID_...",1)` 嵌入式单元格图片（解析 `xl/cellimages.xml` 与关系映射）。
- 支持标准 Excel 浮动图片（`oneCellAnchor` / `twoCellAnchor` 锚点落到对应单元格）。
- 自动隐藏 `WpsReserved_CellImgList` 等 veryHidden 保留表。
- 图片以 `Blob URL` 渲染并接入灯箱放大，切换文件时统一回收；外链与 SVG 等非位图媒体被安全拦截。

变更规模：7 个文件，`+717 / -24` 行（核心渲染器 `+413 / -15`）。

## 1.5.1

界面与导航重构。

- 顶栏移除「打开文件夹 / 打开文件」、路径框、字号 / 宽度 / 目录 / 翻译设置按钮，桌面端统一收口到原生菜单栏（「文件 → 打开文件…」`Ctrl+O`，「视图」内含 A+ / A- / 阅读宽度 / 翻译设置）。
- 移除全盘文件夹树、最近文件夹与右侧目录栏，改为两栏布局；左侧边栏保留「继续阅读」与可收起 / 展开的文档目录。
- 纯浏览器 Web 模式提供顶栏「打开文件」与「视图 ▾」下拉，替代原生菜单。

变更规模：7 个代码 / 文档文件，`+321 / -609` 行，净精简 288 行。

## 1.5.0

- 新增统一格式注册表 `formats.js`（现位于 `src/shared/`），成为主进程、服务端、渲染器与测试的唯一格式真相源。
- 补齐音频（mp3 / wav / m4a / flac / ogg）与 mkv / ogv 视频、点文件（`.gitignore`、`.env` 等）及无扩展名文件（`Makefile`、`Dockerfile`、`LICENSE`、`README`）支持。
- 侧栏新增隐藏项 / 依赖目录开关与不可读占位行；顶栏新增「打开文件」按钮并支持 Web 模式本地 File API 预览。
- 安装包支持注册 Windows「打开方式」与默认应用关联。

## 1.4.1

修复直接打开文本 / 代码文件时的渲染崩溃，补齐发布门禁。

## 1.4.0

朗读改为流式合成与流式播放（常驻 worker + HTTP 分块 + Web Audio 边解边播），新增安装包脚本与三层测试。

## 1.3.0

首个公开发行版，更名 FolioPrism 棱阅，支持命令行 / 拖拽 / 打开方式打开文件，MIT 许可。
