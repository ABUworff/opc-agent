# 贡献指南

欢迎提 issue 和 PR。这个仓库目前是 v0.3.0 预览版，维护者是作者本人，回复可能不快，但每个问题都会被读。

## 提 issue

**Bug** 请带上这些，否则很难定位：

1. 环境：`node -v`、操作系统版本、是否源码模式（`npm run dev`）还是打包形态。
2. 复现步骤：从哪一步开始、点了什么、期望结果与实际结果。
3. 日志：后端启动日志（尤其 `tools=` 那一行与错误码）和相关 smoke 的输出。**贴之前先脱敏**——见下面「禁区」。
4. 能稳定复现的最小输入。涉及模型的，请说明用的是 `fake-model` 还是真实模型（不要贴 Key）。

**功能建议** 请说清楚「现在怎么凑合做的」和「卡在哪」，比只描述期望功能有用得多。

## 提 PR

1. 先开 issue 说明要改什么；**大改动请等回复再动手**（避免白做）。
2. Fork 后从 `master` 切分支，分支名 `feat/xxx`、`fix/xxx`、`docs/xxx`。
3. **一个 PR 只做一件事**。重构和功能别混在一个 PR 里。
4. 提交前跑完下面「必须跑的检查」，并在 PR 描述里贴结果。
5. PR 描述写：改了什么、为什么改、怎么验证的、有什么已知副作用。

## 本地开发

```bash
cd app
npm ci
npm run dev            # 后端 :4317 + 构建前端 + 打开 Electron 主窗
```

要求 Node.js ≥ 22.19（见 `.nvmrc`，固定 22.23.5）。前端不走 dev server：`dev.mjs` 先等 `/api/health` 通过，再用 esbuild 产静态 `.vite`，Electron 用 `loadFile` 打开。改渲染层后需要重启 `npm run dev`。

## 必须跑的检查

任何 PR 合并前至少跑这四条，全部要求 0 退出：

```bash
cd app
npm run typecheck            # shared / backend / frontend 三端 tsc --noEmit
npm run smoke:tool-layer     # 18 套真实后端 smoke，串行、任一失败即非零
```

> **dist 依赖（容易踩）**：smoke 里的后端与脚本 `import '@opc-agent/shared'` 会解析到
> `app/packages/shared/dist`，而该目录被 `.gitignore` 覆盖、`npm ci` 不会构建它，
> `typecheck` 也只是 `--noEmit`。所以**第一次 clone 或清理过 dist 之后**，跑 smoke 前要先跑
> `npm run build -w @opc-agent/shared`；否则 smoke 会在模块解析阶段以 `ERR_MODULE_NOT_FOUND` 全挂
> （这是真实缺口，不是业务失败）。CI 已经在 `typecheck` 与 `smoke` 之间加了这一步。

改到对应模块时，再加跑：

| 改动范围 | 额外要跑 |
|---|---|
| 平台 API / 路由 | `npm run smoke:platform-api` |
| 运行台 UI、launcher | `npm run smoke:platform-ui`、`npm run smoke:launcher` |
| 前端渲染层 | `npm run smoke:frontend` |
| 数据目录 / 打包形态 | `npm run smoke:data-root` |
| 组织、任务、审批、Swarm、扩展 | 对应 `smoke:org-chat` / `smoke:tasks` / `smoke:approvals` / `smoke:swarm` / `smoke:extensions` |
| 网络访问 | `npm run smoke:network` |
| 全量回归 | `npm run smoke:all`（T1–T9 + 工具层 + 前端，耗时较长） |

演示/截图数据不是门禁的一部分：`npm run seed:demo -- --tenant demo-co` 对**正在运行的后端**灌一套脱敏 demo 数据
（两条业务链、任务/目标、部门群与群聊、记忆、待审批），默认幂等、`--reset` 只清该租户。见 [`app/docs/demo-seed.md`](app/docs/demo-seed.md)。
它不进 CI，也不进 `smoke:all`——它需要独立 dataRoot 的后端，且会写真实文件。

CI（`.github/workflows/ci.yml`）在 Windows 与 Ubuntu 上跑 `typecheck` → `build shared` → `smoke:tool-layer`。
中间那步不能省：把 `app/packages/shared/dist` 移走后 `npm run smoke:tool-layer` 会在
`ERR_MODULE_NOT_FOUND` 上直接失败，与业务无关。本地能过、CI 挂掉的情况请当成真 bug 处理，不要靠重跑碰运气。

## 代码风格

- **TypeScript，三端都是 `strict: true`**。不要用 `@ts-ignore` / `@ts-expect-error` 掩盖问题，确实绕不开时在同行写清原因。
- **ESM**。后端与 shared 是 `module: NodeNext`，相对导入带扩展名（`./foo.js`）；前端渲染层是浏览器环境，走 esbuild 打包。
- 沿用现有目录结构（`api/ org/ tasks/ approvals/ swarm/ extensions/ network/ runtime/ tools/`），新能力放进对应分片，不要另起一套入口。
- 注释写「为什么」，不写「是什么」。现有代码里的中文注释是有意保留的，新增注释用中文或英文都可以，同一文件内保持一致。
- 不引新依赖除非必要。新增依赖请在本 PR 里说明理由，并同步 `app/package-lock.json`（用 `npm install <pkg>` 生成，不要手改 lockfile）。

## 禁区（会被直接拒掉）

- **不要把 API Key、Token、私钥写进代码、测试夹具、示例或提交历史。** 密钥只从环境变量读；测试里需要伪装的密钥请用明显的假值（如 `sk-test-not-a-real-key`）。
- **不要把真实客户数据写进仓库或测试夹具。** 演示用固定假数据，人名/公司名/手机号/邮箱全部用编造值。
- **不要把本机绝对路径写进代码或脚本。** 用 `process.cwd()`、`import.meta.url` 或环境变量推导；Windows 用户目录（`C:\Users\<你>`）、`E:\...`、临时验证目录都不许出现。
- 不要提交构建产物、截图、`node_modules`、`app/data/`、`app/release/`（`.gitignore` 已覆盖大部分，别用 `git add -f` 绕过）。
- 不要顺手改无关文件（格式化整文件、改行尾、重排 import 会让 review 变难）。

## 提交信息

用 Conventional Commits 风格，**摘要一句**（英文、命令式、≤72 字符），body 写为什么：

```
<type>(<scope>): <imperative summary>

为什么这么改、有什么取舍、怎么验证的。
```

- `type`：`feat` `fix` `refactor` `test` `docs` `chore` `ci` `perf`。
- 一个提交一件事；不要把「改功能 + 改格式」混在一起。
- 不要在提交信息里贴密钥、客户信息、本机路径。
- 本仓库不 push 到 upstream 由维护者统一推送；PR 里请只保证自己的分支干净。

## 许可

提交即表示你同意以 [MIT](LICENSE) 许可贡献你的代码。第三方素材请确认其许可与本仓库兼容（见 [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md)），不可再分发的资源（例如依赖专有系统字体轮廓的图形）不要提交。
