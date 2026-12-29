# Orchestra Kit (Universal Edition) (`orchestra-kit`)

[English](README.md) · **简体中文** · `v2.4.1` · Node.js 22+ · [开源许可](LICENSE) · [商业双授权](COMMERCIAL-LICENSE.md) · [多宿主维护 SOP](CONTRIBUTING.md)

**给 Antigravity / Codex / Zcode / DeepSeekHarness 组一支 AI 交响乐团。** 主会话当指挥，把需求拆成能单独验收的任务，为每项任务匹配技能，再让多个 Agent 分头执行。你可以在宿主隔离的 **Orchestra Dispatch** 面板里实时看到谁在改代码、哪条命令失败了、哪些项目约定能留给下次使用。

> **历史 1.x 归档**：`v1.0.0`–`v1.3.0`（Antigravity 单宿主版）保留在 `release/1.x` 分支与 `v1.3.0` tag 下，沿用原 `MIT License with Commons Clause v1.0`。从 `v2.0.0-alpha.2` 起升级为 **Orchestra Kit (Universal Edition)**，采用 **`AGPL-3.0-only` + 第 7(b) 条署名条款 / 商业双授权**。

<p align="center">
  <img src="docs/images/orchestra-architecture.jpg" width="32%" alt="Orchestra Kit 的主会话指挥多个 Agent 协作" />
  <img src="docs/images/order-export-workflow.jpg" width="32%" alt="订单导出案例中的前后端分工与独立评审" />
  <img src="docs/images/dispatch-panel-preview.jpg" width="32%" alt="Orchestra Dispatch 面板示意，含任务、Agent、工具和记忆" />
</p>

## V2.4.1 实时调度面板实拍（脱敏演示数据）

<p align="center">
  <img src="docs/images/v2.4.1/03-hero-dispatch-dark-420.png" width="32%" alt="核心编排主视图：进度时间线、4 层机器人拓扑与双行工具追踪" />
  <img src="docs/images/v2.4.1/04-tokens-dark-420.png" width="32%" alt="Token 管理特写：四维窗口构成、多模型、环形图与成本归因" />
  <img src="docs/images/v2.4.1/05-memory-inbox-dark-420.png" width="32%" alt="共享记忆待整理特写：两层多维筛选、按天折叠与 BUG/设备标签" />
</p>

> 完整全景长图：[暗色 420px 全景图](docs/images/v2.4.1/01-full-panel-dark-420.png) · [亮色 820px 双列与外观抽屉全景图](docs/images/v2.4.1/02-wide-panel-light-820.png) · [全模块图文设计素材说明](docs/PANEL-V2.4.1-SHOWCASE.md)。全部截图均采用虚构工程 `acme-billing` 脱敏渲染，零个人隐私信息。

## 从一个需求看团队怎么配合

> 给订单列表加一个 CSV 导出按钮。导出结果要和当前筛选条件一致，只有具备导出权限的账号才能下载。

这项需求有一个容易漏掉的细节。页面可以隐藏按钮，但没有权限的账号直接请求接口时，服务端也要拒绝。把这条要求写进验收条件，评审 Agent 就能单独检查它。

| 阶段 | 谁来做 | 交付与验收 |
|---|---|---|
| 定义接口 | 主会话 | 约定筛选参数、CSV 列顺序、编码和权限规则，为每张任务卡指定文件与验收命令。 |
| 并行实现 | 前端 Agent | 添加导出按钮和下载处理，确认请求带上当前筛选条件。 |
| 并行实现 | 后端 Agent | 校验账号权限，按筛选条件生成 CSV，覆盖无数据和中文字段场景。 |
| 独立评审 | Reviewer | 独立核对改动，检查无权限账号直接调用接口时能否拿到数据。 |
| 集成验收 | 主会话 | 重新运行验收命令和完整检查，汇报通过项、失败项与未验证项。 |

**并行有两个前提。** 任务间的依赖已经满足，且允许修改的文件互不重叠。若前后端都要改同一份类型定义，主会话应先安排一张任务卡更新它，再让双方并行开发。只改一句文案时，主会话直接处理即可。

## 四项核心能力

### 1. 团队编排 · Bot Team

任务看板记录负责人、依赖、可修改文件和验收命令。活动任务独占各自登记的文件，看板会拒绝重叠的文件分配，并检查循环依赖。涉及权限、跨模块变更等高风险任务时，可以安排独立评审。

内置子 Agent 包括常规评审 `team-reviewer`、深度评审 `team-reviewer-deep`、联络协调 `team-liaison` 和技能路由 `team-skill-router`。如需委派给外部工具，可使用已安装并配置好的 `agy`、`codex` 或 `opencode` CLI。

### 2. 技能调度 · Skill Dispatcher

调度器扫描工作区、Antigravity 插件、共享目录和其他支持的工具目录，合并重复项，再按子任务匹配已安装的 Skill。主会话将选中的技能写进任务说明，执行者拿到任务时就知道可以用什么。

例如，本机同时装有界面开发和接口测试技能时，前端任务可以优先匹配界面开发技能，权限验证任务则可以匹配接口测试技能。实际结果取决于本机技能目录。

### 3. 实时面板 · Orchestra Dispatch（V2.4.1 八大模块 + 外观流光引擎）

