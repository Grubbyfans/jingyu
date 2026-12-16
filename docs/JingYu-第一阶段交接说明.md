# JingYu · 第一阶段交接说明

> 用途：在新对话窗口中无缝开始第一阶段优化。新窗口请先阅读本文，再按需查阅 `README.md` 和 `docs/JingYu-PDF-OCR-Reflow-*`。
>
> 交接基线：`main` 分支 `a063b62`（`完善PDF重排阅读链路与目录层级交互`）；本说明文件随后作为独立文档提交，工作区应保持干净。

## 1. 当前状态速览

- 产品：JingYu，完全离线的本地文档对话式阅读器；Electron 33 + electron-vite + Vue 3 + Pinia + TypeScript + better-sqlite3。
- 支持格式：TXT、EPUB、MOBI/AZW3（无 DRM）、PDF。
- 当前功能基线：V0.6（应用版本号仍为 `0.1.0`）。
  - PDF 原版 PDF.js 阅读、目录、搜索、书签、进度恢复。
  - PDF 重排：文本层提取 + PP-OCRv6-small 本地 OCR、阅读顺序/断行/跨页段落/页眉页脚过滤、章节识别、插图/公式/表格区域栅格化、后台任务（排队/暂停/继续/取消/重试/崩溃恢复）、导出 EPUB 3。
  - 原版/重排双模式与位置映射、「查看原页 / 返回重排位置」、重排数据管理（清理 OCR / 清理产物互不影响）。
  - 重排目录层级展示（读取产物 `content.json` 的 `level`，不依赖数据库额外列），上级目录支持展开/收起，打开章节自动展开祖先并高亮当前项。
  - 项目、会话、文档三实体解耦；历史保留、草稿、拖拽归类、会话保护删除等 V0.5 能力保持。
- 已构建 macOS arm64 包：`release/JingYu-0.1.0-arm64.dmg`（约 207 MB）。Windows 未验证。
- 最近验证基线：`npm run typecheck`、`npm run selftest` 通过；此前 `e2e:pdf`、`e2e:mobi`、`scripts/e2e-render.cjs`、`scripts/e2e-reflow.cjs`（37/37）、`scripts/e2e-reflow-crash.cjs` 均通过；`npm run dist:mac` 成功。
- 已知测试债务：`scripts/e2e.cjs`（旧聊天/目录 E2E）仍使用 V0.5 的 `.send-btn.stop` 选择器，V0.6 输入区重构后已失效；`e2e-reflow*.cjs` 没有 npm script 入口，且部分脚本依赖 `/Users/zhou/book` 下的本机真实书籍/PDF。

## 2. 架构与关键文件

### 2.1 进程分工

```text
Renderer (Vue/Pinia)
  ├─ ChatView / Composer / Sidebar / ChapterPanel：会话式阅读与目录
  ├─ PdfReader.vue：原版 PDF.js 阅读、原版目录、模式切换
  ├─ ReflowView.vue：重排阅读、重排目录、搜索、书签、缺失块提示、查看原页
  ├─ ReflowDialog.vue / ReflowJobPanel.vue：重排确认、进度与任务操作
  └─ stores/reflow.ts、reading.ts、toc.ts、pdf.ts、library.ts、chat.ts
        │ preload 白名单 IPC（src/preload/index.ts、src/preload/render.ts）
Main (Electron)
  ├─ ipc/index.ts：IPC 注册
  ├─ database/db.ts、repo.ts、reflowRepo.ts：SQLite 建表/迁移/仓储
  ├─ reflow/service.ts：任务队列、范围解析、产物构建、清理、导出、目录 level 缓存
  ├─ reflow/worker.ts：PDF.js 文本/坐标提取、位图 XObject、候选区域
  ├─ reflow/ocrWorker.ts：ONNX/PP-OCRv6-small 识别
  ├─ reflow/regionRenderer.ts：隐藏 BrowserWindow 栅格化矢量/公式/表格
  ├─ reflow/structure.ts、artifact.ts、text.ts：重排结构恢复与产物输出
  └─ parsers/：epub / txt / mobi / pdf 导入解析
```

