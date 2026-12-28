# API 概览（API Overview）

本文按路由文件汇总公开版的主要 HTTP API，便于集成、脚本与排障。**权威清单以运行中的 OpenAPI 为准**：`GET /api/docs`（Swagger UI）与 `GET /api/openapi.json`。端点来自 `app/api/routes_*.py` 与 `app/main.py`；个别内部/插件桥接口不面向普通用户。

---

## 1. 基础约定

| 项 | 约定 |
| --- | --- |
| Base URL | `http://127.0.0.1:8780`（默认只监听 loopback）。 |
| 路由前缀 | 所有 API 均在 `/api` 下；未知 `/api/*` 返回 JSON 404（不会回退 SPA HTML）。 |
| 鉴权 | **无登录、无 token**（本地单用户）。`require_token` 是兼容性 no-op；不要暴露到局域网/公网。 |
| 内容类型 | 请求/响应 JSON（`application/json`）；SSE 为 `text/event-stream`；媒体/备份为文件流。 |
| 成功包络 | 多数端点返回 `{"ok": true, "data": ...}`；例外：`GET /api/health` 返回 `{"ok": true, "status": "ok", "version": "..."}`。 |
| 错误包络 | `{"ok": false, "error": {"code": "...", "message": "...", "fix": "...", "details": {...}}}`（`fix`/`details` 可选）。 |
| 并发保护 | 计划切换/预览支持 `base_revision`、`expected_plan_hash`；创作工作台文档支持 `base_version`；过期返回 409。 |
| 缓存 | `/api/*` 响应带 `Cache-Control: no-store`；SPA 外壳同样不缓存。 |

### 1.1 Actor 与 AI 确认

- 浏览器页面以默认 actor `owner` 调用；Agent/DSH 插件带 `X-Manju-Actor: agent`（可带 `X-Manju-Agent-Task`）。
- 生产/成片/交付/渲染/工作流运行/审批/选择/重试/删除生成内容/恢复/接尾帧与参考图写入等接口由 `assert_human_production` 保护：
  - `owner` 直接通过；
  - `agent` 未获授权 → `409 E_AI_CONFIRM_REQUIRED`；
  - 用户明确授权后，对**本次请求**带 `X-Manju-AI-Confirmed: 1` 或查询参数 `?ai_confirm=1`（DSH 工具为 `ai_confirm:true`）；每次放行写 `events(type=ai_confirm.used)` 审计。
- `confirm:true` 是**业务确认**（>3 段、覆盖成片、删除、取消活动任务等），与 `ai_confirm` 两层独立。
- 取消单任务、队列暂停/恢复、读取类接口、知识库写入等按路由实现不要求 `ai_confirm`；批量取消活动任务仍要求 `confirm:true`。

### 1.2 错误码

| HTTP | code | 含义 |
| --- | --- | --- |
| 400 | 视业务 | 通用 `ManjuError`。 |
| 403 | `E_FORBIDDEN` | 路径越界（如 `/api/media`、工作流媒体）。 |
| 404 | `E_NOT_FOUND` / `E_HTTP_404` | 资源或 API 不存在。 |
| 409 | `E_CONFLICT` | 版本/计划哈希冲突、并发冲突。 |
| 409 | `E_CONFIRM_REQUIRED` | 需要业务确认（`confirm:true` 等）。 |
| 409 | `E_AI_CONFIRM_REQUIRED` | Agent 未获用户授权（`ai_confirm`）。 |
| 409 | `E_BUSY` | 恢复备份时有活动任务/助手回合/收件箱请求。 |
| 422 | `E_VALIDATION` | 参数/业务校验失败（`details.errors` 可含逐项错误）。 |
| 422 | `E_MODEL_MISSING` / `E_TOOLCHAIN` | 缺模型/节点；工具链不可用。 |
| 503 | `E_COMFY_OFFLINE` | ComfyUI 不可达（生成前/工作流运行等）。 |
| 500 | `E_BACKUP_FAILED` / `E_RESTORE_FAILED` / `E_INTERNAL` 等 | 内部/维护失败；尽量带 `fix`。 |
| — | 任务级：`E_CANCELLED`、`E_TIMEOUT`、`E_OOM`、`E_COMFY_REJECT`、`E_OUTPUT_MISSING`、`E_CONTINUITY_FRAME`、`E_INTERRUPTED` 等 | 记录在 `jobs.error_code` / `runs` 中；不一定以 HTTP 错误返回。 |

