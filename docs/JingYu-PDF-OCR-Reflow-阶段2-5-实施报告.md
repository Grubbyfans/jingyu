# JingYu PDF OCR 与重排阅读 · 阶段 2–5 实施报告

- 版本：V0.6（应用版本号仍为 0.1.0，安装包 `JingYu-0.1.0-arm64.dmg`，构建 2026-12-09）
- 范围：阶段二文本型 PDF 重排、阶段三本地 OCR、阶段四数据管理与导出、阶段五集成测试与交付；2026-12-09 补充隐藏渲染窗口与矢量插图 / 公式 / 表格栅格化
- 结论：核心链路（文本提取、OCR、重排、双模式、后台任务、数据清理、EPUB 导出）已完成并通过自动化测试；矢量插图 / 公式 / 复杂表格已通过隐藏 BrowserWindow 专用渲染器完成区域栅格化，实际样本与合成边界样本均验证通过。Windows x64 未验证。

## 一、实际完成功能

### 1. 双模式阅读

- 工具栏左侧「原版 / 重排」分段控件；首次默认原版，之后记住上次有效模式。
- 生成中按钮显示「重排 NN%」，点击展开任务详情；取消右下角悬浮进度胶囊。
- 原版 PDF 不修改；重排产物独立版本目录，原子替换。
- 双向位置映射：`page → 章节 + 字符偏移`、`章节偏移 → 页 + 归一化 y`；无法精确时落到最近段落。
- 「查看原页」按段落/缺失块定位，有坐标时高亮区域；「返回重排位置」常驻，不设 60 秒限制，不覆盖重排进度。

### 2. 文本提取与 OCR

- 文本型页面直接提取文字、行框、字号；混合页面按页判断；空文本层/乱码/异常小字号回退 OCR。
- 本地 PP-OCRv6-small（`ppu-paddle-ocr` + `onnxruntime-node`，CPU，200 DPI），完全离线。
- 扫描页优先直接解码页面图像 XObject（避免二次栅格化损失），失败再回退页面渲染；逐行结果保留文字、框、置信度、来源、引擎、模型与参数。
- 支持全书、当前页起、指定范围；默认不在导入时自动 OCR。
- 低置信度默认关闭，入口在重排阅读「更多」菜单。
- 加密 PDF 不持久化密码，不通过 OCR 绕过权限；无法打开时按失败页处理。

### 3. 重排与内容恢复

- 页眉/页脚/页码过滤（保守：仅高重复率、页边区域）。
- 断行合并、段落分组、跨页段落合并、章节识别（中文章/节/回/篇、英文章节、序/前言/附录等）。
- 插图 / 公式 / 表格恢复：
  - 位图插图优先直接解码 PDF 图像 XObject；解码失败或纯矢量内容由隐藏渲染窗口按区域栅格化；
  - 公式行、复杂表格、纯矢量图表自动识别候选区域，公式与表格使用 PNG，照片类使用 JPEG；
  - 区域坐标基于 Viewport（含页面旋转、CropBox、不同页面尺寸），裁剪保留边距并做非空白校验；
  - 公式/表格/图内标注在图片渲染成功后从正文移除，避免重复；渲染失败则保留正文并追加缺失提示与原页入口；
  - 整页扫描图不重复插入正文。
- 隐藏渲染窗口：独立 BrowserWindow（sandbox + contextIsolation），复用同一窗口与已打开 PDF；每 48 次渲染或工作集超过 640 MB 回收，超时/崩溃自动重建；PDF 与 PDF.js 资源通过受限自定义协议 `jingyu-render://` 提供，渲染器无文件系统权限。
- 缺失页/失败页在对应阅读位置显示缺失提示与「查看原页」，不统一堆到文末。
- 生成 EPUB 3（mimetype STORE、container.xml、content.opf、nav.xhtml、章节 XHTML、样式、图片），以及 `content.json`、`map.json`、`manifest.json`。
- 重排算法升级复用已有 OCR 页数据（`pdf_text_pages`）。

### 4. 后台任务