### 2.2 数据与安全边界

- 应用数据目录：macOS `~/Library/Application Support/JingYu`，Windows `%APPDATA%\JingYu`；数据库 `jingyu.db`，书籍副本 `books/`，重排产物 `reflow/<bookId>/<version>/`。
- 自动化测试必须通过 `app.setPath('userData', ...)` 或独立临时目录隔离，严禁读写真实用户数据。
- 完全离线：无网络、无 LLM/API Key、无登录/云同步；PDF 不执行内嵌脚本；密码仅内存使用，不持久化。
- 渲染进程仅通过 preload 白名单访问主进程；隐藏渲染窗口 sandbox + contextIsolation，一次性 token，不开放任意文件读取。
- 原始 PDF 永不修改；重排产物写入临时目录后原子替换，失败保留上一有效版本。
- 重排产物目录：`images/`、`content.json`（章节与块，含 `level`）、`map.json`、`manifest.json`、`book.epub`。
- 模型：`resources/models/ppocr-v6-small/`（约 29 MB，已随仓库提交）。

### 2.3 常用命令

```bash
npm run dev            # 开发
npm run build          # 构建到 out/
npm run typecheck      # 主进程 + 渲染进程类型检查
npm run selftest       # 结构恢复、目录、编码、解析等单测/回归
npm run e2e            # 旧聊天/目录 E2E（当前因旧选择器失败，待修）
npm run e2e:pdf        # PDF 原版阅读 E2E
npm run e2e:mobi       # MOBI/AZW3 E2E（依赖本机样书）
npm run e2e:render     # 隐藏渲染窗口专项（34 项，自动生成 fixtures）
npm run dist:mac       # 构建 macOS DMG
npm run dist:win       # Windows NSIS（需 Windows 环境）
```

未挂入 `package.json`、需直接执行的脚本：

```bash
npx electron scripts/e2e-reflow.cjs
npx electron scripts/e2e-reflow-crash.cjs
```

`e2e-reflow.cjs` 默认使用 `E2E_PDF` 或 `/Users/zhou/book/毛泽东书信、言论选（苏联解密档案部分）_毛泽东_zhelper-search.pdf`，数据目录为系统临时目录 `jingyu-e2e-reflow`（可用 `E2E_REFLOW_DIR` 覆盖，跑前会清空）。`e2e-render.cjs` 使用 `E2E_RENDER_DIR`、`E2E_FIXTURES`、`NODE_BIN`，会自动调用 `scripts/make-vector-pdf.cjs` 生成样本。打包产物可用 `release/mac-arm64/JingYu.app/Contents/MacOS/JingYu --user-data-dir <临时目录>` 做免安装冒烟验证。

## 3. 第一阶段目标与任务清单

第一阶段只做「质量地基」：让自动化回归可信、重排样本可复现、失败页可低成本修复、本地数据可安全迁移/恢复、PDF 两套目录体验统一。不要顺手做第二阶段功能（AI、插件、全文搜索、TTS、云同步等一律不做）。

建议顺序：**P0-1 → P0-2 → P1-3 → P1-4 → P1-5**；每完成一项跑对应验证并本地 commit（不要 push，除非用户明确要求）。

### P0-1 修复旧聊天 E2E，并补全 PDF 重排自动化入口

**问题**

- `scripts/e2e.cjs` 中 9 处等待 `.send-btn.stop`（流式开始/结束），V0.6 输入区 DOM 已变化，脚本在首条消息断言处超时，无法回归 V0.5 聊天生命周期、项目、历史保留、目录等能力。
- `scripts/e2e-reflow.cjs` 与 `scripts/e2e-reflow-crash.cjs` 没有 npm script 入口；`e2e-reflow.cjs` 依赖本机真实 PDF 路径，新环境无法直接运行。
- `e2e.cjs` / `e2e-mobi.cjs` 依赖 `/Users/zhou/book` 下的真实样书，缺少环境说明或自动跳过/样本回退策略。