> 任务提交类接口（生成/继续/配乐）通常返回 `201` 与 `run_id`/`job_ids`；提交后请轮询 `GET /api/jobs/{jid}` 或 `GET /api/projects/{pid}/jobs`。成片 `POST /finish`、剪辑渲染 `POST /edit/render` 为同步请求。

### 1.3 常用查询参数

`ep`（集号，默认 1）、`status`、`stage`、`kind`、`q`、`limit`、`offset`、`full`、`after_id`、`base_revision`、`expected_plan_hash`、`confirm`、`ai_confirm`。列表接口一般返回 `{items, total}` 或含 `counts`。

---

## 2. 健康、状态与系统

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 存活检查：`{ok:true, status:"ok", version}`；不查 DB/ComfyUI。 |
| GET | `/api/version` | 应用/规则/registry 版本。 |
| GET | `/api/status` | 应用/目录、ComfyUI 在线与设备、tela 可选状态、DSH 心跳、磁盘、registry 路径、前端 dist 是否存在。 |
| GET | `/api/doctor` | 体检：registry / ComfyUI / tela / ffmpeg / 磁盘 / DB；`ok` 不因 ComfyUI 离线而失败（其余检查按实现）。 |
| GET | `/api/comfyui/logs` | 只读 ComfyUI 控制台尾部 + 历史执行错误（`tail` / `errors` / `history`；若公开版移除 helper 则可能不存在，以代码为准）。 |
| GET | `/api/queue` | Worker 状态、暂停、当前任务、任务计数、ComfyUI `own_busy/external_busy/...` 占用摘要。 |
| POST | `/api/queue/pause` / `/api/queue/resume` | 暂停/恢复新任务派发（不杀当前任务）。 |
| POST | `/api/health/check` | 程序性 DSH↔工坊自检（不调用 AI、不创建会话）。 |
| GET | `/api/events?project=&after_id=` | SSE 事件流（`text/event-stream`，带心跳）。 |
| GET | `/api/projects/{pid}/events` | 项目事件列表（`after_id`、`limit`）。 |
| GET | `/api/projects/{pid}/manifest` | 项目产物清单。 |

---

## 3. 目录（模型 / 画风 / 配方 / 模板）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/models` | 模型列表（`kind` / `family` / `status` / `q` / `limit` / `offset`）。 |
| GET | `/api/models/{mid}` | 模型详情（`mid` 可含路径）。 |
| POST | `/api/models/refresh` | 触发模型发现/刷新（对照 ComfyUI；需 ComfyUI 或缓存）。 |
| GET | `/api/styles`、`/api/styles/{sid}` | 画风列表/详情（含 `fourview_urls`、推荐 recipe）。 |
| GET | `/api/styles/{sid}/fourview/{idx}` | 画风四视图文件（若存在；公开 starter 无四视图）。 |
| GET | `/api/recipes`、`/api/recipes/{rid}` | recipe 列表（`kind` / `rating` / `status` / `style` / `motion` / `toolchain` / `q`）/详情。 |
| POST | `/api/recipes` | 保存用户 recipe（DB）。 |
| GET | `/api/templates`、`/api/templates/{tid}` | 模板列表（`kind`）/详情（内置 + 用户）。 |
| POST | `/api/templates`、`/api/templates/import` | 保存/导入用户模板。 |
| GET | `/api/templates/{tid}/export` | 导出模板。 |

---