- 独立 `reflowWorker`（PDF.js/排版）与 `ocrWorker`（ONNX）utilityProcess；主进程协调。
- 队列、进度、暂停（安全页边界生效）、继续、取消（保留已提交页）、失败重试、断点恢复。
- 单任务、单页处理；离开书籍继续运行；每 120 页回收 PDF 工作进程；OCR 会话每页重建以规避原生会话内存问题，进程本身保持存活。
- 单页失败不终止整书；全部页失败时不生成新产物、标记失败并保留旧版本；部分完成状态为 `partial`。
- 应用异常退出后，启动时 `recoverJobs()` 自动恢复未完成任务。

### 5. 数据、清理与导出

- 权威数据源为 SQLite：`pdf_text_pages`（逐页 OCR/文本 + 行 + 图像）、`reflow_page_plan`、`reflow_jobs`、`reflow_artifacts`、`reflow_chapters`；JSONL 不再作为权威源。
- 逐页事务提交，崩溃可恢复；产物目录 `<userData>/reflow/<bookId>/<version>/`。
- 书籍「重排数据」菜单：生成重排、查看处理进度、重新识别、重新生成重排、导出 EPUB、清理 OCR 数据、清理重排产物；显示真实页数、覆盖范围、占用与状态。
- 清理 OCR 不影响有效重排版本；清理产物不影响 OCR 与 PDF；删除书籍前停任务、清数据，并保留「有会话时不可删除」的既有规则。
- 清理产物前尝试将重排位置映射回原版页。
- EPUB 导出为独立文件，不自动加入书架；部分范围导出明确提示覆盖页数。

### 6. 安全

- 保持 Electron sandbox、contextIsolation、CSP、IPC 白名单；不执行 PDF 内嵌脚本，不访问外部资源。
- 隐藏渲染窗口仅接收页码 / 归一化区域 / 格式等渲染参数，通过一次性 token 读取当前书籍 PDF，不开放任意文件读取或通用 IPC。
- OCR 模型随包分发；密码只在内存使用；清理/删除均有明确影响说明。

## 二、主要修改文件

| 区域 | 文件 |
| --- | --- |
| 共享类型/文案/常量 | `src/shared/types.ts`、`src/shared/copy.ts`、`src/shared/constants.ts` |
| 数据库 | `src/main/database/db.ts`、`src/main/database/reflowRepo.ts`、`src/main/database/repo.ts` |
| 重排核心 | `src/main/reflow/worker.ts`、`src/main/reflow/ocrWorker.ts`、`src/main/reflow/structure.ts`、`src/main/reflow/artifact.ts`、`src/main/reflow/service.ts` |
| 隐藏渲染窗口 | `src/main/reflow/regionRenderer.ts`、`src/renderer/render.html`、`src/renderer/src/render/main.ts`、`src/preload/render.ts` |
| 主进程/IPC | `src/main/index.ts`、`src/main/ipc/index.ts`、`src/preload/index.ts` |
| 渲染层 | `src/renderer/src/stores/reflow.ts`、`src/renderer/src/stores/reading.ts`、`src/renderer/src/components/reading/ReflowView.vue`、`ReflowDialog.vue`、`ReflowJobPanel.vue`、`PdfReader.vue`、`src/renderer/src/components/settings/SettingsModal.vue`、`src/renderer/src/App.vue`、`src/renderer/src/utils/format.ts` |
| 构建 | `electron.vite.config.ts`（渲染/预加载多入口）、`electron-builder.yml`（asarUnpack + models extraResources） |
| 测试 | `scripts/e2e-reflow.cjs`、`scripts/e2e-reflow-crash.cjs`、`scripts/e2e-render.cjs`、`scripts/make-vector-pdf.cjs`、`scripts/selftest.ts` |

## 三、依赖与体积

- 新增运行时依赖：`ppu-paddle-ocr@6.9.0`、`onnxruntime-node@1.23.2`、`@napi-rs/canvas@0.1.65`。
- OCR 模型：`resources/models/ppocr-v6-small/` 约 29 MB（det + rec + dict），校验值见 `docs/third-party/reflow-deps.md`。
- macOS arm64 安装包：`release/JingYu-0.1.0-arm64.dmg`，约 **207 MB**；解包应用约 **537 MB**（含 Electron、ONNX Runtime、原生 canvas、模型与浏览器版 PDF.js 渲染入口）。
- 隐藏渲染窗口复用现有 `pdfjs-dist@4.10.38`，未新增第三方依赖；新增渲染入口与 PDF.js Worker 资源使解包体积较上一版约增加 6 MB，DMG 体积基本不变。
- 相比未引入 OCR 的旧包，主要增量仍来自 ONNX Runtime 与模型；未做安装包精简。

