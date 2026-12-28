# 架构说明（Architecture）

本文描述 **Manju Workbench（漫剧工坊）v0.1.0 公开精简版** 的实际代码结构。内容以当前仓库代码为准；公开版不包含私有配方、私有提示词规则、真实项目数据或模型权重。

> 一句话：**FastAPI + SQLite + 单 Worker 线程** 负责计划、队列与 ComfyUI/ffmpeg 执行；**React/Vite SPA** 负责本机界面；**DSH 插件** 通过本机 HTTP 把同一套业务能力暴露成 60 个 `mw_*` 工具；**AI 助手** 是可选的 DSH 桥接层。所有组件默认只面向 `127.0.0.1` 单用户。

---

## 1. 设计原则

| 原则 | 含义 |
| --- | --- |
| 本机单用户 | 只绑定 `127.0.0.1`，无登录/无 token；不做多租户、不做公网部署。 |
| SQLite 为配置与任务真源 | 项目配置、覆盖、选择、任务、事件、版本索引、交付记录在 `data/workbench.db`（WAL）。 |
| 项目目录为产物真源 | 图片/视频/成片/配乐/工作流输出落在 `projects/<pid>/`、`exports/` 等目录；`project.json` 是可读导出与兼容层。 |
| 单 GPU 串行 | 一个 Worker 线程串行执行任务；ComfyUI 有外部任务时等待，不抢占、不并发挤显存。 |
| 不静默降级 | 缺模型/缺 ffmpeg/字幕烧录失败/尾帧提取失败等都会以结构化错误或 `warning + false` 如实上报。 |
| 旧版保留 | 资产版本、关键帧卡片图片、视频片段、成片、提示词版本、工作流运行均保留历史；覆盖/重跑需显式确认。 |
| AI 可操作但需确认 | Agent 调用生产/删除/审批等高风险接口时，未获用户授权返回 `409 E_AI_CONFIRM_REQUIRED`；授权按请求生效并写审计。 |
| 公开 starter 仅 SFW | 仓库自带 `registry/` 只含 SFW 示例配方与中性占位模型名；不附带 18+ 配方、素材或权重。 |

---

## 2. 进程与组件总览

```text
┌─────────────────────────────────────────────────────────────────────────────┐
│ 浏览器（本机）                                                                │
│   React 18 + Vite + TypeScript SPA  ── http://127.0.0.1:8780/#/...          │
│   REST /api/*  ·  SSE /api/projects/{pid}/events  ·  /media/*               │
└───────────────────────────────┬─────────────────────────────────────────────┘
                                │ HTTP（仅 loopback）
┌───────────────────────────────▼─────────────────────────────────────────────┐
│ FastAPI 应用（app/main.py，单 uvicorn 进程）                                  │
│                                                                             │
│  app/api/routes_*.py      路由、参数校验、统一 envelope、AI 确认闸门            │
│  app/core/*               业务层（不依赖 FastAPI，可单测）                      │
│    store / resolver / validator / impact / hashing                          │
│    prompts / screenplay / stages / continuity / keyframe_cards              │
│    jobs / finish / music / edit_render / workflow_import / workflow_generate│
│    canvas_doc / edit_doc / subtitle_doc / cards_doc / creative_docs         │
│    dsh_bridge / maintenance / deletion / comfy_logs                         │
│  app/adapters/comfy/*     ComfyUI HTTP client、模型发现、graph builders        │
│  app/registry/loader.py   registry 加载、缓存、fingerprint、交叉校验            │
│  app/db/conn.py           连接、WAL、迁移、事务                               │
└───────┬──────────────────────────────┬──────────────────────────────────────┘
        │ SQLite（WAL）                 │ 子进程 / HTTP
        ▼                              ▼
  data/workbench.db            ComfyUI  http://127.0.0.1:8188
  data/workflows.json          ffmpeg / ffprobe（成片、剪辑渲染、配乐混音、尾帧）
  data/workflow_runs.json      可选：tela（公开版未接入/未实现）
  projects/<pid>/...
  exports/workflows/...
        ▲
        │ 本机 HTTP 桥（可选）
┌───────┴─────────────────────────────────────────────────────────────────────┐
│ DSH Host 插件 dsh-manju-workbench（dsh-plugin/，零 npm 依赖）                  │
│   60 个 mw_* 工具 + 运行时技能 manju-workbench + AI 助手桥（收件箱/心跳）        │
│   └─ DSH sessionController（会话/模型/事件流）                                │
└─────────────────────────────────────────────────────────────────────────────┘
```

**关键事实：**

- 后端只有一个 FastAPI 进程；`app/main.py` 在 lifespan 中启动一个进程内 `Worker` 线程（`MANJU_WORKER=0` 可关闭）。
- 前端构建产物 `web/dist/` 由 FastAPI 直接托管；开发时 `vite` 把 `/api`、`/media` 代理到 `127.0.0.1:8780`。
- 工作流运行使用独立后台线程，不占用主任务队列；但它提交到同一个 ComfyUI，主 Worker 会通过 `/queue` 识别“外部占用”并等待。
- AI 助手与 DSH 插件的连接是可选的：没有 DSH 时，工坊的全部页面/API/任务仍可独立使用。

---

## 3. 目录结构

```text
manju-workbench/
├─ app/
│  ├─ main.py                 FastAPI 入口、中间件、异常处理、路由挂载、SPA 托管
│  ├─ config.py               Settings（环境变量、路径、worker/空闲清理开关）
│  ├─ errors.py               ManjuError 及子类（稳定 error code + fix + details）
│  ├─ api/                    routes_*.py + deps.py
│  ├─ core/                   业务核心（见 §4）
│  ├─ adapters/comfy/         ComfyUI client、discovery、graphs/*
│  ├─ registry/loader.py      registry 读取与校验
│  └─ db/conn.py + migrations/  SQLite 连接与 0001–0004 迁移
├─ web/                       React 18 + Vite + TypeScript SPA
├─ dsh-plugin/                DSH Host 插件（60 个 mw_* 工具 + 技能 + 测试）
├─ registry/                  SFW starter registry（示例模型名/画风/配方/模板/规则摘要）
├─ scripts/                   install / preflight / start / ensure / stop / toggle /
│                             backup / restore / doctor / validate_registry /
│                             refresh_models / 自动启动安装 等
├─ tests/                     pytest（含 FakeComfy、mini registry、fixtures）
├─ docs/                      公开文档（本目录）
├─ 启动漫剧工坊.cmd 等          Windows 启动/停止/重启/开关启动器
├─ requirements.txt / pyproject.toml
├─ .env.example.ps1           本机环境变量示例（ffmpeg 路径、ComfyUI 空闲清理等）
├─ LICENSE                    MITNC-1.0
└─ README.md / CHANGELOG.md / CONTRIBUTING.md / SECURITY.md / THIRD_PARTY_NOTICES.md
```

