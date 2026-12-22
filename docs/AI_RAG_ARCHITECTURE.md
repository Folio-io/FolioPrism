# FolioPrism（棱阅）AI / RAG 本地知识工作台架构设计（P2-2）

> **状态**：架构设计草案（不引入任何运行时依赖，不修改现有阅读器核心代码）
> **基线版本**：`v1.12.0` / `v1.13.0`
> **核心定位**：坚持 **Local-First（本地优先）+ 零构建 + 数据主权**，让未来 AI / RAG 作为可插拔增强层生长在现有阅读器之上，而非绑定特定云厂商。

## 1. 设计目标与非目标

### 设计目标
- **统一文档抽象**：把 Markdown、HTML、DOCX、XLSX、PDF、音视频伴读笔记与原位批注统一映射为可检索、可回跳的语义切片（Chunk）。
- **可追溯精准回跳**：任何 AI 回答或检索结果都能通过统一锚点（Anchor）直接跳转并高亮到原文段落、PDF 页码或音视频时间戳。
- **隐私与成本可控**：默认离线可用，文档正文与索引留在本地 `APP_DIR`；仅在用户显式授权的前提下将最小上下文发送给所选模型。
- **架构零侵入**：严格遵守现有 Electron 主进程 / Preload（`sandbox: true`）/ Renderer / 本地 Node Server 四层边界与单文件 ≤ 800 行约束。

### 本阶段非目标
- 不直接引入向量数据库二进制（如 LanceDB / Qdrant / Chroma）、不内置本地大模型权重、不自动在后台扫描用户整个磁盘。

## 2. 统一文档内容抽取接口（Document Extractor Contract）

### 2.1 接口定义（规划路径：`src/server/rag/extractor.js`）
所有文档类型统一输出 `ExtractedDocument` 结构，复用现有解析能力（服务端纯文本读取、`pdfjs-dist` + `shared/pdf_layout` 的纯 Node PDF 抽取、`mammoth` / `xlsx` 轻量提取或客户端缓存回传）：

```js
/**
 * @typedef {Object} ExtractedBlock
 * @property {string} blockId       稳定块标识（与批注/双语段对齐，如 "p-12" / "pdf-p3-b2" / "ts-01:24"）
 * @property {string} text          清洗后的纯文本内容
 * @property {'heading'|'paragraph'|'code'|'table'|'transcript'|'annotation'|'note'} kind
 * @property {number} [page]        PDF 页码（1-based）
 * @property {number} [startSec]    音视频起始时间戳（秒）
 * @property {number} [endSec]      音视频结束时间戳（秒）
 * @property {string[]} [headingPath] 所属各级标题路径（用于检索上下文增强）
 * @property {Object} anchor        复用现有 annotation-anchor 结构（mode/page/blockId/prefix/suffix）
 */

/**
 * @typedef {Object} ExtractedDocument
 * @property {string} docId         pathHashOf(filePath)
 * @property {string} filePath      磁盘绝对路径（导出/脱敏时可转工作区相对路径）
 * @property {string} sampleHash    computeFileSampleHash 采样哈希（用于移动/改名后索引自愈）
 * @property {string} statFingerprint mtimeMs:size（用于增量重建判断）
 * @property {string} docKind       markdown | html | docx | sheet | pdf | audio | video
 * @property {ExtractedBlock[]} blocks
 */
```

### 2.2 抽取职责边界（Server vs Renderer）
| 环节 | 归属层 | 原因 |
| :--- | :--- | :--- |
| 文件读取、指纹检测、切块（Chunking）、索引落盘、向量计算调度 | **本地 Server / 独立 Worker 子进程** | 避免阻塞 Renderer UI 渲染线程；遵守 `sandbox: true` 与最小权限原则 |
| 原文渲染、高亮跳转、AI 问答侧栏展示、用户授权确认 | **Renderer（`features/`）** | 复用现有 `right-panel.js`、`annotation-anchor.js` 与 `jump-history.js` |
| API Key 加密存储（`safeStorage`） | **Electron Main → Translator** | 延续现有密钥隔离链路，Renderer 永不接触明文 Key |

## 3. 统一元数据与溯源锚点模型

每个检索切片（`IndexedChunk`）绑定以下元数据，保证“**文件移动不丢索引、点击引用精准回跳**”：

| 字段 | 类型 | 作用 |
| :--- | :--- | :--- |
| `chunkId` | `string` | `sha256(docId + ':' + blockId + ':' + chunkIndex)` |
| `docId` / `sampleHash` | `string` | 复用 `src/server/fingerprint.js`；文件改名/移动后自动重绑定，无需重新 Embedding |
| `workspaceRelPath` | `string` | 跨设备/便携模式下的可迁移相对路径 |
| `sourceType` | `string` | `document`（正文）/ `annotation`（批注）/ `companion_note`（伴读笔记）/ `vocab`（生词） |
| `locator` | `object` | `{ mode, page, blockId, headingPath, startOffset, endOffset, startSec, prefix, suffix }` |
| `contentHash` | `string` | 切片文本 SHA-256，增量热重载时只重算变化的切片，节省 Embedding 费用 |