**改造方向**

- 对照 `src/renderer/src/components/composer/Composer.vue` 当前实际 DOM/状态类名更新选择器或增加稳定的 `data-*` 测试钩子；不要削弱断言，不要用固定 `sleep` 替代等待条件。
- 在 `package.json` 增加 `e2e:reflow`、`e2e:reflow:crash` 等入口；脚本的数据目录统一隔离，退出时清理子进程/临时目录，不触碰真实 `~/Library/Application Support/JingYu`。
- 让 E2E 的输入尽量可配置/可生成；真实书籍回归保留为可选（env 指定或存在时运行），缺少外部样本时应明确 skip 并说明原因，而不是直接崩溃（核心路径仍用仓库内可生成样本覆盖）。
- 在 README 更新测试命令与依赖说明。

**涉及文件**：`scripts/e2e.cjs`、`scripts/e2e-reflow.cjs`、`scripts/e2e-reflow-crash.cjs`、`src/renderer/src/components/composer/Composer.vue`（如需测试钩子）、`package.json`、`README.md`。

**验收标准**

- 在 macOS arm64（当前环境 Node v24）执行 `npm run e2e` 全部断言通过，并覆盖流式开始/结束、停止、章节跳转、历史保留等原有断言。
- `npm run e2e:reflow`、`npm run e2e:reflow:crash`、`npm run e2e:render`、`npm run e2e:pdf`、`npm run selftest`、`npm run typecheck` 全部通过；缺少外部样书的 `e2e:mobi` 给出清晰 skip 说明。
- 测试运行后 `git status` 不出现被跟踪产物变化（截图目录在 `.gitignore` 内）；真实用户数据目录 mtime/内容无变化。

### P0-2 建立真实 PDF 重排回归样本集

**问题**

- 当前样本以合成矢量/40 页/56 页样本和单本真实扫描 PDF 为主，缺少覆盖多栏、扫描 OCR 精度、旋转页、CropBox、页眉页脚、超大页、部分失败页、表格/公式混排等类别的统一回归集与量化基线。
- 现有测试散落在 `e2e-reflow.cjs`、`e2e-render.cjs`、`selftest.ts`，失败时难以快速定位是重排结构、OCR 还是区域渲染退化。

**改造方向**

- 扩展/新增确定性样本生成脚本（如 `scripts/make-vector-pdf.cjs` 或新 `scripts/make-reflow-fixtures.cjs`），用代码生成所需类别 PDF，不提交版权书籍或私有 PDF：
  1. 纯文本 + 多级目录/多栏阅读顺序；
  2. 扫描页（位图页面，无文本层）及已知文本，用于 OCR CER / 关键词校验；
  3. 含公式行与复杂表格页面（含跨页表格）；
  4. 矢量插图、混合位图+矢量、图内标注；
  5. 页眉页脚/页码噪声、空白页/近空白页；
  6. 旋转页（Rotate 90/180/270）、CropBox、不同页面尺寸；
  7. 超大页面（验证降采样/清晰度/非空白校验）；
  8. 损坏/单页失败/不可渲染页（验证缺失提示、原页入口、旧产物保留）。
- 建立统一的回归运行入口或测试清单，输出每类样本通过/失败、页数、失败页、图片非空白率、OCR 关键文本命中率/近似 CER、EPUB 结构校验结果，并将当前基线写入文档/JSON，后续改动对比基线。
- 保留真实公开 PDF 的可选扩展：通过环境变量指向本地文件运行，不在仓库内分发；样本中的合成文本使用中性内容。

**涉及文件**：`scripts/make-vector-pdf.cjs`、`scripts/make-reflow-fixtures.cjs`（新增）、`scripts/e2e-reflow.cjs`、`scripts/e2e-render.cjs`、`scripts/selftest.ts`、`src/main/reflow/structure.ts`（如需补充单测）、`docs/`。

**验收标准**

