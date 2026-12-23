<div align="center">

# FolioPrism（棱阅）

**A local-first multimedia document reader & bilingual reading studio.**  
**本地优先的多媒体文档阅读与双语伴读工作台。**

![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D4?style=flat-square)
![Version](https://img.shields.io/badge/Version-1.17.0-blue?style=flat-square)
![Electron](https://img.shields.io/badge/Electron-44%2B-47848F?style=flat-square)
![Node.js](https://img.shields.io/badge/Node.js-22.5%2B%20(22%20LTS)-339933?style=flat-square)
![Architecture](https://img.shields.io/badge/Server-Zero--Dependency%20HTTP-orange?style=flat-square)
![Local First](https://img.shields.io/badge/Privacy-Local--First-brightgreen?style=flat-square)
![License](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)

**[Download for Windows](https://github.com/Folio-io/FolioPrism/releases/latest)** · [English](#english) · [简体中文](#简体中文)

![FolioPrism reading an English document in bilingual mode](assets/hero.gif)

<sub>English document → Chinese under every sentence → hover lookup → read aloud. Your files stay on your machine.</sub>

</div>

---

<a id="english"></a>

## English

**FolioPrism** (棱阅 · repository: `FolioPrism`) is a local-first desktop and web multimedia document reader built with **Electron** and a **zero-dependency Node.js `http` server**. Built on Node's built-in SQLite (`node:sqlite`) for its local data core—with no third-party database and no cloud lock-in—it excels at reading the files you already keep locally—Markdown notes, academic PDFs, Office files, source code, and media—especially for bilingual reading of English research papers and technical documentation.

### Key Features

- **Multi-Format Rendering**
  - **Markdown (`.md`, `.markdown`)**: GitHub-flavored rendering (`marked`), syntax-highlighted code blocks with one-click copy (`highlight.js`), auto-generated table of contents, and clickable relative links between local files.
  - **PDF (`.pdf`)**: Built-in **native three-layer PDF workspace** (PDF.js high-DPI canvas page layer + interactive transparent text layer + in-place bilingual overlay layer) — no external `pdf2zh` / Python engine required. Virtualized page slots render only the viewport (±2 pages) and evict distant canvases; 50–300% zoom, page navigation and a PDF outline / heading table of contents are built in. Switch instantly between **Original / Dual (side-by-side) / Translation-only**; translation is viewport-first and streams in batches, with a background *whole-book* queue. Each translated block supports read-aloud, re-translate, inline editing (saved as a manual translation) and peek-at-original, and automatically matches the sampled page background color. Formulas are protected with `{mN}` placeholders (inline math is safely rebuilt; complex formulas are cropped into image chips from the original page canvas), while `src/shared/pdf_layout.js` recovers multi-column reading order, tables, figure text, code blocks and cross-page paragraphs; scanned or garbled pages show a notice banner. Translations and manual edits persist in SQLite via `/api/pdf-blocks` (identified by a file sample hash, so they survive rename, isolated per target language, invalidated when the source block hash changes). **Export PDF** produces a vector bilingual / translated PDF through Electron `printToPDF` (or browser print in Web mode).
  - **PDF Flow Reader**: toggle the PDF toolbar to a structured, page-by-page reflowing reading view that shares the same PDF.js layout engine and native session cache. Translate page-by-page or paragraph-by-paragraph (paragraph or sentence granularity), switch **Original / Dual / Translation-only**, and read each paragraph, each sentence or a whole page aloud with a voice matched to the target language. Long PDFs hydrate pages lazily as you scroll, and switching granularity or leaving the view cancels in-flight translations. Annotations, hover lookup and `Ctrl+F` work in both native and flow views.
  - **Office & Data**: `.docx` rendering (`mammoth`); multi-sheet `.xlsx` / `.xls` / `.csv` tables (`SheetJS`), including WPS embedded cell images (`=DISPIMG(...)`) and standard Excel floating images anchored to their cells; and sanitized `.html` / `.htm`. (`.pptx` is recognized for download/external launch rather than inline preview.)
  - **Code, Configs & Special Files**: 45+ programming and config formats, plus dotfiles (`.gitignore`, `.env`, `.env.*`, `.editorconfig`, `.npmrc`, etc.) and extensionless project files (`Makefile`, `Dockerfile`, `LICENSE`, `README`, `CHANGELOG`), with automatic encoding detection (`UTF-8`, `UTF-8 BOM`, `UTF-16 LE/BE`, `GBK`, `Latin1`, up to 32 MB) and a unified format registry (`src/shared/formats.js`) shared between the native file dialog, HTTP server, and renderer.
  - **EPUB**: native e-book reading with a zero-dependency ZIP reader (`src/server/zip.js`, hardened against Zip Slip and Zip Bomb). OPF/NCX parsing gives you the book's table of contents and chapter order; chapters render through the same `.prose` pipeline as Markdown, so bilingual translation, hover lookup, annotations and TTS all work inside an EPUB. Parsed books are cached by `mtime:size`, and internal images, styles and links are rewritten per chapter with scripts stripped.
  - **Global Search (`Ctrl+K`)**: a zero-dependency BM25 engine over Markdown, text, code, HTML, SRT/VTT and EPUB bodies plus annotations and your vocabulary list, with separate Chinese and English channels stored in SQLite FTS5 (`rag_fts` / `rag_vocab`, with dedicated title columns inside the shared `folioprism.sqlite`). Chinese is segmented with `Intl.Segmenter` (plus weighted 2-gram fallback and single-character suppression); English gets camelCase/hyphen splitting, deterministic stemming and prefix matching, with DisMax scoring across exact/stem/prefix variants. A query can be scoped with `lang=zh|en` or the inline `lang:zh` / `lang:en` directive. Indexing is strictly opt-in — nothing is scanned until you pick a directory and run an index build — and indexed folders are watched with a 350 ms debounce for incremental updates; unchanged files are skipped, deleted ones pruned, and annotation / vocabulary edits sync automatically. Type `>` in the palette to switch to command mode.

<p align="center"><img src="assets/multi-format.png" alt="Markdown, DOCX, CSV and code rendered in FolioPrism" width="920"></p>
<p align="center"><img src="assets/pdf-bilingual.png" alt="Bilingual PDF comparison: original and translated page" width="920"></p>

- **Rich Media, Audio & Video Integration**
  - Resolves relative & remote images in Markdown with lazy loading and a full-screen **Lightbox** (zoom, pan, prev/next).
  - Embeds local audio (`.mp3`, `.wav`, `.m4a`, `.flac`, `.ogg`) and video (`.mp4`, `.webm`, `.ogv`, `.mov`, `.m4v`, `.mkv`) players with HTTP `206 Partial Content` (`Range`) seeking and playback-progress resume.
  - **Subtitles & Media Keys**: discovers sibling `.srt` / `.vtt` tracks and highlights the cue under the playhead (bilingual lines and BOM handled; ASS/HTML neutralized). System media keys and headset buttons seek between cues through the `MediaSession` API, and one click quotes the current line with its timestamp into the companion note.
  - Automatically converts **Bilibili (`BV...`)** and **YouTube** URLs in Markdown into embedded players.
- **Bilingual Reading & Smart Dictionary**
  - Sentence-level inline translation with a 3-state toggle (**Bilingual / Translation Only / Off**) persisted across files across **19 languages**.
  - **Translation Backends**: Out-of-the-box Bing Web Translate (default) and Google Translate (multi-endpoint failover), plus customizable **OpenAI-compatible APIs** (DeepSeek, GPT, local Ollama, etc.) tuned for academic papers.
  - **Concurrent & Viewport-Priority Translation**: full-article bilingual translation reorders pending text by viewport distance, sends a small first slab for fast first paint, then runs 3 concurrent pipelines; dictionary lookups use a local LRU cache (invalidated by config/glossary changes) and Youdao is hedged by the translation backend after 250 ms.
  - **2-Second Hover / Selection Lookup**: Uses `Intl.Segmenter` for accurate word boundaries (including CJK). EN→ZH lookups hit a built-in offline academic dictionary (~200 headwords with phonetics) first, then Youdao Dictionary (phonetic transcription included) or fall back to your translation engine, with instant pronunciation. After a selection lookup the tip stays **locked**: hover over it to pause the 12-second auto-hide, a 300 ms grace period lets you move between words without flicker, text inside the tip can be selected and copied, and every entry has one-click pronunciation plus a **Save to Vocabulary** button.

<p align="center"><img src="assets/original-vs-bilingual.png" alt="Original vs bilingual" width="920"></p>
<p align="center"><img src="assets/hover-lookup.png" alt="Hover lookup" width="920"></p>

- **Neural Text-to-Speech (TTS)**
  - Paragraph-level and full-article/page-by-page PDF narration via a built-in native Node Edge TTS WebSocket engine (zero dependency, with an optional `edge-tts` CLI fallback; `0.7×–1.3×` speed control and language-aware neural voice selection), automatically falling back to the browser's `Web Speech API` when offline or unconfigured.
  - **Translated-text narration**: every translated paragraph and sentence gets its own read-aloud button, and the full-article reader reads the translation when you are in Translation-only mode. Voices are chosen from the target language, not the source document.
  - **Streaming playback**: a native Node WebSocket pool keeps pre-warmed connections to the Edge endpoint (with 350 ms dual-probe hedging and bad-IP cooldown), and the server streams MP3 frames over HTTP as they arrive. The browser decodes and schedules them with the Web Audio API, so speech starts before the whole clip is synthesized. Long paragraphs are split into a short first chunk (fast start) plus ≤800-character follow-ups, so text over 1,200 characters no longer hits the request limit.

<p align="center"><img src="assets/tts.png" alt="Neural TTS with sentence highlighting" width="920"></p>

- **Thoughtful Reading Experience**
  - **Non-Destructive Find (`Ctrl+F` / `F3`)**: Powered by the CSS Custom Highlight API (`CSS.highlights`), skipping translation blocks so layout, TTS highlights, and scroll state stay untouched.
  - **Continuity**: Proportional scroll position memory (up to 200 files), *Continue Reading* list, Light/Dark themes, adjustable font sizes, and reading-width toggle.
  - **Unified Local State & Hot Reload**: Theme, font, sidebar width, tabs, scroll positions, bilingual mode, vocabulary, favorites and workspaces — 22 state keys — are persisted in the SQLite data core (`folioprism.sqlite`, with a `state.json` compatibility mirror) in the data directory, so the Electron window, Web mode and different ports no longer lose your setup. On window focus or tab switch a lightweight `mtime:size` fingerprint detects external edits and hot-reloads the open document without losing scroll position, bilingual mode or annotation anchors. State writes retry with capped exponential backoff and recover after a failed startup hydration; a forced reload catches in-place edits whose `mtime:size` fingerprint is unchanged.
  - **Portable Mode & Local Backups**: Set `FOLIOPRISM_PORTABLE_DIR` (or place a `portable.flag` at the repository root) to keep config, state, vocabulary, annotations and caches inside one folder. Daily auto-backups keep the latest five snapshots, with API-key ciphertext and machine-specific tool paths stripped. Exported snapshots carry a SHA-256 integrity digest; restore runs a read-only preview first and rolls back atomically on failure.
  - **Merged Topbar, Standalone Tabs, Status Bar & Format Colors**: Desktop uses a frameless hidden titlebar (Windows/Linux `titleBarOverlay`, macOS `hiddenInset`) whose overlay controls follow the light/dark theme. The 44 px topbar combines the ☰ app menu (native menu popup in Electron, dropdown in Web), prism logo, outline toggle, back/forward history, a centered `Ctrl+K` search capsule, Read / Bilingual / Star actions and a settings dropdown (theme, font stepper, reading width, translation settings, onboarding) plus Annotations / Vocabulary / AI Assistant slots. A separate tab bar adds `+` and `AI draft` actions; tabs and workspace rows carry inline-SVG, format-colored icons (PDF red, Markdown blue, EPUB green, video purple, code orange, audio cyan). The left sidebar has a draggable resizer (180–420 px, persisted) and the fixed 26 px status bar shows file name, byte size, encoding, format and extra info such as the current EPUB chapter.
  - **Desktop Integration**: Single-instance window, drag-and-drop file opening, Windows *"Open with"* & Default Apps registration (without hijacking existing defaults), and CLI file arguments.

<p align="center"><img src="assets/dark.png" alt="Dark theme" width="920"></p>

### Requirements

- **OS**: Windows 10 / 11
- **Runtime**: Node.js 22.5+ (22 LTS recommended; uses the built-in `node:sqlite` module) & npm (only required for running from source or building)
- **Optional Tools** (one-click installation inside **Translation Settings** via [`uv`](https://docs.astral.sh/uv/)):
  - `edge-tts`: Optional CLI fallback for neural voice synthesis (the built-in native Edge WebSocket engine works without it)

### Quick Start

```bash
git clone https://github.com/Folio-io/FolioPrism.git
cd FolioPrism
npm install
npm run setup
npm start
```

> `npm run setup` (`scripts/prepare-vendor.js`) copies browser-side libraries (`marked`, `highlight.js`, `mammoth`, `xlsx`, `DOMPurify`, plus PDF.js CMaps, standard fonts and wasm) from `node_modules` into `src/renderer/vendor/` so the app never relies on external CDNs. Run it after initial installation or dependency updates.

#### Browser-Only Mode

Run the local HTTP server without launching Electron (or double-click `start.bat` on Windows):

```bash
npm run web
```

The server binds to `127.0.0.1:7788` (auto-probing up to `7795` if occupied) and opens your default browser with a one-time token that exchanges into an `HttpOnly` cookie.

Available CLI options:

```bash
node src/server/index.js --port=8080 --root="D:\Documents" --no-open
```

### Packaging (Portable Windows App)

```bash
npm run dist
```

Outputs a standalone portable folder at `dist/FolioPrism-win32-x64/`. Copy the folder to any Windows x64 machine and launch `FolioPrism.exe`—no Node.js installation required on the target machine. (Internet access is needed during packaging to fetch Electron binaries.)

> **Offline packaging**: put the matching `electron-v<version>-win32-x64.zip` in a folder and set `ELECTRON_ZIP_DIR` to it before running `npm run dist`.

### Windows Installer

`installer/FolioPrism.iss` builds an Inno Setup 6 installer from the same `dist/FolioPrism-win32-x64/` folder, so the setup and the portable zip ship identical files. Run `installer\生成安装包.bat` (it rebuilds `dist` first), or invoke `ISCC.exe installer\FolioPrism.iss` directly. The installer targets `%LOCALAPPDATA%\Programs\FolioPrism`, needs no admin rights, optionally registers FolioPrism in Windows **"Open with"** (`OpenWithProgids`) and **Default Apps** (`RegisteredApplications`) under `HKCU` without overwriting your current default programs, and deliberately leaves `%APPDATA%\FolioPrism` untouched on uninstall. Set the `ISCC` environment variable if Inno Setup lives somewhere other than the default path.

### Tests

```bash
npm test                # unit tests (offline in pure Node.js after npm install): TTS, rendering, formats & browse/read boundaries
npm run verify          # end-to-end local HTTP server check (/api/health, static & /vendor/* assets, browse/read/asset)
npm run test:open       # Electron CDP smoke test for opening multi-encoding text, code, dotfiles, extensionless, audio & Web File API
npm run test:e2e        # real browser + real Edge TTS latency check (needs network & Chrome/Edge)
npm run test:packaged   # smoke-test the built dist/ exe (run npm run dist first)
npm run verify:dist     # release gate check: version sync, app.asar SHA256 parity, filter coverage & SHA256SUMS
```

Execution order & dependencies: run `npm install` first; its `postinstall` hook automatically runs `npm run setup` (`node scripts/prepare-vendor.js`) to copy browser libraries from `node_modules` into `src/renderer/vendor/` (and `pretest`, `preverify`, and `predist` also run `prepare-vendor.js` automatically before `npm test`, `npm run verify`, and `npm run dist`, or you can invoke `npm run setup` manually). After `npm install`, `npm test` runs offline in pure Node.js without loading Electron—it reads `xlsx` from `src/renderer/vendor/` when present and falls back to `node_modules/xlsx` otherwise. `npm run verify` requires `src/renderer/vendor/` to be prepared (handled automatically by `preverify`). `test:e2e` drives a real Chromium over CDP and asserts that an uncached paragraph starts playing in under 3 seconds. `test:packaged` launches the packaged `FolioPrism.exe` and re-checks streaming, long-paragraph chunking and cache replay inside the shipped asar; it exits 0 with a skip notice when `dist/` is absent.

### Verification Script

```bash
node scripts/verify.js "D:\path\to\sample.md"
```

Spawns an isolated server instance on port `7789` to verify `/api/health`, static & vendor assets, `/api/browse`, `/api/read`, and Markdown image references via `/api/asset`. Without a sample path, sample-specific checks are marked `SKIP`.

Optional environment variables:
- `READER_SAMPLE`: Path to a sample Markdown file (alternative to CLI arg)
- `READER_EXPECT_REFS`: Expected number of image references in the sample
- `READER_MIN_MD_FILES`: Minimum `.md` files expected in the sample directory
- `READER_MIN_READ_BYTES`: Minimum byte length expected from `/api/read`
- `READER_DEVTOOLS=1`: Enable F12 DevTools in packaged builds
- `READER_DEBUG=1`: Enable the `/api/logs` diagnostic endpoint

### Project Structure

```text
src/
  main/index.js     Electron main process: window lifecycle, menu, native dialogs, file associations, PDF export IPC
  preload/index.js  Minimal contextBridge IPC surface (window.readerNative)
  server/index.js   Zero-dependency HTTP server: O(1) route dispatch, file browsing, smart encoding, range streaming, auth
  server/db.js      Unified built-in SQLite data core (node:sqlite, WAL + mmap, legacy JSON import)
  server/fingerprint.js  Path hashing, file sample hashes and mtime:size change fingerprints
  server/backup.js  Backup integrity digests, JSON safety limits, restore preview and rollback
  server/zip.js     Zero-dependency ZIP reader with Zip Slip / Zip Bomb guards (EPUB, archives)
  server/rag_bm25.js  Zero-dependency dual-channel (zh/en) BM25 engine on SQLite FTS5 (shared folioprism.sqlite)
  translator/index.js  Text/PDF translation, built-in offline dictionary, native Edge TTS WebSocket pool, cache pruning, uv installer
  shared/formats.js Shared UMD format registry (extensions, dotfiles, extensionless names, dialog filters, format colors/icons)
  shared/pdf_layout.js  UMD single-source PDF layout engine (fonts, formula protection & placeholders, graphics/table extraction, multi-column XY-Cut, cross-page merge, translation units)
  renderer/
    index.html      App shell: merged topbar, standalone tabbar, status bar, onboarding card & panels
    logo.svg        Prism logo and favicon
    app.js          Renderers (Markdown/HTML/DOCX/XLSX/PDF/EPUB/Media), bilingual engine, TTS, Lightbox
    core/           Base layer (state, API helpers, DOM, sanitize, libs, state-sync bridge)
    renderers/      Format renderers: native PDF three-layer viewer (pdf-viewer.js / pdf-overlay.js), PDF flow reader, PDF.js session (pdf-extract.js), Markdown/Office/EPUB/Media
    features/       Interaction layer (tabs, jump history, lookup, annotations, vocab, workspace, auto-reload, settings, subtitles, Ctrl+K palette…)
    style.css       Light/dark themes, merged chrome, format colors & responsive reader styling
    vendor/         Local browser libraries generated by `npm run setup`
scripts/
  prepare-vendor.js Copies vendor bundles from node_modules
  pack.js           @electron/packager portable win32-x64 build script
  verify.js         End-to-end verification script
  verify-release.js Release gate: version sync, asar SHA256 parity, SHA256SUMS
installer/          Inno Setup 6 script for the Windows installer
test/               Unit, real-browser E2E and packaged-app smoke tests
docs/               Changelogs, architecture notes and the AI/RAG design
start.bat           One-click Windows Web mode launcher
assets/             README screenshots and demo GIF (not packaged)
build/              Application icons (icon.ico / icon.png)
```

See [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) for the layering and dependency rules, and [`docs/CHANGELOG.md`](docs/CHANGELOG.md) for per-release changes.

### Configuration, Cache & Logs

All runtime data is stored in the user's local AppData directory (keeping the app directory read-only safe):
- `%LOCALAPPDATA%\folioprism\config.json` — Translation backend, languages, OpenAI settings, TTS voices/rate
- `%LOCALAPPDATA%\folioprism\folioprism.sqlite` — Built-in SQLite (WAL) data core: UI state (22 keys), annotations, vocabulary, PDF block translations & manual edits (`pdf_translations`) and the FTS5 search index. Legacy `state.json` / `vocab/vocab.json` / `annotations/*.json` are imported once on first open, and `state.json` is kept as a compatibility mirror
- `%LOCALAPPDATA%\folioprism\backups\` — Rotating daily backups of state, vocab, annotations and non-secret config (last 5 kept)
- `%LOCALAPPDATA%\folioprism\text-cache.json` — Text & dictionary lookup cache (capped at 4,000 entries)
- `%LOCALAPPDATA%\folioprism\cache\tts\` — Synthesized MP3 cache (auto-pruned after 30 days / 500 MB)

Logs are written asynchronously with 5 MB rotation to `runtime.log` (source mode) or `%TEMP%\folioprism.log` (packaged mode), with access tokens and lookup/TTS query texts redacted.

> Renamed from *媒体阅读器*: on first launch, the legacy `%LOCALAPPDATA%\media-reader` folder is copied to `%LOCALAPPDATA%\folioprism`, so existing settings and caches carry over.

### Security & Privacy Architecture

Although the server only listens on `127.0.0.1`, localhost is still exposed to other local processes and cross-site browser attacks. FolioPrism enforces defense-in-depth:
- **Token + Cookie Auth**: All endpoints (except `/api/health`) require a 128-bit random token checked with `crypto.timingSafeEqual`. Initial URL tokens are stripped via `302` redirect into an `HttpOnly; SameSite=Strict` cookie; external browser previews use 60-second single-use bound tickets (`/api/ticket`).
- **Anti-DNS Rebinding & CSRF**: Rejects non-loopback `Host` headers and pins the port to the actual listener; blocks both `cross-site` and `same-site` `Sec-Fetch-Site`, and requires any `Origin` (or, when absent, `Referer`) to be an `http:`/`https:` loopback origin on the exact listening port — closing the same-machine cross-port CSRF gap. `?token=` URLs are always `302`-cleaned into an `HttpOnly` cookie, even when one already exists.
- **Strict CSP & Sanitization**: Zero external CDN scripts (`script-src 'self'`). Markdown, HTML, and DOCX outputs are sanitized via `DOMPurify` (with a built-in fallback whitelist stripping `id`, inline `style`, and dangerous URI schemes); XLSX tables are built purely via `textContent`.
- **Path & File Boundary**: `/api/raw` restricts inline rendering to safe media/PDF/Office types and forces `Content-Disposition: attachment` with `sandbox` CSP on active content (e.g., HTML/SVG/JS); `/api/asset` restricts extensions to media types and verifies symlinks via `fs.promises.realpath`.
- **Credential Isolation**: API keys are stored only on disk and never returned by `/api/translate/config` (only `hasKey: boolean` is exposed).
- **Privacy Note**: Local files are never uploaded anywhere except the text segments you explicitly translate or narrate using cloud backends (Bing, Google, Edge TTS, or remote LLM APIs). For full offline/private text translation, configure a local OpenAI-compatible server such as **Ollama**.

### Known Limitations

- Designed primarily for **Windows** (`win32-x64` packaging, `where.exe` / `taskkill` process management).
- `.pptx` files do not support inline preview (a download/copy-path card is displayed instead).
- Very large text/table files (tens of MB; inline text cap is 32 MB) may take noticeable time during initial client-side parsing.
- Free Bing/Google web endpoints are unofficial and may rate-limit or break if upstream protocols change.

### License

Released under the [MIT License](LICENSE). You are free to use, modify, distribute and sublicense this software, provided the copyright notice and permission notice are retained.

---

<a id="简体中文"></a>

## 简体中文

**FolioPrism（棱阅）** 是一个跑在本机的**多媒体文档与双语伴读工作台**，采用 **Electron 桌面窗口 + 零第三方依赖的 Node.js `http` 本地服务**构建，内置 Node.js 原生 SQLite（`node:sqlite`）本地数据内核，零第三方数据库依赖，也不依赖云端托管。

主要面向「**把散落在本地的 Markdown 笔记、PDF 论文、Office 文档、源码和音视频放进同一个阅读窗口连续阅读**」的场景，尤其针对英文论文与技术文档的双语精读做了深度打磨。

### 核心功能

- **多格式文档渲染**
  - **Markdown（`.md` / `.markdown`）**：支持 GFM 排版（`marked`）、代码语法高亮与一键复制（`highlight.js`）、自动生成左侧大纲目录，以及文档间相对路径跳转。
  - **PDF（`.pdf`）**：内置**原生三层 PDF 工作台**（PDF.js 高 DPI Canvas 原页层 + 交互透明文本层 + 原位双语覆盖层），无需 `pdf2zh` / Python 外部引擎，开箱即用。按页虚拟滚动只渲染视口附近页面（±2 页）并释放远端 Canvas，支持 50%–300% 缩放、页码跳转与 PDF 大纲 / 标题目录。**原文 / 双语并排 / 仅译文** 三态即时切换；翻译按视口优先流式推进，「全书」后台按页预译。每个译文块支持朗读、单块重译、行内编辑（手工译文持久化）与透视原文，并自动采样页面背景色适配深浅底；公式经 `{mN}` 占位符保护（行内公式安全重建，复杂公式从原页 Canvas 裁剪为图像芯片），`src/shared/pdf_layout.js` 还原多栏阅读顺序、表格、图表文字、代码块与跨页段落，扫描页 / 字体映射异常显示提示横幅。译文与手工编辑通过 `/api/pdf-blocks` 持久化到 SQLite（按文件采样哈希识别，重命名不丢、按目标语言隔离、源文指纹变化自动失效）。点击「导出 PDF」经 Electron `printToPDF`（Web 模式调用浏览器打印）生成矢量双语 / 译文 PDF。
  - **PDF 流式阅读**：PDF 工具栏可切到按页排版的流式阅读视图，与原生视口共用同一 PDF.js 版面引擎与会话缓存。支持逐页翻译 / 逐段翻译（逐段或逐句粒度）、**原文 / 双语 / 仅译文** 三态切换，并可逐段、逐句或整页朗读，音色按目标语言自动匹配。长文档按滚动懒加载页面，切换粒度或退出视图会取消在途翻译；原生与流式视图间保持页码并同步译文，批注、悬停查词与 `Ctrl+F` 在两种视图均可用。
  - **Office 与网页**：支持 `.docx` 解析（`mammoth`）、多工作表 `.xlsx` / `.xls` / `.csv` 表格预览（`SheetJS`，含 WPS 嵌入式单元格图片 `=DISPIMG(...)` 与标准 Excel 浮动锚点图片）以及消毒后的 `.html` / `.htm`。（`.pptx` 识别后提供下载与路径复制卡片，不做内联渲染。）
  - **代码、配置与特殊文件**：通过前后端共享的统一格式注册表（`src/shared/formats.js`）支持 45+ 种编程语言与配置文件、常见点文件（`.gitignore`、`.env`、`.env.*`、`.editorconfig`、`.npmrc` 等）以及无扩展名工程文件（`Makefile`、`Dockerfile`、`LICENSE`、`README`、`CHANGELOG`），单文件上限 32 MB，自动识别 `UTF-8`、`UTF-8 BOM`、`UTF-16 LE/BE`、`GBK`、`Latin1` 编码，彻底对齐原生文件选择框筛选器与渲染器。
  - **EPUB**：原生电子书阅读，零依赖 ZIP 读取器（`src/server/zip.js`，拦截 Zip Slip 与 Zip Bomb）；解析 OPF / NCX 得到目录与章节顺序，章节走与 Markdown 相同的 `.prose` 渲染管线，因此双语翻译、悬停查词、批注与朗读在 EPUB 里同样可用。解析结果按 `mtime:size` 缓存，章内图片、样式与链接逐章重写并剥离脚本。
  - **全局检索（`Ctrl+K`）**：基于 SQLite FTS5（共享 `folioprism.sqlite` 内的 `rag_fts` / `rag_vocab` 虚表，标题独立建通道）的零依赖汉英分离双通道 BM25 引擎，覆盖 Markdown、纯文本、代码、HTML、SRT/VTT、EPUB 正文、批注与生词本。中文通道用 `Intl.Segmenter` 分词，辅以加权 2-gram 兜底并收敛单字噪声；英文通道支持驼峰 / 连字符拆分、确定性词干与前缀匹配，精确 / 词干 / 前缀按 DisMax 取最高分。查询可用 `lang=zh|en` 或内联 `lang:zh` / `lang:en` 限定通道。索引严格 Opt-In——未主动选择目录并建立索引前不会扫描任何文件；已索引目录通过 350 ms 防抖的 `fs.watch` 增量更新，未变化文件跳过、已删除文件清理，批注与生词本变更自动同步。在面板中输入 `>` 可切换到命令模式。

<p align="center"><img src="assets/multi-format.png" alt="FolioPrism 中阅读 Markdown、DOCX、CSV 与代码" width="920"></p>
<p align="center"><img src="assets/pdf-bilingual.png" alt="双语 PDF 对照：原文页与译文页" width="920"></p>

- **富媒体、音频与视频嵌入**
  - 自动解析 Markdown 中的相对路径图片、远程图片及本地图片兜底目录，支持懒加载与全屏**图片灯箱**（缩放、拖拽、上下张切换）。
  - 支持本地音频（`.mp3`、`.wav`、`.m4a`、`.flac`、`.ogg`）与视频（`.mp4`、`.webm`、`.ogv`、`.mov`、`.m4v`、`.mkv`）内嵌播放，服务端完整实现 HTTP `206 Partial Content`（`Range`）分片拖拽，并记住本地视频播放进度。
  - **字幕联动与系统媒体键**：自动发现同目录同名 `.srt` / `.vtt` 字幕轨道并高亮播放头所在字幕（兼容双语行与 BOM，ASS/HTML 一律消毒）；通过 `MediaSession` 让系统媒体键与耳机按键在字幕间前后跳转，一键把当前字幕连同时间戳引用进伴读笔记。
  - 自动将 Markdown 中的 **Bilibili（`BV...`）** 与 **YouTube** 视频链接转换为内嵌播放器。
- **双语精读与悬停查词**
  - **逐句双语对照**：支持 **19 种语言**，提供「双语 / 仅译文 / 关闭」三态一键切换，偏好跨文件自动记忆。
  - **多翻译引擎**：默认开箱即用 Bing 免费翻译（兼容国内网络）与 Google 翻译（多域名自动容灾互备）；支持配置 **OpenAI 兼容接口**（DeepSeek、GPT、本地 Ollama 等），内置面向学术论文的提示词优化。
  - **并发翻译与可视优先**：整篇双语翻译按视口中心距离重排，前段小批快速出字，其余 3 路并发推进；查词结果走本地 LRU 缓存（随配置与术语表变化自动失效），有道 250 ms 未返回时并发翻译兜底。
  - **悬停 / 划词 2 秒自动查词**：基于 `Intl.Segmenter` 实现中/日/英/泰等多语种分词；英译中先查内置离线学术词典（约 200 词，带音标与释义），未命中再调用有道词典（带音标与词性释义）或退回翻译引擎，并支持一键单词发音。划词查词后浮层进入**锁定模式**：悬停其上可暂停 12 秒自动隐藏，词与词之间留 300 ms 宽限避免闪烁，浮层内文本可拖选复制，每条释义都带一键发音与「加入生词本」按钮。

<p align="center"><img src="assets/original-vs-bilingual.png" alt="原文与双语对照" width="920"></p>
<p align="center"><img src="assets/hover-lookup.png" alt="悬停查词" width="920"></p>

- **神经语音朗读（TTS）**
  - 内置原生 Node Edge TTS WebSocket 引擎（零第三方依赖，可选 `edge-tts` CLI 回退），支持按段落点读、整篇连续朗读及 PDF 按页抽取朗读，支持 `0.7×–1.3×` 语速调节与按语种自动匹配母语音色；离线或未配置语音引擎时自动退回浏览器自带 `Web Speech API` 朗读。
  - **译文朗读**：每个译文段落与译文句子都带独立朗读按钮；整篇朗读在「仅译文」模式下直接读译文。音色按**目标语言**选择，而不是跟随原文。
  - **流式朗读**：内置原生 Edge WebSocket 连接池维护预热的连接（350 ms 双探针对冲与异常 IP 冷却），服务端收到 MP3 数据即通过 HTTP 边收边传，浏览器用 Web Audio 逐块解码调度，整段合成完之前就能出声。长段落会拆成「首块较短 + 后续 ≤800 字」多块，超过 1200 字也不会再因长度限制报错。

<p align="center"><img src="assets/tts.png" alt="神经语音朗读与句子高亮" width="920"></p>

- **沉浸式阅读辅助**
  - **无损文档内查找（`Ctrl+F` / `F3`）**：基于 `CSS Custom Highlight API`（`CSS.highlights`）实现，不修改 DOM 结构，不破坏双语排版与朗读高亮，自动跳过译文块。
  - **阅读连续性**：按滚动比例记忆每篇文档的阅读位置（最多 200 篇，并在首屏图片加载沉降后精准恢复）、*继续阅读* 列表、明暗主题切换、字号与阅读宽度调节。
  - **统一本地状态与热重载**：主题、字号、侧栏宽度、标签页、滚动位置、双语模式、生词本、收藏夹与工作区等 22 个状态键持久化到 SQLite 数据内核（`folioprism.sqlite`，同时保留 `state.json` 兼容镜像），Electron 窗口、Web 模式与不同端口之间切换不再丢失状态。窗口重新聚焦或切换标签时，按 `mtime:size` 指纹探测磁盘外部修改并自动无感重载，保留滚动位置、双语模式与批注锚点。状态写入失败按带上限的指数退避自动重试并在启动水合失败后可恢复；客户端跟踪服务端 `revision` 并随写入发送 `baseRevision`，收到 HTTP 409 后自动重读并合并（异键重提、同键结构化并集），冲突快照可通过 `window.__reader.stateSync.conflicts()` 查看；强制刷新可绕过字节数与 `mtime` 均未变化的原地改写。
  - **便携模式与本地备份**：设置 `FOLIOPRISM_PORTABLE_DIR`（或在仓库根放置 `portable.flag`）即可把配置、状态、生词本、批注与缓存收进同一目录；每日自动备份保留最近 5 份，导出时自动剥离 API Key 密文与本机工具路径；导出快照附带 SHA-256 完整性摘要，恢复前提供只读预览，失败时按回滚快照整体还原。
  - **融合顶栏、独立标签栏、状态栏与格式配色**：桌面端使用无边框隐藏标题栏（Windows / Linux `titleBarOverlay`，macOS `hiddenInset`），窗口控制区配色随明暗主题同步。44px 融合顶栏整合 ☰ 应用菜单（Electron 弹出原生菜单、Web 模式为下拉菜单）、棱镜 Logo、目录开关、后退 / 前进、居中 `Ctrl+K` 搜索胶囊（可点击打开命令面板）、朗读 / 双语 / 收藏、批注 / 生词本 / AI 助手入口与设置下拉（主题、字号步进、阅读宽度、翻译设置、上手指南）。独立标签栏带 `+` 新标签与「AI 起草」入口；标签页与工作区文件行显示内联 SVG 格式图标与格式配色（PDF 红、Markdown 蓝、EPUB 绿、视频紫、代码橙、音频青）。左侧边栏可拖拽调宽（180–420px，宽度持久化），底部固定 26px 状态栏显示文件名、字节数、编码、格式与当前 EPUB 章节等附加信息。
  - **桌面与 Web 双栖**：支持单实例运行、拖放文件打开、Windows「打开方式 / 默认应用列表 / 命令行传参」直接打开（安装包可选注册 `HKCU` 文件关联而不强行篡改现有默认程序）。

<p align="center"><img src="assets/dark.png" alt="暗色主题" width="920"></p>

### 环境要求

- **操作系统**：Windows 10 / 11
- **运行环境**：Node.js 22.5 或更高版本（推荐 22 LTS；使用内置 `node:sqlite` 模块）与 npm（仅源码运行或打包时需要）
- **可选增强工具**（可在阅读器「翻译设置」中通过 [`uv`](https://docs.astral.sh/uv/) 一键安装）：
  - `edge-tts`：可选 CLI 回退（内置原生 Edge WebSocket 引擎已开箱可用，无需安装即可朗读）

### 快速开始

```bash
git clone https://github.com/Folio-io/FolioPrism.git
cd FolioPrism
npm install
npm run setup
npm start
```

> `npm run setup`（即 `scripts/prepare-vendor.js`）会把浏览器端依赖（`marked`、`highlight.js`、`mammoth`、`xlsx`、`DOMPurify`，以及 PDF.js 的 CMap、标准字体与 wasm）从 `node_modules` 复制到 `src/renderer/vendor/`，确保完全不依赖外部 CDN。首次拉取或升级依赖后均需执行一次。

#### 仅用浏览器打开（Web 模式）

不启动 Electron 窗口，直接以本地服务 + 系统浏览器模式运行（Windows 下也可直接双击 `start.bat`）：

```bash
npm run web
```

服务默认监听 `127.0.0.1:7788`（端口被占用时自动顺延至 `7795`），并自动在浏览器打开带一次性令牌的 URL（校验后写入 `HttpOnly` Cookie 并从地址栏移除）。

支持命令行参数：

```bash
node src/server/index.js --port=8080 --root="D:\Documents" --no-open
```

### 打包 Windows 便携桌面版

```bash
npm run dist
```

打包产物位于 `dist/FolioPrism-win32-x64/`。将整个文件夹复制到其他 Windows 电脑，双击 `FolioPrism.exe` 即可运行，目标机器无需安装 Node.js。（打包过程需联网下载 Electron 运行时。）

> **离线打包**：把对应版本的 `electron-v<版本>-win32-x64.zip` 放进任意目录，运行 `npm run dist` 前设置环境变量 `ELECTRON_ZIP_DIR` 指向该目录即可。

### 构建 Windows 安装包

`installer/FolioPrism.iss` 用同一份 `dist/FolioPrism-win32-x64/` 产出 Inno Setup 6 安装包，因此安装版与绿色版内容完全一致。直接运行 `installer\生成安装包.bat`（会先重新打包 `dist`），或手动执行 `ISCC.exe installer\FolioPrism.iss`。安装包按当前用户装到 `%LOCALAPPDATA%\Programs\FolioPrism`，不弹 UAC；可选将 FolioPrism 注册到 Windows「打开方式」（`OpenWithProgids`）与「默认应用」列表（`RegisteredApplications`），不强行覆盖现有默认程序；卸载时刻意保留 `%APPDATA%\FolioPrism` 里的阅读进度与设置。Inno Setup 不在默认路径时，用环境变量 `ISCC` 指定。

### 测试

```bash
npm test                # 单元测试（npm install 后纯 Node.js 离线运行）：流式合成、分块、文本渲染、统一格式注册表与目录/读取边界
npm run verify          # 本地服务端到端验收（/api/health、静态与 /vendor/* 资源、browse/read/asset）
npm run test:open       # Electron CDP 文件打开冒烟测试（多编码文本、代码、点文件、无扩展名、音频、Web 本地文件）
npm run test:e2e        # 真实浏览器 + 真实 Edge TTS 延迟实测（需联网与 Chrome/Edge）
npm run test:packaged   # 对 dist 产物做冒烟测试（先 npm run dist）
npm run verify:dist     # 发布产物门禁校验（版本同步、app.asar 哈希一致性、筛选器全覆盖与 SHA256SUMS）
```

执行顺序与依赖说明：先执行 `npm install` 安装依赖，`postinstall` 钩子会自动执行 `npm run setup`（`node scripts/prepare-vendor.js`），将浏览器端库从 `node_modules` 复制到 `src/renderer/vendor/`（此外 `pretest`、`preverify` 与 `predist` 也会在执行 `npm test`、`npm run verify` 和 `npm run dist` 前自动运行 `prepare-vendor.js`，也可随时手动执行 `npm run setup`）。完成 `npm install` 后即可离线运行 `npm test`：单元测试在纯 Node.js 下执行、不触发 Electron 加载，且 `xlsx` 会优先读取 `src/renderer/vendor/`，缺失时自动回退到 `node_modules/xlsx`。`npm run verify` 会校验 `/vendor/*` 静态资源，依赖已准备好的 `src/renderer/vendor/`（由 `preverify` 自动保证）。`test:e2e` 通过 CDP 驱动真实 Chromium，断言未缓存段落从点击到出声小于 3 秒。`test:packaged` 直接启动打包后的 `FolioPrism.exe`，在 asar 内部复查流式播放、长段落分块与缓存复播；`dist/` 不存在时打印跳过说明并以 0 退出。

### 端到端验收脚本

```bash
node scripts/verify.js "D:\path\to\sample.md"
```

脚本会在 `7789` 端口拉起独立服务实例，自动校验 `/api/health`、静态与 vendor 资源、`/api/browse` 目录浏览、`/api/read` 全文读取以及 `/api/asset` 图片引用；不传样本路径时，样本相关检查会标记为 `SKIP`。

常用环境变量：
- `READER_SAMPLE`：指定样本 Markdown 路径（等价于命令行参数）
- `READER_EXPECT_REFS`：断言样本期望的图片引用数量
- `READER_MIN_MD_FILES`：断言样本目录最少 Markdown 文件数
- `READER_MIN_READ_BYTES`：断言全文读取最小字节数
- `READER_DEVTOOLS=1`：在打包版中允许按 `F12` 打开开发者工具
- `READER_DEBUG=1`：开启 `/api/logs` 日志排查接口

### 目录结构

```text
src/
  main/index.js     Electron 主进程：窗口管理、菜单、原生文件/文件夹对话框、文件关联、PDF 矢量导出 IPC
  preload/index.js  contextBridge 暴露的最小 IPC 接口（window.readerNative）
  server/index.js   零依赖本地 HTTP 服务：O(1) 路由分发、目录浏览、编码识别、Range 流媒体、鉴权与安全边界
  server/db.js      统一内置 SQLite 数据内核（node:sqlite，WAL + mmap，首次打开幂等导入旧 JSON）
  server/fingerprint.js  路径哈希、文件头尾采样哈希与 mtime:size 变更指纹
  server/backup.js  备份完整性摘要、结构安全边界、恢复预览与事务回滚
  server/zip.js     零依赖 ZIP 读取器，含 Zip Slip / Zip Bomb 防护（EPUB 与压缩包）
  server/rag_bm25.js  零依赖汉英分离双通道 BM25 引擎（SQLite FTS5，共享 folioprism.sqlite）
  translator/index.js  文本/PDF 翻译、内置离线词典、原生 Edge TTS WebSocket 连接池、缓存清理、uv 一键安装
  shared/formats.js 前后端共享的统一格式注册表（UMD，含格式配色与图标元数据）
  shared/pdf_layout.js  PDF 版面引擎单一来源（UMD：字体分类与公式保护 / 占位符、图形算子与表格提取、多栏 XY-Cut、跨页合并与翻译单元）
  renderer/
    index.html      前端骨架：融合顶栏、独立标签栏、状态栏、引导浮片与翻译/朗读/查找面板
    logo.svg        棱镜 Logo 与 favicon
    app.js          多格式渲染（Markdown/HTML/DOCX/XLSX/PDF/EPUB/媒体）、双语引擎、TTS 控制、灯箱与阅读辅助逻辑
    core/           底座层（状态、API、DOM、消毒、库加载、状态同步桥）
    renderers/      格式渲染层：原生 PDF 三层视口（pdf-viewer.js / pdf-overlay.js）、PDF 流式阅读、PDF.js 解析会话（pdf-extract.js）与 Markdown/Office/EPUB/媒体
    features/       交互层（标签页、跳转历史、查词、批注、生词本、工作区、热重载、设置、字幕联动、Ctrl+K 命令面板…）
    style.css       明暗主题、融合外壳、格式配色与排版样式
    vendor/         由 `npm run setup` 生成的本地浏览器依赖
scripts/
  prepare-vendor.js 从 node_modules 复制前端库
  pack.js           @electron/packager 打包脚本（win32-x64 绿色版）
  verify.js         端到端自动化验收脚本
  verify-release.js 发布产物门禁校验（版本同步、asar 哈希、SHA256SUMS）
installer/          Inno Setup 6 安装包脚本
test/               单元测试、真实浏览器 E2E、打包产物冒烟测试
docs/               版本改动总结、架构说明与 AI/RAG 架构设计
start.bat           Windows 一键启动 Web 模式脚本
assets/             README 截图与演示 GIF（不参与打包）
build/              应用图标（icon.ico / icon.png）
```

分层与依赖规则见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，逐版本改动见 [`docs/CHANGELOG.md`](docs/CHANGELOG.md)。

### 配置、缓存与日志

配置与缓存均写入用户本地目录，不污染程序安装目录：
- `%LOCALAPPDATA%\folioprism\config.json`：翻译服务、语言、OpenAI 接口、TTS 音色与语速设置
- `%LOCALAPPDATA%\folioprism\folioprism.sqlite`：内置 SQLite（WAL）数据内核，统一保存界面状态（22 键）、批注、生词本、PDF 段落译文与手工编辑（`pdf_translations`）以及 FTS5 检索索引；首次打开自动幂等导入旧版 `state.json` / `vocab/vocab.json` / `annotations/*.json`，并保留 `state.json` 作为兼容镜像
- `%LOCALAPPDATA%\folioprism\backups\`：按日轮转的本地状态、生词本、批注与非敏感配置备份（保留最近 5 份）
- `%LOCALAPPDATA%\folioprism\text-cache.json`：文本翻译与查词缓存（上限 4,000 条）
- `%LOCALAPPDATA%\folioprism\cache\tts\`：TTS 合成音频缓存（30 天 / 500 MB 自动淘汰）

运行日志异步批量写入并在达到 5 MB 时自动轮转：源码版位于项目根目录 `runtime.log`，打包版位于系统临时目录 `%TEMP%\folioprism.log`；访问令牌、查词及朗读原文均会脱敏处理。

> 从旧名「媒体阅读器」升级时，首次启动会把旧目录 `%LOCALAPPDATA%\media-reader` 自动复制到 `%LOCALAPPDATA%\folioprism`，翻译设置与缓存无需重配。

### 安全与隐私设计

服务虽然只监听 `127.0.0.1`，但「本机」不等于「本应用」，因此针对本地越权与浏览器跨站攻击做了纵深防护：
- **令牌与 Cookie 鉴权**：除 `/api/health` 外，所有接口均校验 128 位随机令牌（`crypto.timingSafeEqual`）；首次 URL 令牌通过 `302` 写入 `HttpOnly; SameSite=Strict` Cookie 后抹除；外部浏览器打开文件使用 60 秒单次有效票据（`/api/ticket`）。
- **防 DNS Rebinding 与 CSRF**：严格校验回环 `Host` 并把端口固定为真实监听端口；同时拦截 `cross-site` 与 `same-site` 的 `Sec-Fetch-Site`，`Origin`（缺失时回退 `Referer`）必须是精确监听端口上的 `http:` / `https:` 回环来源，堵住同机跨端口 CSRF；带 `?token=` 的地址一律 `302` 清洗进 `HttpOnly` Cookie，即使已存在 Cookie 也不例外。
- **严格 CSP 与内容消毒**：零外部 CDN 脚本（`script-src 'self'`）；Markdown / HTML / DOCX 经 `DOMPurify` 消毒（内置白名单兜底，剥离 `id`、内联 `style` 及危险 URI 协议）；XLSX 表格纯以 `textContent` 构建。
- **文件与路径边界**：`/api/raw` 仅对图片、音视频、PDF 和 Office 放行内联，其余类型强制附件下载并附加 `sandbox` CSP；`/api/asset` 限制仅允许媒体扩展名并通过 `realpath` 校验防符号链接越界。
- **凭据隔离**：API Key 仅保存在本地磁盘，接口仅回传 `hasKey` 状态而不回传明文。
- **隐私说明**：本机文档绝不上传；仅在使用云端翻译或 Edge TTS 朗读时向所选服务发送待处理文本。如需完全私有化的文本翻译，请在设置中改用本地 **Ollama** 等 OpenAI 兼容服务。

### 已知限制

- 主要面向 **Windows 10/11**（`win32-x64` 打包及 `where.exe` / `taskkill` 进程管理）。
- 暂不支持 `.pptx` 内联预览（仅提供下载与路径复制卡片）。
- 超大纯文本或表格文件（数千万字节级别，内联预览上限 32 MB）首次渲染会略慢。
- Bing / Google 免费网页接口非官方稳定 API，可能受网络环境或上游变动影响而限流。

### 许可证

本项目基于 [MIT License](LICENSE) 开源。你可以自由使用、修改、分发与再授权，只需保留版权声明与许可声明。
