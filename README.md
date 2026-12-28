# 漫剧工坊 · Manju Workbench

> **本地、单用户、仅监听 127.0.0.1 的 AI 漫剧 / 短剧生产工作台**：FastAPI + SQLite + 单 Worker + React/Vite SPA + ComfyUI（8188）+ ffmpeg，并通过可选的 **DeepSeek Harness（DSH）插件**把同一套业务能力暴露为 60 个 `mw_*` 工具。

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](LICENSE)

> **English summary**: Manju Workbench is a local-first, single-user AI comic-drama production workbench (FastAPI/SQLite/React + ComfyUI + ffmpeg) with an optional DeepSeek Harness plugin. It ships a small **SFW starter registry** (neutral example model names); model weights, private recipes/prompt rules, user projects and media are **not** included. Licensed under **MIT + NO CLAUDE (MITNC-1.0)** — see [License](#license).

---

## 这是什么

Manju Workbench 把「小说/剧本 → 分镜与提示词 → 资产定妆 → 关键帧 → 视频 → 成片/字幕/配乐 → 交付」串成一条可恢复的本机生产流水线：

- **网页工作台**（`http://127.0.0.1:8780`）：项目列表与新建向导、总览、Combo Studio、剧本与分镜、资产与关键帧、视频与时间线、成片与运行、设置、创作工作台（无限画布 / 视频剪辑台 / 字幕台 / 悬浮卡片）。
- **HTTP API**：项目、计划/切换、提示词、资产/关键帧/视频入队、任务/队列/取消/重试、成片与交付、工作流、知识库、AI 助手桥接等（见 [docs/api-overview.md](docs/api-overview.md)）。
- **DSH 插件**（`dsh-plugin/`）：Host-only 插件，提供 **60 个 `mw_*` 工具** + `manju-workbench` 运行时技能；任意 DSH 会话可驱动工坊，工坊内 AI 助手也通过它桥接。可选安装，不装也能独立运行工坊。
- **执行层**：ComfyUI（图/关键帧/视频）+ ffmpeg（成片/硬字幕/1.25×/配乐/交付）。模型权重与 ComfyUI 不随仓库分发。

---

## AI 助手：作用与权限（重点）

> **定位**：AI 助手是可选的、**本地单用户**的“操作代理”——它能读工坊状态、写剧本/提示词、调计划、驱动生产与创作台；但它**不是管理员**，生产/审核/删除/恢复等人工专属动作默认被闸门拦住，必须由用户**逐次明确授权**（`ai_confirm`），且每次代执行都会写审计记录。

### 它能做什么

- 通过 DSH 插件（`dsh-plugin/`）拿到 **60 个 `mw_*` 工具** + `manju-workbench` 技能；工坊内的 **AI 助手 / 悬浮助手**与任意 DSH 会话共用这套能力，另有 `mw_api_request` 可调用任意工坊 `/api/` 相对接口。
- **只读/分析**：项目、计划、段表、资产/关键帧/视频/成片、任务/队列、工作流、画布/剪辑/字幕/卡片、知识库、体检/日志；可读取上下文（当前项目/页面/当前视频段、已开启的「接上段尾帧」摘要、引用的知识正文）。
- **内容编辑**：新建/更新项目、原文与剧本解析、提示词编译/编辑、标题/备注等描述性修改、模板/工作流导入与参数编辑。
- **计划/生产/交付（需授权）**：切换计划（`apply=rerun`）、入队资产/关键帧/视频/配乐、续跑、成片、交付、剪辑渲染、工作流运行、重试、版本选择/回退、gate 确认、段审批/完成、删除生成内容、恢复备份等。
- **安全方向不受限**：暂停/恢复队列、取消任务允许 agent 直接执行，避免失控。

### 权限边界（务必理解）

| 项目 | 规则 |
|---|---|
| **部署边界** | 工坊只监听 `127.0.0.1:8780`、无登录/无 token；任何能访问该端口的本机进程都有平台权限。AI 不是额外安全隔离层；**不要暴露 8780 到公网/局域网**。 |
| **调用者身份** | `owner`（浏览器 UI/人工）、`agent`（AI/DSH 插件）、`system`（内部）；插件写请求带 `X-Manju-Actor: agent` 供审计。 |
| **`ai_confirm`（AI 执行授权）** | 仅 agent 需要、**逐请求生效、不持久化**。未获用户明确“确认授权 AI 执行”就调用生产/审核/删除类动作，服务端返回 `409 E_AI_CONFIRM_REQUIRED`，不会执行。`system` 即使带标记也不能绕过；owner 正常 UI 操作不受影响。 |
| **`confirm`（业务确认）** | 与调用者无关的业务风险确认：>3 个资产/关键帧/视频、覆盖已有成片、删除生成内容等。**`ai_confirm` 不能替代 `confirm`**，反之亦然。 |
| **`adult_consent`（18+ 同意）** | 独立的合规闸门：18+ 项目创建/切换/导入/生成需对应同意参数；公开 starter 仅含 SFW 配方。 |
| **审计** | 每次带授权代执行会写 `events` 的 `ai_confirm.used` 事件 + 日志（`agent_task` / method / path / `authorized_by=user`），不可静默绕过。 |
| **上下文与隐私** | 助手对话与上下文会发送到你在 DSH 中配置的模型提供方（可能是云端）；不要在对话中粘贴密钥、token、未脱敏隐私或不应外发的素材。`mw_api_request` 只允许工坊相对 `/api/` 路径，禁止外域/协议/路径穿越。 |
| **人工责任** | 最终验收、审批与合规责任仍由用户承担；18+ 内容必须由用户本人确认。助手可以代执行，但不替代人工判断。 |
| **如何收权/关闭** | 不安装或卸载 `dsh-manju-workbench` 插件、停用助手、保持 8780 仅本机、在 DSH 侧管理模型凭据；工坊仍可独立在浏览器使用。 |

**推荐流程**：先让助手只读/预览 → 说明对象、数量与影响 → 用户明确说“确认授权 AI 执行” → 助手带 `ai_confirm:true`（必要时同时 `confirm:true`/`adult_consent`）执行 → 轮询真实结果并汇报 → 人工验收。详细说明、受控动作清单、错误码与示例见 **[docs/ai-assistant.md](docs/ai-assistant.md)**。

---

### 核心能力

- **计划与校验**：分层解析有效计划（profile → recipe → style → 项目/集/段覆盖/显式），切换前预览影响与校验；可运行的 C 规则（Pika 互斥、步数、分辨率、模型可用性、内容分级等）。
- **提示词**：自动编译 + 手工编辑 + lint；参考图/占位符 `<Picture N>` 与实际上传入参对齐；视频「接上段尾帧」会在编译时同步描述。
- **资产与关键帧**：资产多版本与选中；关键帧卡片（一卡一图）与图片双套 CRUD、批量选择/移动/生成/删除。
- **视频与续接**：`ref2va` / `i2va` / `fl2va`；**接上段尾帧（video continuity）**：按段选择提取上一段选中视频最后一帧，替换为本段首帧或最优先参考图 `<Picture 1>`；同批生成按顺序执行，版本切换/删除会使下游段标待重跑。详见 [docs/video-continuity.md](docs/video-continuity.md)。
- **队列与任务**：SQLite 持久队列、单 Worker、ComfyUI 空闲释放、外部占用等待、协作式取消、重试、同批 FIFO 顺序与幂等键。
- **成片与交付**：硬字幕、悬浮卡片、1.25×、配乐、多档输出、校验与交付清单（需 ffmpeg/ffprobe）。
- **创作工作台**：无限画布节点/连线、视频剪辑台时间线、字幕台与悬浮卡片。
- **AI 助手**：通过 DSH 插件桥接；支持会话/历史、模型选择、实时过程、上下文注入（如 `video_continuity` 状态），以及在工坊内直接回答 DSH 的 `ask_user_question` 提问并自动继续。
- **批量操作**：多页面的多选 + 一键批量生成/取消/重试/删除/设置。
- **知识库 / 技能经验**：平台经验笔记、DSH 技能与可选参考文档的索引、编辑与回收站。
- **运维**：备份/恢复（SQLite 在线备份 API）、体检、静默启动/停止/重启（Windows 任务计划）。

> 公开版是**精简公开版**：保留完整程序与核心测试，但**不包含**私有配方、私有提示词规则、真实模型/18+ 配方、用户项目/数据/日志、演示截图或第三方四视图素材。详见 [开源范围与脱敏](#开源范围与脱敏)。

---

## 界面预览（演示模式）

以下截图使用公开版前端在**离线演示模式**（`web/dist` 静态托管、无后端）下生成，数据来自 `web/src/api/demoData.ts` 的 SFW 演示项目；四视图为原创中性占位图，界面中的「演示」/「E_DEMO」徽标表示当前未连接后端。真实使用时启动后端并配置 registry 即可获得完整数据。

| 项目列表 | 项目总览 |
|---|---|
| ![项目列表](docs/screenshots/manju-home.png) | ![项目总览](docs/screenshots/manju-overview.png) |

| Combo Studio（计划/校验/影响预览） | 新建项目向导 |
|---|---|
| ![Combo Studio](docs/screenshots/manju-combo.png) | ![新建项目向导](docs/screenshots/manju-new-project.png) |

> 截图未包含真实用户项目、私有配方、真实模型名、私有截图或第三方四视图素材；详见 [docs/screenshots/README.md](docs/screenshots/README.md)。

---

## 架构速览

```text
┌──────────────────────────── 浏览器 (127.0.0.1:8780) ───────────────────────────┐
│  React 18 + TypeScript + Vite SPA (web/src，构建到 web/dist)                     │
│  项目 / Combo / 剧本 / 资产与关键帧 / 视频与时间线 / 成片 / 设置 / 创作工作台      │
└───────────────────────────────────┬─────────────────────────────────────────────┘
                                    │ 同源 /api/*（本地免鉴权，仅 loopback）
┌───────────────────────────────────▼─────────────────────────────────────────────┐
│  FastAPI (app/main.py + app/api/routes_*.py)                                     │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐  ┌──────────────────────┐  │
│  │ registry     │  │ resolver /   │  │ stages /     │  │ finish / subtitles / │  │
│  │ loader       │  │ validator    │  │ jobs worker  │  │ cards / edit / canvas│  │
│  └──────────────┘  └──────────────┘  └──────┬───────┘  └──────────────────────┘  │
│  SQLite (data/workbench.db) · 文件产物 (projects/<pid>/…) · 事件/任务/版本/交付   │
└───────────────────────┬──────────────────────────────┬────────────────────────────┘
                        │ HTTP (127.0.0.1:8188)        │ subprocess
                 ┌──────▼──────┐                ┌──────▼──────┐
                 │  ComfyUI    │                │ ffmpeg/     │
                 │  (图/关键帧/ │                │ ffprobe     │
                 │   视频)      │                │ (成片/字幕)  │
                 └─────────────┘                └─────────────┘
                        ▲
                        │ 可选：DSH Host 插件（dsh-plugin/，60 个 mw_* 工具 + 技能）
                        │ 及 DSH 会话 / 工坊内 AI 助手（桥接 inbox）
                 ┌──────┴──────┐
                 │ DeepSeek    │
                 │ Harness     │
                 └─────────────┘
```

更细的模块、数据表、队列与图构建说明见 [docs/architecture.md](docs/architecture.md)。

---

## 快速开始（Windows 10/11）

### 1. 前置条件

| 依赖 | 说明 |
|---|---|
| Python 3.10+ | 建议 3.11/3.12/3.13；安装脚本会创建 `.venv` |
| Node.js 18+ / npm | 构建前端（React + Vite），仅构建期需要 |
| ComfyUI | 默认 `http://127.0.0.1:8188`；需按 [registry/README.md](registry/README.md) 配置模型与 recipe |
| ffmpeg / ffprobe | 成片、硬字幕、1.25×、配乐与交付需要；建议 GPL 构建并带 `libass`，在 `PATH` 或 `.env.ps1` 中配置 |
| Windows PowerShell 5.1+ | 脚本在 Windows PowerShell 5.1 下可用；如有 PowerShell 7（`pwsh`）更佳 |
| DSH（可选） | 仅 AI 助手与 `mw_*` 工具需要；工坊本身可独立运行 |

> **模型权重、ComfyUI、DSH、ffmpeg 均不随本仓库分发。** 公开 starter 使用中性示例模型名；首次运行前必须把它们改成你本机 ComfyUI 的真实文件名。

### 2. 安装与启动

```powershell
# 1) 安装：创建 .venv、安装依赖、初始化目录/DB、构建前端（幂等）
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1

# 2) 体检（不写盘、不占 GPU；ComfyUI 离线不会让脚本失败）
powershell -ExecutionPolicy Bypass -File .\scripts\preflight.ps1
.\.venv\Scripts\python.exe .\scripts\validate_registry.py

# 3) 配置本机路径（可选；复制模板后按需编辑）
Copy-Item .\.env.example.ps1 .\.env.ps1
#   - FFMPEG / FFPROBE：ffmpeg/ffprobe 路径
#   - COMFY_URL / COMFY_ROOT：ComfyUI 地址与根目录（模型索引刷新用）
#   - TELA_*：可选，公开版未提供 tela 配方/执行路径

# 4) 启动 / 重启 / 停止（Windows 任务计划静默运行）
powershell -ExecutionPolicy Bypass -File .\scripts\ensure.ps1
# 或双击：启动漫剧工坊.cmd / 重启漫剧工坊.cmd / 停止漫剧工坊.cmd / 漫剧工坊开关.cmd
```

打开 `http://127.0.0.1:8780`。首次启动后：

1. 在「设置 / 运行体检」确认 registry、ComfyUI、ffmpeg、磁盘与 DB 状态。
2. 按 [registry/README.md](registry/README.md) 将 `registry/models_manual.json` 与 `registry/recipes/*.json` 中的示例模型名改成本机实际文件名。
3. 先跑一个小项目（1 集 1–2 段）验证 资产 → 关键帧 → 视频 → 成片 全链，再批量生产。

### 3. 非 Windows / 手动运行

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate   |  Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt
python -c "from app.config import get_settings; get_settings().ensure_dirs()"
cd web && npm install && npm run build && cd ..
python -m app.main                 # 默认监听 127.0.0.1:8780
```

说明：公开仓库的启动/备份/静默运行脚本以 **Windows PowerShell** 为主；Linux/macOS 可手动运行 Python + 前端构建，备份/恢复与静默任务计划需要自行适配。

### 4. 安装 DSH 插件（可选）

推荐在 DSH 会话里使用官方插件管理器：

```text
plugin_manager action=install_bundle target="<本仓库 dsh-plugin 目录的绝对路径>"
```

或 DSH 设置 → 插件 → Add plugin 选择 `dsh-plugin/`。安装后新会话可见 `mw_*` 工具与 `manju-workbench` 技能。详细安装、回滚、60 个工具清单与排障见 [dsh-plugin/README.md](dsh-plugin/README.md) 与 [docs/dsh-plugin.md](docs/dsh-plugin.md)。

插件默认连接 `http://127.0.0.1:8780`；`cordis.patch.yml` 的 `workspacePath` 默认为空。工坊无鉴权、仅本机；**不要**把 8780 暴露到公网/局域网。

---

## 使用流程（简版）

1. **新建/导入项目**：新建向导选画风与模板；或导入旧项目目录（先预览、再 apply）。
2. **剧本与分镜**：粘贴原文 → 解析/导入段表 → 自动/手动编译提示词 → 编辑与 lint。
3. **资产与关键帧**：创建角色/场景/道具资产并生成定妆；生成关键帧并设为段首帧（支持参考图选择与排序）。
4. **视频**：按段或批量入队；需要画面衔接时开启「接上段尾帧」（见 [docs/video-continuity.md](docs/video-continuity.md)）。
5. **成片与交付**：选择模板（硬字幕/卡片/1.25×/配乐/RAW）→ 校验 → 交付；可回退视频版本并重跑。
6. **AI 助手（可选）**：通过 DSH 插件让助手读取当前上下文、操作项目与任务；生产/删除动作有确认闸门。

---

## Registry 与配置

- 公开仓库自带 **SFW starter registry**：8 个 SFW 画风、4 个项目模板、14 个 recipe、5 条规则摘要、16 个示例模型/LoRA 条目（中性文件名）。
- **不附带**：模型权重、四视图参考图、私有提示词规则、18+ 配方/模型。`fourview_status` 为 `missing`，前端演示模式使用原创中性占位图。
- 自定义方式与字段说明见 [registry/README.md](registry/README.md) 与 [docs/registry.md](docs/registry.md)。
- 内容分级：后端保留通用 `content_rating`（`sfw` / `adult` / `mixed`）与 18+ 确认闸门；公开 starter 仅含 SFW 配置。如自行添加 18+ 配方/模型，需自行确保素材与模型许可合法，并遵守当地法律与托管平台规则。

---

## 测试

公开仓库包含精简后的 hermetic 测试（约 238 项，使用临时目录、FakeComfy 与中性 fixture，不依赖真实 GPU/私有项目）：

```powershell
$env:FFMPEG  = "C:\path\to\ffmpeg.exe"   # 成片测试需要；或确保 ffmpeg/ffprobe 在 PATH
$env:FFPROBE = "C:\path\to\ffprobe.exe"
.\.venv\Scripts\python.exe -m pytest tests -q
```

- 覆盖：核心 API/存储、计划解析与校验、提示词、关键帧、任务/队列/取消、视频续接、成片/字幕/剪辑/画布、知识库、AI 助手桥接、FakeComfy 图/视频链、备份恢复等。
- 不依赖真实 8188 或 GPU；FakeComfy 在随机本地端口运行。
- 插件测试：`dsh-plugin/` 下见 [dsh-plugin/README.md](dsh-plugin/README.md)（Node mock 测试；`--real` 需本机 8780 在线，否则跳过）。
- 详细测试矩阵与运行结果见 [CHANGELOG.md](CHANGELOG.md) 与各 docs。

---

## 开源范围与脱敏

本仓库是经过脱敏的**精简公开版**，包含：

- ✅ 平台程序：`app/`、`web/`（源码 + 中性演示占位图）、`scripts/`、`registry/`（SFW starter）、`tests/`（精简 hermetic 测试）、`docs/`。
- ✅ DSH 插件：`dsh-plugin/`（60 个 `mw_*` 工具 + 技能 + 安装辅助，已脱敏）。
- ✅ 公开文档与 MITNC-1.0 许可证。

不包含：

- ❌ 模型权重、ComfyUI 本体、ffmpeg/ffprobe 二进制、tela 二进制；
- ❌ 私有配方/私有提示词规则、18+ 配方与模型名、四视图参考图素材；
- ❌ 真实用户项目、数据库、日志、生成产物、DSH 会话/凭据、演示截图；
- ❌ 任何 token、密码、API key、个人邮箱/电话或机器专属绝对路径。

## License

本项目采用 **MIT + NO CLAUDE License（MITNC-1.0）**：

- 免费用于个人/商业/修改/分发/再许可（除被排除方外），保留版权与许可声明即可；
- **Anthropic, PBC 及其关联方/代理/自动化系统**被明确排除在授权之外（详见 [LICENSE](LICENSE) 第 2 节）；
- 这是一份 **source-available** 许可证，**不是 OSI 认证的开源许可证**；上游 `the-shop/mitnc` 已冻结 MITNC-1.0 并提供 MITNC-1.1，本项目按用户要求采用 **MITNC-1.0**；
- 第三方组件（DSH、ComfyUI、ffmpeg、Python/Node 依赖、模型/LoRA 等）保留各自许可证，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

Copyright (c) 2026 liaoyexian。分发衍生作品时请保留 [LICENSE](LICENSE) 全文与第 2 节。

---

## 安全与已知限制

- **仅本机**：默认只绑定 `127.0.0.1`；**无鉴权**（单用户本机模式）。**切勿**暴露到公网、局域网或反向代理后开放访问。
- **不要提交数据**：`data/`、`projects/`、`logs/`、`exports/`、`evidence/`、`.env.ps1`、`.venv/`、`web/node_modules/`、`web/dist/` 均已 gitignore；token/凭据不应进入仓库。
- **公开版限制**：不提供 tela 执行路径；仅 Windows 脚本；一对一/长片/多机并发未作为公开版目标；模型可用性与许可需自行确认；成片需要 ffmpeg 带 libass。
- **删除操作**：删除生成产物/版本/项目等接口有确认与路径校验；备份/恢复会替换 `projects`/`registry`，请先阅读 [SECURITY.md](SECURITY.md)。
- 报告安全问题请按 [SECURITY.md](SECURITY.md) 私下联系维护者，不要在公开 issue 中粘贴敏感数据。

---

## 文档

| 文档 | 内容 |
|---|---|
| [docs/ai-assistant.md](docs/ai-assistant.md) | **AI 助手作用与权限**：能力、`ai_confirm`/`confirm`/`adult_consent` 闸门、受控动作清单、审计、隐私与关闭方式 |
| [docs/architecture.md](docs/architecture.md) | 后端模块、数据库、队列/Worker、图构建、前端、插件、AI 助手、数据流 |
| [docs/registry.md](docs/registry.md) | starter registry 结构、模型/配方/模板/画风自定义、校验 |
| [docs/video-continuity.md](docs/video-continuity.md) | 接上段尾帧：UI、API、执行语义、提示词对齐、测试 |
| [docs/batch-operations.md](docs/batch-operations.md) | 批量操作约定、关键帧卡片模型、取消/占用状态 |
| [docs/api-overview.md](docs/api-overview.md) | API 分组、端点、错误结构、关键流程 |
| [docs/dsh-plugin.md](docs/dsh-plugin.md) | DSH 插件精简指南 |
| [dsh-plugin/README.md](dsh-plugin/README.md) | 插件安装、60 个工具清单、示例、排障、回滚 |
| [web/README.md](web/README.md) | 前端结构、开发/构建、演示模式与占位图 |
| [registry/README.md](registry/README.md) | starter registry 清单与快速自定义步骤 |
| [CHANGELOG.md](CHANGELOG.md) | 公开版变更记录 |
| [CONTRIBUTING.md](CONTRIBUTING.md) | 贡献流程、开发与测试约定 |
| [SECURITY.md](SECURITY.md) | 本地安全模型、漏洞报告、备份/恢复注意 |
| [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) | 第三方组件与许可说明 |

---

## 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai) 与 DSH 插件生态（Host 工具/技能/会话桥接）；
- [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 与相关模型/LoRA 社区作者；
- [FFmpeg](https://ffmpeg.org/)；
- [MIT + NO CLAUDE (MITNC)](https://github.com/the-shop/mitnc) 许可证作者。

本项目与上述组织/作者无隶属或背书关系；模型/插件/第三方代码的使用请遵守各自许可。
