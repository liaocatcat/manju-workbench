# 漫剧工坊前端（web/）

> React 18 + TypeScript + Vite 单页应用，用于 AI 漫剧 / 短剧的生产工作台：项目、画风、组合、剧本分镜、资产、关键帧、视频、成片、字幕、剪辑、画布与 AI 助手。
> 生产构建由 FastAPI 在 `/` 托管 `web/dist`，同源访问 `/api/*`；本目录只包含前端代码与演示占位资源。公开 starter registry（`../registry/`）提供 SFW 示例配置，模型权重不随仓库分发。

## 快速开始

环境：Node.js 18+、npm。

```bash
cd web

npm install            # 仅 react/react-dom + vite/typescript，无重型 UI 库
npm run dev            # Vite 5173；/api、/media 代理到 http://127.0.0.1:8780
npm run typecheck      # tsc --noEmit
npm run build          # tsc --noEmit && vite build → dist/
npm run preview        # 本地预览 dist
```

- `web/node_modules/`、`web/dist/` 已在根 `.gitignore` 中忽略，不要提交。
- 后端未启动也可构建；直接打开页面时前端会自动降级为**演示模式**并明确标注。
- 后端（默认 `127.0.0.1:8780`）启动后，访问 `http://127.0.0.1:8780/` 即可使用同一份 `dist`。
- 本应用按**本地单用户、免鉴权**设计：前端不要求 token，也不发送 `X-Manju-Token`；兼容 `?token=` 并在打开时清理旧 localStorage 残留。后端仅监听本机，请勿暴露到公网。

## 技术栈与约定

- **React 18 + TypeScript 5.6 + Vite 5**；状态以 Context + 组件内状态为主，无 Redux 等重型依赖。
- **样式**：原生 CSS + CSS 变量（`src/styles/tokens.css` 定义亮/暗主题），无 CSS 框架。
- **路由**：Hash 路由（`#/...`），无需服务端路由配合；`src/lib/router.ts`。
- **API 客户端**：`src/api/client.ts` 统一解包 `{ok:true,data}` / `{ok:false,error:{code,message,fix,details}}`，并归一化网络/HTTP/超时错误为 `ApiError`。
- **开发代理**：`vite.config.ts` 将 `/api`、`/media` 代理到 `http://127.0.0.1:8780`；生产环境同源，无需代理。
- **媒体地址**：`mediaUrl()` / `mediaPath()` 把后端返回的路径转为 `/api/media/<rel>`。
- **实时事件**：`GET /api/events?project=<pid>`（SSE；`?sse=0` 可关闭）。
- **API 基址**：同源相对路径 `/api`，无独立环境变量；如需改后端地址，改 `vite.config.ts` 的 proxy 或由反向代理转发。

## 演示 / 离线模式

- **触发**：`/api/projects`、registry 或计划接口发生网络错误 / 真正 5xx 时，页面自动使用 `src/api/demoData.ts` 的本地数据，并在页首显示「演示模式 · 本地数据」；顶栏/侧栏/卡片带「演示」徽章。
- **3 个 SFW 演示项目**：
  - `p_dusk_archive` 暮色档案：7 段、1 集；`seg04` 含旧段覆盖（TURBO + Pika）→ Combo Studio 打开即演示 **C01 拦截 → 一键修复 / 迁移向导 → 影响 → 应用并重跑 / 只改计划 → 另存/我的组合** 全链路。
  - `p_rainy_store` 雨夜便利店：0 段 → 总览空态引导。
  - `p_tide_letter` 潮汐来信：2 集 12 段全部完成。
- **写操作绝不假成功**：演示模式下应用/只改计划只在浏览器本地模拟，并明确提示未调用后端、不落盘；真实项目上的生成/重跑/成片/交付/取消/重试均走真实 API，失败展示 `code/message/fix`。
- **与公开 starter registry 对齐**：8 个 SFW 画风（`real_a`、`real_b`、`d25_a`–`d25_e`、`anime`）、4 个示例项目模板（`T-PROJ-REAL-A-DRAMA`、`T-PROJ-25DC-SUSPENSE`、`T-PROJ-ACTION-H3`、`T-PROJ-25DE-STYLE`）、14 个示例 recipe（图像/关键帧/视频/成片）与示例模型登记；演示数据不包含 18+ 配方或私有模型名。
- **演示四视图占位图**：`public/demo/fourviews/<style>.jpg` 与 `<style>-sm.jpg`（共 16 张，约 286 KB）。它们是**原创中性渐变 + 四宫格占位图**（风格代码 + 风格名 + 「占位图」标注），不是真实画风参考图，不含人物、照片或第三方素材。
  - 重新生成：`python scripts/gen_demo_placeholders.py`（仅依赖 Pillow，无需任何私有素材）。
  - 真实模式优先使用后端 `fourview_urls`（`/api/styles/{id}/fourview/{idx}`）；公开 starter registry 默认不附带真实四视图素材，可按需自行补充。