## 4. 项目、集、段、计划与切换

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/projects` | 项目摘要列表。 |
| POST | `/api/projects` | 新建项目（`title` 必填；`template`、`profile`、`content_rating`、`style`、`motion`、`episodes`、`segments_per_episode`、`defaults`、`adult_consent_confirm` 等；`adult/mixed` 需 18+ 确认）。 |
| GET | `/api/projects/{pid}` | 项目详情、集、段摘要、registry fingerprint。 |
| PATCH | `/api/projects/{pid}` | 更新项目字段。 |
| POST | `/api/projects/{pid}/archive` | 归档项目（无删除项目接口）。 |
| GET/POST | `/api/projects/{pid}/episodes` | 集列表/新增。 |
| PATCH | `/api/episodes/{eid}` | 更新集。 |
| GET/POST | `/api/projects/{pid}/segments` | 段表（`ep`、`view`）/新增段。 |
| PATCH | `/api/segments/{sid}` | 更新段（`approved`/`status` 审批字段对 agent 需 `ai_confirm`）。 |
| GET | `/api/projects/{pid}/plan` | 有效计划（`ep`+`seg` 可解析单段；`branch`）。 |
| GET | `/api/projects/{pid}/plan/summary` | 计划摘要。 |
| POST | `/api/projects/{pid}/plan/preview` | 只读预览切换（`scope`、`patch`、`apply_to`、`base_revision`、`expected_plan_hash`）。 |
| POST | `/api/projects/{pid}/switch` | 应用切换（`apply:"plan"|"rerun"`、`apply_to`、`confirm`、`ack_warnings`、`adult_consent`、`ai_confirm` 等；`rerun` 对 agent 需授权）。 |
| POST | `/api/projects/{pid}/validate` | 项目校验（`valid/errors/warns/needs_adult_consent`）。 |
| POST | `/api/import/preview`、`/api/import/apply` | 旧项目导入预览/应用（也支持 `/projects/{pid}/import/preview|apply` 别名）；源目录只读。 |

---

## 5. 原文、剧本与提示词

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/PUT | `/api/projects/{pid}/source` | 原文读写。 |
| GET/PUT | `/api/projects/{pid}/screenplay` | 剧本文档读写。 |
| POST | `/api/projects/{pid}/screenplay/parse` | 原文/剧本文本 → 段表（默认预览；`apply:true` 写入；`replace` 需 `confirm`；`auto_prompts`）。 |
| POST | `/api/projects/{pid}/screenplay/import` | 从 JSON 导入段表（保留 `meta`、`prompt_text` 等）。 |
| POST | `/api/projects/{pid}/prompts/compile` | 编译提示词（`ep`/`segs`/`force`/`auto`；读取接尾帧与参考图顺序）。 |
| GET/PUT | `/api/segments/{sid}/prompts` | 读取/保存某段提示词版本（PUT 创建 manual 新版本并选中）。 |
| POST | `/api/segments/{sid}/prompts/lint` | 提示词 lint（C20 最小硬规则）。 |
| DELETE | `/api/segments/{sid}/prompts/{pvid}` | 删除提示词版本（`confirm=true`；当前版本删除后回退）。 |
| DELETE | `/api/segments/{sid}` | 删除段（`confirm=true`；需授权）。 |

---

## 6. 资产、关键帧卡片与图片

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/POST | `/api/projects/{pid}/assets` | 资产列表/新增资产。 |
| PATCH | `/api/assets/{aid}` | 更新资产（如 `meta.visual`）。 |
| POST | `/api/projects/{pid}/assets/generate` | 入队资产生成（`targets`、`force`、`confirm`、`base_revision`；可带逐项 `prompt`）。 |
| POST | `/api/assets/{aid}/select` | 选择资产版本（需授权）。 |
| DELETE | `/api/assets/{aid}` / `/api/assets/{aid}/versions/{vid}` | 删除资产/版本（`confirm=true`；需授权）。 |
| GET | `/api/projects/{pid}/keyframes` | 关键帧图片列表（`q`、`segment_id`、`status`）。 |
| GET/POST | `/api/projects/{pid}/keyframe-cards` | 关键帧卡片（资料）列表/新增（`q`、`segment_id`、`has_image`）。 |
| PATCH/DELETE | `/api/keyframe-cards/{cid}` | 编辑/删除卡片（删除卡片同时删其图片；`confirm=true`）。 |
| POST | `/api/projects/{pid}/keyframe-cards/generate` | 按卡片入队生成/重抽（`card_ids`、`force`、`confirm`）。 |
| POST | `/api/projects/{pid}/keyframe-cards/batch` | 卡片批量：`delete` / `delete_images` / `select` / `update` / `move` / `generate`。 |
| POST | `/api/projects/{pid}/keyframe-cards/{cid}/image` | 手动新增/替换卡片图片（复制已有关键帧/资产版本/项目内图片）。 |
| POST | `/api/projects/{pid}/keyframes` | 手动新增关键帧（兼容旧接口；`segment_id`、来源、`prompt_text`、`select` 等）。 |
| POST | `/api/projects/{pid}/keyframes/generate` | 按段入队关键帧生成（`ep`/`segs`/`segment_ids`/`force`/`confirm`）。 |
| POST | `/api/projects/{pid}/keyframes/batch` | 图片批量：`delete` / `select` / `generate`。 |
| POST | `/api/keyframes/{kid}/select` | 设为段首帧（需授权）。 |
| PATCH/DELETE | `/api/keyframes/{kid}` | 编辑（提示词/备注/关联段/设为当前）/删除图片（`confirm=true`；需授权）。 |
| GET | `/api/segments/{sid}/keyframe-refs` | 关键帧参考图选择器上下文（自动默认、已存顺序、占位符、工作流槽位、warnings）。 |

---

## 7. 视频与接上段尾帧

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/projects/{pid}/clips` | 视频片段列表（版本/选中）。 |
| POST | `/api/clips/{cid}/select` | 选择片段版本（需授权；触发后续 stale 规则）。 |
| DELETE | `/api/clips/{cid}` | 删除片段（`confirm=true`；需授权；当前片段删除会回退）。 |
| POST | `/api/projects/{pid}/video/generate` | 入队视频生成（`ep`/`segs`/`segment_ids`/`mode`/`force`/`confirm`）。 |
| POST | `/api/segments/{sid}/video/generate` | 单段入队。 |
| POST | `/api/projects/{pid}/continue` | 逐阶段推进（资产→关键帧→视频；`confirm:true` 必填；视频阶段按规则刷新自动提示词）。 |
| GET | `/api/segments/{sid}/video-refs` | 视频参考图/占位符/接尾帧上下文。 |
| PUT | `/api/segments/{sid}/video-refs` | 保存视频参考图选择与顺序（需授权）。 |
| PUT | `/api/segments/{sid}/video-continuity` | 保存/关闭单段接尾帧（`enabled`、`target`；需授权）。 |
| POST | `/api/projects/{pid}/video-continuity/batch` | 批量设置接尾帧（`segment_ids`、`enabled`、`target: auto/first_frame/reference/off`；需授权）。 |

