# 重排阅读第三方组件与模型说明

本目录记录 V0.6「PDF OCR 与重排阅读」新增的运行时依赖、模型文件校验值和许可证信息。所有组件均随安装包离线分发。

## 运行时依赖

| 组件 | 版本 | 许可证 | 用途 |
| --- | --- | --- | --- |
| ppu-paddle-ocr | 6.9.0 | MIT | PaddleOCR 模型封装与前后处理 |
| onnxruntime-node | 1.23.2 | MIT | CPU 推理运行时 |
| @napi-rs/canvas | 0.1.65 | MIT | 页面栅格化、区域裁剪与 1bpp 图像转换 |
| pdfjs-dist | 4.10.38 | Apache-2.0 | PDF 文本/坐标提取与页面渲染 |
| jszip | 3.10.1 | MIT / GPL-3.0（按项目选择） | EPUB 3 打包 |

- `ppu-paddle-ocr` 许可证全文见 `ppu-paddle-ocr-LICENSE.txt`。
- `@napi-rs/canvas` 许可证全文见 `napi-rs-canvas-LICENSE.txt`。
- `onnxruntime-node` 采用 MIT 许可证，上游许可证与第三方声明见 <https://github.com/microsoft/onnxruntime/blob/main/LICENSE> 与安装包内 `onnxruntime-node` 包声明。
- `pdfjs-dist` 沿用项目原有依赖与许可证，未新增授权限制。

## OCR 模型

模型目录：`resources/models/ppocr-v6-small/`，随安装包复制到应用资源目录 `models/ppocr-v6-small/`。

| 文件 | SHA-256 |
| --- | --- |
| det.ort | `c21be8d8268f0f45e2693b1d52432a290a56d008f6c1ff28b4baa7c35bab250e` |
| rec.ort | `40bccd9fa3ae2d14d724bf9d020c8f0edfc801489477b92f7449162a538366df` |
| dict.txt | `41557512862dfe31970cf22407742b629725461dd84c0d8771bde9c87c2202c8` |

- 模型系列：PP-OCRv6-small（检测 + 识别 + 字典）。
- 推理参数：CPU、单页、200 DPI 渲染、逐行识别、最低置信度 0.25（低置信度展示阈值 0.75）。
- 模型校验：应用启动 OCR 前不联网校验；发布时以上表 SHA-256 为准，升级模型必须同步更新本表与 `REFLOW_OCR_ENGINE` / `REFLOW_ALGORITHM_VERSION`。
- 许可证：PaddleOCR 模型由百度飞桨团队发布，遵循 Apache-2.0；分发时保留本说明与上游版权声明。