## API 对接摘要

统一 envelope：`{ok:true,data}` / `{ok:false,error:{code,message,fix,details}}`。前端对接的主要端点（`src/api/endpoints.ts` 及同目录模块）：

| 用途 | 端点（节选） |
|---|---|
| 系统 | `GET /api/health`、`/api/version`、`/api/status`、`/api/doctor`、`/api/queue` |
| 注册表 | `GET /api/styles`、`/api/recipes`、`/api/templates`、`/api/models`；四视图 `/api/styles/{id}/fourview/{idx}` |
| 项目 | `GET/POST /api/projects`、`GET/PATCH /api/projects/{pid}`、`POST /api/projects/{pid}/archive` |
| 段 / 计划 | `GET/POST /api/projects/{pid}/segments`、`PATCH/DELETE /api/segments/{sid}`、`GET /api/projects/{pid}/plan`、`/plan/summary`、`POST /api/projects/{pid}/plan/preview`、`POST /api/projects/{pid}/switch`、`POST /api/projects/{pid}/continue` |
| 剧本 / 提示词 | `GET/PUT /api/projects/{pid}/source`、`GET/PUT /api/projects/{pid}/screenplay`、`POST /api/projects/{pid}/screenplay/parse`、`/screenplay/import`、`POST /api/projects/{pid}/prompts/compile`、`GET/PUT /api/segments/{sid}/prompts`、`POST /api/segments/{sid}/prompts/lint` |
| 资产 / 关键帧 | `GET/POST /api/projects/{pid}/assets`、`POST /api/projects/{pid}/assets/generate`、`POST /api/assets/{aid}/select`、`GET/POST /api/projects/{pid}/keyframes`、`/keyframes/generate`、`/keyframe-cards*`、`POST /api/keyframes/{kid}/select` |
| 视频 / 任务 | `GET /api/projects/{pid}/clips`、`POST /api/projects/{pid}/video/generate`、`POST /api/segments/{sid}/video/generate`、`GET /api/jobs`、`POST /api/jobs/{jid}/cancel\|retry`、`POST /api/batch/jobs/cancel\|retry`、`GET /api/runs` |
| 视频续接 | `GET /api/segments/{sid}/video-refs`、`PUT /api/segments/{sid}/video-continuity`、`POST /api/projects/{pid}/video-continuity/batch` |
| 成片 / 交付 | `GET/POST /api/projects/{pid}/finish`、`POST /api/projects/{pid}/finish/validate`、`GET /api/projects/{pid}/deliveries`、`POST /api/projects/{pid}/deliver`、`GET /api/projects/{pid}/gates` |
| 创作工作台 | `/api/projects/{pid}/canvas`、`/edit`、`/subtitles`、`/cards`、`/workflows*`、`/knowledge*`、`/assistant/*`、`/music/*` |
| 导入 / 事件 | `POST /api/import/preview`、`/import/apply`、`GET /api/projects/{pid}/events`、`GET /api/events?project=`（SSE） |
| 媒体 | `GET /api/media/{rel}`（图片/视频/SRT 直出，支持 Range） |

兼容性归一化（`src/api/endpoints.ts` 等）：

- 画风：`prompt_family` / `prompt_language` → 前端推导 `engine` / `lang`；`fourview_status` 兼容 `available` / `missing` / `ok`。
- Recipe：`content_rating` 兼容字符串或数组；`ui.badge`（字符串）→ `ui.badges` 数组；缺失 `estimated_seconds` 时前端估算。
- 段：后端 `stage_states: ready/missing` → 前端 `done/pending`；`status=draft` 且已选片 → `done`。
- 项目：`getProject` 返回 `{project, episodes[], segment_count}`，前端归一化到 `ProjectSummary`。
- 影响：服务端 `estimated_jobs` 可为「阶段→数量」对象，前端归一化为任务总数。

### 关键交互约定

