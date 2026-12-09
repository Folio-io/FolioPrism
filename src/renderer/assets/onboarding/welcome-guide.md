# 欢迎使用 FolioPrism 棱阅 · 30 秒交互上手

这是一份内置于本地的离线体验指南，不会修改你的任何硬盘文件。你可以直接在当前页面上尝试双语对照、划词查词、原位高亮、段落朗读与演示音频笔记；完成后随时拖入或按 `Ctrl+O` 打开你自己的文档。

![FolioPrism 伴读工作流](guide-diagram.svg)

## 1. 一键双语对照与段落朗读

点击顶部工具栏右侧的「**双语**」按钮，下方的英文段落会立刻进入逐句双语对照模式，再次点击可切换为「仅译文」或关闭。将鼠标悬停在任意正文段落上，点击右侧浮现的 `🔊` 图标即可单段试听，或点击顶部「🔊 朗读」连续朗读全文。

FolioPrism combines clean local document typography with sentence-level bilingual reading. Its offline-first architecture keeps your papers, reading progress, and annotations entirely on your own device without cloud lock-in. You can switch smoothly between bilingual view and translated-only mode whenever you need to scan faster or verify technical nuance.

### 按需切换翻译通道

应用默认启用免配置免费翻译通道，开箱即可体验。若你经常精读英文论文或长篇技术文档，建议点击上方引导栏中的「**翻译设置**」，接入 DeepSeek、OpenAI 兼容接口或本地 Ollama 模型以获得更稳定的长文质量。

## 2. 划词查词、生词本与原位高亮

将鼠标悬停在下方英文中的 `semantic`、`architecture` 或 `workflow` 等单词上约 2 秒（或划选任意单词后点击「查词」），即可弹出释义与音标浮层并收入生词本。拖选任意一句话即可唤出划词工具栏，支持四色原位高亮、记录批注并在右侧批注栏一键导出为 Markdown。

Effective technical reading turns passive browsing into an active semantic workflow. Whenever you encounter an unfamiliar concept in a software architecture paper, pause over the word for instant definitions or highlight the key passage directly in place. Every highlight stays anchored to its surrounding context and exports cleanly into structured Markdown for long-term review.

### 批注的本地持久保存

真实磁盘文档的高亮与批注会自动保存在本机数据目录；这份演示指南与浏览器本地预览文件则保存在本地存储中，方便你反复试用而不会在磁盘留下多余文件。

## 3. 音视频同屏时间戳笔记

点击上方引导栏的「**试听演示音频**」，立即打开内置 `demo-clip.wav` 音频并唤出右侧同屏伴读笔记栏：

- **插入时间戳（`Alt+T`）**：在当前播放秒数自动写入可点击回跳的 `[mm:ss]` 标记，勾选「打点暂停」还能在记笔记时自动暂停播放。
- **视频一键截帧（`Alt+S`）**：观看本地教学或会议视频时，快速抓取当前画面并自动嵌入伴读笔记。
- **自动落盘与导出**：真实本地音视频会在同目录维护 `.notes.md` 伴读笔记，并支持一键导出 Markdown。

## 4. 多标签、目录大纲与快速回跳

左侧目录栏会随阅读进度实时高亮当前章节。无论是在长文档中点击目录跳转，还是在多个标签页与文档之间来回查阅，按 `Alt+Left` / `Alt+Right` 都能像浏览器前进后退一样瞬间回到上一个阅读位置。

| 快捷键 / 操作 | 对应功能 |
| --- | --- |
| `Ctrl+O` 或直接拖拽 | 打开本地 Markdown、PDF、Word、Excel、图片或音视频 |
| `Ctrl+F` | 文档内快速查找与高亮定位 |
| `Alt+T` / `Alt+S` | 音视频伴读时插入时间戳 / 截取当前视频帧 |
| `Alt+Left` / `Alt+Right` | 跨目录与跨文档阅读位置回跳 / 前进 |

### 准备好了？打开你的第一份文档

你可以继续完成上方引导栏剩余的体验步骤，或者直接点击「我知道了」关闭提示条，拖入任意本地文件开始阅读。
