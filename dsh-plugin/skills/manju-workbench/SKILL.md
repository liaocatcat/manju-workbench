---
name: manju-workbench
description: 漫剧工坊（本机 8780）操作说明书。当用户要做漫剧/短剧/动态漫，或要新建项目、选画风、看组合/模板/模型、写分镜提示词、出资产/关键帧/视频、切换组合并重跑、出成片与交付、导入旧项目，或问工坊状态/任务/队列时加载；要做工作流（导入/按 recipe 生成/改权重/LoRA/运行/查运行）、操作创作工作台（无限画布/视频剪辑台/字幕台/悬浮卡片）或调用任意工坊 API（mw_api_request）时也加载。配合 mw_* 工具使用；工坊无鉴权、不需要 token。
---

# 漫剧工坊（Manju Workbench）· 新会话操作手册

> 工坊地址：`http://127.0.0.1:8780`（仅本机、**无鉴权、不需要 token**；不要查找/读取/发送 token）。
> 本插件（`dsh-manju-workbench`）把工坊 API 包成 60 个 `mw_*` 工具（含工作流、创作工作台与通用兜底 `mw_api_request`）；技能随插件注册，卸载即消失。工坊的 AI 助手 / 悬浮助手通过本插件的 HTTP 桥接驱动 DSH 会话（可用同一套 `mw_*` 工具）。
> 工作台 UI 在浏览器打开 `http://127.0.0.1:8780`；DSH 里只做工具桥（无设置页/iframe）。
> **公开 starter 范围**：仓库自带的是精简 SFW 示例 registry（画风 8 档、project 模板 4 个、image/keyframe/video/finish 示例 recipe、示例模型名），**不含**非 SFW 配方/模板/模型，也不附带四视图图片素材。模型文件名是示例占位，需按本机实际权重替换；配方/模板/画风一律以 `mw_*_list` 的实时返回为准。
> **⚠ 生产/删除确认闸门**：资产 / 关键帧 / 视频 / 成片 / 交付 / 渲染 / 工作流运行 / 版本选择 / 审批 / 删除生成内容需要用户明确确认。agent 未获授权调用这些接口时，后端返回 **`409 E_AI_CONFIRM_REQUIRED`**（软提示）。AI 必须先停下来向用户说明将要操作的对象、数量与影响，得到用户明确“确认授权 AI 执行”后，才能对本次重试带 `ai_confirm:true`（工具会发送 `X-Manju-AI-Confirmed: 1`；`mw_api_request` 同样支持 `ai_confirm:true`）。**授权按单次请求生效并写审计事件，不是全局放行；未确认时不得主动带 `ai_confirm`，也不得伪造 owner 身份、直接调 ComfyUI 或换接口绕过。** 项目所有者在 8780 平台页面操作不受影响。
> **助手模型**：插件在 hello 心跳里上报 DSH 模型目录（`models`）与默认模型（`default_model`）；工坊可调用 `GET /api/assistant/models` 查看，用 `PUT /api/assistant/model` 切换、`DELETE /api/assistant/model` 清除。聊天请求带 `model` 时插件用 `sessionController.selectModel` 覆盖默认模型，切换失败不阻塞助手（结果里带 `model_warning`）。插件默认 `assistantModel` 为空 = 跟随 DSH 默认模型。

## 0. 第一件事

调 `mw_status`（只读）确认三件事，再决定下一步：

- 工坊 8780 在线（`workbench.app_version`、`projects_dir`）；
- `summary.comfy_online`：ComfyUI（8188）是否在线；离线时生成任务会**排队等待**，不会丢、也不会抢占外部任务；
- `summary.worker_alive / queue_paused / current_job_id / job_counts / external_busy`：队列是否忙。

> **检查 DSH 与工坊状态用程序性接口，不要为了“测连接”另发对话**：`mw_status {self_check:true}` 会调用 `POST /api/health/check` 做心跳 + 收件箱双向探针（不调用 AI、不创建 DSH 会话/对话历史）。工坊设置页的「程序性自检」按钮走同一接口；不要发送“检查一下状态”“连接测试”之类的聊天消息来验证连通性。

ComfyUI 离线时仍可做：看画风/模板/组合、建项目、原文解析、提示词编译、预览与切换、导入旧项目、校验。**不要**为了“看起来完成”而假报已出图/已出片。

> **ComfyUI 报错诊断（自动注入）**：工坊启动时会自动运行 `scripts/comfy_console_monitor.py`，把 ComfyUI 控制台新输出追加到 `logs/comfyui-console.log`；`GET /api/comfyui/logs` 会合并该控制台尾部 + ComfyUI `/history` 的 `execution_error`（报错节点、模型名、异常类型/消息、traceback）。助手每次收到用户消息前会读取这个接口；有报错、监控未运行或历史读不到时，消息里会自动出现 `ComfyUI 诊断（自动注入）：...`。需要完整控制台日志或更多错误时，用 `mw_api_request {method:"GET", path:"/api/comfyui/logs?tail=120&errors=3&history=50"}`（`history` 可传 1..50，默认 10）。返回里的 `error_count` 是本次检查到的失败条数，`latest_execution` 是最近一次执行状态；如果它已是 `success`，早于它的 `last_error` 可能已经恢复。不要凭猜测说“没有报错”，先看这个接口/注入行。

## 1. 三分钟上手（从 0 到成片 / 或继续现有项目）

1. `mw_status` → 看状态；`mw_projects_list` → 看已有项目（有就 `mw_project_get`/`mw_segments_list` 接着做）。
2. **选画风**（用户明确要求或新项目）：`mw_styles_list` → 把 `fourview_urls` 给用户在浏览器看（DSH 不内联图片）；让用户选定画风后再继续。公开 starter 不附带四视图素材，`fourview_urls` 可能为空——如实说明，请用户自带参考图或直接按文字风格选择；**不要拿别的画风冒充**。
3. **建项目**：`mw_project_create {title, template?, style, episodes, segments_per_episode?}`。
   - 套模板看 `mw_templates_list {kind:"project"}`。公开 starter 的 4 个示例模板：`T-PROJ-REAL-A-DRAMA`、`T-PROJ-25DC-SUSPENSE`、`T-PROJ-ACTION-H3`、`T-PROJ-25DE-STYLE`（以本机实际返回为准）；也可 `profile` + `style` 手选。
   - 返回 `project.id`（`p_...`）与 `project.revision`；后面写操作可带 `base_revision` 防并发。