运行期目录（默认在仓库根，`.gitignore` 已忽略）：`data/`、`projects/`、`logs/`、`exports/`、`evidence/`。可用 `MANJU_HOME` 等环境变量重定向（见 §12）。

---

## 4. 后端模块

### 4.1 入口与配置

| 文件 | 职责 |
| --- | --- |
| `app/main.py` | 创建 FastAPI 应用；初始化目录/DB；lifespan 启动/停止 Worker（以及可选的 ComfyUI 控制台监视任务）；统一异常 JSON；`/api/health`、`/api/version`、`/api/status`；挂载全部路由；未知 `/api/*` 返回 JSON 404；托管 `web/dist` SPA。 |
| `app/config.py` | `Settings` dataclass：`MANJU_HOME`、`MANJU_HOST/PORT`、`COMFY_URL`、`FFMPEG/FFPROBE`、`DSH_URL`、`TELA_*`、`MANJU_WORKER*`、`COMFY_IDLE_FREE*` 等；派生路径（`projects_dir`、`data_dir`、`logs_dir`、`exports_dir`、`registry_dir`、`web_dist`、`db_path`）。 |
| `app/errors.py` | `ManjuError` 基类与 `ValidationError`(422)、`NotFoundError`(404)、`ConflictError`(409)、`ModelMissingError`(422)、`ComfyOfflineError`(503)、`ToolchainError`(422)。 |
| `app/api/deps.py` | 本地单用户依赖：`require_token` 是 no-op；`actor_of` 从 `X-Manju-Actor` 读取 `owner/agent/system`；`assert_human_production` / `require_human_production` 实现 AI 确认闸门。 |

### 4.2 API 层（`app/api/`）

所有路由统一 `prefix="/api"`，成功响应多为 `{"ok": true, "data": ...}`；错误为 `{"ok": false, "error": {code, message, fix?, details?}}`。路由分组与端点见 [`api-overview.md`](api-overview.md)。

| 文件 | 领域 |
| --- | --- |
| `routes_core.py` | 模型/画风/配方/模板目录；项目/集/段 CRUD；计划、preview、switch、validate；旧项目 import preview/apply；事件/SSE；manifest；doctor。 |
| `routes_jobs.py` | 资产、关键帧卡片/图片、视频片段、视频生成、continue、任务/运行、队列暂停/恢复、gate、删除、`/media/*`。 |
| `routes_prompts.py` | 原文/剧本读写、解析入段表、提示词编译/读写/lint、删除段/提示词版本。 |
| `routes_finish.py` | 成片、成片状态、交付列表/交付/删除、只读验收。 |
| `routes_music.py` | 配乐列表、方案预览、入队生成。 |
| `routes_workflows.py` | 工作流导入/生成/详情/改名/删除/权重与 LoRA 编辑/运行/取消/历史/媒体；项目内导入片段。 |
| `routes_canvas.py` / `routes_edit.py` / `routes_subtitles.py` / `routes_cards.py` | 创作工作台：无限画布、剪辑台、字幕台、悬浮卡片（读取/整份保存/局部 ops/渲染）。 |
| `routes_batch.py` | 跨项目批量取消/重试任务。 |
| `routes_knowledge.py` | 技能与经验库：扫描、读取、新建/编辑/删除（文件写回 + 备份/回收站）、批量操作、供助手引用的 `knowledge_refs`。 |
| `routes_assistant.py` | DSH 集成心跳、程序性自检、助手状态/模型/会话/消息/聊天/轮询/取消/收件箱。 |
| `routes_admin.py` | 备份列表/创建/下载、恢复、模型索引重建、助手收件箱只读视图。 |
| `routes_system.py` | `/api/comfyui/logs`（ComfyUI 控制台尾部 + history 错误；若公开版移除该 helper 则此端点可能不存在，以代码为准）。 |

### 4.3 核心业务（`app/core/`）