- 一条命令可从干净工作区生成全部 fixture 并跑完回归；结果按类别可读，失败包含具体页码/区域/断言。
- 8 类样本均覆盖；OCR 样本有可复现的字数/准确率门槛或基线对比，旋转/CropBox/超大页图片非空白且方向正确，公式不重复、表格裁剪完整，失败页出现在原位置且有原页入口。
- 导出 EPUB 通过结构/链接/图片校验（至少等价于现有 EPUBCheck 0 errors 级别）；测试不依赖网络或系统外部工具（EPUBCheck 若为可选工具需清晰标注）。
- 记录基线数据到 `docs/`，并说明已知无法可靠处理的类型（复杂多栏、密集公式/表格等）。

### P1-3 单页/局部重排与失败页就地重试

**现状与问题**

- `reflow/service.ts` 的 `start()` 已支持 `range`（全书 / 当前页起 / 指定范围），`runJob` 会复用已成功页；但 `retry(bookId)` 只能按当前产物完整范围重跑，失败页没有就地「重试此页」；`ReflowView.vue` 的缺失块只有原页入口。
- 直接对单页调用 `start({range})` 会用单页范围重建产物，存在覆盖完整产物的风险，不能作为就地重试方案。

**改造方向**

- 增加服务层局部重试能力（如 `retryPages(bookId, pages?: number[])` 或 `retryFailed(bookId)`）：
  - 仅重新提取/OCR 目标失败页（必要时包含其关联区域图片），复用其余成功页；
  - 以当前有效产物的完整范围重新组装并原子发布新版本；失败时保留旧产物、旧章节位置与缺失提示；
  - 与现有任务队列互斥，支持暂停/取消/失败/崩溃恢复语义，不破坏单任务约束；
  - 任务记录需能表达目标页集合/总数，进度按目标页显示。
- 在重排阅读的缺失页块中增加「重试此页」操作（沿用 `COPY` 文案模式与按钮样式），显示进行中/失败/成功状态；成功后原地替换为正文/图片，失败则保留缺失提示并说明原因；任务面板保留整书重试入口。
- 如涉及章节/字符偏移映射，重排后尽量按章节标题 + 字符偏移保持阅读位置；无法精确时按最近段落回退并提示。

**涉及文件**：`src/main/reflow/service.ts`、`src/main/database/reflowRepo.ts`、`src/main/ipc/index.ts`、`src/preload/index.ts`、`src/shared/types.ts`、`src/renderer/src/stores/reflow.ts`、`src/renderer/src/components/reading/ReflowView.vue`、`ReflowJobPanel.vue`、`ReflowDialog.vue`、`scripts/e2e-reflow.cjs`。

**验收标准**

- 在构造的单页失败样本中，点击缺失块的「重试此页」只会重新处理目标页（可通过日志/任务计数/OCR 调用次数断言），成功后该页内容出现在原章节位置，产物其余页内容与图片未被改动，阅读位置保持在合理位置。
- 目标页再次失败时保留旧产物、旧缺失提示与可重试状态，不出现空白页/丢章节/重复章节；取消/暂停/应用重启恢复均不损坏数据。
- 并发点击/同时已有整书任务时拒绝或复用，不产生并行写入冲突。
- 自动化 E2E 覆盖失败页生成 → 就地重试成功 → 重试仍失败两条路径；`selftest` 覆盖服务层页集合与产物组装逻辑（可抽纯函数）。

### P1-4 数据库备份恢复、版本化迁移与旧备份清理

**现状与问题**

- `src/main/database/db.ts` 的 `backupDatabase()` 仅在 UI V0.5 历史整理迁移前调用一次，备份文件名 `jingyu.db.backup-<timestamp>`，没有列表、恢复、保留策略或清理；备份文件只增不减。
- 迁移是建表 + `PRAGMA table_info` + `ALTER TABLE` 增量执行，缺少统一 schema 版本记录与「迁移前自动备份」通用机制。
- 恢复会影响会话/书籍/设置/进度等全部数据库数据，但 `books/` 文件与 `reflow/` 产物不在 DB 内，恢复语义和风险提示必须明确。