4. **原文 → 段表**：`mw_screenplay_parse {pid, text}` 先**预览**（`apply:false` 默认，不写段表）；确认后 `mw_screenplay_parse {pid, text, apply:true}`（默认自动编译提示词）。已有段可跳过；需要改提示词用 `mw_prompt_update` 或 `mw_prompts_compile {pid, force:true}`。
5. **生产（需要用户明确授权）**：先向用户说明将要执行的阶段/对象/数量/影响。用户未确认时不要调用；如果调用被 `409 E_AI_CONFIRM_REQUIRED` 拦下，**立即停下来**请用户确认，得到明确“确认授权 AI 执行”后，才能对本次重试带 `ai_confirm:true` 重新调用 `mw_assets_generate` / `mw_keyframes_generate` / `mw_video_generate` / `mw_continue` / `mw_job_retry` / `mw_workflow_run` / `mw_edit_render`。**未确认时不得主动带 `ai_confirm`。**
   - `confirm:true`（业务确认：>3 段/覆盖已有成片等）与 `ai_confirm:true`（用户授权 AI 执行）是两件事，按各自错误提示分别传，不能互相替代。
   - 生产前/后可用的只读工具：`mw_status`、`mw_project_get`、`mw_segments_list`、`mw_jobs_list`、`mw_job_get`、`mw_queue`、`mw_finish_status`、`mw_validate`。
6. **只读看成片**：用户已出成片后，用 `mw_finish_status {pid, ep}` / `mw_api_request {method:"GET", path:"/api/projects/{pid}/finish"}` 查看档位文件、字幕、报告、是否已交付；成片/交付若由 AI 执行，同样先取得用户明确授权，再带 `ai_confirm:true` 重试 `mw_finish_run` / `mw_deliver`。
   - 公开 starter 的成片模板：`FT-STD-HARDSUB`（默认，硬字幕 1x+1.25x）、`FT-CARDS-HARDSUB`（叠加悬浮卡片 + 硬字幕）、`FT-MUSIC-1.25X`（配乐四档）、`FT-RAW`（仅 1x，无字幕/无卡片/无配乐）。
7. **交付**：交付（写 `deliver-manifest.json`）也由用户在平台执行；助手只读取 `mw_finish_status` 的 `delivered/latest` 并汇报；**不编造成功、路径或模型**。
8. **汇报**：给项目 id、成片文件路径/`url`（如有）、校验/警告、失败码与 fix；**不编造成功、路径或模型**。

> **生产/删除确认闸门**：`mw_assets_generate` / `mw_keyframes_generate` / `mw_continue` / `mw_video_generate` / `mw_finish_run` / `mw_deliver` / `mw_edit_render` / `mw_workflow_run` / select / 审批 / retry / switch rerun / 删除接口，在 agent 未获授权时返回 `409 E_AI_CONFIRM_REQUIRED`。先向用户说明对象/数量/影响，得到明确“确认授权 AI 执行”后再带 `ai_confirm:true` 重试；未确认时不要带，也不要绕过。

> **工作流（ComfyUI API JSON）**：`mw_workflow_list` → `mw_workflow_get {wid}` 看 analysis/bindings/缺失节点（默认省略原始 graph）；导入 `mw_workflow_import {json, name?, kind_hint?}`；按 recipe 生成 `mw_workflow_generate {...}`（配置/生成 JSON，不是出图）；改权重 `mw_workflow_weights_update`；LoRA 增/改/删；运行 `mw_workflow_run` 会占用 8188/GPU：agent 未确认时返回 `409 E_AI_CONFIRM_REQUIRED`，先向用户说明并获授权后带 `ai_confirm:true` 重试；只读 `mw_workflow_runs`/`mw_workflow_run_get` 可查看历史。
> **全平台操作兜底**：任何没有专用工具的工坊 API 都用 `mw_api_request {method, path, body?, timeout_ms?, ai_confirm?}`；`path` 必须是以 `/api/` 开头的相对路径（禁止 http://、外域、`..`）；返回 `{ok, method, path, data}`。未确认的 agent 调用返回 `409 E_AI_CONFIRM_REQUIRED`；先说明破坏性/覆盖性影响并取得用户明确确认，再带 `ai_confirm:true` 重试。

## 2. 重要约束（必须遵守）

- **生产/删除确认闸门（最高优先级）**：资产/关键帧/视频/成片/交付/渲染/工作流运行/版本选择/审批/重试/switch rerun/删除，agent 未获用户授权时会被 `409 E_AI_CONFIRM_REQUIRED` 拦下。**先停下来**向用户说明对象/数量/影响，得到用户明确“确认授权 AI 执行”后，才能对本次重试带 `ai_confirm:true`；授权按请求生效，不是永久放行。**禁止未确认就带 `ai_confirm`，也禁止绕过**（不得伪造 `X-Manju-Actor: owner`、不得直接调 ComfyUI、不得用 `mw_api_request` 逃避确认）。`confirm` 与 `ai_confirm` 是不同确认层，不能互相替代。
- **公开 starter 规则（以 `mw_plan_preview` 实际返回为准）**：
  - **C01 · Pika 与加速互斥**：Pika LoRA 不能与加速基座/加速 LoRA 同挂（如 `TURBO`/`FastH3`/`8step`/`Merge`）。这是**硬拦（error）**，不能 `force`、不能 `ack`；改 `image_recipe`/`video_recipe` 或 `video.loras`/`video.accelerator` 解决。
  - **C02 · steps 不低于加速声明步数**；**C03 · 视频分辨率不低于 0.7MP**；**C08 · 模型必须在 registry 登记且可用**。
  - 用 `mw_plan_preview` 看 `validation.errors/warns`（code + message + fix），再用 `mw_switch_apply` 应用。其他 warning/error code 以实际返回为准；硬拦 errors 不可 ack/force。