详见 [`video-continuity.md`](video-continuity.md)。

---

## 8. 任务、运行、队列与 Gate

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/jobs` | 任务列表（`project`、`status`、`stage`、`run_id`、`limit`、`full`）。 |
| GET | `/api/projects/{pid}/jobs` | 项目任务列表。 |
| GET | `/api/jobs/{jid}` | 任务详情（状态、进度、错误、params/result、logs_path）。 |
| POST | `/api/jobs/{jid}/cancel` | 取消任务（queued 立即；running 置“取消中”并等待 ComfyUI 确认）。 |
| POST | `/api/projects/{pid}/jobs/cancel` | 取消项目全部活动任务（`confirm:true`）。 |
| POST | `/api/jobs/{jid}/retry` | 重试（新 job；旧产物保留；需授权）。 |
| GET | `/api/runs`、`/api/runs/{rid}` | 运行批次列表/详情。 |
| POST | `/api/runs/{rid}/cancel` | 取消一个 run（其活动任务）。 |
| GET | `/api/queue` | 队列与 Worker 状态。 |
| POST | `/api/queue/pause`、`/api/queue/resume` | 暂停/恢复派发。 |
| GET | `/api/projects/{pid}/gates` | Gate 结果列表（`gate`、`status`）。 |
| POST | `/api/gates/{gid}/confirm` | 确认 gate（需授权）。 |
| POST | `/api/batch/jobs/cancel` | 批量取消：`{job_ids?}` / `{project_id, all?}` / `{all:true}`，`confirm:true`。 |
| POST | `/api/batch/jobs/retry` | 批量重试：`{job_ids?}` / `{all:true, project_id?, limit?}`。 |

---

## 9. 成片、交付与配乐

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/projects/{pid}/finish` | **同步**出成片（`ep`、`template`、`subtitles`、`music`、`confirm`、`ai_confirm`）；缺失片段 422；覆盖需 `confirm:true`。 |
| GET | `/api/projects/{pid}/finish` | 成片状态（`ep`）：`available/latest/deliveries`。 |
| GET | `/api/projects/{pid}/deliveries` | 交付历史（`ep`）。 |
| POST | `/api/projects/{pid}/deliver` | 标记交付并写 `deliver-manifest.json`（`delivery_id` / `ep`；需授权）。 |
| DELETE | `/api/projects/{pid}/deliveries/{did}` | 删除交付/成片文件（`confirm=true`；需授权）。 |
| POST | `/api/projects/{pid}/finish/validate` | 只读验收（`ep` 或 `delivery_id`）。 |
| GET | `/api/projects/{pid}/music` | 配乐列表（`ep`）。 |
| GET/POST | `/api/projects/{pid}/music/plan` | 配乐方案预览（POST 可带人工覆盖；只读）。 |
| POST | `/api/projects/{pid}/music/generate` | 入队配乐生成（`confirm`/`ai_confirm` 等）。 |