**改造方向**

- 引入版本化迁移：用 `PRAGMA user_version` 或 `meta.schema_version` 记录版本；把现有建表/加列迁移整理为有序迁移步骤；旧库首次升级到新机制时安全补记录；任一迁移步骤前自动在线备份（已有数据库且版本将变化时），失败不破坏原库，必要时清晰报错退出。
- 备份管理：列出应用生成的备份（路径、时间、大小、来源/对应版本）、手动创建/恢复/删除；保留策略默认可配置（例如保留最近 N 份，建议默认 5），自动清理只删除符合 `jingyu.db.backup-*` 命名且由应用创建的备份，绝不误删用户手动文件；清理前展示影响与释放空间。
- 恢复流程：校验备份文件为有效 SQLite（`PRAGMA integrity_check` 且关键表可读）；恢复前先备份当前库；采用原子替换（临时文件 + rename，并处理 `-wal`/`-shm`），失败可回退；恢复后重新初始化数据库/连接，必要时通过受控重启或提示用户重启使状态一致。明确提示恢复范围（仅 `jingyu.db`，不含 `books/` 与 `reflow/` 产物），避免用户误以为恢复会还原原文件或重排产物。
- IPC / preload / 类型白名单补齐；设置页提供入口（可放在「本地文档」或新增数据管理区域），风格沿用现有分段/按钮/确认弹窗，不引入原生 `confirm`。

**涉及文件**：`src/main/database/db.ts`、`repo.ts`、`reflowRepo.ts`、`src/main/index.ts`、`src/main/ipc/index.ts`、`src/preload/index.ts`、`src/shared/types.ts`、`src/shared/copy.ts`、`src/renderer/src/components/settings/SettingsModal.vue`（或新子组件）、`scripts/selftest.ts`、新 E2E 脚本。

**验收标准**

- 用旧版本数据库 fixture 启动可自动备份并完成迁移，`user_version`/版本记录正确，现有表数据、会话位置、设置均保留；模拟迁移失败时原库不被修改，备份可用。
- 恢复：合法备份恢复后数据与备份一致且 `integrity_check` 通过；损坏/非 SQLite/缺关键表的文件被拒绝且当前库不变；恢复前自动生成的安全备份可再次恢复；WAL 模式下无脏读/锁文件残留问题。
- 自动清理只删除应用旧备份并遵守保留数量，不删除当前库、最新备份或手动文件；设置页可查看备份列表、创建/恢复/清理并显示大小与提示。
- `selftest` 覆盖迁移与备份校验（可用临时目录）；E2E 覆盖设置页操作与恢复后的数据一致性；测试全程不接触真实用户数据。

### P1-5 统一 PDF 原版 / 重排目录树组件

**现状与问题**

- 原版 `PdfReader.vue` 与重排 `ReflowView.vue` 各自实现目录：数据结构（PDF.js `OutlineNode` 树 vs 扁平 `metas + level`）、展开状态（原版数组、重排 `Set`）、样式（`.outline-*` vs `.rf-outline-*`）与交互细节不一致；原版加载时默认展开全部，重排默认不记住折叠状态，二者均无搜索/定位能力统一。
- 多级目录（3 级以上）、异常跳级（如 1→3）、重新生成产物后层级变化、长目录大量节点时性能与当前项定位需要统一处理。

**改造方向**