## 四、测试结果

### 自动化测试

- `npm run selftest`：**ALL PASS**，新增重排结构 11 项（页眉页脚过滤、页码过滤、章节识别、跨页段落、公式块、失败页缺失块、空页不静默丢弃、页↔章节偏移映射）。
- `npx electron scripts/e2e-reflow.cjs`：**REFLOW E2E ALL PASS**，37 项检查，覆盖：
  - 首次生成弹窗真实检测数据、动态磁盘检查；
  - 文本重排任务完成、章节正文渲染；
  - 重排搜索、书签、更多菜单、低置信度开关；
  - 查看原页高亮、常驻返回、返回后进度不丢；
  - 书籍管理真实占用与「重排数据」菜单；
  - 暂停 / 继续；取消重生成保留旧版本；
  - 清理 OCR / 清理产物互不影响；删除书籍会话保护与衍生数据清理。
- `scripts/e2e-reflow-crash.cjs`：先启动 OCR 任务并在处理 1 页后 `SIGKILL` 主进程，重启后任务自动恢复；最终 `completed`，已提交页保留（10 页）。
- `npx electron scripts/e2e-render.cjs`：**RENDER E2E ALL PASS**，34 项检查，使用 `scripts/make-vector-pdf.cjs` 生成的确定性样本与 56 页长任务，覆盖：
  - 纯矢量插图、混合位图 + 矢量插图、数学公式、复杂表格；旋转页（Rotate 90，不同页面尺寸）与 CropBox 页；
  - 每张输出图片的格式签名、尺寸、非空白比例与矢量颜色占比；公式/表格裁剪完整性；公式行不与正文重复；
  - EPUB 图片数量 / 引用 / 非空校验 + EPUBCheck 0 errors；
  - 隐藏渲染进程强制崩溃后任务继续并自动重建（观察到 3 个渲染进程 PID，含 48 次渲染后的主动回收）；
  - 56 页连续渲染期间阅读器 IPC 中位延迟 0 ms，隐藏渲染进程峰值工作集约 122 MB，任务结束后窗口释放；
  - 损坏 PDF 安全拒绝；OCR 模型缺失时任务失败但保留上一有效产物；目录不可写（模拟磁盘不足）时失败且旧产物不变；加密 PDF 被权限保护拦截。
- **打包实际运行**（`release/mac-arm64/JingYu.app`，CDP 驱动）：导入 6 页矢量样本，执行重排任务，结果 `completed`、失败页 0、产物 6 页；7 张图片（矢量插图 / 公式 / 表格 / 旋转页 / CropBox 页 / 混合位图）全部存在且格式正确；公式行未在正文重复。证明正式包内自定义协议 `jingyu-render://`、PDF.js Worker、标准字体与 PDF.js 资源加载正常。
- 兼容性回归：`scripts/e2e-pdf.cjs`（42 项，PDF 阅读）与 `scripts/e2e-mobi.cjs`（MOBI/AZW3）通过。
- 说明：旧版聊天 E2E `scripts/e2e.cjs` 仍使用 V0.5 的 `.send-btn.stop` 选择器，V0.6 界面重构后该选择器已不存在，脚本在首条消息流式断言处超时。这是既有测试脚本未同步 UI 重构导致的测试维护问题，与本次重排渲染改动无关；已记录为遗留测试债务。

### OCR 真实样本

