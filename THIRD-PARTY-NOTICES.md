# 第三方组件与素材声明

本仓库自身以 [MIT](LICENSE) 许可发布。以下列出仓库内与发布物中出现的第三方材料，只做清单与路径指引，不复制许可证全文；全文见各依赖包内 `LICENSE`/`NOTICE` 或下表所列授权文件。

数据采集：2026-12-11 本机实测（`app/node_modules` 顶层扫描 + `app/release/opc-agent/node_modules` 清点 + 逐文件核对资产头信息）。

---

## 1. Node 依赖

**范围**：`app/` 下 npm workspace（root + `packages/{shared,backend,frontend}`），`app/node_modules` 顶层 294 个包（scope 展开后计数）。

| 许可证 | 包数 | 说明 |
|---|---:|---|
| MIT | 234 | 其中 3 个是本项目自身 workspace 包（见下） |
| ISC | 22 | |
| Apache-2.0 | 18 | 义务：保留声明与许可证副本（见「随发布物分发」） |
| BlueOak-1.0.0 | 9 | `glob` `minimatch` `minipass` `path-scurry` `tar` 等，dev 链 |
| BSD-3-Clause | 4 | |
| BSD-2-Clause | 3 | |
| CC-BY-4.0 | 1 | `caniuse-lite`，仅构建期数据 |
| 组合式 | 3 | `expand-template`(MIT OR WTFPL)、`type-fest`(MIT OR CC0-1.0)、`rc`(BSD-2-Clause OR MIT OR Apache-2.0)，均按 MIT 使用 |

- **GPL / AGPL / LGPL / MPL / UNLICENSED / 无 license 字段 / 自定义许可证：0 个。**
- 本项目自身的 3 个包 `@opc-agent/{shared,backend,frontend}` 与根 `app/package.json` 均声明 `"license": "MIT"`。
- 无任何依赖声明 `notice` 字段（0 个），故无额外的 NOTICE 文件义务。

**随发布物分发的依赖**（`app/release/opc-agent/node_modules`，29 个包）：

| 许可证 | 包数 | 需保留声明 |
|---|---:|---|
| MIT | 24 | 保留版权行（随包 `LICENSE`） |
| Apache-2.0 | 2 | **是**：`drizzle-orm` 0.45.4（后端运行时 SQL 层）、`human-signals` 8.0.1；发布物内已带各自 `LICENSE` |
| BSD-3-Clause | 1 | 保留版权行 |
| ISC | 1 | 保留版权行 |
| 本项目自身 | 1 | `@opc-agent/shared`；发布目录是旧构建产物，字段缺失，源码已声明 MIT，见根 `LICENSE` |

**仅开发期、不随发布物**：`typescript` 5.9.3 (Apache-2.0)、`caniuse-lite` (CC-BY-4.0)、BlueOak 工具链、`@yao-pkg/pkg` 与 `electron` 打包链。
**Electron / Chromium**：随安装包附带 `LICENSES.chromium.html` 即可，无需另在仓库内复制。

复核命令（需联网）：`npx license-checker --production --summary`。本轮未联网，上表来自本地 `package.json` 读取。

---

## 2. 字体（SIL Open Font License 1.1）

| 字体 | 文件 | 授权全文 | 保留字体名（RFN） |
|---|---|---|---|
| Pirata One | `app/assets/brand/fonts/PirataOne-Regular.ttf` | `app/assets/brand/fonts/PirataOne-OFL.txt` | "Pirata" |
| Germania One | `app/assets/brand/fonts/GermaniaOne-Regular.ttf` | `app/assets/brand/fonts/GermaniaOne-OFL.txt` | "Germania" |
| UnifrakturCook | `app/assets/brand/fonts/UnifrakturCook-Bold.ttf` | `app/assets/brand/fonts/UnifrakturCook-OFL.txt` | "UnifrakturCook" |

三款字体 `name` 表内均写明 “SIL Open Font License, Version 1.1”，且各自带 RFN。仓库内只把字形转成轮廓用于 logo，未修改字形、未以 RFN 另命名，符合 OFL 要求。

**义务**：任何再分发（源码仓、安装包、商店物料）必须随附对应 `-OFL.txt` 与版权行。生产 logo 的字标轮廓只来自 **Pirata One**，随 logo 分发时须带 `PirataOne-OFL.txt`。

---

## 3. 设计素材与图标

### 3.1 可再分发（本项目自有，或 MIT）