| 模块 | 职责 |
| --- | --- |
| `store.py` | 项目/集/段/覆盖/分支的 SQLite 操作；有效计划解析入口；`preview_switch` / `apply_switch`；`validate_project`；旧项目导入（只读源、映射、迁移、`project.v1.bak.json`）；事件、manifest、`project.json` 导出。 |
| `resolver.py` | 分层解析有效计划（见 §5）；recipe 参数随选择层生效；style/action LoRA 注入；输出 plan + 哈希。 |
| `validator.py` | 兼容/质量校验（C 规则可执行子集）；返回 errors/warns；硬错误不可 force，部分警告可 `ack_warnings`。 |
| `impact.py` | 切换影响分析：变更组 → 受影响阶段；stale 计算。 |
| `hashing.py` | 计划/请求/参考图等稳定哈希，用于幂等键与 stale 判断。 |
| `profiles.py` | 内置 profile（`red` 默认 SFW 档、`huang` 18+ 分级档占位、`custom`）、motion 默认值、系统默认值、确认阈值、语速/时长/分辨率常量。 |
| `prompts.py` | 结构化提示词编译器（ref2va/i2va/fl2va）；`<Picture N>` 与实际参考对齐；`<d>` 台词；保存版本；lint（C20 最小硬规则）；与 video continuity 对齐。 |
| `screenplay.py` | 轻量剧本/原文 → 段表解析（场景标题、角色台词、纯段落；时长按字数公式）。 |
| `stages.py` | 资产/关键帧/视频的规划与执行：构建不可变 job spec；选择参考图/首尾帧；构建 ComfyUI graph；上传参考；执行；注册产物/版本/选中；stale 标记；幂等与 `force`。 |
| `continuity.py` | 视频「接上段尾帧」：校验、执行时提取上一段尾帧、替换首帧或 `<Picture 1>`、记录结果与哈希。详见 [`video-continuity.md`](video-continuity.md)。 |
| `keyframe_cards.py` | 关键帧卡片（资料）与单图模型：卡片 CRUD、懒回填、旧图归档 `_superseded`、图片/卡片批量操作支撑。 |
| `jobs.py` | SQLite 持久队列、单 Worker、`FileLock`（`worker.lock` / `gpu.lock`）、外部占用等待、取消/重试、恢复、暂停/恢复、空闲 `/free`、心跳与失败证据。 |
| `finish.py` | 成片管线：探测 → SRT → 1x 硬字幕（含长集分块）→ 1.25× → 可选配乐混音 → 交付/验收。 |
| `music.py` | ACE-Step 1.5 配乐：剧情上下文 → 方案（tags/BPM/调式/时长/cue_sheet）→ ComfyUI 任务 → `06_music/`；成片混音的对白块 ducking 辅助。 |
| `edit_doc.py` / `edit_render.py` | 剪辑时间线文档/ops；同步 ffmpeg 渲染 `06_edit/epNN/<ts>/`（叠加字幕与卡片）。 |
| `subtitle_doc.py` / `cards_doc.py` | 字幕与悬浮卡片文档模型、校验、ops、SRT 导入导出/从段表生成。 |
| `canvas_doc.py` / `creative_docs.py` | 无限画布文档与 ops；四类创作文档的持久化与乐观版本（`creative_docs` 表）。 |
| `workflow_import.py` | ComfyUI **API 格式** 工作流导入、分析、绑定、权重/LoRA 编辑、持久化（`data/workflows.json` / `workflow_runs.json`）、后台运行与输出下载。 |
| `workflow_generate.py` | 生成新工作流：直接 API JSON 或按 recipe 复用 graph builders；不连 ComfyUI。 |
| `dsh_bridge.py` | DSH 集成状态、助手会话/消息/过程合并、收件箱、模型目录/选择、插件 HTTP 调用。 |
| `maintenance.py` | 备份/恢复（SQLite 在线 backup、ZIP 安全解压、恢复前安全备份、失败回滚）、模型索引重建、收件箱只读视图。 |
| `deletion.py` | 生成内容删除的公共路径校验与文件/artifact 清理。 |
| `comfy_logs.py` | 可选：ComfyUI 控制台捕获与结构化 history 错误（若 helper 随公开版保留）。 |
| `text.py` / `ids.py` | 文本清洗、帧数吸附（17k+5）、时长公式；ID/时间工具。 |

### 4.4 ComfyUI 适配层（`app/adapters/comfy/`）

- `client.py`：同步 ComfyUI HTTP 客户端；`/prompt`、`/queue`、`/interrupt`、`/history`、`/view`、`/upload/image`、`/object_info`、`/system_stats` 等；结构化异常分类（reject / timeout / OOM / cancelled / offline / output_missing / internal）；安全取消（只操作自己提交或显式允许的 prompt）。
- `discovery.py`：以 `GET /object_info` 与 `GET /models/<kind>` 为准，对照 registry 产出缺失/新增/缺节点报告；可写 `data/model_sync.json` 快照。
- `graphs/`：`base.py`（常量、校验、帧数/步数/分辨率约束、meta）+ 各 builder：
  - 图像：H3 Image t2i、H3 Image Edit、Qwen t2i、Qwen Edit、Moss t2i、Z-Image draft、Flux2 t2i（以及可选的 p-h3 builder）。
  - 视频：H3 single video（`ref2va` / `i2va` / `fl2va`，含 Pika / Turbo 等加速路径与可选的 corrector 节点）、RefMod、series/director、Pika 专用 builder 等。
  - 公开 starter 的 recipe 只引用其中一部分（见 `registry/`）；未提供对应模型时不会自动替换。
- 图构建不访问网络/GPU；执行阶段由 `stages.py` 上传本地参考图并提交。

### 4.5 Registry 与数据库

- `app/registry/loader.py`：读取 `registry/models_manual.json`、`styles/*.json`、`recipes/*.json`、`templates/*.json`、`rules/`、`actions/`、`recipes/_aliases.json`；计算 registry `fingerprint`；`validate_registry` 做交叉引用检查（引用不存在的 recipe/style/model、missing/deprecated 模型等，以 warnings 为主；重复 id/JSON 解析失败会抛 `RegistryError`）。
- 用户自定义 recipe/template 保存在 SQLite `templates` 表，不写回 `registry/`；导入/导出走 API。
- `app/db/conn.py` + `migrations/`：WAL 每进程每库只设置一次；写连接 `synchronous=NORMAL`；`BEGIN IMMEDIATE` 事务。迁移：`0001_init`（项目/计划/资产/关键帧/片段/任务/事件/交付等）、`0002_creative`（`creative_docs`）、`0003_keyframe_cards`（卡片与单图唯一索引）、`0004_knowledge_notes`（经验笔记）。

**主要表分组：**

| 分组 | 表 |
| --- | --- |
| 项目与计划 | `projects`、`branches`、`episodes`、`shots`、`segments`、`overrides`、`selections`、`plan_snapshots`、`templates` |
| 生成产物 | `assets`、`asset_versions`、`prompt_versions`、`keyframes`、`keyframe_links`、`keyframe_cards`、`clips`、`clip_segments`、`artifacts` |
| 任务与审计 | `runs`、`jobs`、`events`、`gate_results`、`idempotency_keys`、`agent_tasks`、`deliveries`、`settings` |
| 创作工作台 | `creative_docs`（kind = canvas/edit/subtitles/cards，含 `version`） |
| 知识库 | `knowledge_notes` |
| 迁移 | `schema_migrations` |

### 4.6 前端（`web/`）

- 技术栈：React 18、ReactDOM、TypeScript、Vite；无重型 UI 库；自研样式与组件。
- 入口：`web/src/main.tsx` → `App.tsx`（ErrorBoundary + AppProvider + 路由 + AppShell + 全局悬浮助手）。
- 路由（hash 路由）：

