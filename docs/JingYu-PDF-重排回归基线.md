# JingYu PDF 重排回归基线与样本说明

本文记录 P0-2 建立的确定性 PDF 重排回归样本集、运行方式、量化指标与已知限制。基线 JSON 位于 `docs/reflow-regression-baseline.json`，fixture 版本为 `reflow-fixtures-v1`。

## 一、运行方式

```bash
# 生成样本并跑完 8 类统一回归（自动对比 docs/reflow-regression-baseline.json）
npm run e2e:reflow:regression

# 仅生成样本到系统临时目录（或指定目录）
npm run fixtures:reflow
node scripts/make-reflow-fixtures.cjs /tmp/jingyu-reflow-fixtures

# 更新基线指标（仅在确认样本或算法有意变化时使用）
E2E_UPDATE_BASELINE=1 npm run e2e:reflow:regression
```

可选环境变量：

- `E2E_REFLOW_FIXTURES_DIR`：fixture 输出目录（默认系统临时目录）。
- `E2E_REFLOW_REG_DIR`：隔离的 userData 目录，退出时清理；`E2E_KEEP=1` 可保留排查。
- `E2E_REPORT_PATH`：回归报告 JSON 输出路径（默认写在 fixture 目录）。
- `E2E_EPUBCHECK=0`：跳过 EPUBCheck；`E2E_EPUBCHECK_BIN` 可指定其路径。
- `NODE_BIN`：生成 fixture 使用的系统 Node（避免使用 Electron 作为 Node）。

真实公开 PDF 的可选扩展仍沿用现有入口：`E2E_PDF=/path/to/file.pdf npm run e2e:reflow`，本地文件不进入仓库。

## 二、样本类别与断言重点

| 类别 | 文件 | 样本内容 | 关键断言 |
| --- | --- | --- | --- |
| 纯文本 + 多级目录 / 多栏 | `01-text-structure.pdf` | 3 页，PDF 书签 3 层，左右双栏 | 章节 3 个、层级 `[1,2,2]`、双栏左栏先于右栏、正文保留 |
| 扫描页 OCR 精度 | `02-scanned-ocr.pdf` | 2 页纯位图扫描页（中文），已知文本 | OCR 页识别、关键词命中率 ≥ 0.8、近似 CER ≤ 0.25、字符量 ≥ 75% |
| 公式行与复杂表格 | `03-formula-table.pdf` | 公式行 2 行；第 2、3 页 8×4 跨页表格 | 公式渲染为图片且正文不重复；表格整体渲染、bbox 覆盖、宽高比一致、表格文本不泄漏 |
| 矢量插图 / 混合位图 + 矢量 / 图内标注 | `04-visuals.pdf` | 矢量图表、嵌入位图、图内英文标注与图注 | 输出 PNG/JPEG、图内标注不重复进入正文、图注保留 |
| 页眉页脚 / 空白页 / 近空白页 | `05-margins-blank.pdf` | 5 页，含重复页眉页码、空白页、单行近空白页 | 页眉页码过滤、正文保留、空白页生成缺失块并带原因、近空白页保留短句、顺序正确 |
| 旋转页 / CropBox / 不同页面尺寸 | `06-rotate-crop-size.pdf` | Rotate 90/180/270、CropBox 裁剪、500×700 与 900×400 页 | 图片非空白、方向象限正确（右上/右下/左下/左上）、CropBox 外内容被裁剪、尺寸映射坐标正确 |
| 超大页面 | `07-oversized.pdf` | 2448×3168 单页，含段落与放大矢量图 | 图片宽度落在 `[600, 1600]` 上限内、非空白、宽高比与左上方向保持、页面归一化 bbox 正确 |
| 损坏文件 / 单页失败 | `08-partial-failure.pdf`、`08-corrupt.pdf` | 中间页内容流损坏；损坏 PDF 文件 | 损坏文件安全拒绝导入；单页失败任务为 `partial`；缺失块位于原位置且带原因；旧产物保留；UI 缺失块显示“查看原页”并可跳转原页再返回 |