- **Combo Studio**：进入页面/切换作用域先 `POST /plan/preview`（`patch:{}`）取生效计划与 `revision`；改槽位/选卡/套模板时本地实时校验 + 340ms 防抖服务端预览；应用走 `POST /switch`（`{scope, patch, apply:"rerun"|"plan", apply_to:"existing", base_revision, confirm:true, ack_warnings:[…], adult_consent?}`）。`409 E_CONFIRM_REQUIRED` / `E_ACK_REQUIRED` / `E_REVISION_CONFLICT` / `422 E_VALIDATION` 在弹窗内按 `code/message/fix/details` 展示，不伪造成功。
- **内容分级与 18+ 合规**：`content_rating` 取 `sfw` / `adult` / `mixed`；`adult` 项目/画风/recipe/LoRA 在创建、切换、生成、交付时要求 18+ 确认（`adult_consent:{confirmed:true,version:"v2"}`，服务端无同意记录返回 `E_CONFIRM_REQUIRED`）。18+ 项目封面缩略图默认模糊，可在设置页切换。`profile` 由后端预设决定（`red` / `huang` / `custom`），公开 starter 仅附 SFW 示例。
- **确认阈值**：`AUTO_CONFIRM_MAX_SEGS = 3`（`src/lib/planEngine.ts`）；≥4 段、项目/整集作用域、画风/评级/profile 变更、18+ 内容会在弹窗中要求显式确认；服务端 `impact.requires_confirm` 与 `confirm_reasons` 合并展示。
- **视频续接（接上段尾帧）**：视频页按段设置「接上一段尾帧」（首帧或最优先参考图，`target: auto|first_frame|reference`），支持批量设置；`VideoContinuityInfo` 带 `enabled/target/mode/compatible/prev_*` 与 warnings，不兼容时在 UI 明示；生成时由后端按段配置生效。
- **批量操作**：列表页共用 `BatchBar` + `useBatchSelection`；任务取消/重试走 `POST /api/batch/jobs/cancel|retry`，部分失败会汇总展示，不隐藏失败项。

## 页面与路由

| 路由 | 页面 | 说明 |
|---|---|---|
| `#/` | 项目列表 `ProjectsPage` | 项目卡片（状态/画风/进度/18+ 标记/演示）、搜索筛选、4 个示例模板快速开始、导入旧项目、批量归档/刷新 |
| `#/new[?template=…]` | 新建向导 `NewProjectWizard` | 4 步：基本信息 → 画风（卡片 + 四视图大图/灯箱）→ 组合（图像/视频 recipe、motion、工具链、实时校验/预估）→ 确认（生效计划、默认只建项目、18+ 勾选） |
| `#/p/:pid` | 项目总览 `OverviewPage` | 阶段条（提示词/资产/关键帧/视频/成片/交付）、下一步、待办、段表、批量勾选、继续生产、Inspector |
| `#/p/:pid/combo` | Combo Studio `ComboStudioPage` | 组合卡/模板/我的 + 槽位编辑（锁定/只换底模/撤销/重置）+ 校验/修复/迁移向导 + 影响与 ETA + 应用/只改计划/另存；支持作用域与批量切换 |
| `#/p/:pid/screenplay` | 剧本与分镜 `ScreenplayPage` | 原文/剧本解析预览与替换安全确认 → 段表行内编辑/新增/JSON 导入 → 提示词编译/编辑/版本/lint |
| `#/p/:pid/assets` | 资产与关键帧 `AssetsPage` | 资产版本与选定；关键帧卡片（资料）与图片（唯一）双套 CRUD、生成/重抽/设为首帧、批量操作 |
| `#/p/:pid/video` | 视频与时间线 `VideoPage` | 段条状态、筛选、段表、播放器/版本回放、生成/重跑/取消/重试、批量操作、接上段尾帧 |
| `#/p/:pid/finish` | 成片与运行中心 `FinishPage` | 成片参数 → 生成 → 1x/1.25× 交付档播放/下载 → 校验/闸门/交付；队列、runs、jobs 与批量任务控制 |
| `#/p/:pid/subtitles` | 字幕与卡片 `SubtitlePage` | 字幕 cue 编辑、时间轴、样式、悬浮卡片、实时预览、批量操作 |
| `#/p/:pid/edit` | 视频剪辑台 `EditPage` | 多轨时间线、素材库、片段裁剪/分割/移动、批量操作、渲染成片 |
| `#/p/:pid/canvas` | 无限画布 `CanvasPage` | 节点/连线编辑、缩略图、批量选择与生成/任务操作 |
| `#/p/:pid/workflows`、`#/workflows` | 工作流 `WorkflowsPage` | 工作流导入/生成/改权重与 LoRA/运行/历史/批量操作 |
| `#/knowledge` | 技能与经验 `KnowledgePage` | 技能/规范/参考/笔记的统一浏览、编辑、增删、批量操作与「引用到 AI 助手」 |
| `#/assistant` | AI 助手 `AssistantPage` | 对话、模型选择、知识引用、任务状态与长任务等待；全平台悬浮助手 `FloatingAssistant` |
| `#/settings` | 设置 `SettingsPage` | 连接与状态、ComfyUI 探测、主题、缺件与体检、模型清单、备份/恢复/重建索引、队列批量操作、18+ 封面模糊 |

## 目录结构

