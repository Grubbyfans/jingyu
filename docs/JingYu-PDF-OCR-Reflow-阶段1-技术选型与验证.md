# 静鱼 PDF OCR 与重排阅读 · 阶段 1 技术选型与验证报告

> 对应方案第 9 节「阶段 1：技术验证与 UI 设计」。本文档只做调研、验证与设计结论，不改动现有业务代码。
> 验证日期：2026-12-09；验证机器：macOS 15.5 / Apple M1 Pro（arm64）/ Node 18.20.4（Electron 33 内置 Node 20.18）。

## 1. 结论摘要

| 项目 | 结论 |
| --- | --- |
| OCR 运行时 | `onnxruntime-node` 1.23.2（MIT）+ CPU Execution Provider，作为跨平台基线 |
| OCR 封装库 | `ppu-paddle-ocr` 6.9.0（MIT），提供检测、识别、坐标、置信度、方向与倾斜处理 |
| OCR 模型 | PP-OCRv6（PaddleOCR，Apache-2.0）；默认 `v6-small`（约 30 MB），低配可切 `v6-tiny`（约 6.2 MB） |
| 模型分发 | 随安装包内置于 `resources/models/ppocr-v6-*`，显式传路径，**运行期不联网**；缺模型时给可操作提示，不做静默下载 |
| 后台执行 | Electron `utilityProcess` 承载「PDF 页渲染 + OCR + 结构恢复」，按页 checkpoint，按 N 页回收进程 |
| 重排产物 | 内部 EPUB 3（manifest/spine/nav/CSS/资源/锚点）+ 独立 `map.json`，与现有书籍 ID 绑定，不进书架 |
| 关键修正 | 现有「EPUB 阅读引擎」实为**纯文本段落渲染**（无 HTML/图片/分页），见 3.3；重排复用其排版与进度模型，但插图展示需新增能力或回退原页跳转 |

实测结论（合成扫描页，非验收数据）：`v6-small` 在 150/200/300 DPI 干净页 CER 均为 0%，1.2° 倾斜 + JPEG 40 + 噪点的退化页 CER 0.82%；200 DPI 单页约 0.69 s；峰值 RSS 约 0.9–1.4 GB，**必须隔离进程并按页回收**。`v6-tiny` 干净页 CER 2.87%，不满足 ≤2% 初始目标，仅作为低配降级选项。

## 2. 现有实现基线（复用边界）

### 2.1 可直接复用