---

## 10. 工作流

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/workflows` | 工作流列表（含 `last_run`）。 |
| POST | `/api/workflows/import` | 导入 ComfyUI API JSON（画布格式拒绝）；自动分析/绑定。 |
| POST | `/api/workflows/generate` | 生成新工作流：直接 `json`/`graph`，或按 `recipe_id` + 覆盖参数。 |
| GET/PATCH/DELETE | `/api/workflows/{wid}` | 详情（`sections` 可选 graph/analysis/bindings/last_run/source）/改名与绑定/删除（需授权）。 |
| POST | `/api/workflows/{wid}/weights` | 改权重文件名（`updates:[{node_id,field,value}]`）。 |
| POST | `/api/workflows/{wid}/loras` | 新增 LoRA（`lora_name`、`strength`、`class_type`）。 |
| PATCH/DELETE | `/api/workflows/{wid}/loras/{nid}` | 修改/删除 LoRA（自动重连下游）。 |
| POST | `/api/workflows/{wid}/run` | 后台运行（提交即返回 `run_id`；需授权）；`prompt`/`negative_prompt`/`images`/`params`/`project_id`。 |
| GET | `/api/workflows/{wid}/runs` | 运行历史（`limit`）。 |
| GET | `/api/workflows/runs/{rid}` | 运行详情/输出/错误。 |
| POST | `/api/workflows/runs/{rid}/cancel` | 协作式取消。 |
| DELETE | `/api/workflows/{wid}/runs/{rid}` | 删除运行记录与输出（`confirm=true`；需授权）。 |
| GET | `/api/workflows/media/{rel:path}` | 工作流产物（限制在 `exports/` 内）。 |
| POST | `/api/projects/{pid}/workflows/import-clip` | 把成功运行的视频输出导入为项目 clip 版本（需授权）。 |

---

## 11. 创作工作台

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET/PUT | `/api/projects/{pid}/canvas` | 无限画布读取/整份保存（`base_version`）。 |
| POST | `/api/projects/{pid}/canvas/ops` | 局部 ops（`add_node/update_node/delete_node/add_edge/update_edge/delete_edge/set_viewport`）。 |
| GET/PUT | `/api/projects/{pid}/edit` | 剪辑时间线读取/整份保存（`ep`、`base_version`）。 |
| GET | `/api/projects/{pid}/edit/sources` | 可加入时间线的素材。 |
| POST | `/api/projects/{pid}/edit/ops` | 局部 ops（`add_clip/update_clip/move_clip/trim_clip/split_clip/delete_clip/set_view`）。 |
| POST | `/api/projects/{pid}/edit/render` | **同步**渲染（`ep`、`subtitles`、`cards`、`rate_1_25`；需授权）。 |
| GET/PUT | `/api/projects/{pid}/subtitles` | 字幕文档读取/整份保存（`ep`、`base_version`）。 |
| POST | `/api/projects/{pid}/subtitles/ops` | 局部 ops（`add_cue/update_cue/delete_cue/split_cue/merge_cues/set_style/replace_cues`）。 |
| POST | `/api/projects/{pid}/subtitles/from-segments` | 从段表/已选 clips 生成 cues（逐字不改写）。 |
| POST | `/api/projects/{pid}/subtitles/import-srt` | 导入 SRT（`text`）。 |
| GET | `/api/projects/{pid}/subtitles/export` | 导出 SRT（`srt`/`count`/`cues`）。 |
| GET/PUT | `/api/projects/{pid}/cards` | 悬浮卡片文档读取/整份保存（`ep`、`base_version`）。 |
| POST | `/api/projects/{pid}/cards/ops` | 局部 ops（`add_card/update_card/delete_card/set_canvas`）。 |

---

## 12. 技能与经验库

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/knowledge` | 列表（`q`、`kind`、`source`；不含全文）+ `counts`/`sources`/`kinds`。 |
| GET | `/api/knowledge/{kid}` | 详情（含 `content`；全部 `editable:true`）。 |
| POST | `/api/knowledge/entries` | 统一新建（`kind`：`note/skill/spec/reference/doc`；`title`、`content`、`category`、`tags`、`description`、`pinned`、`slug`）。 |
| PATCH | `/api/knowledge/entries/{kid}` | 编辑（文件来源原位写回 + 备份；重复正文副本同步）。 |
| DELETE | `/api/knowledge/entries/{kid}?confirm=true` | 删除（文件来源进回收站；`confirm` 必填）。 |
| POST | `/api/knowledge/batch` | 批量：`{action:"delete", ids, confirm?}` / `{action:"update", ids, fields:{category?, add_tags?, remove_tags?, pinned?}}`。 |
| POST/PATCH/DELETE | `/api/knowledge/notes`、`/api/knowledge/notes/{nid}` | 旧经验笔记接口（保留兼容）。 |

