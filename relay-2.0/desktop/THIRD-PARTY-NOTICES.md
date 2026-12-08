# 第三方组件声明（Relay 2.0）

本产品随包分发以下第三方组件。分发时须同时保留本文件与 `build/licenses/` 下的许可证全文。

## ffmpeg（通过 ffmpeg-static 5.3.0 分发）

- 二进制：`node_modules/ffmpeg-static/ffmpeg.exe`（打包后在 `app.asar.unpacked`）
- 版本：ffmpeg-static 5.3.0 对应的 ffmpeg 构建
- 许可证：**GPL-3.0-or-later**（构建参数含 `--enable-gpl --enable-version3 --enable-libx264 --enable-libx265`）
- 许可证全文：`build/licenses/ffmpeg-GPL-3.0.txt`
- 对应源码获取：https://github.com/eugeneware/ffmpeg-static （以及 https://ffmpeg.org/download.html 对应版本源码）

GPLv3 合规义务（简版）：随二进制提供许可证全文；提供对应源码的获取方式；不得对本二进制施加额外限制。
若后续要闭源分发，必须把它换成 LGPL 构建（去掉 `--enable-gpl` 与 libx264/libx265），或改为独立进程 + 用户自备 ffmpeg。

## Electron / Chromium

- Electron 30.5.1（MIT），Chromium 及其依赖的许可证随 Electron 分发包附带（`LICENSES.chromium.html`）。

## better-sqlite3 11.10.0（MIT）

- 仅分发 `better_sqlite3.node`，许可证见包内 LICENSE。

## 其他 npm 依赖

docx(MIT)、jszip(MIT)、node-html-parser(MIT)、playwright-core(Apache-2.0)、zod(MIT)、react(MIT)、zustand(MIT)。
完整依赖树与许可证可用 `npx license-checker --production` 复核。