| 路由 | 页面 | 说明 |
| --- | --- | --- |
| `#/` | ProjectsPage | 项目列表、模板新建、导入旧项目入口、批量归档。 |
| `#/new` | NewProjectWizard | 新建向导（模板/画风/组合/18+ 闸门等）。 |
| `#/p/:pid` | OverviewPage | 阶段卡、段表、Inspector、事件、任务栏、继续生产。 |
| `#/p/:pid/combo` | ComboStudioPage | 组合与切换预览/应用/重跑。 |
| `#/p/:pid/workflows` | WorkflowsPage（项目作用域） | 项目内选用工作流并导入片段。 |
| `#/p/:pid/screenplay` | ScreenplayPage | 原文/剧本、拆段、提示词编辑/编译/lint。 |
| `#/p/:pid/assets` | AssetsPage | 资产版本、关键帧卡片/图片、参考图选择、批量操作。 |
| `#/p/:pid/video` | VideoPage | 视频生成/版本/接尾帧/批量生成/取消/重试。 |
| `#/p/:pid/finish` | FinishPage | 成片、字幕/配乐、交付、验收、任务与批量操作。 |
| `#/p/:pid/canvas` | CanvasPage | 无限画布（节点/连线/素材库/脚本节点/问 AI）。 |
| `#/p/:pid/edit` | EditPage | 视频剪辑台（素材库/时间线/预览/渲染）。 |
| `#/p/:pid/subtitles` | SubtitlePage | 字幕台 + 悬浮卡片。 |
| `#/workflows` | WorkflowsPage | 全局工作流库（导入/生成/权重与 LoRA/运行/历史）。 |
| `#/assistant` | AssistantPage | 完整 AI 助手（会话历史/模型/过程/知识引用）。 |
| `#/knowledge` | KnowledgePage | 技能与经验库（搜索/阅读/编辑/新增/删除/批量/引用到助手）。 |
| `#/settings` | SettingsPage | 连接与状态、程序性自检、模型/备份恢复/队列批量操作/助手模型等。 |

- 其他组件：`AppShell`（导航、队列状态、任务栏、项目切换）、`FloatingAssistant`（除 `#/assistant` 外全局挂载）、`BatchBar` + `useBatchSelection`（批量选择）、`KnowledgePicker`（引用技能/经验）、`ImportProjectDialog`、`SlotEditor`、`SwitchDialogs`、`ValidationList`、画布/字幕子组件等。
- 数据获取：`web/src/api/*.ts` 封装 REST；任务状态轮询与项目事件 SSE；`AppContext` 维护全局状态；`web/src/api/demoData.ts` 提供离线演示项目（`DEMO_*`），仅用于无后端时的界面预览，不写库、不触发生成。
- 构建：`cd web && npm install && npm run build` → `web/dist/`；`npm run typecheck` 仅做类型检查。

### 4.7 DSH 插件与 AI 助手桥

- 插件 `dsh-plugin/`：Host-only、零 npm 依赖（Node 内置 `fetch`/`fs`/`AbortSignal`）；`lib/index.js` 注册 60 个 `mw_*` 工具、运行时技能 `manju-workbench`、`webServer` 桥路由 `/manju-workbench/api/*`、以及向工坊的 10s 心跳与 1s 收件箱轮询。
- 工坊侧 `dsh_bridge.py` + `routes_assistant.py`：
  - 插件向 `POST /api/integrations/dsh/hello` 上报 origin、route、版本、模型目录；工坊据此判断 DSH 在线（心跳新鲜度）。
  - 工坊把助手回合写入收件箱（`settings` 表 `assistant_inbox`）；插件轮询 `GET /api/assistant/inbox` 领取，按类型处理 `chat` / `health` / `dsh_history` / `dsh_sessions` / `cancel` / `poll` / `question_answer`，通过 `POST /api/assistant/inbox/progress` 回传过程、`POST /api/assistant/inbox/result` 回传最终结果。
  - 助手会话保存在 `settings`（最多 50 个会话、240 条消息）；支持多会话、模型选择（`assistant_model`）、知识引用（`knowledge_ids` → `context.knowledge`，单条/总量截断）、实时过程（thinking/tool/text）、DSH 历史同步/导入。
  - `POST /api/health/check` 做程序性双向探针（不调用 AI、不创建会话）；`GET /api/comfyui/logs`（如保留）提供 ComfyUI 控制台/错误供助手诊断。
- 更完整的安装、配置、工具与排障见 [`dsh-plugin.md`](dsh-plugin.md) 与 [`dsh-plugin/README.md`](../dsh-plugin/README.md)。

---

## 5. 有效计划、切换与校验

### 5.1 分层解析

`resolver.resolve_plan` 以纯字典为输入，选择器优先级（高 → 低）：

```text
explicit > segment > from_segment > episode > project > branch > profile > style > recipe > system
```

展开顺序（低 → 高）：

```text
system → motion → recipe → style → profile → project → branch → episode → from_segment → segment → explicit
```

- recipe 携带的参数（如 `toolchain` / `prompt_template` / `quality_profile` / `keyframe_policy`）跟随 recipe 的选择层；在更低层选择的 recipe 参数会被丢弃（选择新 recipe 时以新 recipe 为准，仅保留同层/更高层覆盖）。
- `style` 提供推荐 image/video recipe 与尺寸；`action_loras_preset`、`style_loras` 按计划注入；`9:16` 等画幅可用竖屏 `vertical` / `size_by_aspect`。
- 输出包含 `plan_hash`、`plan` 与各层来源信息；`store.resolve_project_plan` / `resolve_segment_plan` 从 DB 组装输入。

### 5.2 校验

- `validator.validate_plan` 检查可执行规则子集：Pika 与加速互斥、加速 LoRA 最小步数、视频分辨率/帧数/尺寸、动作/RefMod/工具链/内容分级等。公开版实现 **C01–C14、C16–C18、C22、C23** 的可执行检查；`prompts.lint_prompt` 实现 **C20** 最小硬规则。其余编号在公开 starter 中不作为完整实现宣称（`registry/rules/v2_22.json` 只是摘要）。
- 硬错误不可 `force`；部分警告可 `ack_warnings`。`store.validate_project` 返回 `valid / errors / warns / needs_adult_consent` 等。
- 内容分级闸门：`content_rating`（`sfw` / `adult` / `mixed`）与 18+ 同意记录仍在代码中；公开 starter 只提供 SFW 配方。`huang` profile 仅保留 18+ 闸门语义与占位，不附对应配方。

### 5.3 切换（preview / switch）