- **C13 · 内容分级是唯一内容闸门**：`content_rating=sfw` 不允许非 SFW 内容/参考；`adult` 需 18+ 同意；`mixed` 按段。年龄/幼态/校服/儿童/学生等词会被拦截。`profile`（`red` / `huang` / `custom`）只是默认档预设，不决定内容许可。**公开 starter 仅含 SFW 配方/模板**；如用户自行扩展 registry 加入 adult/mixed 内容，仍必须遵守 18+ 闸门。
- **18+ 四道确认（仅当涉及 adult/mixed 时）**：建项目（`adult_consent_confirm:true`）、切换（`adult_consent:true`）、导入（`confirm_adult:true`）、生成/成片（项目已有 consent 记录即可）都必须先有用户明确确认；无记录后端返回 `409 E_CONFIRM_REQUIRED`。**先问用户，再传 true；不要自行代替用户同意。**
- **>3 段/项确认阈值**：≤3 直接做；≥4 或全局/整集画风、`profile`/`content_rating`、资产重出、交付覆盖/删除、全局设置 → 先确认。该业务确认（`confirm:true`）与 AI 执行授权（`ai_confirm:true`）是两层，不能互相替代。
  - `mw_assets_generate`（>3 个资产）、`mw_keyframes_generate`（>3 段）、`mw_video_generate`（>3 段）不带 `confirm` 时后端返回 409；把 `details` 给用户确认后再带 `confirm:true` 重提。
  - `mw_continue` **必须** `confirm:true`（工具强制）。
  - `mw_switch_apply` 的 `apply:"rerun"`、全局/整集/换画风/评级/资产变化等通常需 `confirm:true`；可 ack 的警告用 `ack_warnings:["*"]` 或具体 code（以 `warns` 返回为准）；**硬拦 errors 不可 ack/force**。
- **不假成功**：后端业务错误原样返回 `{ok:false, code, message, fix, details}`；照实报给用户（code/message/fix），不要吞掉或改写成成功。生成任务成功以 job `status=succeeded` + 产物为准；成片以 200 返回的 `files` 为准；字幕烧录失败时 `subtitles.burned=false` 要如实说明。
- **旧版保留**：生成成功时旧版本保留、新版本入版本表（首版自动选中；之后如需人工挑版在工作台或 API 选）；`switch rerun` 保留旧产物；`finish` 覆盖需 `confirm:true` 且新开时间戳目录，不删旧成片；`mw_deliver` 只写交付清单，不覆盖成片。
- **创作工作台**：画布/剪辑/字幕/卡片文档是结构化 JSON；写操作优先 `*_ops`（事务，失败 422 不写半成品），整份 `*_save` 覆盖且需 `base_version` 防并发；`mw_edit_render` 是同步渲染（最长约 600s，不走 jobs），渲染前先说明影响；字幕从段表生成不得改写台词；卡片文本精确、不改写。
- **不手改项目 JSON/产物**：通过工具/API 操作；旧项目导入用 `mw_project_import`（只读源目录、复制成 `imported--*`）。
- **不编造模型/路径/ETA**：模型清单来自 `mw_models_list`（`available` 是否在盘）；recipe/画风/模板来自对应 `mw_*_list`；ETA 用 `impact.estimated_seconds` 并说明是粗估。公开 starter 的模型名是示例，实际能否出图/出片以 `available` 与 job 结果为准。
- **不抢 GPU**：8188 有外部任务时工坊 worker 会等待；需要 `mw_queue` 看 `external_busy`。工作流运行（`mw_workflow_run`）在独立后台线程直连 8188，**不占主任务队列**，但同样会占用 GPU；运行前先 `mw_workflow_get` 看 bindings/缺失节点，不要重复提交或并发堆积。不要用其他方式往 8188 塞任务。
- **无专用工具的操作**：用 `mw_api_request` 调任意 `/api/` 接口（全平台操作权限）；删除/归档/覆盖/暂停队列等破坏性或高风险操作先向用户确认；agent 被 `409 E_AI_CONFIRM_REQUIRED` 拦下时，用户明确授权后带 `ai_confirm:true` 重试。工作流的删除（`DELETE /api/workflows/{wid}`，运行中会 409）也通过 `mw_api_request`。
- **范围**：只做用户要求范围内的事；破坏性/越界操作（删除、覆盖、换评级）先向用户确认，agent 被 `E_AI_CONFIRM_REQUIRED` 拦下时须在用户明确授权后带 `ai_confirm:true` 重试。

## 3. 工具索引（60 个 `mw_*`）

> 生产/审批/删除类工具均支持可选 `ai_confirm:true`：**仅**在已向用户说明本次操作并取得明确“确认授权 AI 执行”后传；未确认的 agent 调用返回 `409 E_AI_CONFIRM_REQUIRED`。它与业务确认 `confirm:true` 是两层，不能互相替代。

### 只读 · 系统/目录
| 工具 | 作用 | 关键参数 |
|---|---|---|
| `mw_status` | 工坊+队列总览（ComfyUI/tela/worker/外部占用/插件配置）；`self_check:true` 追加 DSH↔工坊双向程序性探针（不发起 AI 对话/不创建会话） | `self_check?` |
| `mw_doctor` | 体检：registry/ComfyUI/tela/ffmpeg/磁盘/DB | 无 |
| `mw_styles_list` | 画风清单 + `fourview_urls`（可能为空）+ 推荐 recipe | `full?` |
| `mw_recipes_list` | 组合 recipe（image/keyframe/video/finish） | `kind? rating? status? style? motion? toolchain? q? full?` |
| `mw_templates_list` | 模板（project/prompt/action/finish；project 含 `definition`） | `kind? full?` |
| `mw_models_list` | 模型/LoRA 清单（含 `available`、大小、备注） | `kind? family? status? q? limit? offset? full?` |