每个类别都会校验：产物文件齐全（`manifest/content/map/epub`）、页数、失败页数、图片非空白率、EPUB 结构校验（含 mimetype、OPF/spine、NAV/NCX 链接与锚点、XHTML 图片引用、磁盘图片齐全）。

## 三、当前基线（`reflow-fixtures-v1`）

| 类别 | 页数 | 失败页 | 章节 | 字符 | 图片 | 图片非空白率 | OCR CER | OCR 关键词命中率 | EPUB 校验 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| text-structure | 3 | 0 | 3 | 671 | 0 | 1 | — | — | 通过 |
| scanned-ocr | 2 | 0 | 1 | 84 | 0 | 1 | 0 | 1 | 通过 |
| formula-table | 3 | 0 | 1 | 219 | 3 | 1 | — | — | 通过 |
| visuals | 2 | 0 | 1 | 251 | 3 | 1 | — | — | 通过 |
| margins-blank | 5 | 1 | 1 | 559 | 0 | 1 | — | — | 通过 |
| rotate-crop-size | 6 | 0 | 1 | 218 | 6 | 1 | — | — | 通过 |
| oversized | 1 | 0 | 1 | 56 | 1 | 1 | — | — | 通过 |
| failure-isolation | 3 | 1 | 1 | 281 | 0 | 1 | — | — | 通过 |

说明：

- OCR CER 按规范化字符（CJK / 字母数字小写）计算 Levenshtein 距离 / 期望字符数，当前样本 CER = 0、命中率 1；基线比较允许 CER 回退 +0.05，关键词命中率不得下降。
- `margins-blank` 的空白页与 `failure-isolation` 的损坏内容流页计入失败页，这是有意的缺失内容保护，不视为回归。
- 基线 JSON 同时记录 `epubcheck` 字段；该字段取决于本机是否安装 EPUBCheck。未安装 EPUBCheck 时回归脚本会标记 skip，并以内置 EPUB 结构校验为准，不依赖网络或系统外部工具。

## 四、EPUBCheck（可选外部工具）说明

- 回归脚本自动探测 `/opt/homebrew/bin/epubcheck` 或 `E2E_EPUBCHECK_BIN`（`E2E_EPUBCHECK=0` 可显式关闭）。
- 存在时运行 `epubcheck` 并要求 0 errors；未安装时输出 `skip` 原因，不影响内置 EPUB 校验与整体退出码。
- 内置校验覆盖：`mimetype` 首条且不压缩、`META-INF/container.xml`、OPF 元数据 / manifest / spine、NAV/NCX 链接与锚点（同文件锚点）、XHTML 实体与图片引用、磁盘图片与 EPUB 内图片一致。

## 五、已知无法可靠处理的类型与限制

- **复杂多栏**：同一页混排三栏、表格与跨栏标题、竖排或图文绕排时，按水平投影判栏可能不够准确；当前只覆盖规则双栏与跨栏分隔。
- **密集公式 / 表格**：仅有路径且截图的简单公式行/网格表格可整体保留；嵌入位图公式、极密集小字表格、无网格线表格可能退化为正文文本或拆分不完整。
- **扫描质量**：当前 OCR 样本为清晰合成大字号中文；低分辨率、倾斜、手写、印章覆盖、复杂版式扫描件的 CER 会显著升高，尚未纳入硬门槛。
- **旋转 / CropBox 组合**：已覆盖单独 Rotate、单独 CropBox 与不同页面尺寸；旋转叠加裁剪、非零 UserUnit、异常 MediaBox 尚未覆盖。
- **超大页**：只验证单页 2448×3168 的降采样与方向；更极端尺寸可能受渲染像素上限或内存限制，需避免在无上限设备上直接整页栅格化。
- **失败页**：当前验证损坏内容流产生的整页失败与缺失块入口；加密/DRM PDF、字体级局部乱码、单页超时重试等场景不在本样本集内。
- **多语言与字体**：fixture 使用标准 Helvetica 与本地画布生成的中文位图；依赖本机字体回退的复杂 CJK/数学字体 PDF 结果可能随环境变化。
