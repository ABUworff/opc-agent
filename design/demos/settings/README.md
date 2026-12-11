# opc-agent 设置窗口 · 交互原型

独立设置窗口的高保真可点原型，对应需求 `opc-agent_设置页设计需求_v1.0.md`。
设计令牌、交互说明与状态口径见仓库根目录 `opc-agent_设置页设计令牌与交互说明_v1.0.md`。

## 打开方式

```bash
cd "$(git rev-parse --show-toplevel)"
node design/demos/_serve.js     # 然后打开 http://127.0.0.1:4599/settings/index.html
```

直接双击 `index.html` 也能看（纯静态，无构建、无依赖）。

## 文件

| 文件 | 说明 |
|---|---|
| `index.html` | 窗口外壳：自定义标题栏、左侧导航、搜索、状态胶囊 |
| `styles.css` | 设计令牌 + 全部组件样式（深浅双主题） |
| `data.js` | 14 个一级项的页面结构、控件与示例数据 |
| `app.js` | 交互层：导航、搜索、实时生效、失败回滚、抽屉、弹窗、四类状态 |
| `_shot.mjs` | Edge CDP 截图脚本，重新生成 `shots/` 里的设计稿 |
| `_check.js` | 数据自检：校验分组 / 页面 / 控件 id 不重复 |
| `_audit_spacing.mjs` | 间距审计：扫描 CSS（含逻辑属性）与 `app.js` 内联样式里的非 4 倍数 `padding / margin / gap / inset` |
| `../_serve.js` | demo 静态服务（仓库已有，根目录 design/demos） |
| `shots/` | 1080×720 高保真设计稿（深色 / 浅色 / 四类状态 / 回滚 / 搜索） |

## 重新生成设计稿

```bash
node design/demos/_serve.js &            # 先起静态服务
node design/demos/settings/_shot.mjs     # Edge headless 截图 + 巡检 + 行为测试
```

脚本一次跑完三件事：重新生成 `shots/` 里的设计稿；**全量巡检** 14 个一级项与全部二级 Tab 是否都有内容；**行为测试**整行点击、空格切换开关、搜索定位、Esc 逐层关闭。输出里的 `SWEEP-OK` / `BEHAVIOR: PASS` / `VIEWT-NAV: PASS` / `PROBLEMS:[]` 就是验收结果。

## 间距审计（4 的倍数）

```bash
node design/demos/settings/_audit_spacing.mjs
```

当前输出：`CSS_SPACING_REMAIN=1`（仅 `kbd` 的 2px 描边宽度）、`APPJS_INLINE_PX_REMAIN=1`（仅进度条 110px 宽度）——两者都不是间距。浏览器侧再复核一遍：14 个一级项所有元素的 `padding / row-gap / column-gap` 计算值 100% 是 4 的倍数（`margin: auto` 的解析值不计）。

## 演示要点

- 左侧切换：同组内高亮块滑动，跨组淡入淡出（View Transitions，减速动画可在系统里开「减少动态效果」对比）。
- 所有下拉都是自绘 popover 菜单，不再出现 Windows 原生系统菜单。
- 「智能体与组织 → 员工」可以新建（支持从模板创建）、按行删除、详情抽屉里归档。
- 「模型服务商」左侧搜索 / 添加自定义服务商 / 点条目看右侧详情，可启用停用。

- 右下角「原型工具」浮层：切 正常 / 空状态 / 加载中 / 加载失败 / 无权限；打开「模拟保存失败」后下一次保存会失败并回滚。该浮层不属于产品界面。
- 全自动办公口径：设置里没有需要你点头的审批项，只有防误删的二次确认。
- `Esc` 关闭设置窗口，`Ctrl + ,` 重新打开。
- 快捷键页可录制键位，冲突会被拒绝保存。
- API Key 只显示掩码（末四位），不落 localStorage。