- `POST /api/projects/{pid}/plan/preview` 只读预览：返回影响段、受影响阶段、需确认原因、ETA、生效组合摘要、`plan_hash` 等。
- `POST /api/projects/{pid}/switch`：`apply=plan` 只写覆盖/计划；`apply=rerun` 额外入队重跑受影响段（需人工确认/授权）。
- 范围：`project` / `episode` / `episode_range` / `from_segment` / `segment`。`≤3` 段可自动；`≥4` 段、全局/整集画风/分级、资产重出、RefMod、交付覆盖等需 `confirm:true`（`AUTO_CONFIRM_MAX_SEGS = 3`）。
- 并发保护：`base_revision`、`expected_plan_hash`；不一致返回 409。
- 影响与 stale：`impact.py` 把变更组映射到阶段；旧产物保留，受影响阶段标 stale（不自动重跑）；切换写 `overrides`、`selections`、`events`、`plan_snapshots`。

---

## 6. 队列、Worker 与任务生命周期

### 6.1 数据结构

- `runs`：一次“入队批次”（如批量生成 5 段视频 → 1 个 run + 5 个 job）。
- `jobs`：具体执行单元，含 `stage`（`assets` / `keyframes` / `video` / `music`）、`status`、`params_json`、`result_json`、`idempotency_key`、`comfy_prompt_id`、`cancel_requested_at`、`attempts`、`lease_*`、`heartbeat_at` 等。
- 状态：`queued → submitting → running → succeeded | failed | cancelled | interrupted`；`TERMINAL = (succeeded, failed, cancelled, interrupted)`。

### 6.2 入队与幂等

- `jobs.enqueue_run` 在一个事务中创建 run + jobs，写事件；`idempotency_key` 由阶段、计划/提示词/参考图/种子/连续性签名等组成，唯一索引防重复；`force=true` 生成新键/新版本。
- 同一批内按创建顺序（同秒用微秒级递增时间戳）执行，保证 `seg001` 先于 `seg002`，供「接上段尾帧」在同批取用。

### 6.3 Worker 循环

1. 启动时获取 `data/worker.lock`（OS 文件锁；进程崩溃自动释放；另有 `data/locks/gpu.lock`）。
2. `recover_orphaned_jobs`：把残留 `submitting/running` 标 `interrupted`（`E_INTERRUPTED`），并尽力取消这些任务记录的 ComfyUI prompt，避免“伪外部占用”。
3. 循环（默认 0.25s）：
   - 暂停时等待；
   - 检测 ComfyUI 是否有外部任务（`/queue` 的 running/pending 不属于本工坊）：有则等待，不抢占；
   - ComfyUI 离线时等待，不消耗尝试次数；
   - `claim_next`：`BEGIN IMMEDIATE` 选 `queued` 中 `priority DESC, created_at ASC` 的任务，置 `submitting`，写 lease/心跳；
   - 执行任务（见 §6.4）；
   - 空闲时按 `COMFY_IDLE_FREE*` 调用 ComfyUI `POST /free` 释放显存（默认连续空闲 60s 后首次，之后每 300s）。
4. 失败证据：`projects/<pid>/runs/<job_id>/graph.json`、`response.json`、`error.json`（以及临时文件目录）。

### 6.4 任务执行（`stages.py`）

- **资产**：按 asset 的 visual / 统一提示词构建 graph；输出到 `01_assets/<kind>/`；登记 `asset_versions`；首次自动选中，重出保留旧选中（新版本为候选）。
- **关键帧**：按卡片（`keyframe_cards`）或段入队；选择参考图（自动或 `meta.keyframe_refs` 显式顺序）；构建 Qwen Edit / H3 Image Edit / 工作流 / 兜底 t2i graph；输出 `02_keyframes/`；同一卡片只保留一张图，重抽原地替换（旧图归档 `_superseded/`）；新图按规则设为段首帧并标 stale。
- **视频**：`ref2va` / `i2va` / `fl2va`（或 `auto`/`continue` 跟随计划）；参考图/首尾帧来自已选资产与段关键帧；若开启「接上段尾帧」，执行时提取上一段当前选中视频尾帧并替换输入；输出 `04_clips/`；登记 `clips`；新版本默认选中，旧版保留；若该段/集已有视频/成片，后续阶段标 stale。
- **配乐**：`music.py` 生成 ACE-Step graph，输出 `06_music/epNN/`；旧文件保留；写 `artifacts(kind='music')` 与侧车 plan。

### 6.5 取消、重试、恢复

- **取消排队任务**：立即 `cancelled`。
- **取消运行中任务**：只置 `cancel_requested_at` 并返回“取消中”；Worker 对**自有** ComfyUI prompt 先删除 pending 或定向 `/interrupt`，反复检查 `/queue` 直到该 prompt 不再 running/pending（默认最多等 45s）；确认后落 `cancelled`。超时会落 `cancelled` 并带 warning，下一任务仍等待 ComfyUI 空闲，不重叠提交。ComfyUI 返回 `execution_interrupted` 也映射为 `cancelled` 而非 `failed`。
- **重试**：`POST /api/jobs/{jid}/retry` 以相同参数创建新 job（旧任务与产物保留）；批量重试见 `POST /api/batch/jobs/retry`。
- **项目级/全平台取消**：`POST /api/projects/{pid}/jobs/cancel`、`POST /api/batch/jobs/cancel`（`job_ids` / `project_id+all` / `all`，需 `confirm:true`）。
- **暂停/恢复**：`POST /api/queue/pause`、`/resume`；只影响新任务派发，不杀正在执行的任务。
- **启动恢复**：见 §6.3。

### 6.6 版本、选中与 stale

- 资产：`asset_versions` 多版本；`select` 切换选中版本。
- 关键帧：卡片 = 资料；`keyframes.card_id` 唯一（一张图/卡）；卡片可新增/编辑/移动/删除；图片可单独删除；段首帧用 `selections` / 段字段指向关键帧。
- 视频：`clips` 多版本；`select` 切换当前片段；删除当前片段会回退到最新剩余版本（无则清空）。
- 上游变化（换资产/关键帧/提示词/画幅/配方等）→ 受影响阶段标 stale；`/continue` 按阶段推进（资产 → 关键帧 → 视频；视频阶段按规则刷新自动编译提示词，manual 不覆盖）。

---

## 7. 提示词编译器