| 能力 | 现状 | 位置 |
| --- | --- | --- |
| PDF 范围读取 | `PDFDataRangeTransport` + 主进程按字节区间读取，单次上限 32 MB | [PDF 加载](../../src/renderer/src/stores/pdf.ts#L262-L354)、[范围读取](../../src/main/services/pdf.ts#L47-L68)、[pdf.ts](../../src/main/services/pdf.ts#L85-L113) |
| PDF 文本层 | `getTextContent()` + `TextLayer` 渲染，可拿到逐项文本与 transform | [PdfReader.vue](../../src/renderer/src/components/reading/PdfReader.vue#L186-L221) |
| 目录 / 搜索 / 书签 | 原生 outline、全文搜索、书签均已实现并持久化 | [PdfReader.vue](../../src/renderer/src/components/reading/PdfReader.vue#L580-L700)、[数据库 pdf_bookmarks](../../src/main/database/db.ts#L69) |
| 加密 PDF | `onPassword` + 权限位 `PermissionFlag.COPY` 判定 | [pdf store](../../src/renderer/src/stores/pdf.ts#L207-L227)、[pdf store](../../src/renderer/src/stores/pdf.ts#L330-L335) |
| 阅读进度 | 按会话保存 `page/offset/viewMode/zoom/scale/invert`，500 ms 防抖 | [pdf.ts](../../src/renderer/src/stores/pdf.ts#L113-L146) |
| 导入与去重 | 文件哈希唯一、200 MB 限制、worker 解析、冲突保护 | [library.ts](../../src/main/services/library.ts#L53-L99)、[library.ts](../../src/main/services/library.ts#L114-L174) |
| 删除保护 | 有会话时禁止删除书籍，删除时清理文件与缩略图 | [library.ts](../../src/main/services/library.ts#L264-L286) |
| 存储 | `userData/books/<hash>.pdf`、`userData/covers/`、SQLite WAL | [library.ts](../../src/main/services/library.ts#L30-L33)、[db.ts](../../src/main/database/db.ts#L243-L257) |
| IPC / 安全 | contextIsolation + sandbox + CSP + preload 白名单 | [window/index.ts](../../src/main/window/index.ts#L58-L65)、[index.html](../../src/renderer/index.html#L4-L8)、[ipc/index.ts](../../src/main/ipc/index.ts#L25-L84) |
| 段落阅读与排版 | 纯文本段落、章节滚动、字号/行距/主题，进度按章节+字符偏移 | [ReadingView.vue](../../src/renderer/src/components/reading/ReadingView.vue#L207-L253)、[reading.ts](../../src/renderer/src/stores/reading.ts#L57-L96) |
| 设计令牌 | 明暗主题变量、间距、圆角、控件高度、动效 | [tokens.css](../../src/renderer/src/styles/tokens.css#L1-L165) |

### 2.2 需要新增

1. `pdf_text_pages`：逐页文本 + 坐标 + 置信度 + 来源 + 页尺寸 + 模型版本 + 参数。
2. OCR provider 抽象（`PdfTextProvider` / `OcrProvider`），与 UI 解耦。
3. 结构恢复（阅读顺序、行、段落、跨页、页眉页脚、章节）与锚点映射。
4. 内部 EPUB 生成器（复用 `jszip`、`cheerio`，新增 XHTML/CSS/nav 模板与 HTML 清洗）。
5. 任务管理（队列、暂停、继续、取消、崩溃恢复、去重）。
6. 双模式切换与双向定位（原页 ↔ 锚点）。
7. 重排阅读模式与插图/回退渲染。
8. 书籍管理入口（重新识别、重新重排、清理、导出）。

### 2.3 现状与方案假设的偏差（需在阶段 2 前确认）

- **EPUB 阅读不是 HTML 渲染**：`ReadingView.vue` 只渲染 `ReaderChapter.content` 拆出的纯文本段落，图片、脚注、内链、分页都不存在；现有 EPUB 解析只提取文本（[epub.ts](../../src/main/parsers/epub.ts#L245-L368)、[htmlExtract.ts](../../src/main/parsers/htmlExtract.ts#L110-L199)）。因此「复用 EPUB 引擎的插图/资源能力」不成立。
  - 建议：重排产物仍生成合法 EPUB（便于导出与外部校验），但应用内阅读走「内部结构化 JSON/EPUB 解析 → 段落 + 图片占位」；插图能力作为阶段 3 的新增渲染项，未实现前统一回退「查看原页」。
- **PDF 打开默认进入 `pdf` 模式**：`reading.enter()` 按 `bookFormat === 'pdf'` 硬编码（[reading.ts](../../src/renderer/src/stores/reading.ts#L64-L67)），需要新增 `reflow` 模式与「记住上次有效模式」的字段。
- **渲染进程无 canvas 解码能力**：OCR 页渲染不应依赖阅读器组件（离开书籍会卸载）。建议在 `utilityProcess` 中用 `pdfjs-dist` legacy 构建 + `@napi-rs/canvas` 渲染，阶段 3 首日先验证。
- **200 MB 导入限制**是业务限制，与范围读取无关，本轮保持（[constants.ts](../../src/shared/constants.ts#L102)）。

## 3. OCR 候选对比（许可证与体积）

| 候选 | 许可证 | 依赖与体积 | 结论 |
| --- | --- | --- | --- |
| **ppu-paddle-ocr 6.9.0** | MIT | `onnxruntime-node`(peer)、`ppu-ocv`（`@napi-rs/canvas` 29 MB + opencv.js 15 MB） | **推荐**。API 完整（det+rec+坐标+置信度+倾斜/方向）、模型可显式传路径、实测通过 |
| paddleocr 1.2.1 | MIT | 纯 TS 运行时，无图像解码/OpenCV/模型 | 备选。体积最小、控制力最强，但需自建解码、DB 后处理与字典，工作量明显增加 |
| rapidocr-node 0.3.4 | Apache-2.0 | `fastify`、`commander`、`sharp`、`opencv`、`onnxruntime-node`，要求 Node ≥ 24 | 排除。与 Electron 33（Node 20）不匹配，且服务端依赖过重 |
| @gutenye/ocr-node 1.4.9 | MIT | `sharp` + `onnxruntime-node` + 独立模型包 | 备选。资料与实测不足，暂不选 |
| tesseract.js 7.0.0 | Apache-2.0 | 纯 WASM，无原生依赖 | 兜底。中文准确率与速度均弱于 PP-OCR，仅作极端兼容方案 |

模型许可：HF `snowfluke/ppu-paddle-ocr-models` 与上游 PaddleOCR 均为 **Apache-2.0**；`onnxruntime-node`、`@napi-rs/canvas`、`ppu-paddle-ocr` 为 MIT；opencv.js 为 Apache-2.0。均允许随应用分发，需在「关于/第三方许可」中列出。

### 3.1 模型体积

| 模型 | det | rec | dict | 合计 | 定位 |
| --- | --- | --- | --- | --- | --- |
| PP-OCRv6 tiny | 1.8 MB | 4.3 MB | 27 KB | **6.2 MB** | 低配/快速 |
| PP-OCRv6 small | 9.5 MB | 20.3 MB | 73 KB | **30 MB** | 默认 |

### 3.2 依赖体积（安装后实测）

| 项 | 体积 | 打包处理 |
| --- | --- | --- |
| `onnxruntime-node`（含全平台二进制） | 251 MB | 仅保留当前平台：darwin-arm64 35 MB / win32-x64 60 MB |
| `@napi-rs/canvas`（darwin-arm64） | 28 MB | 平台可选依赖，自动裁剪 |
| `@techstark/opencv-js` | 15 MB | 仅 `processing.engine='opencv'` 需要；`canvas-native` 可省 |
| 应用净增（macOS arm64，含 small 模型） | 约 **110 MB** | 需在首启磁盘提示中体现 |

## 4. 实测方法与结果

### 4.1 方法

- 生成 1748×2480（约 A5 300 DPI）扫描页：简体 + 繁体 + 英文 + 数字 + 标点，Songti SC 字体、宣纸底色、2% 像素噪点、JPEG q62。
- 退化页：旋转 1.2°、JPEG q40、更强噪点与偏黄底色。
- 150/200/300 DPI 变体：1748 → 874/1165/1748 px 宽。
- 指标：CER（去除空白与标点后编辑距离 / 参考字符数）；单页耗时（`noCache`，连续 3 次取区间）；RSS。
- 局限：合成样本、系统同源字体、无真实扫描噪点/装订阴影/多栏，**只能证明链路可用与相对排序，不能替代第 10 节验收**。

### 4.2 结果

| 模型 | 干净页 CER | 退化页 CER | 150 DPI | 200 DPI | 300 DPI | 单页耗时（200 DPI） |
| --- | --- | --- | --- | --- | --- | --- |
| v6-small | **0%** | **0.82%** | 0% | 0% | 0% | 683–719 ms |
| v6-tiny | 2.87% | 1.23% | 未测 | 未测 | 干净/退化页均基于 300 DPI | 约 0.4 s（300 DPI） |
| v5-mobile | 8.61% | 未测 | — | — | — | — |

- v6-small 在 150/200/300 DPI 均 0% CER：**分辨率下限可先按 200 DPI 设计**，150 DPI 作为省时选项需真实样本复核。
- v6-tiny 的 2.87% 主要错在「扫描/开读/字符/JingYuReader」，未达 ≤2% 目标，不建议作为默认。
- v5-mobile 出现整行丢失（`2026 与英文单词…`），不选。
- 坐标与置信度可用：`{ text, box:{x,y,width,height}, confidence }`，可直接写入 `pdf_text_pages` 并做低置信度标记。
- 内存：baseline 约 409 MB，init 后约 572 MB，识别后 0.9–1.4 GB；`canvas-native` 略低（925 vs 982 MB）。**不能放在主进程或渲染进程**。
- 冷启动模型加载约 160 ms（模型已本地），首次下载不计入运行期（改为内置）。

### 4.3 平台覆盖

| 平台 | 运行时 | 模型 | 状态 |
| --- | --- | --- | --- |
| macOS arm64 | `onnxruntime-node` darwin/arm64 原生二进制 | 本地 `.ort` 显式路径 | **已实测通过** |
| Windows x64 | 包内存在 `win32/x64` 原生二进制（60 MB），`@napi-rs/canvas-win32-x64-msvc` 提供预编译 | 同上 | **未实测**，阶段 5 必须在 Windows 环境复测并标注 |

## 5. 架构与数据设计（建议）

### 5.1 模块划分（主进程）

```
src/main/ocr/
  provider.ts        # OcrProvider 接口：recognize(image, opts) -> { blocks, width, height }
  paddle.ts          # ppu-paddle-ocr 适配器（显式模型路径、CPU EP、超时）
  render.ts          # pdfjs-dist legacy + @napi-rs/canvas 渲染指定页为 PNG/Buffer
  textLayer.ts       # PDF 文本层提取与异常检测（空文本/乱码/隐藏层）
  jobRunner.ts       # 队列、暂停/继续/取消、checkpoint、去重、进程回收
  worker.ts          # utilityProcess 入口：渲染 → 文本层/OCR → 逐页回传
src/main/reflow/
  structure.ts       # 阅读顺序、行合并、段落、跨页、页眉页脚、章节
  epub.ts            # 内部 EPUB 生成 + 锚点 + map.json
  map.ts             # 双向定位（页/字符/锚点）
src/main/services/reflow.ts  # IPC 服务层：任务、查询、清理、导出、删除联动
```

### 5.2 数据表（新增，不改旧表）

```sql
CREATE TABLE IF NOT EXISTS pdf_text_pages (
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  page_index INTEGER NOT NULL,
  source TEXT NOT NULL,          -- pdf-text | ocr | mixed
  width REAL NOT NULL, height REAL NOT NULL,
  text TEXT NOT NULL,
  blocks TEXT NOT NULL,          -- JSON: [{text,x,y,w,h,conf}]
  low_conf INTEGER NOT NULL DEFAULT 0,
  ocr_version TEXT, model TEXT, params TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (book_id, page_index)
);

CREATE TABLE IF NOT EXISTS reflow_jobs (
  id TEXT PRIMARY KEY, book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,            -- ocr | reflow | export
  status TEXT NOT NULL,          -- queued|running|paused|canceled|failed|done
  stage TEXT NOT NULL,           -- render|ocr|structure|epub|export
  scope TEXT NOT NULL,           -- JSON: all|range|pages
  total_pages INTEGER NOT NULL DEFAULT 0,
  done_pages INTEGER NOT NULL DEFAULT 0,
  failed_pages TEXT NOT NULL DEFAULT '[]',
  options TEXT, error TEXT,
  created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS reflow_artifacts (
  book_id TEXT PRIMARY KEY REFERENCES books(id) ON DELETE CASCADE,
  epub_path TEXT NOT NULL, map_path TEXT NOT NULL, meta_path TEXT NOT NULL,
  version INTEGER NOT NULL, source_hash TEXT NOT NULL,
  ocr_version TEXT, algo_version TEXT NOT NULL,
  coverage TEXT NOT NULL,        -- JSON: {from,to,partial}
  total_chapters INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,          -- ready|stale|building|failed
  created_at INTEGER NOT NULL
);
```

会话新增列（走现有 `ensureColumn` 迁移，[db.ts](../../src/main/database/db.ts#L107-L159)）：`reading_mode TEXT NOT NULL DEFAULT 'pdf'`、`reflow_chapter INTEGER`、`reflow_offset INTEGER`、`reflow_scale REAL`、`reflow_low_conf INTEGER`。

### 5.3 文件布局

```
userData/
  books/<hash>.pdf                 # 只读，哈希不变
  covers/<bookId>.png
  ocr/<bookId>/<fileHash>/
    meta.json                      # 页数、DPI、模型、参数、版本、状态
    pages.jsonl                    # 每行一页，原子追加 + 提交标记
  reflow/<bookId>/<version>/
    book.epub  map.json  meta.json # 原子重命名提交，失败保留上一版本
resources/models/ppocr-v6-small/{det.ort,rec.ort,dict.txt}
```

### 5.4 任务与失效规则

- 启动时若存在 `running` 任务且无存活进程 → 标记 `paused`，并校验已提交页（`pages.jsonl` 完整行）后续跑。
- `books.file_hash` 与任务 `source_hash` 不一致 → OCR 与重排都标 `stale`，提示「源文件已变化，需要重新识别」。
- 仅算法版本变化 → 只重跑结构恢复与 EPUB，不重跑 OCR。
- 提交顺序：临时目录写入 → fsync → 重命名 → 更新 `reflow_artifacts`；任何一步失败保留旧产物。
- 删除书籍：先取消/停止任务 → 删除 `ocr/<bookId>`、`reflow/<bookId>`、封面、PDF，沿用现有「有会话禁止删除」规则。
- 清理 OCR 不删仍有效 EPUB；清理 EPUB 不删 OCR；导出 EPUB 为独立文件，用户可再导入。

### 5.5 安全

- 渲染进程只拿文本/锚点/图片 data URL，不接收整本 PDF；OCR 页图经 IPC 单页传输，限制像素（建议 ≤ 4 000×6 000）与字节。
- utilityProcess 不暴露 `child_process`、不执行任意命令；IPC 只接受受控消息类型。
- 生成的 XHTML 统一清洗：禁 `<script>`/`on*`/外链资源/`file://`/`../`；EPUB 内资源只允许相对路径白名单。
- 密码只存在于内存，与现有 PDF 打开一致；不持久化、不绕过复制权限。

## 6. 打包与发布

- `electron-builder.yml` 调整建议：
  - `asarUnpack` 增加 `node_modules/onnxruntime-node/**`、`node_modules/@napi-rs/canvas*/**`（原生二进制不能留在 asar 内）。
  - `extraResources` 增加 `models/ppocr-v6-*`。
  - 通过 `files` 排除非目标平台的 `onnxruntime-node/bin/napi-v6/<其他平台>` 与 `@napi-rs/canvas-*`，控制安装包体积。
- `externalizeDepsPlugin` 已把 Node 依赖外置（[electron.vite.config.ts](../../electron.vite.config.ts#L21-L34)），OCR 模块只在主进程/utilityProcess 引用，不会打进 renderer。
- 首启无联网需求；若模型缺失（用户手动清理/精简安装），提示「OCR 模型缺失」并提供两个选项：打开应用数据目录、重新安装应用（不自动联网下载）。
- 现有测试命令保持不变：`typecheck`、`selftest`、`e2e`、`e2e:pdf`、`e2e:mobi`；新增 OCR/reflow 脚本在阶段 3–5 接入。

## 7. 阶段计划修正

| 阶段 | 原计划 | 基于本次调研的修正 |
| --- | --- | --- |
| 2 文本型 PDF 重排 | 统一数据结构、段落恢复、内部 EPUB、双模式与进度映射 | 先做「主进程 pdfjs 文本+坐标提取」与结构恢复；EPUB 用于导出与存储，应用内阅读按段落渲染；插图先回退原页 |
| 3 本地 OCR | 扫描/混合页、后台任务、断点、置信度、原页查看 | 首日先验证 utilityProcess 内 pdfjs 渲染；OCR 进程按 20 页或 800 MB 回收；混合页按区域覆盖率判定 |
| 4 数据管理与导出 | 重建、独立清理、删除联动、导出 | 不变；导出 EPUBCheck 作为验收项 |
| 5 集成验收 | 全量回归 | 增加 Windows x64 实测；真实扫描样本 CER 报告；内存/耗时曲线 |

## 8. 风险与待确认

| 风险 | 影响 | 应对 |
| --- | --- | --- |
| 真实扫描件 CER 明显高于合成样本 | 达不到 ≤2% 目标 | 阶段 3 用真实样本先测；必要时切 `v6-medium` 或加预处理（灰度/纠偏/去噪），并在报告披露 |
| OCR 进程 RSS 峰值 1.4 GB | 低内存设备不稳定 | 独立进程 + 页数/内存双阈值回收；限制并发为 1 |
| `pdfjs-dist` 在 Node/utilityProcess 渲染需 canvas 垫片 | 阶段 3 返工 | 首日做 10 行原型验证；失败则回退「隐藏渲染窗口渲染 → 单页图传主进程」 |
| 现有阅读器无图片渲染 | 插图丢失 | 阶段 2 先回退原页；阶段 3 再评估图片渲染，避免静默丢内容 |
| 原生依赖打包遗漏 | 安装包启动崩溃 | `asarUnpack` + 双平台打包验收；`selftest` 增加「模型存在 + 会话可建」检查 |
| 模型/封装库上游变动 | 构建不可复现 | 锁定精确版本（非 `^`），模型文件入仓并记录 SHA-256 |

需确认：

1. 默认模型用 `v6-small`（+30 MB，实测更好）还是 `v6-tiny`（+6 MB，CER 2.87%）？
2. 是否接受「插图在阶段 3 前统一回退查看原页」这一范围收敛？
3. 重排阅读是否沿用当前纯文本段落样式（字号/行距/宽度），不新增分页模式？
4. 安装包净增约 110 MB（macOS arm64）是否可接受；是否需要提供「不下载/不装模型」的精简构建开关？