## 4. 可替换的 Embedding 与向量索引适配层

采用 **Adapter 接口 + 默认零依赖兜底**，确保用户不装任何插件也能立即用上跨文档检索：

### 4.1 检索与索引分级策略
1. **L0（内置零依赖基线，已在 1.16.0 落地）**：基于 Node.js 内置 `node:sqlite` FTS5 的 **BM25 + 中英文双通道分词**，索引与元数据落在共享的 `APP_DIR/folioprism.sqlite`（`rag_fts` 虚表 + `rag_vocab` 词表，标题独立通道），零原生编译依赖，打包体积增量为 0；旧版 `APP_DIR/rag/lexical/index.json` 不再读取，索引在共享库中按需重建。
2. **L1（轻量混合向量索引，Phase 2）**：
   - `EmbeddingProvider` 适配器支持：本地 Ollama（`/api/embeddings`）、OpenAI 兼容接口（复用现有 `translator/config.js` 的 `openai` 配置与加密 Key）。
   - 向量存储采用分片 `Float32Array` 二进制文件 + 元数据 JSON（余弦相似度暴力扫描在 5 万个 768 维切片内耗时 < 40ms，完全满足个人知识库规模，无需引入重型 C++ 原生依赖）。
3. **L2（可选外部引擎扩展，Phase 3）**：预留 `VectorStoreAdapter` 接口（`upsert / deleteByDoc / query`），未来按需对接 SQLite-vec 或本地 Qdrant。

## 5. 本地数据隐私、授权与审计机制

- **显式加入索引（Opt-In）**：绝不后台自动扫描全盘；仅对用户手动点击“加入知识库”的文档或指定工作区建立索引。
- **最小上下文外发**：使用云端模型时，前端明确展示“将要发送的文档片段数量、来源文件名与估算 Token 数”；配置切换至本地 Ollama 时标明“全本地离线运行”。
- **敏感路径与脱敏保护**：复用 `src/server/auth.js` 的回环鉴权与日志脱敏策略，索引与审计日志仅记录 `docId`、操作类型、时间戳、模型名与耗时，**绝不落盘文档正文、Prompt 原文或 API Key**。
- **AI 工具调用权限边界**：AI 仅拥有**只读检索与草稿建议权限**（如生成批注草稿、伴读总结草稿）；任何对原始文档、批注文件或状态数据的写入都必须经过用户显式点击确认，严禁自主执行写文件或删文件操作。

## 6. 关键取舍与风险评估

| 维度 | 方案取舍 | 主要风险与缓解措施 |
| :--- | :--- | :--- |
| 向量库选型 | 优先纯 JS `Float32Array` 扁平索引而非原生 SQLite/C++ 扩展 | **风险**：超大规模（>10 万切片）内存占用偏高。<br>**缓解**：按工作区分片按需加载；超阈值时引导切换 L2 外部适配器。 |
| PDF 文本抽取 | 复用现有 `pdfjs-dist` + `shared/pdf_layout` 文本层与版面块（`isScanned` / `garbledRatio` 检测） | **风险**：扫描版 PDF 无文本层。<br>**缓解**：检测空文本页时明确提示“仅含图像”，不静默产出空索引。 |
| 热重载联动 | 文档外部修改触发 `auto-reload` 时标记索引脏状态，采用懒更新/防抖重建 | **风险**：高频编辑 Markdown 时反复调用 Embedding API 产生费用。<br>**缓解**：按切片 `contentHash` 差异更新，并支持“仅手动刷新索引”开关。 |

## 7. 渐进式分阶段实施路线

- **Phase 0（当前 1.13.0）**：仅沉淀本架构设计文档，完成底层状态同步、热重载与备份安全加固，零新增依赖。
- **Phase 1（1.14.x–1.16.0，全离线关键词工作台）**：已实现 `DocumentExtractor` 等价抽取与 FTS5 BM25 跨工作区全文检索（含批注与伴读笔记），支持 `fs.watch` 增量更新，点击结果精准回跳定位。
- **Phase 2（1.15.x，可选混合语义检索）**：接入 `EmbeddingProvider`（Ollama / OpenAI 兼容）与本地 `Float32Array` 混合检索（BM25 + Vector RRF 融合），提供单文档/工作区级引用问答侧栏。
- **Phase 3（远期）**：引入只读知识图谱/跨文档引用关联与可插拔外部向量库适配器。