- 抽取共享组件（如 `src/renderer/src/components/reading/OutlineTree.vue`），输入规范化节点（`id, title, pageLabel, depth/level, children?`）或统一树构建工具；输出 `select(id)`、节点跳转、展开/收起箭头、当前项高亮、祖先自动展开，支持搜索过滤（命中项及祖先保留、其他隐藏，清空恢复）与定位当前项（展开祖先并 `scrollIntoView`）。
- 把层级归一化/树构建逻辑抽成可复用纯函数（共享 `src/shared` 或组件内部并导出），兼容：扁平 metas + level、缺 level 默认 1、最大层级限制（6）、跳级归并到最近合法父级、空目录/单层目录。
- 折叠状态记忆：原版按书籍 ID，重排按 `bookId + artifact version`（产物重建后层级变化不串用）持久化到本地存储（如 `localStorage`，需处理 JSON 异常/版本缺失）；切换面板、切换书籍、重新打开应用后保持；当前项变化时自动展开祖先但不强制展开用户手动折叠的其他分支。
- 两处面板统一 aria/键盘操作与文案；保留各自跳转语义（原版跳页/目标；重排 `jumpTo(index, 0)`），重排当前项比较用章节 index。
- 同步清理旧 CSS，避免重复样式与作用域污染；确保长目录（数千章，如《遮天》1822 章）渲染性能。

**涉及文件**：新增 `OutlineTree.vue` 及可能的 `src/shared/outline.ts`；`src/renderer/src/components/reading/PdfReader.vue`、`ReflowView.vue`、`src/shared/copy.ts`、相关样式；`scripts/selftest.ts`、`scripts/e2e.cjs`、`scripts/e2e-pdf.cjs`、`scripts/e2e-reflow.cjs`。

**验收标准**

- 原版与重排目录均由同一组件渲染，行为一致：多级展开/收起、当前项高亮、打开面板自动展开当前项祖先并滚动可见、切换章节后自动展开对应祖先。
- 跳级/深层/缺 level/旧产物（`content.json` 无 level）目录不崩溃、层级回退合理；重排重新生成新版本后不会沿用旧版本折叠状态导致错位。
- 搜索过滤后点击命中项可跳转，清空搜索恢复原折叠状态；折叠状态在关闭/重开面板、切换书籍、重启应用后保持。
- 原版 `e2e:pdf`、重排 `e2e:reflow` 与旧聊天目录 E2E 全部通过；1822 章目录操作流畅无明显卡顿；键盘可达（Enter/Space 操作、Esc 关闭由外层保持）。

## 4. 工作方式与约束

- 开始前先查看 `git status` / `git log -5 --oneline`，确认工作区干净；如有用户未提交改动，先沟通，不要覆盖、`stash` 混用或 `git reset --hard`。
- 每项任务独立验证后本地 commit（中文提交信息，沿用仓库风格）；不要 push 远端；不要提交 `out/`、`release/`、`docs/screenshots/` 或其他 `.gitignore` 产物。
- 修改 UI 或交互时，使用隔离数据目录启动应用（或 Electron E2E / 浏览器）真实操作验证正常路径与边界，不能只依赖 typecheck/selftest；报告结果时明确说明已执行的验证与未验证项。
- 保持离线与安全边界：不新增网络请求/遥测/云服务/AI 模型；不执行 PDF 脚本；不绕过 DRM/权限；不把密码或用户书籍内容写入日志/仓库/测试 fixture。
- 不做与任务无关的大重构；不破坏已有数据与旧版本兼容；若必须改 schema，先纳入 P1-4 的版本化迁移。
- 完成第一阶段后更新 README / 实施记录，并给出每项改动、测试结果、已知遗留与下一步建议。

## 5. 第二阶段及以后（暂不实施，仅保留上下文）

- 旧书 `toc_entries` 目录回填与多级目录升级。
- 全局/跨文档全文搜索、搜索结果定位高亮。
- PDF 原版/重排并排对照与同步滚动。
- 草稿持久化、批注/笔记与导出。
- 离线 TTS、朗读进度同步。
- Windows x64 打包验证、安装包体积与内存优化、真实长任务压力测试。

## 6. 新窗口首条消息建议

```text
请先阅读 docs/JingYu-第一阶段交接说明.md，检查 git 状态与现有测试基线，然后从 P0-1 开始按计划逐项完成第一阶段任务（P0-1 → P0-2 → P1-3 → P1-4 → P1-5）。每项完成后运行对应验证、本地 commit（不要 push），并汇报改动、验证结果与遗留问题。
```