```text
web/
  index.html                 首屏主题脚本 + boot splash
  vite.config.ts             /api、/media 代理到 127.0.0.1:8780；构建到 dist
  package.json / tsconfig.json
  public/
    favicon.svg
    demo/fourviews/*.jpg     原创中性占位四视图（大图 + -sm 小图）
  scripts/
    gen_demo_placeholders.py 生成占位四视图（Pillow；可重复执行）
  src/
    main.tsx / App.tsx       入口、ErrorBoundary、路由分发、Toast 视口、悬浮助手挂载
    api/
      types.ts               全部 DTO（Project/Style/Recipe/Plan/Segment/Impact/Event…）
      client.ts              fetch 封装、超时、ApiError、mediaUrl/mediaPath、sseUrl
      endpoints.ts           端点函数 + registry/项目/段/计划归一化
      demoData.ts            演示项目/段/画风/recipe/模板/模型/队列/状态（SFW）
      combos.ts / batch.ts / videoRefs.ts / keyframeCards.ts
      canvas.ts / edit.ts / subtitles.ts / workflows.ts / workflowTypes.ts
      knowledge.ts / assistant.ts / admin.ts
    lib/
      planEngine.ts          槽位草稿 ↔ plan/patch、本地校验、修复、迁移、影响/ETA、模型候选
      format.ts              展示格式化、recipe 徽章/摘要、画风引擎/语言、常量选项
      router.ts / theme.ts / storage.ts / prefs.ts / jobs.ts / markdown.ts / useBatchSelection.ts
    state/AppContext.tsx     主题/状态灯/项目/队列/Toast/我的组合（localStorage）
    components/
      AppShell.tsx           顶栏/侧栏/任务栏/作用域摘要
      common.tsx             DemoBanner、ScopePicker、PlanStrip、ImpactList、ComboCard、TemplateCard、FourViewLightbox
      SlotEditor.tsx         槽位分组/锁定/只换底模/LoRA 编辑/高级参数/来源徽章
      ValidationList.tsx     错误/警告/提示、逐项修复、一键修复、迁移入口
      SegmentTable.tsx       段表 + SegmentInspector
      SwitchDialogs.tsx      应用确认、另存组合、迁移向导、导入预览
      ImportProjectDialog.tsx / BatchBar.tsx / KnowledgePicker.tsx / FloatingAssistant.tsx
      canvas/ / subs/ / ui/  画布节点、字幕预览、内联图标与基础控件
    styles/                  主题变量、基础、布局、组件与各页面样式
    pages/                   15 个页面组件（见上表）
```

## 设计系统与可访问性

- **主题**：`tokens.css` 定义暗/亮两套 CSS 变量；`index.html` 首屏前按 `manju.theme`（auto/light/dark）与 `prefers-color-scheme` 写 `data-theme`，避免闪烁；设置页可切换。
- **状态语义**：不只靠颜色，徽章同时带图标/文字（待做、进行中、完成、待重跑、失败、缺件、锁定、待确认、排队中、待选关键帧等）。
- **响应式**：1280 可用；Combo 右栏在窄屏变抽屉，底部操作条常驻；≥1400 三栏 + Inspector 常驻；≤1040 侧栏收窄为图标栏。
- **可访问性**：跳转主内容链接、`aria-*`、焦点环、Modal 焦点陷阱 + Esc + 焦点归还、`aria-live` Toast、`prefers-reduced-motion` 降级、按钮带中文可读标签/title。
- **键盘**：Combo Studio 内 `Ctrl/Cmd+Z` 撤销草稿（输入框内不触发）；四视图灯箱 `←/→` 切画风、`Esc` 关闭；`?sse=0` 可关闭总览 SSE（调试/截图）。

## 已知边界

1. **演示素材仅用于离线演示**：`public/demo/fourviews/*.jpg` 为原创中性占位图，不代表任何真实画风效果；真实四视图需由后端/用户自行提供。
2. **模型权重不随仓库分发**：公开 starter registry 中的模型名称为示例登记（`registry/models_manual.json`），需按本机 ComfyUI 实际文件修改；配方中的模型/LoRA 许可请自行核对。
3. **公开 starter 只含 SFW 示例**：18+ 内容分级与 18+ 确认闸门保留为通用合规能力，但公开 registry 不附带 18+ 画风/recipe/LoRA；演示模式也不展示 18+ 模板。
4. **后端能力边界**：tela、影炉导出包等能力取决于后端实现与配置，前端按接口返回如实展示/降级；未接通的接口不会伪造成功。
5. **演示数据**：`demoData.ts` 仅用于无后端/离线时浏览界面与演示交互；真实项目数据始终以 `projects/` 与后端 API 为准。
6. **超时**：成片生成等长任务在前端有较长等待/轮询策略；同步成片超时后应先查询状态，不重复提交。