---

## 13. AI 助手与 DSH 集成

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| POST | `/api/integrations/dsh/hello` | 插件心跳/上报（origin、route、版本、模型目录、默认模型）。 |
| GET | `/api/integrations/dsh` | 当前集成状态/探针。 |
| POST | `/api/health/check` | 程序性双向自检（不调用 AI、不创建会话）。 |
| GET | `/api/assistant/status` | 助手状态、DSH 连接、当前会话/模型摘要。 |
| GET/PUT/DELETE | `/api/assistant/models`、`/api/assistant/model` | 模型目录/选择/恢复默认。 |
| GET | `/api/assistant/messages` | 当前会话消息（`sync_dsh` 可选）。 |
| GET/POST | `/api/assistant/conversations` | 会话列表/新建。 |
| POST | `/api/assistant/conversations/{cid}/select` | 切换当前会话。 |
| DELETE | `/api/assistant/conversations/{cid}` | 删除会话（需授权；运行中同时取消）。 |
| POST | `/api/assistant/conversations/import-dsh` | 从 DSH 历史导入会话。 |
| GET | `/api/assistant/dsh/sessions` | 列出 DSH 会话。 |
| POST | `/api/assistant/sync` | 同步 DSH 会话历史。 |
| POST | `/api/assistant/chat` | 发送消息（`message`、`conversation_id?`、`context?`、`knowledge_ids?`、`wait_ms?`、`model?`）；入队收件箱等待插件处理。 |
| POST | `/api/assistant/poll` | 轮询当前回合（`conversation_id?`、`wait_ms?`、`force?`）。 |
| POST | `/api/assistant/questions/answer` | 提交工坊内 `ask_user_question` 回答（`question_id`、`answers[]`）；校验后入队 `question_answer`，回合继续运行。 |
| POST | `/api/assistant/cancel` | 取消当前回合。 |
| POST | `/api/assistant/reset` | 新建会话（保留旧会话）。 |
| GET | `/api/assistant/inbox` | 插件领取收件箱请求（内部桥）。 |
| POST | `/api/assistant/inbox/progress` | 插件回传过程（内部桥）。 |
| POST | `/api/assistant/inbox/result` | 插件回传结果（内部桥）。 |
| GET | `/api/assistant/tasks` | 只读任务收件箱视图（管理/排障）。 |