| 样本 | 页面 | 结果 |
| --- | --- | --- |
| 《深入理解计算机系统》中文扫描版（干净、轻微泛黄） | 第 101 页，200 DPI | 51 行，平均置信度 0.987；人工转写 356 字对比 CER **0.31%**（仅 `ω` 识别为 `w` 等 1 处字符差异） |
| 同上 | 第 102 页（公式/代码） | 3 行，置信度 0.519，表格代码区域漏行明显，属于复杂版式样本 |
| 《JavaScript 权威指南》中文扫描版 | 第 121 页 | 34 行，平均置信度 0.971，正文可读；代码缩进与符号有少量错误 |
| 《毛泽东私人医生回忆录》繁体扫描版 | 第 101 页 | 3 行，置信度低；该页为章节分隔/近空白页，不作为识别质量样本 |
| 用户提供的《毛泽东书信、言论选》 | 第 21–23 页 | 文本层直接提取，重排正文与标题正确；forced OCR 时出现低质量结果，正常流程不触发 |

已观察问题：
- 半角/全角括号、英文逗号与中文标点混排时可能被统一或误判；
- 下标/上标（`TMin_w`）常被压平为普通字符；
- 代码中的 `}` 可能因行框顺序被排到 `return` 之前（阅读顺序问题）；
- 模糊、倾斜、表格密集页漏行率明显高于普通正文，低置信度页会被标记。

### 性能与内存

- 200 DPI 单页 OCR（Apple Silicon CPU）：约 **1.9–2.2 秒/页**；近空白页约 0.4 秒。
- OCR 单进程完成 3 页后 RSS 约 **1.35 GB**；应用通过每页重建 OCR 会话、进程常驻来控制原生内存增长。
- 重排纯文本页处理为毫秒级；PDF 工作进程每 120 页重启一次。
- 矢量区域栅格化（Chromium Canvas）：常规 612×792 页面单区域约 0.1–0.4 秒；56 页连续任务完成，隐藏渲染进程峰值工作集约 122 MB，每 48 次渲染回收重建。
- 长任务期间阅读器保持可交互；离开书籍任务继续。

### EPUB 校验

- 使用 EPUBCheck 5.1.0 校验导出的 `book.epub`：**0 errors / 0 warnings**（修复了章节样式表相对路径与图片路径问题）。
- 已覆盖含图片的产物路径；`mimetype` 为 STORE 且为首个条目。

## 五、截图

目录：`docs/screenshots/v0.6-reflow/`。截图使用中性合成测试文档（40 页），避免暴露真实书籍内容。

- 原版工具栏：`reflow-original-toolbar.png`
- 首次生成弹窗：`reflow-dialog-first-run.png`
- 任务进度：`reflow-job-progress.png`
- 重排阅读：`reflow-reader.png`
- 目录 / 搜索 / 书签 / 更多菜单：`reflow-outline.png`、`reflow-search.png`、`reflow-bookmarks.png`、`reflow-more-menu.png`
- 原页对照：`reflow-original-compare.png`
- 书籍管理重排数据：`reflow-book-management.png`
- 矢量插图展示：`reflow-vector-illustration.png`（原生矢量柱状图/圆形，经隐藏渲染窗口栅格化）
- 公式与表格展示：`reflow-table-region.png`（公式图片未与正文重复，表格完整包含网格与单元格）

## 六、未完成事项、已知问题与未验证平台

### 已解决

1. **矢量插图 / 公式 / 复杂表格渲染问题已解决**：主进程与 utilityProcess 中 PDF.js 字体路径绘制不完整导致空白的问题，改为在独立隐藏 BrowserWindow 中用浏览器版 PDF.js + Chromium Canvas 渲染。合成样本与打包环境均验证：矢量图、公式、表格、旋转页、CropBox 页、混合位图均可完整栅格化，公式行不与正文重复。
   - 位图仍优先直接解码 XObject；
   - 空白、过小、超时、崩溃的区域不生成图片，正文保留并追加「缺失提示 + 查看原页」；
   - 任务级失败不覆盖上一有效产物。

### 仍无法可靠处理的类型

- 区域识别仍为启发式：跨栏公式、图内大量标注、复杂多栏表格可能被拆分或漏检；漏检时保留正文，不会静默丢失内容。
- 单页画布上限 1600 万像素；超大页面（如大幅海报）会降低缩放，清晰度可能下降。
- 仅包含矢量图形、没有可用文本层的页面会进入 OCR 路径；若 OCR 无结果，按失败页显示提示与原页入口。
- 多栏学术 PDF 的阅读顺序、页眉页脚边界的保守策略，仍可能有误判。