### 只读 · 项目/段表/计划/任务
| 工具 | 作用 | 关键参数 |
|---|---|---|
| `mw_projects_list` | 项目摘要（标题/画风/评级/段数/完成度/revision） | 无 |
| `mw_project_get` | 项目详情 + episodes + 段清单 summary | `pid` |
| `mw_segments_list` | 段表（状态/各阶段/stale/选中/effective） | `pid, ep?, view?` |
| `mw_plan_preview` | **只读**预览切换：校验+影响+需确认原因+ETA+组合摘要 | `pid, scope, patch, apply_to?, base_revision?, expected_plan_hash?, full?` |
| `mw_validate` | 项目校验（规则/内容/18+/缺件） | `pid` |
| `mw_assets_list` | 资产 + 版本 + 选中版本 | `pid` |
| `mw_jobs_list` | 任务列表（精简；轮询用） | `pid?/project?, status?, stage?, run_id?, limit?, full?` |
| `mw_job_get` | 单任务完整详情（错误/进度/params/result/logs_path） | `jid` |
| `mw_queue` | worker/任务计数/ComfyUI 占用摘要 | 无 |
| `mw_finish_status` | 成片/交付状态（available/latest/deliveries） | `pid, ep?` |

### 写入 · 项目/计划/剧本/提示词
| 工具 | 作用 | 关键参数 / 确认 |
|---|---|---|
| `mw_project_create` | 新建项目（可套模板） | `title, template?, profile?, content_rating?, style?, motion?, episodes?, segments_per_episode?, defaults?, full?`；adult/mixed 需 `adult_consent_confirm:true` |
| `mw_project_import` | 预览或导入旧项目（只读源、复制副本） | `source, apply?, confirm_adult?, project_id?, title?`；adult/mixed 需 `confirm_adult:true` |
| `mw_switch_apply` | 应用配置切换（plan/rerun） | `pid, scope, patch, apply, apply_to, confirm?, ack_warnings?, adult_consent?, ai_confirm?, base_revision?, expected_plan_hash?, full?`；高风险需确认；rerun 被 `E_AI_CONFIRM_REQUIRED` 拦下时用户授权后传 `ai_confirm:true` |
| `mw_screenplay_parse` | 原文解析段表（先预览，apply 才写） | `pid, text?, ep?, apply?, replace?, confirm?, auto_prompts?, default_duration?`；replace 有产物需 confirm |
| `mw_prompts_compile` | 编译/重编提示词 + lint | `pid, ep?, segs?, force?, auto?` |
| `mw_prompt_update` | 手工写入某段**视频**提示词新版本 | `sid, prompt_text, dialect?, format?, select?` |

> **资产/关键帧提示词也可编辑**：资产提示词（visual）用 `mw_api_request {method:"PATCH", path:"/api/assets/{aid}", body:{name?,role?,visual?}}`；关键帧提示词按段存 `keyframe_prompt`，用 `mw_api_request {method:"PATCH", path:"/api/segments/{sid}", body:{keyframe_prompt:"…"}}`（留空清除，恢复自动推导）。改提示词本身不触发生成；之后重抽资产/关键帧/视频仍需用户确认（`ai_confirm`）或由用户在 8780 页面操作。工坊页面三个「编辑提示词」弹窗均支持「仅保存」与「保存并重抽/重生成」；重抽产生的新版本是候选，不覆盖当前选中版本。
>
> **关键帧参考图入参可按段自选**：先用 `mw_api_request {method:"GET", path:"/api/segments/{sid}/keyframe-refs?mode=auto&workflow_id=…&prompt=…"}` 取资产 id、自动默认、当前生效顺序、`refs_max` 与工作流槽位数（`prompt` 可选，用于让自动默认对齐统一提示词）；再 `PATCH /api/segments/{sid}` 传 `keyframe_refs:[asset_id,…]`（有序数组，第一张=图1/base；`[]` 清除本段覆盖、恢复自动）。工作流模式只使用 `image_*` 槽位数量的前缀；非工作流自动选图受 `chars_max/refs_max` 限制。网页端在「资产与关键帧 → 关键帧 → 参考图」弹窗内可视化勾选、设 base、上移、恢复自动、仅保存/保存并重抽。
>
> **关键帧提示词即最终提示词**：保存的 `keyframe_prompt`、本次请求的 `prompt` 或 `prompts[seg]` 都按原样提交，不再自动追加单帧约束/分镜禁令或 `<imageN>`/`<Picture N>` 前缀；只有完全没提供提示词时的自动推导才带单帧约束+首图占位。H3 编辑必须自己写 `<Picture 1>`（被编辑底图），缺失返回 422；Qwen 用 `<imageN>`，编号越界返回 422。`keyframe-refs` 同时返回 `prompt`（编辑器预填，`prompt_source=unified|stored|keyframe|auto`）、`placeholders`（按当前参考图顺序的 token）与 `placeholder_style`；网页端「关键帧 → 编辑提示词」可直接点参考图按钮把占位符插到光标处。