---

## 14. 管理与维护

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/admin/backups` | 备份列表。 |
| POST | `/api/admin/backup` | 创建备份（SQLite 在线 backup + 项目/registry/设置等）。 |
| GET | `/api/admin/backups/{name}` | 下载备份 ZIP（文件名白名单）。 |
| POST | `/api/admin/restore` | 恢复备份（`{name?, confirm:true}`；需授权；活动任务/助手回合时 409）。 |
| POST | `/api/admin/rebuild-index` | 重建模型可用性索引（扫描 ComfyUI `models/`；`COMFY_ROOT`）。 |
| GET | `/api/media/{rel:path}` | 项目媒体文件（`projects/` 内；路径逃逸 403）。 |

---

## 15. 关键流程示例

### 15.1 从建项目到成片（SFW）

```text
POST /api/projects {title, template:"T-PROJ-25DC-SUSPENSE", ...}         → {project}
POST /api/projects/{pid}/screenplay/parse {text, apply:true}             → 段表 + 自动提示词
POST /api/projects/{pid}/prompts/compile {ep:1}                          → 提示词版本
POST /api/projects/{pid}/continue {confirm:true}                         → {run_id, job_ids}（每次推进一个阶段）
GET  /api/jobs/{jid}（轮询）                                              → succeeded / failed
POST /api/projects/{pid}/finish {ep:1, template:"FT-STD-HARDSUB"}        → 成片（同步；覆盖需 confirm）
POST /api/projects/{pid}/finish/validate {ep:1}                          → 只读验收
POST /api/projects/{pid}/deliver {ep:1}                                  → 交付
```

> Agent 调用生产/成片/交付等时需先取得用户授权，再带 `ai_confirm:true`（HTTP 头/查询参数）；`confirm:true` 用于业务确认。

### 15.2 切换组合（先预览再应用）

```text
POST /api/projects/{pid}/plan/preview
  {"scope":{"kind":"project"}, "patch":{"video_recipe":"R-VID-NORMAL-PIKA"}, "apply_to":"existing"}
→ {plan_hash, impact, confirm_reasons, ...}

POST /api/projects/{pid}/switch
  {"scope":{"kind":"project"}, "patch":{"video_recipe":"R-VID-NORMAL-PIKA"},
   "apply":"plan", "apply_to":"existing", "confirm":true, "expected_plan_hash":"..."}
```

- `apply:"rerun"` 会入队重跑受影响段；对 agent 需 `ai_confirm`；对 owner 若涉及 ≥4 段等仍需 `confirm`。

### 15.3 批量取消任务

```text
POST /api/batch/jobs/cancel
  {"job_ids":["j_...","j_..."], "confirm":true}
→ {cancelled, requested, job_ids, requested_job_ids, skipped, missing, errors, active}
```

运行中任务进入“取消中”，由 Worker 定向中断并等待 ComfyUI 确认后落 `cancelled`；可轮询 `GET /api/jobs/{jid}` 或 `GET /api/queue`。

### 15.4 助手消息（简化）

```text
POST /api/assistant/chat
  {"message":"看一下工坊状态", "knowledge_ids":["skill-..."], "wait_ms":0}
→ {conversation_id, messages, running, ...}

POST /api/assistant/poll {"conversation_id":"...", "wait_ms":5000}
→ {messages, running, ...}   // 过程见 messages[].process
```

> 需要 DSH 插件在线；无插件时助手返回离线状态，不伪造回复。

---

## 16. 兼容性与变更

- API 为本地内部接口，v0.1.0 不承诺跨版本稳定；升级前请备份并查看 `CHANGELOG.md`。
- 公开 starter 与私有部署的差异主要在 `registry/` 与可选 DSH 集成，API 形态一致。
- 更完整的字段/错误说明请直接看 `GET /api/openapi.json` 与对应路由源码。