- 输入：有效计划（模式、画幅、风格、动作等）、已选资产（env/char/prop）、段 `meta`（`dialogue` / `speaker` / `shot` / `camera` 等）、段/卡片关键帧提示词、参考图顺序、视频连续性设置。
- 输出：`ref2va` / `i2va` / `fl2va` 的结构化文本；`<Picture N>` 与实际参考顺序严格对齐；多行台词合入单个 `<d>...</d>`；动作/镜头描述按模式与语言生成。
- 关键帧：
  - **自动推导**的提示词会附带单帧约束（只输出一张完整单幅画面、禁止分镜/拼接/时间序列等），并带首图占位。
  - **显式提交**的提示词（用户编辑 / 统一提示词 / 卡片提示词 / 保存并重抽）按最终文本原样发送，不再自动追加约束或占位；H3 编辑模式要求含 `<Picture 1>`，Qwen 编辑校验 `<imageN>` 越界。
  - 自动提示词中的 `【单帧画面】`/`【单帧输出】` 规范只作用于自动推导；编辑器显示的是实际最终文本。
- 版本：`prompt_versions` 保存 manual / m3-bridge 版本；`PUT /api/segments/{sid}/prompts` 创建新 manual 版本并设为当前；保存新版本会让旧视频/成片按规则标 stale（不自动重写已完成视频）。
- Lint：C20 最小硬规则（禁用标签 `【面板】`/`【音效】`/`【约束】`、台词/占位等基础检查）；返回 errors/warns。
- 与连续性：`compile` 会读取 `video_continuity` 设置，按实际输入调整 `<Picture N>` 说明；详见 [`video-continuity.md`](video-continuity.md)。

---

## 8. 视频「接上段尾帧」（连续性）

- 设置按段持久化在 `segments.meta_json["video_continuity"]`：`{enabled, target: first_frame|reference, updated_at}`。
- 目标必须与模式匹配：`ref2va` → `reference`（替换 `<Picture 1>`）；`i2va` / `fl2va` → `first_frame`（替换首帧；`fl2va` 的尾帧仍为本段关键帧）。
- 尾帧在**执行时**从上一段当前选中视频提取（`04_clips/_continuity/<prev_code>_<clip末8位>_last.png`），因此同批先生成的上一段也能被下一段使用；提取失败以 `E_CONTINUITY_FRAME` 让任务失败，不静默降级。
- 入队校验：第一段不能开启；上一段未就绪且不在同批 → 422；同批包含上一段 → 允许并提示。
- 上一段视频切换/删除（含回退）→ 开启接尾帧的下一段标 `video` stale（项目已有成片/交付时同时标 `finish`）。
- 幂等键包含上一段视频 identity（clip id + sha + 目标 + 模式）。
- API / UI / AI context / 测试详见 [`video-continuity.md`](video-continuity.md)。

---

## 9. 成片管线（finish）

`POST /api/projects/{pid}/finish` 为**同步**长任务（FastAPI 线程池执行；不走 jobs 队列）；同一时间由 `_FINISH_LOCK` 串行化。核心步骤：

1. **前置校验**：项目/集存在；每段有当前选中 clip 且文件存在；缺失 → 422（列出段与原因）；已有成片/交付时覆盖需 `confirm:true`（旧版保留，新时间戳目录）。
2. **探测**：ffprobe 读取每段宽高/时长/音轨/fps；画布取首段尺寸并限制（短边 ≤720、长边 ≤1280，保持比例）；按视频流时长累计时间轴。
3. **字幕**：从选中/最新提示词 `<d>…</d>` 提取台词（剥离语言/类别前缀），回退 `segment.meta.dialogue`；按标点/长度切分（单条 ≤26 字）；在每段时长内按字数比例分配时间轴；输出 UTF-8/LF SRT（块间空行、每条换行）。公开版不做 ASR/silencedetect 对齐。
4. **1x 渲染**：ffmpeg `filter_complex` 重编码为 H.264/yuv420p/24fps + AAC 32k 立体声（无音轨补静音）；硬字幕用 libass `subtitles` 滤镜（微软雅黑/SimHei，`force_style` 按画幅换算）；`subtitles=false` 或 libass/字体不可用时如实 `burned:false` + warning，不假成功。
5. **长集分块**：段数超过 `FINISH_CHUNK_SEGMENTS`（默认 40）时按块渲染（子 SRT 时间平移、逐块烧录）→ 无损 concat（失败回退重编码），避免 Windows 命令行长度限制。
6. **1.25×**：`setpts=PTS/1.25` + `atempo=1.25`，显式输出，不覆盖 1x。
7. **配乐（可选）**：`music` 指向存在音频时生成 `1x_music`（视频流 copy，保持与 1x 视频流一致）与 `1.25x_music`；按字幕 cues 合并对白块（间隔 <2.5s），块内音乐 -6dB、块外 0dB，`alimiter` 限幅；无配乐仅两档并记 `music_missing:true`。`FT-RAW` 不烧字幕/不叠卡片/不用配乐；`FT-CARDS-HARDSUB` 叠加本集悬浮卡片。
8. **输出**：`projects/<pid>/05_finish/epNN/<timestamp>/`：
   - `成片_1x.mp4`、`成片_1.25x.mp4`（有配乐时加 `成片_1x_配乐.mp4`、`成片_1.25x_配乐.mp4`）
   - `subtitles.srt`（如有台词）
   - `delivery.json`（完整报告：文件、探测、字幕、配乐、警告等）
9. **交付**：`POST /api/projects/{pid}/deliver` 写 `05_finish/deliver-manifest.json`、DB `deliveries` 记录与事件；支持指定 `delivery_id` / `ep`；删除交付会清理文件、报告与 manifest 条目（需 `confirm:true`）。
10. **只读验收**：`POST /api/projects/{pid}/finish/validate` 检查交付存在、文件完整、档位齐全、probe/格式/32k 立体声、1x 时长、1.25× 比例、配乐档、SRT 格式/时间轴/逐字/与报告一致、烧录状态、解码 0 行、`delivery.json` 一致（约 16 项）；只读不写。

`GET /api/projects/{pid}/finish` 返回可用成片/交付；`GET /api/projects/{pid}/deliveries` 返回交付历史。

---

## 10. 配乐（music）

- 入口：`GET/POST /api/projects/{pid}/music/plan`（只读方案预览，可带人工覆盖）、`POST /api/projects/{pid}/music/generate`（入队生成）、`GET /api/projects/{pid}/music`（历史）。
- 方案：从项目/集标题、段标题、notes、`meta.dialogue`、motion、画风/分级、选中 clip 时长推导英文 tags、BPM、调式、时长与 `cue_sheet`；不把整段剧本直接塞进提示词。默认纯器乐（`instrumental, no vocals`），可覆盖 tags/BPM/时长/档位/seed/lyrics 等。
- 执行：走主 jobs/worker 队列（单卡串行、外部占用等待）；使用本机 ComfyUI 的 ACE-Step 1.5 工作流（模型权重不随仓库分发）；输出 `06_music/epNN/bgm_epNN_vN_<timestamp>.<ext>`，旧文件保留，侧车 JSON 记录方案；写 `artifacts(kind='music')`。
- 已知边界：当前一次生成整集连续 BGM；`cue_sheet` 仅为方案建议，不做多 cue 分段生成再拼接；成片混音的对白块 ducking 见 §9。