### 未验证/未覆盖

- Windows x64 打包与实际运行（**未验证**，不得视为通过）；
- 真实加密 PDF 文件的打开流程（仅通过数据库加密标记验证了权限拦截路径；环境未安装 qpdf，无法生成密码保护样本）；
- 真实磁盘写满（使用只读目录模拟 EACCES，验证失败隔离与旧产物保留）；
- 数百页纯矢量任务的完整内存曲线（56 页连续任务已验证 48 次渲染回收）；
- 旧版聊天 E2E `scripts/e2e.cjs` 的 V0.5 选择器未同步 V0.6 界面（遗留测试债务）。

## 七、第一阶段质量地基优化（2026-12-16）

按 `docs/JingYu-第一阶段交接说明.md` 顺序完成 P0-1 → P0-2 → P1-3 → P1-4 → P1-5，不新增联网、模型调用或产品范围外功能：

- **P0-1 自动化入口与隔离**：修复旧聊天 E2E 流式状态选择器，补齐 `e2e:reflow`、`e2e:reflow:crash` 等 npm 入口；所有 Electron E2E 使用临时 `userData` 并在退出后清理，外部真实样书缺失时清晰 skip 或回退到确定性生成样本。
- **P0-2 重排确定性回归集**：新增 8 类合成 PDF fixture、统一 `e2e:reflow:regression` 入口与 `docs/reflow-regression-baseline.json` 基线，覆盖多栏/多级目录、OCR、公式表格、矢量插图、页眉页脚/空白页、旋转/CropBox/不同尺寸、超大页与局部失败；基线对比全部通过。
- **P1-3 局部重排与失败页重试**：服务层支持按失败页集合重新提取并原子发布新版本，失败时保留旧产物；重排缺失块提供「重试此页」及进度/失败状态，成功后按原页位置重组并保持阅读位置，任务队列互斥与崩溃恢复语义不变。
- **P1-4 版本化迁移与备份恢复**：数据库使用 `PRAGMA user_version` + `meta.schema_version` 管理有序迁移，升级前自动在线备份，迁移失败回滚；设置页支持查看、创建、恢复、删除与按保留策略清理备份，恢复前校验 SQLite 完整性并自动安全备份。
- **P1-5 统一 PDF 原版 / 重排目录树**：新增 `src/shared/outline.ts` 与共享组件 `OutlineTree.vue`，统一扁平目录树构建与 PDF 嵌套目录归一化（缺 level 默认 1、跳级归并、最大 6 层、循环引用保护）；支持目录搜索（命中项及祖先保留，清空恢复原折叠）、当前项高亮、祖先自动展开与滚动定位、键盘 Enter/Space 与 ARIA 语义。折叠状态使用版本化 localStorage：原版按书籍 ID，重排按书籍 ID + 产物版本隔离。修复重排初始化时因加载占位导致当前章节未建立、目录当前项不高亮的问题；旧 `.outline-*` / `.rf-outline-*` 重复样式已清理，1822 章目录构建/过滤/展平单测覆盖。

### 第一阶段最终验证（macOS arm64）

| 检查 | 结果 |
| --- | --- |
| `npm run typecheck` | 通过 |
| `npm run selftest` | 核心 ALL PASS（含目录归一化/搜索/折叠持久化纯函数与 1822 章性能回归）+ 数据库 ALL PASS |
| `npm run e2e` | 65/65 通过 |
| `npm run e2e:pdf` | 56/56 通过 |
| `npm run e2e:reflow` | 全部通过（75 项，含局部重试与目录共享树） |
| `npm run e2e:reflow:regression` | 161/161 通过，8 类样本基线无退化 |
| `npm run e2e:database` | 已在 P1-4 验证通过（旧库迁移、备份恢复与损坏拒绝） |

已知遗留：Windows x64 未验证；跨应用重载的折叠持久化已在 `e2e:pdf` 覆盖，`e2e:reflow` 覆盖面板重开与版本隔离 key、搜索恢复与跳转；真实用户长篇在 `e2e` 缺失时仍按既有规则 skip。
