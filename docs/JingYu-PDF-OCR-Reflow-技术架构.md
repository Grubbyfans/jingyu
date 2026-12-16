# JingYu PDF OCR 与重排阅读 · 技术架构（V0.6）

## 1. 进程与职责

```text
Renderer (Vue/Pinia)
  ├─ PdfReader：原版 PDF.js 阅读 + 工具栏模式切换 + 原页高亮
  └─ ReflowView：重排阅读、目录/搜索/书签、查看原页、书籍重排菜单
        │ IPC (preload 白名单)
Main (Electron)
  ├─ reflowService：任务队列、暂停/取消/恢复、页提交、产物构建、清理、导出
  ├─ reflowWorker (utilityProcess)：PDF.js 文本/坐标提取、位图 XObject 解码、矢量/公式/表格候选区域
  ├─ regionRenderer (hidden BrowserWindow)：浏览器版 PDF.js + Chromium Canvas 区域栅格化
  └─ ocrWorker (utilityProcess)：PP-OCRv6-small / onnxruntime-node，纯 OCR
```

- `reflowWorker` 不加载 ONNX；`ocrWorker` 不加载 PDF.js/canvas，避免原生库在同一 utilityProcess 中冲突。
- OCR 页由 `reflowWorker` 直接解码页面图像 XObject（扫描页）或渲染 PNG；Node 侧渲染失败时改由隐藏渲染窗口整页栅格化，主进程再转交 `ocrWorker` 识别，最后组装行、裁剪图像、写入数据库。
- OCR 会话每页重建（ONNX 原生会话在 Electron utilityProcess 中连续复用大图会崩溃）；进程本身保持存活，不按页重启进程。
- 矢量插图、公式、复杂表格由 `reflowWorker` 输出归一化区域，主进程调用隐藏渲染窗口按区域栅格化，再写入产物目录。

## 2. 数据模型（SQLite 为权威源）

| 表 | 作用 |
| --- | --- |
| `pdf_text_pages` | 逐页文本/OCR 结果：`source`、`text`、`lines` JSON、`images` JSON、`confidence`、`low_confidence`、`error`、`engine` |
| `reflow_page_plan` | 检测结果：每页是否需要 OCR、文本字数、原因 |
| `reflow_jobs` | 任务：范围、状态、进度、失败页、错误、时间戳 |
| `reflow_artifacts` | 产物版本：目录、页数、字节数、EPUB 路径、激活状态 |
| `reflow_chapters` | 章节：标题、起止页、字符偏移、块 JSON |

会话表新增 `reading_mode`、`reflow_chapter`、`reflow_offset`、`reflow_low_conf`，用于双模式与阅读位置恢复。逐页写入使用事务；任务中断后按已提交页续跑。

## 3. 隐藏渲染窗口（区域栅格化）

- **窗口**：`BrowserWindow({ show:false, sandbox:true, contextIsolation:true, nodeIntegration:false, backgroundThrottling:false })`，可复用、不可导航、拒绝新窗口。
- **入口**：`src/renderer/render.html` + `src/renderer/src/render/main.ts`（浏览器版 `pdfjs-dist`）。
- **资源**：生产环境通过自定义协议 `jingyu-render://app/…` 提供 `render.html`、打包资源、`pdfjs/cmaps`、`pdfjs/standard_fonts`；PDF 通过一次性 token `jingyu-render://app/pdf/<token>` 提供，支持 Range 请求。
- **IPC**：`pdf-render:request / response / ready`，仅接受该窗口 sender；只传页码、归一化区域、格式与目标宽度，渲染窗口不获得文件系统或通用 IPC 能力。
- **坐标**：区域在 Viewport 坐标（已含页面旋转、CropBox、userUnit）中归一化；渲染窗口用同一 `getViewport` 渲染后按比例裁剪，旋转页宽高自动互换。
- **输出**：公式/表格/矢量图使用 PNG，照片类使用 JPEG（质量 85）；输出前采样非白像素比例与对比度，空白区域返回失败。
- **裁剪**：区域四周保留 4px（按页面尺寸自适应）；表格区域合并正文与路径包围盒，避免网格被截断。
- **复用与回收**：同一任务内复用窗口与已打开 PDF；每 48 次渲染或渲染进程工作集超过 640 MB 时销毁重建；超时（区域 30s、整页 90s、打开 60s）强制回收。
- **异常恢复**：`render-process-gone`/超时会使当前页图片失败，主进程记录「缺失提示 + 查看原页」，下页自动重建窗口，不中断任务。
- **回退**：区域渲染失败时保留原文本，不插入空白图；整页 OCR 渲染失败时页面标记失败，不覆盖上一有效产物。

## 4. 产物目录

```text
<userData>/reflow/<bookId>/<version>/
  images/            # 插图/公式/表格区域
  content.json       # 章节与块（EPUB 同源）
  map.json           # 页/块/字符偏移映射
  manifest.json      # 版本、算法、模型、页范围、统计、校验
  book.epub          # EPUB 3
```

生成时写入 `.tmp-<version>`，完成后 `rename` 原子替换；失败删除临时目录，保留上一有效版本。`REFLOW_ALGORITHM_VERSION` 升级时只重建重排，不重新 OCR。

## 5. 位置映射

- 原版 → 重排：`pageToChapterOffset` 选择最近的段落块，返回章节 + 字符偏移；朗读/滚动按块偏移恢复。
- 重排 → 原版：`chapterOffsetToAnchor` 返回页号、归一化 y、块 bbox；有 bbox 时高亮。
- 无法精确映射时落到最近页/段落，避免明显错误跳转。

## 6. 任务状态机

`queued → running → completed | partial | failed | canceled`，`running ↔ paused`。

- 暂停在页边界生效；
- 取消保留已提交页；
- 重试创建新 `attempt`，复用成功页；
- 全部页失败：不生成产物，状态 `failed`，旧产物保留；
- 部分失败：状态 `partial`，缺失页在正文对应位置显示提示；
- 启动时 `recoverJobs()` 恢复 `queued/running/paused` 任务。

## 7. 清理与失效

- 重排产物记录源 PDF 的 `size` 与 `mtime`；变化后标记 `stale`，提示重新生成。
- 清理 OCR：删除 `pdf_text_pages`/`reflow_page_plan`，保留产物与会话位置。
- 清理产物：删除 `reflow_artifacts`/`reflow_chapters` 与目录，保留 OCR 与 PDF；清理前尝试把会话位置映射回原版页。
- 删除书籍：先停止关联任务，再删衍生数据，最后走既有会话保护删除流程。

## 8. 安全边界

- PDF 不执行脚本；`isEvalSupported:false`。
- 仅主进程访问文件系统；渲染进程通过 preload 白名单 IPC。
- 密码只在内存中传递给 PDF.js，不写数据库/日志。
- 模型、字体、EPUB 资源全部本地；无网络请求。

## 9. 渲染限制与回退

- 矢量插图 / 公式 / 表格由隐藏渲染窗口绘制，不再依赖 utilityProcess 中不完整的字体路径绘制。
- 单页画布限制 1600 万像素；超大页面会自动降低缩放，极端页面可能牺牲部分清晰度。
- 区域为空、尺寸异常、超时或渲染进程崩溃时：该区域不生成图片，正文保留，页面追加缺失提示与原页入口；任务继续。
- 位图插图优先直接解码图像 XObject；失败时改用区域栅格化。
- 扫描页 OCR 优先直接解码位图 XObject；失败时由隐藏窗口整页栅格化，再回退失败页提示。
- 原版阅读仍由主窗口 PDF.js 绘制，不受重排渲染链路影响。