---

## 11. 创作工作台

统一持久化在 `creative_docs(project_id, kind, scope, doc_json, version)`；每次写入 `version+1`；带过期 `base_version` 返回 409 `E_CONFLICT`；ops 在副本上执行，任一 op 失败整批不写（422）。

| 工作区 | kind / scope | 文档与 ops | 渲染/导出 |
| --- | --- | --- | --- |
| 无限画布 | `canvas` / `project` | `schema_version/viewport/nodes/edges`；ops：`add_node/update_node/delete_node/add_edge/update_edge/delete_edge/set_viewport`；节点类型不限制（前端未知类型按 note 显示），`delete_node` 同时删除关联边。 | 无独立渲染；节点可触发资产/关键帧/视频生成、脚本节点解析分镜、「问 AI」。 |
| 视频剪辑台 | `edit` / `ep:N` | `tracks`（单主视频轨，可扩展）、`clips`（`source/start/in/duration`）、`view`；ops：`add_clip/update_clip/move_clip/trim_clip/split_clip/delete_clip/set_view`；同轨不重叠，允许空隙。 | `POST /edit/render` 同步渲染到 `06_edit/epNN/<ts>/`：`edit_1x.mp4`、`edit_1.25x.mp4`（可选）、`subtitles.srt`、`report.json`；叠加字幕与悬浮卡片；缺口补黑场/静音；字体/字幕/卡片缺失如实 warning。 |
| 字幕台 | `subtitles` / `ep:N` | `cues`（start/end/text/speaker）+ `style`；ops：`add_cue/update_cue/delete_cue/split_cue/merge_cues/set_style/replace_cues`；从段表生成（逐字不改写）、导入/导出 SRT。 | 由成片/剪辑渲染使用；`GET /subtitles/export` 导出 SRT。 |
| 悬浮卡片 | `cards` / `ep:N` | `canvas`、`pad`、`cards`（character/scene/text；title/text/start/end/anchor/size/style/fade/visible）；ops：`add_card/update_card/delete_card/set_canvas`。 | 剪辑渲染时用 Pillow 生成透明 PNG 并用 `overlay` 叠加；成片 `FT-CARDS-HARDSUB` 也会叠加本集卡片。 |

批量选择/一键操作：`BatchBar` + `useBatchSelection` + 各页面批量动作；详见 [`batch-operations.md`](batch-operations.md)。

---

## 12. 工作流（ComfyUI API JSON）

- 导入：`POST /api/workflows/import` 只接受 **API 格式**（`{"3": {"class_type": ..., "inputs": ...}}` 或 `{"prompt": {...}}`）；画布格式（`nodes/links`）会被拒绝并给出提示。
- 分析/绑定：检测 kind（image/video）、节点、缺失自定义节点（尽力探测 `/object_info`，离线不失败）、prompt/negative/LoadImage/seed/steps/cfg/尺寸/模型/LoRA/输出节点；生成可编辑 bindings。
- 编辑：`POST /workflows/{wid}/weights` 改底模/CLIP/VAE/模型等权重字段；`POST/PATCH/DELETE /workflows/{wid}/loras...` 增删改 LoRA 并自动重连下游；`PATCH /workflows/{wid}` 改名/绑定；改动后重算 analysis 并持久化。
- 生成：`POST /api/workflows/generate` 支持直接 API JSON 或按 `recipe_id` + 覆盖参数用现有 builders 生成并重映射数字节点 id；不连 ComfyUI、不上传文件；keyframe/finish recipe 不适用（422）。
- 运行：`POST /workflows/{wid}/run` 在**独立后台线程**执行（不占主 Worker 队列），支持 prompt/negative/images/params/project_id；输出到 `exports/workflows/<wid>/<rid>/`，由 `/api/workflows/media/{rel}` 提供（路径限制在 `exports/` 内）；离线直接标 failed（`E_COMFY_OFFLINE`）；支持取消、运行历史、删除运行/工作流。
- 项目桥：`POST /api/projects/{pid}/workflows/import-clip` 把成功运行的视频输出复制进项目 `04_clips/`，创建新 clip 版本（递增、设为当前、旧版保留）并写事件；图片工作流在资产/关键帧页的生成设置里选用（映射 `image_1..N`）。
- 持久化：`data/workflows.json`、`data/workflow_runs.json`（线程锁 + 原子替换）。

---

## 13. 技能与经验库（knowledge）

- 来源：DSH 技能（默认 `~/.dsh/skills/*/SKILL.md`，可用 `MANJU_DSH_SKILLS_DIR` 覆盖）、平台文档（`<home>/docs/**/*.md`）、可选参考规范包（`<home>/../08-参考技能与规范/**/*.md`，不存在则跳过）、经验笔记（`knowledge_notes` 表）。
- 能力：搜索/按类型与来源筛选；Markdown 阅读；全部条目可新增/编辑/删除；文件来源**原位写回**（只逐行改变化的前言顶层键，保留未知键/注释/顺序；写前备份到 `data/knowledge_backups/<ts>/<root>/<rel>`；`tmp + os.replace` 原子写）；删除移入 `data/knowledge_trash/<ts>/...`（`SKILL.md` 整目录）；同正文多副本同步；批量删除/改分类/加删标签。
- 路径安全：只允许三个根内的 `.md`；分类/slug 清洗；越界/非法 slug 返回 4xx；文件被外部删除时返回 4xx 而非 500。
- 引用到助手：`knowledge_ids`（最多 8 个）→ `context.knowledge`（单条 ≤12000、总量 ≤24000 字符，超出截断并提示用详情接口取全文）；用户消息保存 `knowledge_refs` 供 UI 显示引用标签。
- 公开仓库的 `docs/` 即平台文档来源；`08-参考技能与规范` 与私有技能不随仓库分发。

---

## 14. 数据目录、备份与恢复

### 14.1 运行期目录