| 面板区域 | 核心能力 |
|---|---|
| 顶栏与外观抽屉 | 宿主/状态/进度胶囊、四宿主左侧会话实时聚焦同步（含 `[●N]` 跨会话角标与一键自动跟随）、暗/亮双主题，以及纯 CSS 1px Mask 流光引擎（3 样式 × 6 配色、速度/币种/动效、后台零 GPU 暂停、受净化 `custom.css` 热重载与 `?safe=1` 安全模式） |
| 任务进度 | 语义状态胶囊、三段式汇总条、流光聚焦横幅、等宽序号竖向时间线步进卡、`>6` 步智能折叠与空态待命卡 |
| 机器人调度图 | `当前任务 / 本会话全部` 双作用域与双计数胶囊、跨会话活跃提示条、6 状态过滤标签、默认 4 层拓扑图（L0→L3）与列表切换、`Scheme C` 空态与历史轮次 `R#N` 降噪 |
| 工具调用追踪 | 可点击数字筛选卡（含成功率）、执行中置顶流光高亮、322px 双行无截断追踪卡（`≥5s` 慢调用琥珀预警 + 点击展开报错详情）、高频工具芯片联动与 `290px` 限高按钮 |
| 任务板 | 列式 / 列表双视图、文件租约冲突防线、前置依赖芯片与子任务进度条 |
| 技能路由 | 本地多宿主技能目录索引数量、本次任务路由命中与复用次数 |
| Token 管理（默认展开） | 上下文健康条与默认折叠的 4 项真实窗口构成明细（`100.0%`）、多模型隔离列表与 5 项来源计数；3 维环形图与 1:1 自适应趋势图（`<50%` 缓存击穿红点）；`按模型 / 按编队`、`规划 / 执行 / 审校` 徽章与分层节省（`¥ CNY ↔ $ USD`）；Codex 5h/7d 原生额度卡与本机累计条 |
| 共享记忆与 11 组图例 | `本会话 / 我的 / 待整理` 三分段（待整理含两层多维筛选、按天折叠、分页、`320px` 限高、设备分片与 `[BUG]` 标识）；内联 32 枚线性图标与 11 组深浅双主题高对比图例 |

面板使用 Antigravity 原生右侧辅助窗格，也支持在本机浏览器中独立打开。面板显示的信息来自各宿主真实会话记录和接入的事件源。完整功能拆解见 [docs/PANEL-V2.4.1-SHOWCASE.md](docs/PANEL-V2.4.1-SHOWCASE.md)。

### 4. 共享记忆 · Team Memory

把“订单 CSV 使用 UTF-8，列顺序与报表模板一致”这样的长期约定保存在本地。下次调整导出功能时，主会话可以先检索相关记录，只把这次任务用得上的内容交给执行者。

> 默认目录为 `~/.agents/memory/`，可通过 `SHARED_MEMORY_DIR` 指定其他位置。使用同一目录的 Antigravity、Claude Code、Codex、WorkBuddy、Cursor 和 Grok Bot 可读取这些 Markdown 记录。
>
> 子 Agent 将候选记录提交到 `inbox/`，正式记录由统一写入流程管理。当前用户指令和仓库规则优先于历史记忆。
>
> `SessionStart` 和 `Stop` 钩子默认启用，可配置。不要把口令、令牌、密钥或完整聊天记录写进共享记忆。

## 快速开始

准备好 Git、Node.js 22 或更高版本，以及 npm。插件本身没有第三方 npm 运行时依赖。

```bash
git clone https://github.com/vincentfung/orchestra-kit.git
cd orchestra-kit
node --version
npm run install:agy
```

安装脚本会执行检查与测试，构建插件并安装到 `~/.gemini/config/plugins/orchestra-kit/`。在 Antigravity 的插件设置里确认插件和侧边面板已启用，打开右侧 **Orchestra Dispatch** 标签。

## 试一次团队任务

在有订单列表和测试环境的项目中，把下面这段话发给主会话。可按自己的项目替换功能和验收要求。

```text
请用 Orchestra Kit 为订单列表增加 CSV 导出功能。
先确认接口约定和测试命令，列出每张任务卡负责的文件。
前端负责按钮与下载，后端负责筛选、编码和权限校验。
没有文件冲突且依赖已满足的任务可以并行。
请安排独立评审，确认无权限账号直接请求接口也无法下载。
最后由主会话运行测试，列出执行过的命令、结果和仍未验证的场景。
```

## 单独预览面板

在仓库根目录运行以下命令，打开终端打印的本地地址。地址包含访问令牌，请勿公开分享。没有会话数据时，面板会显示空状态。

```bash
npm run panel
```

## 开发与卸载

| 命令 | 用途 |
|---|---|
| `npm run check` | 执行静态检查 |
| `npm test` | 运行单元测试和集成测试 |
| `npm run build` | 生成 `dist/orchestra-kit/` 插件包 |

可在 Antigravity 设置中禁用插件，或移除 `~/.gemini/config/plugins/orchestra-kit/`。缓存位于 `~/.orchestra-kit/`，共享记忆单独保存，卸载插件会保留这些记录。

## 进一步阅读

[团队编排](skills/orchestra-kit/SKILL.md) · [技能调度](skills/skill-dispatcher/SKILL.md) · [共享记忆](skills/team-memory/SKILL.md) · [面板源码](lib/dispatch-hub/panel.html) · [架构设计](docs/DESIGN.md) · [维护 SOP](CONTRIBUTING.md)

---

作者 `vincent` · `AGPL-3.0-only`（含 Section 7(b) 源码与界面署名附加条款）或商业双授权（`LicenseRef-OrchestraKit-Commercial`）。闭源集成、去署名换皮或商业发行须另行授权，详见 [LICENSE](LICENSE)、[COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md) 与 [NOTICE](NOTICE)。