| 资产 | 许可依据 |
|---|---|
| `app/assets/brand/svg/opc-agent-logo{,-dark,-red,-red-dark}.svg` | 圆角方块/渐变/阴影等几何为自绘；字标为 Pirata One (OFL) 轮廓 |
| `app/assets/brand/svg/opc-agent-mark.svg`、`opc-agent-mark-bar.svg` | 纯自绘几何 |
| `app/assets/brand/svg/concept-{a,b,c,d}-{logo,logo-dark,mark}.svg`（12） | 纯自绘几何（方案探索稿，无嵌入字形轮廓） |
| `app/packages/frontend/src/renderer/assets/brand/*`（favicon.svg/ico/png、logo 变体 5） | 由上述 SVG 光栅化派生 |
| `app/packages/frontend/src/renderer/icons.js` | 自绘 SVG sprite（OWNER 哥特图标集） |
| `app/packages/frontend/src/renderer/{app.js,data.js,office3d.js,styles.css,platform.css,platform.js}`、`settings/**` | 本项目自写 |
| `design/**`（`前端设计方案.md`、`demos/**`） | 本项目自绘 / 自写 |
| `app/packages/frontend/src/renderer/vendor/three.min.js`、`design/demos/v4-refined/vendor/three.min.js` | Three.js r150+ UMD 构建，**MIT**，`Copyright 2010-2023 Three.js Authors`；文件头 SPDX 注释保留。注意：`three` 未写入任何 `package.json`，属手工 vendored 依赖 |

### 3.2 不可再分发（**已从仓库排除**，由根 `.gitignore` 挡住）

| 路径 | 原因 |
|---|---|
| `app/assets/brand/svg/variants/**`（14 个 SVG） | 内嵌 Microsoft YaHei Bold / Century / Century Gothic / Franklin Gothic / STKAITI 字形轮廓，随 Windows/Office 授权，**不含再分发权** |
| `app/assets/brand/tools/outline.json` | 由本机 `C:\Windows\Fonts` 的 7 个系统字体导出的字形路径；导出脚本已从仓库移除 |
| `app/assets/brand/exports/**`、`app/assets/brand/preview/**` | `tools/*.cjs` 重新生成的构建产物（部分派生自上述轮廓位图） |
| 字体轮廓导出脚本（`outline_text.py`、`build-gothic-variants.cjs`） | 直接读取系统字体、产出不可再分发轮廓，**已从仓库删除**；需要时须自备字体在本地重建 `outline.json`。`tools/finalize-brand.cjs` 检测到该文件缺失时会报错退出，不再自动生成 |

### 3.3 已知风险：office-floor.jpg（v0.3.1 替换）

`app/packages/frontend/src/renderer/assets/office-floor.jpg`（以及旧 demo 的两份副本）为 **MiniMax AI（海螺）生成图**，EXIF 内嵌 AIGC 隐式标识（`ContentProducer=MiniMax AI`）。

- 依《人工智能生成合成内容标识办法》，该隐式标识**不得删除、篡改或伪造**，当前文件按原字节保留。
- **再分发权未核实**（本机无 MiniMax 用户协议文本）。本仓库以 MIT 授权，但**不对此图片主张任何授权**；如果你是权利人并认为此处分发不当，请开 issue，我们会立即移除。
- 已排定 **v0.3.1 替换为自绘平面图**（方案与方向稿已完成），届时该图会从仓库与安装包中移除。

---

## 4. relay-2.0 / CU 执行器

- `relay-2.0/` 原为上游 `github.com/ABUworff/relay-2.0` 的整树副本（327 文件）。公开仓**只保留 CU 子系统**：`relay-2.0/crates/{cu,shared,mcp}` + 根 `Cargo.toml`/`Cargo.lock`/`README.md`；`desktop/`、`web/`、其余 crate 已移出（含依赖 GPL 的 `ffmpeg-static` 的 `desktop/`）。
- 许可证：根 `relay-2.0/Cargo.toml` 与本项目一致使用 MIT。
- CU 执行器（`cu-server`）需自行构建：`cd relay-2.0 && cargo build -p relay-cu --bin cu-server`；也可用 `OPC_CU_BINARY` 指定已有二进制。缺失时安全降级为 mock。

---

## 5. 声明义务对照

| 义务 | 承担方 | 落地位置 |
|---|---|---|
| MIT 许可证全文 | 本项目 | 根 `LICENSE` |
| 各依赖版权行与许可声明 | 各依赖包 | 随包 `LICENSE`（含 `app/release/opc-agent/node_modules/**`） |
| Apache-2.0 声明（`drizzle-orm`） | 本项目 | 本文件 §1 + 发布物内该包 `LICENSE` |
| OFL 全文与 RFN 声明 | 本项目 | `app/assets/brand/fonts/*-OFL.txt` + 本文件 §2 |
| AIGC 隐式标识保留 | 本项目 | 原图 EXIF 保持不变（§3.3） |