| 路径 | 内容 |
| --- | --- |
| `data/workbench.db` | SQLite（WAL）；配置、覆盖、任务、事件、版本、交付、知识笔记等。 |
| `data/workflows.json` / `workflow_runs.json` | 导入/生成的工作流与运行记录。 |
| `data/settings.json`（及 DB `settings` 表） | 助手会话/模型/收件箱等小状态（实现上使用 `settings` 表；`data/settings.json` 若存在会随备份）。 |
| `data/backups/` | `manju-backup-YYYYMMDD-HHMMSS.zip`（默认保留最新 10 份）。 |
| `data/worker.lock` / `data/locks/gpu.lock` | 单 Worker / GPU 锁。 |
| `data/manju.pid` | 后台启动器写入的监听进程号。 |
| `data/model_sync.json` | 可选模型发现快照。 |
| `data/knowledge_backups/`、`data/knowledge_trash/` | 知识库编辑备份与删除回收站。 |
| `projects/<pid>/project.json` | 项目可读导出（配置/覆盖/分支）。 |
| `projects/<pid>/01_assets/` | 资产图片（按 kind 子目录）。 |
| `projects/<pid>/02_keyframes/`（`_superseded/`） | 关键帧图片与归档旧图。 |
| `projects/<pid>/04_clips/`（`_continuity/`） | 视频片段与连续性尾帧。 |
| `projects/<pid>/05_finish/epNN/<ts>/` | 成片、SRT、`delivery.json`；`05_finish/deliver-manifest.json`。 |
| `projects/<pid>/06_edit/epNN/<ts>/` | 剪辑渲染输出。 |
| `projects/<pid>/06_music/epNN/` | 配乐音频与侧车 JSON。 |
| `projects/<pid>/runs/<job_id>/` | 失败/执行证据（graph/response/error）。 |
| `projects/<pid>/logs/` | 项目日志。 |
| `exports/workflows/<wid>/<rid>/` | 工作流运行输出。 |
| `logs/` | `app.out.log`、`app.err.log`、可选 `comfyui-console.log` 等。 |
| `registry/` | 只读配置（用户可改；由仓库 starter 初始化）。 |

### 14.2 备份

- 脚本：`scripts/backup.ps1`（`-Keep N`）；API：`POST /api/admin/backup`；界面：设置页备份区。
- 内容：SQLite 在线 backup API 生成的 DB 快照 + `projects/` + `registry/` + `data/settings.json` + `.env.ps1`（存在时）+ `backup-meta.json`。
- 写入：临时 ZIP → 原子替换；保留最新 N 份（API 默认 10）。

### 14.3 恢复

- 脚本：`scripts/restore.ps1 -List` / `-Zip <path>`（服务运行时需 `-Force` 先停服）；API：`POST /api/admin/restore`（`{name?, confirm:true}`；需人工确认；有活动任务/助手回合/待处理收件箱时返回 409 `E_BUSY`）。
- 安全措施：备份文件名白名单 `manju-backup-*.zip`；ZIP 成员路径校验（拒绝 `..`、绝对路径、反斜杠、盘符、符号链接）；先完整解压到临时目录并校验 DB；恢复前自动生成安全备份；DB 用 backup API 恢复；目录交换失败时回滚（DB + 已交换目录）；恢复后重载 registry。
- 备份含本机设置/路径（如 `.env.ps1`）与项目数据，请按私有数据保管。

---

## 15. 测试与验证

- `tests/`：pytest；`tests/conftest.py` 使用临时 `MANJU_HOME`、mini registry（`tests/helpers/mini_registry.py`）与 `MANJU_WORKER=0`，不触碰真实 8188/数据；`tests/fake_comfy.py` 提供 FakeComfy（随机/指定端口），用于 M2/M3 全链与 graph 测试；`tests/graph/` 覆盖各 graph builder；`tests/fixtures/` 提供迁移样本与期望。
- 成片/剪辑渲染相关测试需要本机 `ffmpeg`/`ffprobe`（PATH 或 `FFMPEG`/`FFPROBE`）；否则相关用例会 skip/fail（以测试代码为准）。
- 插件测试：`dsh-plugin/test/mock-ctx.test.mjs`（mock ctx + mock fetch；`--real` 可对运行中的 8780 做只读冒烟；不随 CI 默认执行）。
- 运行命令与更多说明见 [`CONTRIBUTING.md`](../CONTRIBUTING.md) 与 [`README.md`](../README.md)。公开版测试集已精简；不在此宣称具体数量。

---

## 16. 已知边界（如实）

- **本地单用户**：无登录/鉴权/权限模型；不要暴露到局域网或公网。
- **单 Worker / 单 GPU**：任务串行；外部占用时等待；`finish` 与 `edit/render` 为同步请求，长片耗时较长（前端/工具预算有限）。
- **tela**：公开版不提供 tela 配方与执行路径（相关参数/校验可能保留为可选占位）；可运行路径为 ComfyUI + ffmpeg。
- **配乐**：整集连续 BGM；无多 cue 分段拼接/ASR 人声校验/片头片尾自动化。
- **字幕**：按段时长与字数比例分配，不做 ASR/静音检测对齐；`1.25×` 由已烧录 1x 整条加速，不单独生成 1.25× SRT。
- **工作流**：仅支持 API JSON；不执行画布格式；工作流运行使用独立线程，与主队列共享 ComfyUI（主队列会等待外部占用）；图片工作流需在资产/关键帧生成设置中选用，项目工作流页只导入视频片段。
- **知识库**：文件来源编辑会真实修改本机文件（DSH 技能/文档/可选参考包）；删除进回收站但不会自动恢复。
- **公开 starter**：仅 SFW 示例；模型名是占位，需用户改成自己的本机文件名；四视图不随仓库分发（`fourview_status=missing`，前端使用占位/演示图）；不包含私有提示词规则/动作库全量/18+ 配方。
- **AI 助手**：依赖 DSH 0.3.0-rc.1+ 与插件；无 DSH 时页面仍可用但助手不可用；模型切换/会话历史依赖 DSH 能力；助手调用高风险接口需用户确认。
- **平台**：Windows 脚本为一等公民（计划任务/启动器）；非 Windows 可手动运行后端，但不提供等价后台服务脚本。
- **未包含**：模型权重、ComfyUI、ffmpeg、四视图参考图、私有项目/日志/截图、云同步/多用户/社区/版权发行。