### 写入 · 生产（生成类均为“提交即返回”，用 jobs 轮询）
| 工具 | 作用 | 关键参数 / 确认 |
|---|---|---|
| `mw_assets_generate` | 入队资产生成（图） | `pid, targets?, force?, confirm?, ai_confirm?, base_revision?`；>3 个需 `confirm:true`；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_keyframes_generate` | 入队关键帧生成 | `pid, ep?, segs?, segments?, segment_ids?, confirm?, ai_confirm?, force?, base_revision?`；>3 段需 `confirm:true` |
| `mw_video_generate` | 入队视频生成 | `pid, ep?, segs?, segments?, segment_ids?, mode?, force?, confirm?, ai_confirm?, base_revision?`；>3 段需 `confirm:true` |
| `mw_continue` | 逐阶段推进（资产→关键帧→视频） | `pid, confirm:true, ep?, segs?, segments?, segment_ids?, force?, ai_confirm?, base_revision?`；**必须** `confirm:true` |
| `mw_job_cancel` | 取消任务（合作式） | `jid`；running 需轮询到 cancelled |
| `mw_job_retry` | 重试任务（新 job，保留旧） | `jid, ai_confirm?` |

> **接上段尾帧（video continuity）**：段上开启后，生成该段视频时平台自动提取上一段选中视频的最后一帧，替换本段首帧（`i2va`/`fl2va`）或最优先参考图 `<Picture 1>`（`ref2va`）。开启状态会随「当前上下文」的 `video_continuity` 注入（含各段 target、上一段、是否就绪、`prompt_effect`）；分析/改写提示词或排查画面连续性时按 `prompt_effect` 对齐 `<Picture N>`。第一段不能开启；目标必须匹配模式（ref2va→reference，i2va/fl2va→first_frame）；单独生成本段要求上一段已有选中视频，同批生成会先跑上一段。调整用 `mw_api_request`：`PUT /api/segments/{sid}/video-continuity` body `{enabled, target}`，或 `POST /api/projects/{pid}/video-continuity/batch` body `{segment_ids, enabled, target:"auto"|"first_frame"|"reference"|"off"}`。详见仓库 `docs/video-continuity.md`。

### 成片 / 交付
| 工具 | 作用 | 关键参数 / 确认 |
|---|---|---|
| `mw_finish_run` | **同步**出成片（硬字幕/多档；工具预算约 600s） | `pid, ep?, template?(FT-STD-HARDSUB/FT-CARDS-HARDSUB/FT-MUSIC-1.25X/FT-RAW), confirm?, ai_confirm?, subtitles?, music?`；覆盖已有成片需 `confirm:true` |
| `mw_deliver` | 写交付清单并标记 delivered | `pid, ep?, delivery_id?, ai_confirm?`；无成片 404、文件缺失 422；ep 与 delivery_id 都省略=交付最新成片 |

### 配乐（可选；无专用 `mw_*` 工具，用 `mw_api_request`）
| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/projects/{pid}/music?ep=1` | 已生成配乐列表（路径/URL/版本/参数） |
| GET | `/api/projects/{pid}/music/plan?ep=1` | 按剧情/对白生成只读配乐方案（tags/BPM/时长/cue_sheet/MUSIC-... 条目） |
| POST | `/api/projects/{pid}/music/plan` | 带人工覆盖（tags/bpm/duration_sec/preset/seed/instrumental/lyrics/keyscale）的方案预览，只读 |
| POST | `/api/projects/{pid}/music/generate` | 入队配乐生成（走 jobs/worker；未授权 agent 返回 `E_AI_CONFIRM_REQUIRED`，确认后带 `ai_confirm:true`）；返回 `run_id/job_ids/plan`，用 jobs 轮询 |
> 成片页「配乐」可预览方案、生成、试听并一键放入 `music` 字段；随后用 `POST /api/projects/{pid}/finish` 生成配乐档（`FT-MUSIC-1.25X` 为四档：1x、1.25x、1x_配乐、1.25x_配乐）。生成是异步 job，不是同步接口。当前一次生成整集一条连续 BGM；多 cue/电平预渲染标定/无人声 ASR 校验尚未接入。

### 工作流（ComfyUI API JSON · 导入 / 生成 / 编辑 / 运行）
| 工具 | 作用 | 关键参数 / 确认 |
|---|---|---|
| `mw_workflow_list` | 工作流列表（摘要 + `last_run`） | 无；只读 |
| `mw_workflow_get` | 工作流详情（analysis/bindings/last_run；默认省略 graph） | `wid, sections?`（`analysis/bindings/graph/last_run/source`） |
| `mw_workflow_import` | 导入 ComfyUI API JSON（自动分析+绑定） | `json, name?, kind_hint?(auto/image/video)`；画布格式会被拒 |
| `mw_workflow_generate` | 按 recipe 生成或直接导入新工作流 | `recipe_id` 或 `json`/`graph`（互斥）；`name?, kind_hint?, prompt?, negative?, seed?, steps?, cfg?, sampler?, scheduler?, size?, duration_sec?, fps?, mode?, refs?, first_frame?, last_frame?, loras?, base?, clip?, vae?, audio_vae?` |
| `mw_workflow_patch` | 改名 / 覆盖绑定（对象覆盖或数组替换） | `wid, name?, bindings?`；至少一项 |
| `mw_workflow_weights_update` | 改底模/CLIP/VAE 等权重文件名 | `wid, updates:[{node_id,field,value}]`；字段白名单见工具 |
| `mw_workflow_lora_add` | 模型链末尾插入 LoRA（自动重连） | `wid, lora_name, strength?, class_type?(LoraLoaderModelOnly/MiniMaxH3TurboLoRA)`；返回 `node_id` |
| `mw_workflow_lora_update` | 改已有 LoRA 名称/强度 | `wid, nid, lora_name?, strength?, strength_clip?`；至少一项 |
| `mw_workflow_lora_delete` | 删除 LoRA 并重连下游 | `wid, nid` |
| `mw_workflow_run` | 后台运行（提交即返回，不占主队列） | `wid, prompt?, negative_prompt?, images?, params?, project_id?, ai_confirm?`；`images`={绑定key:本地路径}；`params`={seed/steps/cfg/width/height/output_prefix}；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_workflow_run_get` | 运行详情（状态/输出/错误/日志） | `rid`；只读 |
| `mw_workflow_run_cancel` | 协作式取消运行 | `rid`；轮询确认 |
| `mw_workflow_runs` | 某工作流运行历史 | `wid, limit?`；只读 |

### 创作工作台（无限画布 / 视频剪辑台 / 字幕台 / 悬浮卡片）
| 工具 | 作用 | 关键参数 / 说明 |
|---|---|---|
| `mw_canvas_get` | 读取无限画布文档 + `version` | `pid`；只读 |
| `mw_canvas_save` | 整份保存画布（覆盖 viewport/nodes/edges） | `pid, doc, base_version?`；版本过期 409 `E_CONFLICT` |
| `mw_canvas_ops` | 局部操作：add/update/delete_node、add/update/delete_edge、set_viewport | `pid, ops, base_version?`；缺 id 自动生成，返回 `created_ids` |
| `mw_edit_get` | 读取剪辑台文档（tracks/clips/view） | `pid, ep?`（默认 1）；只读 |
| `mw_edit_sources` | 可加入时间线的视频素材（clips 表） | `pid, ep?`；只读 |
| `mw_edit_save` | 整份保存剪辑台文档 | `pid, doc, ep?, base_version?` |
| `mw_edit_ops` | 局部操作：add/update/move/trim/split/delete_clip、set_view | `pid, ops, ep?, base_version?` |
| `mw_edit_render` | **同步**渲染剪辑成片（1x/1.25x，可烧字幕/叠卡片） | `pid, ep?, subtitles?, cards?, rate_1_25?, ai_confirm?`；最长约 600s，不走 jobs |
| `mw_subtitles_get` | 读取字幕文档（cues/style） | `pid, ep?`；只读 |
| `mw_subtitles_save` | 整份保存字幕文档 | `pid, doc, ep?, base_version?` |
| `mw_subtitles_ops` | 局部操作：add/update/delete/split_cue、merge_cues、set_style、replace_cues | `pid, ops, ep?, base_version?` |
| `mw_subtitles_from_segments` | 从段表/已选 clips 生成 cues（逐字不改台词） | `pid, ep?` |
| `mw_subtitles_export` | 导出 SRT | `pid, ep?`；返回 `{srt, count, cues}`；只读 |
| `mw_cards_get` | 读取悬浮卡片文档 | `pid, ep?`；只读 |
| `mw_cards_save` | 整份保存卡片文档 | `pid, doc, ep?, base_version?` |
| `mw_cards_ops` | 局部操作：add/update/delete_card、set_canvas | `pid, ops, ep?, base_version?` |

> 创作工作台写操作优先用 `*_ops`（事务内逐条执行，任一失败 422 且不写半成品）；整份 `*_save` 会覆盖文档，带 `base_version` 防并发。导入 SRT（`POST /api/projects/{pid}/subtitles/import-srt`，body `{ep, text}`）无专用工具，用 `mw_api_request`。`mw_edit_render` 是同步接口，最长约 600s，渲染前先向用户说明影响；返回的 `files/subtitles/cards/warnings` 按实际结果汇报，不假成功。

### 通用兜底（全平台操作）
| 工具 | 作用 | 关键参数 |
|---|---|---|
| `mw_api_request` | 调任意工坊 `/api/` 接口（无专用工具时） | `method(GET/POST/PUT/PATCH/DELETE), path(必须以 /api/ 开头), body?, timeout_ms?(默认 30000，最大 300000), ai_confirm?`；返回 `{ok, method, path, data}` |

> 另有 `mw_doctor`、`mw_queue` 等只读工具见上；总数 60。`mw_jobs_list` 的 `project` 是 `pid` 的别名；`mw_job_get/cancel/retry` 用 `jid`。工作流写操作返回的 `workflow` 省略原始 graph；需要时 `mw_workflow_get {wid, sections:["graph"]}`。创作工作台文档版本与并发：先 get 拿 `version`，写操作带 `base_version`（过期 409 `E_CONFLICT`，重新 get 后再提交）。工坊「AI 助手 / 悬浮助手」通过本插件桥接 DSH 会话，可用上述全部工具（含 `mw_api_request` 全平台操作）。

## 4. 典型流程

### A. 新项目从 0 到成片（SFW 示例）
```text
mw_status
mw_templates_list {kind:"project"}   # 公开 starter：T-PROJ-REAL-A-DRAMA / T-PROJ-25DC-SUSPENSE / T-PROJ-ACTION-H3 / T-PROJ-25DE-STYLE
mw_styles_list                      # 把 fourview_urls 给用户看（公开 starter 可能为空）；让用户选
mw_project_create {title:"…", template:"T-PROJ-25DC-SUSPENSE", style:"d25_c", episodes:1, segments_per_episode:1}
mw_screenplay_parse {pid, text:"…"}                  # 预览
mw_screenplay_parse {pid, text:"…", apply:true}      # 建段+自动编译提示词（或已有段）
mw_validate {pid}
mw_continue {pid, confirm:true}                      # 资产
mw_jobs_list {pid} / mw_job_get {jid}                # 轮询到 succeeded
mw_continue {pid, confirm:true}                      # 关键帧
mw_jobs_list {pid} / mw_job_get {jid}                # 轮询到 succeeded
mw_continue {pid, confirm:true}                      # 视频
mw_jobs_list {pid} / mw_job_get {jid}                # 轮询到 succeeded（或再调 continue 得 done:true）
mw_finish_run {pid, ep:1}
mw_finish_status {pid, ep:1}
mw_deliver {pid, ep:1}
```
> 也可以不用 `continue`，分阶段 `mw_assets_generate` → `mw_keyframes_generate` → `mw_video_generate`（每步轮询完成后再下一步）。`continue` 会自动为缺提示词的段编译提示词。生产调用被 `409 E_AI_CONFIRM_REQUIRED` 拦下时，先请用户确认，再带 `ai_confirm:true` 重试。

### B. 导入旧项目
```text
mw_project_import {source:"<旧项目目录，如 D:\\path\\to\\workspaces\\<ts>\\projects\\<name>>"}   # 只预览：映射/体检/冲突
# 用户确认后：
mw_project_import {source:"<同上>", apply:true, project_id?:"…"}             # adult/mixed 项目加 confirm_adult:true
mw_project_get {pid}
mw_plan_preview {pid, scope:{kind:"project"}, patch:{}}
```
旧目录只读不改；导入副本 id 默认 `imported--<name>`；缺件/旧模型以导入报告为准，不自动重跑。

### C. 换组合 / 画风 / 评级（先预览再确认再应用）
```text
mw_plan_preview {pid, scope:{kind:"segment", ep:1, seg:3}, patch:{video_recipe:"R-VID-REF2VA"}}
# 看 validation.errors/warns、impact.affected/estimated_seconds/requires_confirm/confirm_reasons
# 向用户展示影响并确认后：
mw_switch_apply {pid, scope:{kind:"segment", ep:1, seg:3}, patch:{video_recipe:"R-VID-REF2VA"}, apply:"rerun", apply_to:"existing", confirm:true, base_revision:<rev>}
# 若返回 409 E_ACK_REQUIRED：把 details.warnings 给用户确认，再加 ack_warnings:["*"]（仅可 ack 警告）
# 若返回 409 E_CONFIRM_REQUIRED：details 里是 impact/confirm_reasons；确认后加 confirm:true（adult/mixed 加 adult_consent:true）
# 只想改计划不重跑：apply:"plan"；只影响未来新段：apply_to:"future"
mw_jobs_list {pid, run_id:<run_id>}                 # rerun 的 job 轮询
```
> `scope` 形状：`{kind:"project"}` / `{kind:"episode", ep}` / `{kind:"episode_range", ep_from, ep_to}` / `{kind:"from_segment", ep, seg}` / `{kind:"segment", ep, seg}`。`patch` 是**扁平**键（`style/image_recipe/video_recipe/keyframe_recipe/finish_recipe/prompt_template/motion/aspect/fps/segment_seconds/mode/playback_rate/profile/content_rating/video{...}`…），不要嵌套 `defaults`。

### D. 失败排障
```text
mw_jobs_list {pid, status:"failed"}        # 找失败任务
mw_job_get {jid}                           # 看 error_code / error_message / result / logs_path
mw_doctor                                  # 环境/缺件
mw_models_list {q:"<模型名>"}              # 确认 available
mw_queue                                   # 是否 ComfyUI 离线/外部占用
mw_job_retry {jid}                         # 修复后重试（新 job，旧产物保留；被 E_AI_CONFIRM_REQUIRED 拦下时先请用户确认）
```

### E. 继续已有项目
```text
mw_status → mw_projects_list → mw_project_get {pid} → mw_segments_list {pid}
mw_continue {pid, confirm:true}  # 或指定 segments:[...] / segment_ids:[...] / ep
```
`mw_continue` / `mw_jobs_list` 返回的 stage、job 状态、error 是判断“下一步”的依据；`done:true` 才说明所选段全部完成。

### F. 工作流（生成 → 微调 → 运行 → 取产物）
```text
mw_workflow_list                                    # 看已有工作流（只读）
mw_recipes_list {kind:"image"}                      # 按 recipe 生成前先看可用 recipe（公开 starter：R-IMG-H3-REAL / R-IMG-25D-V1 / R-IMG-ANIME-V1 / R-IMG-25DE）
mw_workflow_generate {recipe_id:"R-IMG-H3-REAL", prompt:"…", negative:"…", seed:42, steps:20, cfg:3.5, size:"1280x720"}
# 或直接导入：mw_workflow_import {json:{...}, name:"…"} / mw_workflow_generate {json:{...}}
mw_workflow_get {wid}                               # analysis/bindings/缺失节点；默认省略 graph
mw_workflow_weights_update {wid, updates:[{node_id:"30", field:"unet_name", value:"…"}]}
mw_workflow_lora_add {wid, lora_name:"…", strength:0.8}
mw_workflow_lora_update {wid, nid:"9", strength:0.6}
mw_workflow_lora_delete {wid, nid:"9"}
mw_workflow_run {wid, prompt:"…", images:{"image_1":"D:/refs/ref.png"}, params:{seed:42, steps:20}}
mw_workflow_run_get {rid}                            # 轮询到 succeeded/failed/cancelled；outputs[].url 为 /api/workflows/media/…
mw_workflow_runs {wid, limit:10}
```
> 运行前确认 `bindings` 与必填图片；`mw_workflow_generate` 生成后可直接 `mw_workflow_run`。工作流删除 `DELETE /api/workflows/{wid}`（运行中 409）用 `mw_api_request`。工作流运行不占主任务队列，但仍占用 8188/GPU，先向用户确认再运行/批量运行；agent 被 `409 E_AI_CONFIRM_REQUIRED` 拦下时，须在用户明确授权后带 `ai_confirm:true` 重试。示例中的模型/LoRA 文件名来自公开 starter 占位，实际以 `mw_models_list` 与 `mw_workflow_get` 的 `available`/bindings 为准。

### G. 创作工作台（画布 / 剪辑 / 字幕 / 卡片 → 渲染）
```text
mw_canvas_get {pid}                                    # 拿 version
mw_canvas_ops {pid, ops:[{op:"add_node", node:{type:"text", title:"…", x:100, y:100}}], base_version:<version>}
mw_edit_get {pid, ep:1} → mw_edit_sources {pid, ep:1}
mw_edit_ops {pid, ep:1, ops:[{op:"add_clip", clip_id:"<clip id>", start:0}], base_version:<version>}
mw_subtitles_from_segments {pid, ep:1} → mw_subtitles_ops {pid, ep:1, ops:[{op:"update_cue", id:"cue_…", patch:{text:"…"}}]}
mw_cards_ops {pid, ep:1, ops:[{op:"add_card", kind:"character", text:"林晚\n24岁 · 插画师", start:0.5, end:3.2}]}
mw_subtitles_export {pid, ep:1}
mw_edit_render {pid, ep:1, subtitles:true, cards:true, rate_1_25:true}   # 同步，最长约 600s
```
> 先 `get` 拿 `version`，写操作带 `base_version` 防并发（过期返回 409 `E_CONFLICT`，重新 get 后再提交）；优先用 `*_ops` 局部修改，整份 `*_save` 会覆盖。`mw_edit_render` 前确认时间线有片段；返回 `files/subtitles/cards/warnings` 按实际结果汇报，不假成功。

## 5. 错误处理速查

| 返回 | 含义 | 处理 |
|---|---|---|
| `409 E_AI_CONFIRM_REQUIRED` | agent 未获用户授权执行生产/审批/删除类操作 | **先停下来**把将要执行的对象/数量/影响告诉用户，得到明确“确认授权 AI 执行”后，对本次重试带 `ai_confirm:true`（发送 `X-Manju-AI-Confirmed: 1`）；未确认不要带，不要绕过 |
| `409 E_CONFIRM_REQUIRED` | 需要确认（非 SFW/高风险/>3 段/覆盖成片等） | 把 `message` 与 `details`（impact/confirm_reasons/reason/count）给用户；确认后按提示带 `confirm:true`（adult/mixed 加 `adult_consent_confirm`/`adult_consent`/`confirm_adult`；成片 `confirm:true`） |
| `409 E_ACK_REQUIRED` | 存在需人工接受的 warning | 把 `details.warnings` 给用户；确认后 `ack_warnings:["*"]` 或具体 code；**硬拦 errors 不可 ack** |
| `409 E_REVISION_CONFLICT` | 项目 revision 变了 | 重新 `mw_project_get` 取 `revision`，向用户说明后重提交（带新 `base_revision`） |
| `409 E_CONFLICT` | `expected_plan_hash` 或创作文档 `base_version` 不一致 | 重新 `mw_plan_preview` 或重新 `*_get` 后重试 |
| `422 E_VALIDATION` | 规则/参数校验未通过 | 看 `details.errors`（code/message/fix），用 `mw_plan_preview` 调配置；不要硬闯 |
| `422 E_MODEL_MISSING` | 缺模型/节点 | `mw_doctor`/`mw_models_list` 确认；换 recipe 或补权重；不假成功 |
| `503 E_COMFY_OFFLINE` | 8188 不可达 | 告知用户启动 8188；任务可排队等待，不要重复提交/不要抢 GPU |
| `404 E_NOT_FOUND` | 项目/段/任务/成片不存在 | 核对 `pid`/`sid`/`jid`/`ep`（先 `mw_segments_list`/`mw_jobs_list`/`mw_finish_status`） |
| `E_TIMEOUT` | HTTP 超时（成片 600s / 剪辑渲染 600s） | 成片先 `mw_finish_status` 看是否已生成，**不要立刻重复提交**；其他先 `mw_status`/`mw_queue` |
| `E_WORKBENCH_UNREACHABLE` | 8780 未启动/重启中 | 告知用户启动工坊（仓库根目录的启动脚本或 `.venv\Scripts\python -m app.main`）；恢复后重试 |
| `E_INVALID_ARGS` | 工具参数类型/必填/枚举/未知键错误 | 按 `fix` 修正参数；不要猜 |

## 6. 环境与已知限制

- **Host-only 工具桥**：不做 DSH 设置页/客户端入口/iframe（工作台 UI 直接开 `http://127.0.0.1:8780`）、不做任务桥（工坊 → DSH 自动唤起）。助手模型可通过插件桥接切换（见上）；其他 DSH 设置请到 DSH 界面。
- **选版**：生成成功且该资产/段尚无选中版本时会自动选中首版；重出保留旧版本。没有专用 `mw_asset_select`/`mw_keyframe_select` 工具——需要人工挑版本时，用 `mw_api_request` 调 `POST /api/assets/{aid}/select`、`POST /api/keyframes/{kid}/select`，或到工作台操作。
- **删除/归档**：没有专用 `mw_*` 删除/归档工具（避免误删）；如用户明确要求并确认授权 AI 执行，再用 `mw_api_request` 调 `DELETE /api/workflows/{wid}`、`POST /api/projects/{pid}/archive` 等（被 `E_AI_CONFIRM_REQUIRED` 拦下时确认后带 `ai_confirm:true`），或在工作台操作。
- **成片**：`POST /api/projects/{pid}/finish` 是同步接口（ffmpeg 在请求内执行，工具预算约 600s；前端等待更久），成功返回 `files[]`（1x/1.25x，配乐时加 1x_music/1.25x_music）、`subtitles`、`cards`、`report`；不走 jobs 队列。`template=FT-CARDS-HARDSUB` 叠加本集悬浮卡片（无卡片时给出 warning）；`FT-RAW` 不烧字幕/不叠卡片/不使用配乐。`GET /finish` 看历史与最新；`deliver` 只写交付清单。
- **剪辑渲染**：`mw_edit_render` 也是同步接口（最长约 600s，不走 jobs），输出 `06_edit/epNN/<timestamp>/` 下的 `edit_1x.mp4`、`edit_1.25x.mp4`、`subtitles.srt`、`report.json`；返回 `files/duration_sec/subtitles/cards/report_path/warnings`。字幕/卡片按 1:1 时间轴烧录叠加，1.25× 不重算。创作工作台页面（无限画布/视频剪辑台/字幕台）在 8780 浏览器 UI，插件通过 `mw_*` 工具操作其文档。
- **audit**：写请求带 `X-Manju-Actor: agent` 审计标记；工坊不鉴权、插件不读/不发 token。
- **公开 starter 素材**：仓库不附带四视图图片、用户项目/产物、日志、私有模型权重；示例模型名仅用于演示 registry 结构，实际出图/出片前请按本机权重替换并确认 `mw_models_list` 的 `available`。
- 工坊目录：`workspacePath` 在 `mw_status.plugin.workspacePath`；项目产物在 `projects/<pid>/`，媒体 URL 为 `/api/media/<pid>/<rel>`；工作流产物在 `exports/workflows/<wid>/<rid>/`，媒体 URL 为 `/api/workflows/media/<rel>`（`outputs[].url` 已给出）。

## 7. 给用户汇报的要点

- 项目：`title` + `pid`（`p_...`）、画风/评级、段数、revision。
- 状态：哪些阶段完成（`mw_segments_list` 的 `stage_states`/`selected`）、stale/失败 job 及错误 code。
- 生成：`run_id`/`job_ids` 与最终 job 状态；产物路径/版本；失败则给 `code/message/fix` 与下一步。
- 成片/交付：`files[].path`（或 `url`）、`subtitles.burned`、`report.warnings`、`delivery_id`、`manifest_path`。
- 工作流：`wid`（`wf_...`）、`workflow.kind/node_count`、analysis 的模型/LoRA/缺失节点、`run_id`（`wfr_...`）、运行状态、`outputs[].path/url`、失败时 `error.code/message/fix`。
- 不夸大、不编造；未验证/未运行的步骤明确说明（如 ComfyUI 离线时任务仅排队）。
