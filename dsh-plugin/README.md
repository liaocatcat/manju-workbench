# dsh-manju-workbench · 漫剧工坊 DSH 插件

把本机 **Manju Workbench（漫剧工坊，`http://127.0.0.1:8780`）** 封装成 DSH Host 插件的 **60 个 `mw_*` 工具**，并注册运行时技能 `manju-workbench`。装好后，任何 DSH 会话都可以直接驱动工坊完成：

**建项目 → 选画风/组合/模板 → 原文解析与提示词 → 资产/关键帧/视频生成 → 任务轮询 → 成片与交付**；同时覆盖 **工作流**（导入 / 按 recipe 生成 / 改权重与 LoRA / 运行 / 取消）、**创作工作台**（无限画布 / 视频剪辑台 / 字幕台 / 悬浮卡片）以及 **`mw_api_request` 通用兜底**（任意 `/api/` 接口）。

> 本目录是 `manju-workbench` 仓库的 DSH 插件子目录。公开仓库自带的 starter registry 仅含 **SFW 示例配置**（示例画风/模板/recipe/模型名），**不包含**非 SFW 配方/模板/模型，也不包含用户项目、产物、日志或私有素材；模型文件名是示例占位，实际使用前请按本机权重替换。许可与免责声明见仓库根 [`../LICENSE`](../LICENSE)（MITNC-1.0）。

---

## 1. 特性与范围

- **60 个 `mw_*` 工具**：只读查询、项目/计划/剧本/提示词、生产入队与任务、成片/交付、工作流、创作工作台、通用 API 兜底。
- **运行时技能 `manju-workbench`**：随插件注册，告诉 DSH 会话怎么正确使用这些工具、哪些操作需要确认、如何排障；卸载插件即消失。
- **Host-only**：只注册 Host 工具与技能，**不做** DSH 客户端设置页/iframe/composer 按钮；工作台 UI 直接在浏览器打开 `http://127.0.0.1:8780`。
- **零依赖**：只用 Node 内置 `fetch` / `AbortSignal.timeout` / `node:fs` / `node:crypto`，无 `dependencies` / `devDependencies`，无 install 脚本。
- **无鉴权、不碰 token**：工坊仅监听本机、无鉴权；插件不读取任何 token 文件，不发送 `Authorization` / `X-Manju-Token`；写请求仅带 `X-Manju-Actor: agent` 审计标记。
- **不假成功**：后端业务错误原样透传为 `{ok:false, code, message, fix?, details?}`；生成/成片/渲染是否成功以实际 job 状态与返回文件为准。
- **两层确认**：业务确认 `confirm:true`（>3 段、覆盖成片等）与 AI 执行授权 `ai_confirm:true`（用户明确“确认授权 AI 执行”）严格分开，详见「AI 确认闸门」。
- **工坊 AI 助手桥接**：工坊内的「AI 助手 / 悬浮助手」通过本插件驱动 DSH 会话，可调用同一套 `mw_*` 工具；插件在 hello 心跳里上报 DSH 模型目录与默认模型，支持在工坊侧切换助手模型。
- **工坊内回答提问**：工坊 AI 助手启动的 DSH 会话调用阻塞式 `ask_user_question` 时，插件把问题发布到工坊回答卡片，用户提交后把答案交回 DSH 并保持回合继续；其它 DSH 会话的提问仍由 DSH 原回答界面处理。

### 公开 starter 与仓库边界

公开仓库提供的是**可运行的 SFW starter**，用于演示和二次开发：

| 类别 | 公开 starter 内容 |
|---|---|
| 画风（8） | `real_a`、`real_b`、`d25_a`、`d25_b`、`d25_c`、`d25_d`、`d25_e`、`anime` |
| project 模板（4） | `T-PROJ-REAL-A-DRAMA`、`T-PROJ-25DC-SUSPENSE`、`T-PROJ-ACTION-H3`、`T-PROJ-25DE-STYLE` |
| image recipe（4） | `R-IMG-H3-REAL`、`R-IMG-25D-V1`、`R-IMG-ANIME-V1`、`R-IMG-25DE` |
| keyframe recipe（2） | `R-KF-COMPOSE-QWEN`、`R-KF-COMPOSE-H3` |
| video recipe（4） | `R-VID-NORMAL-TURBO8`、`R-VID-NORMAL-PIKA`、`R-VID-REF2VA`、`R-VID-FL2VA` |
| finish recipe（4） | `FT-STD-HARDSUB`、`FT-CARDS-HARDSUB`、`FT-MUSIC-1.25X`、`FT-RAW` |
| prompt 模板（5） | `PT-H3-REF2VA-BASE`、`PT-H3-I2VA-BASE`、`PT-H3-FL2VA-BASE`、`PT-H3-ACTION-BASE`、`PT-H3IMAGE-5SECTION` |
| 规则摘要（5） | `C01`、`C02`、`C03`、`C08`、`C13`（可执行校验在 `app/core/validator.py`） |
| 模型清单（16） | 中性示例名（`minimax_h3_*`、`qwen_image_2.1_base_int8`、`moss_*`、`pika_h3_flex...`、`minimax_h3_ref2v_turbo_8step...` 等），需按本机实际权重替换 |

> 公开 starter **不附带四视图图片素材**（`mw_styles_list` 的 `fourview_urls` 可能为空）、不附带模型权重、不包含用户项目/成片/日志。配方、模板、画风与模型一律以 `mw_*_list` 的实时返回为准。

---

## 2. 兼容性与要求

- **DSH**：`0.3.0-rc.1` 或更高（`package.json` 声明 `"engines": {"dsh": "^0.3.0-rc.1"}`）。插件按 DSH 0.3.0-rc.1 的 Host 插件契约实现（`ctx.tools.register`、`ctx.effect`、`ctx.inject(['skills'])`、`ctx.inject(['sessionController'])`、bundle 安装/HMR）。**DSH 升级后请先核对当前 DSH 版本**；若新版本改变了插件契约或 `engines` 校验，请按 DSH 文档调整 `package.json` 与插件代码后再安装。
- **Node.js**：使用 DSH 自带的 Node（插件零依赖；参考开发环境 Node 24，使用内置 `fetch` / `Response` / `AbortSignal.timeout`）。
- **操作系统**：工坊服务可在本机运行于 Windows / macOS / Linux；`install.ps1` 是 Windows PowerShell 的可选辅助脚本，其他平台直接使用 `plugin_manager` 即可。
- **工坊**：需先启动 Manju Workbench（默认 `http://127.0.0.1:8780`）。启动后 `GET /api/health` 应返回 `{"ok":true,"service":"manju-workbench"}`。工坊离线时插件仍可安装，但 `mw_*` 调用会返回 `E_WORKBENCH_UNREACHABLE`。

---

## 3. 安装

> 本地目录安装会被 pnpm `link` 到 DSH profile，所以**源码唯一源就是本目录**；之后修改 `lib/index.js` / `SKILL.md` 后，用 `plugin_manager action=set_plugin target=include:manju-workbench enabled=true` 触发重载（或重启 DSH），无需重新安装。
> `set_plugin` 用 entryId `include:manju-workbench`；`remove_bundle` 用 bundle 名 `dsh-manju-workbench`。

### 3.1 安装前准备（建议）

1. 启动工坊并确认健康：`GET http://127.0.0.1:8780/api/health` → `{"ok":true,"service":"manju-workbench"}`。
2. （可选，Windows）备份 DSH profile 清单，便于应急回滚：

```powershell
cd <本仓库>\dsh-plugin
pwsh -File .\install.ps1 -Mode Backup
# → 生成 <profile>\.bak-dsh-manju-<时间戳>\{package.json,cordis.patch.yml,pnpm-lock.yaml,backup-manifest.json}
```

`install.ps1` **不会**直接安装或修改 profile；它只做预检（`-Mode Check`）、备份（`-Mode Backup`）、状态（`-Mode Status`）和应急回滚（`-Mode Rollback`）。profile 目录默认 `%USERPROFILE%\.dsh\profiles\desktop`（或 `$env:DSH_PROFILE_DIR`），如你的 DSH profile 在别处，请传 `-ProfileDir "<profile 目录>"`。

### 3.2 官方安装（二选一）

- **在 DSH 会话里用 `plugin_manager`**（推荐）：

  ```
  plugin_manager action=install_bundle target="<本仓库>\dsh-plugin"
  ```

  `target` 必须是本目录的**绝对路径**。

- **或 UI**：DSH **设置 → 插件 → Add plugin**，选择本目录。

插件纯 JS、零依赖、无 install 脚本 → 无需 `approvedBuilds`；安装成功返回 `application: applied`（HMR 热加载，无需重启）。

### 3.3 安装后验证

1. `plugin_manager action=list_bundles`：出现 `dsh-manju-workbench`，`enabled=true`，行 `manju-workbench`；`plugin_manager action=list_plugins`：行 `manju-workbench` 为 active（`fiberPhase=active`）。
2. `cordis_inspect`：`{platform:"host", provider:"Tool", method:"listTools"}` → 应出现 **60 个 `mw_*` 工具**。
3. **新开一个 DSH 会话**（本会话的工具清单在启动时固定，旧会话可能看不到新工具）：直接说「看一下漫剧工坊状态」，应调用 `mw_status`；技能目录里应出现 `manju-workbench`。
4. 也可在会话里用 `skill` 加载 `manju-workbench` 查看操作手册。

### 3.4 重载 / 更新

修改插件文件后，在 DSH 会话执行：

```
plugin_manager action=set_plugin target=include:manju-workbench enabled=true
```

返回 `application=applied` 即已重载；工具 schema 与技能会在**新会话**中生效。若重载异常，重启 DSH 后核对 `list_plugins`。

---

## 4. 配置

插件配置来自 `cordis.patch.yml` 的 `insert` 行（`config` 整行替换；**不要手改 DSH profile**）：

```yaml
- insert:
    - id: manju-workbench
      name: dsh-manju-workbench
      config:
        workbenchUrl: 'http://127.0.0.1:8780'
        workspacePath: ''
```

| 键 | 默认 | 说明 |
|---|---|---|
| `workbenchUrl` | `http://127.0.0.1:8780` | 工坊地址；尾斜杠自动剥离，非法值回退默认。若工坊改了端口/主机，改这里。 |
| `workspacePath` | 空 | 可选，仅用于 `mw_status.plugin.workspacePath` 展示；插件通过 HTTP 访问工坊，不直接读写其文件。留空即可。 |
| `assistantModel` | 空（跟随 DSH 默认） | 可选，工坊 AI 助手会话使用的默认模型，形如 `{ provider: '<provider id>', model: '<model id>', reasoningEffort?: '<effort>' }`；为空时跟随 DSH 当前默认模型。工坊侧仍可按请求覆盖。 |

- 工坊**无鉴权、不需要 token**：插件不读取 `data/token.txt`，不发送 `X-Manju-Token` / `Authorization`。若 8780 上运行的是要求 token 的旧版工坊，工具会返回 `E_UNAUTHORIZED` 并提示升级/重启工坊（不重试、不带 token）。
- 修改 `cordis.patch.yml` 后，用 `plugin_manager action=set_plugin target=include:manju-workbench enabled=true` 重载（或重启 DSH）。

---

## 5. 工具清单（60 个 `mw_*`）

> 约定：成功返回 `{ok:true, ...}`；失败返回 `{ok:false, code, message, fix?, details?}`（后端 `error.code/message/fix/details` 原样透传）。默认输出有精简（`brief`）与 `full:true` 两种；列表类工具省上下文。
> 参数均为 JSON Schema 对象（`additionalProperties:false`；必填在 `required`；工具内自校验类型/枚举/范围/未知键）。

### 5.1 只读 · 系统 / 目录（6）

| 工具 | 后端 | 说明 |
|---|---|---|
| `mw_status` | `GET /api/status` + `GET /api/queue` + 可选 `POST /api/health/check` | 工坊/ComfyUI/tela/磁盘 + worker/暂停/当前任务/外部占用/任务计数 + 插件配置。**开场先调**。`self_check:true` 追加 DSH↔工坊双向程序性探针（心跳+收件箱回执，不调用 AI、不创建会话） |
| `mw_doctor` | `GET /api/doctor` | registry/ComfyUI/tela/ffmpeg/磁盘/DB；返回 `healthy`、`failed_checks` |
| `mw_styles_list` | `GET /api/styles` | 画风 + `fourview_urls`（公开 starter 可能为空）+ 推荐 recipe；`full?` |
| `mw_recipes_list` | `GET /api/recipes` | `kind? rating? status? style? motion? toolchain? q? full?` |
| `mw_templates_list` | `GET /api/templates` | `kind?`（project/prompt/action/finish）`full?`；project 含 `definition` |
| `mw_models_list` | `GET /api/models` | `kind? family? status? q? limit? offset? full?`；含 `available`；默认最多 50 条（工具侧切片） |

### 5.2 只读 · 项目 / 段表 / 计划 / 任务（10）

| 工具 | 后端 | 说明 |
|---|---|---|
| `mw_projects_list` | `GET /api/projects` | 项目摘要 |
| `mw_project_get` | `GET /api/projects/{pid}` | project/episodes/段 summary/fingerprint |
| `mw_segments_list` | `GET /api/projects/{pid}/segments` | `pid, ep?, view?` |
| `mw_plan_preview` | `POST /api/projects/{pid}/plan/preview` | **只读**；`pid, scope, patch, apply_to?, base_revision?, expected_plan_hash?, full?` |
| `mw_validate` | `POST /api/projects/{pid}/validate` | `valid/errors/warns/needs_adult_consent` |
| `mw_assets_list` | `GET /api/projects/{pid}/assets` | 资产 + 版本 + 选中版本 |
| `mw_jobs_list` | `GET /api/projects/{pid}/jobs` 或 `GET /api/jobs` | `pid?/project?, status?, stage?, run_id?, limit?, full?`；默认最近 20 条精简 |
| `mw_job_get` | `GET /api/jobs/{jid}` | 单任务完整详情（错误/进度/params/result/logs_path） |
| `mw_queue` | `GET /api/queue` | worker/计数/ComfyUI 占用摘要 |
| `mw_finish_status` | `GET /api/projects/{pid}/finish` | `pid, ep?`；`available/latest/deliveries` |

### 5.3 写入 · 项目 / 计划 / 剧本 / 提示词（6）

| 工具 | 后端 | 说明 / 确认 |
|---|---|---|
| `mw_project_create` | `POST /api/projects` | `title, template?, profile?, content_rating?, style?, motion?, episodes?, segments_per_episode?, defaults?, adult_consent_confirm?, full?`；adult/mixed 需先 18+ 确认（见 §6） |
| `mw_project_import` | `POST /api/import/preview` / `POST /api/import/apply` | `source, apply?, confirm_adult?, project_id?, title?`；默认只预览；apply 复制为 `imported--*` |
| `mw_switch_apply` | `POST /api/projects/{pid}/switch` | `pid, scope, patch, apply(plan/rerun), apply_to(existing/future), confirm?, ack_warnings?, adult_consent?, ai_confirm?, base_revision?, expected_plan_hash?, full?`；rerun 未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_screenplay_parse` | `POST /api/projects/{pid}/screenplay/parse` | `pid, text?, ep?, apply?, replace?, confirm?, auto_prompts?, default_duration?`；默认预览 |
| `mw_prompts_compile` | `POST /api/projects/{pid}/prompts/compile` | `pid, ep?, segs?, force?, auto?` |
| `mw_prompt_update` | `PUT /api/segments/{sid}/prompts` | `sid, prompt_text, dialect?, format?, select?` |

### 5.4 写入 · 生产（提交即返回，轮询 jobs）（6）

| 工具 | 后端 | 说明 / 确认 |
|---|---|---|
| `mw_assets_generate` | `POST /api/projects/{pid}/assets/generate` | `pid, targets?, force?, confirm?, ai_confirm?, base_revision?`；>3 需 `confirm:true`（否则 409）；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_keyframes_generate` | `POST /api/projects/{pid}/keyframes/generate` | `pid, ep?, segs?, segments?, segment_ids?, confirm?, ai_confirm?, force?, base_revision?` |
| `mw_video_generate` | `POST /api/projects/{pid}/video/generate` | 同上 + `mode?(ref2va/i2va/fl2va/auto/continue)` |
| `mw_continue` | `POST /api/projects/{pid}/continue` | `pid, confirm:true, ep?, segs?, segments?, segment_ids?, force?, ai_confirm?, base_revision?`；**必须 confirm:true**；每次只推进一个阶段 |
| `mw_job_cancel` | `POST /api/jobs/{jid}/cancel` | 取消（queued 立即；running 合作式） |
| `mw_job_retry` | `POST /api/jobs/{jid}/retry` | `jid, ai_confirm?`；相同参数新 job，旧产物保留；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |

### 5.5 成片 / 交付（2）

| 工具 | 后端 | 说明 / 确认 |
|---|---|---|
| `mw_finish_run` | `POST /api/projects/{pid}/finish` | **同步**（工具预算约 600s，不走 jobs）；`pid, ep?, template?(FT-STD-HARDSUB/FT-CARDS-HARDSUB/FT-MUSIC-1.25X/FT-RAW), confirm?, ai_confirm?, subtitles?, music?`；`FT-CARDS-HARDSUB` 叠本集悬浮卡片，`FT-RAW` 不烧字幕/不叠卡/不配乐；覆盖已有成片需 `confirm:true`；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_deliver` | `POST /api/projects/{pid}/deliver` | `pid, ep?, delivery_id?, ai_confirm?`；写交付清单并标记 delivered；不覆盖成片；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |

### 5.6 工作流（ComfyUI API JSON · 导入 / 生成 / 编辑 / 运行）（13）

| 工具 | 后端 | 说明 / 参数 |
|---|---|---|
| `mw_workflow_list` | `GET /api/workflows` | 工作流摘要 + `last_run`；只读 |
| `mw_workflow_get` | `GET /api/workflows/{wid}` | `wid, sections?`（analysis/bindings/graph/last_run/source）；**默认省略原始 graph**，需要时 `sections:["graph"]` |
| `mw_workflow_import` | `POST /api/workflows/import` | `json, name?, kind_hint?(auto/image/video)`；自动分析节点/模型/绑定；画布格式会被拒 |
| `mw_workflow_generate` | `POST /api/workflows/generate` | 按 recipe 生成：`recipe_id` + `prompt?, negative?, seed?, steps?, cfg?, sampler?, scheduler?, size?, duration_sec?, fps?, mode?, refs?, first_frame?, last_frame?, loras?, base?, clip?, vae?, audio_vae?`；或直接导入 `json`/`graph`（与 recipe_id 互斥）。返回 `{workflow, source}` |
| `mw_workflow_patch` | `PATCH /api/workflows/{wid}` | `wid, name?, bindings?`；bindings 可为按 key 覆盖对象或完整数组替换；至少一项 |
| `mw_workflow_weights_update` | `POST /api/workflows/{wid}/weights` | `wid, updates:[{node_id,field,value}]`；可改 `unet_name/ckpt_name/clip_name*/vae_name/model_name/control_net_name/patch_name/upscale_model_name` |
| `mw_workflow_lora_add` | `POST /api/workflows/{wid}/loras` | `wid, lora_name, strength?, class_type?(LoraLoaderModelOnly/MiniMaxH3TurboLoRA)`；返回 `node_id` |
| `mw_workflow_lora_update` | `PATCH /api/workflows/{wid}/loras/{nid}` | `wid, nid, lora_name?, strength?, strength_clip?`；至少一项 |
| `mw_workflow_lora_delete` | `DELETE /api/workflows/{wid}/loras/{nid}` | `wid, nid`；删除并重连模型链 |
| `mw_workflow_run` | `POST /api/workflows/{wid}/run` | `wid, prompt?, negative_prompt?, images?, params?, project_id?, ai_confirm?`；**提交即返回 `run_id`**，后台线程执行、不占主任务队列；`images`={绑定key:本地路径}，`params`={seed/steps/cfg/width/height/output_prefix}；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_workflow_run_get` | `GET /api/workflows/runs/{rid}` | `rid`；状态/输出/错误/日志；用于轮询 |
| `mw_workflow_run_cancel` | `POST /api/workflows/runs/{rid}/cancel` | `rid`；协作式取消，需轮询确认 |
| `mw_workflow_runs` | `GET /api/workflows/{wid}/runs` | `wid, limit?`（1–200，默认 30）；只读 |

> 工作流写操作返回的 `workflow` 详情已省略原始 `graph`（避免上下文爆炸）；需要时 `mw_workflow_get {wid, sections:["graph"]}`。工作流产物在 `exports/workflows/<wid>/<rid>/`，`outputs[].url` 为 `/api/workflows/media/...`。

### 5.7 创作工作台（无限画布 / 视频剪辑台 / 字幕台 / 悬浮卡片）（16）

| 工具 | 后端 | 说明 / 参数 |
|---|---|---|
| `mw_canvas_get` | `GET /api/projects/{pid}/canvas` | `pid`；返回 `{doc, version}`；只读 |
| `mw_canvas_save` | `PUT /api/projects/{pid}/canvas` | `pid, doc, base_version?`；整份覆盖 viewport/nodes/edges；版本过期 409 `E_CONFLICT` |
| `mw_canvas_ops` | `POST /api/projects/{pid}/canvas/ops` | `pid, ops, base_version?`；`add_node/update_node/delete_node/add_edge/update_edge/delete_edge/set_viewport`；返回 `created_ids` |
| `mw_edit_get` | `GET /api/projects/{pid}/edit` | `pid, ep?`（默认 1）；返回 `{doc, version}`；只读 |
| `mw_edit_sources` | `GET /api/projects/{pid}/edit/sources` | `pid, ep?`；可加入时间线的 clips 素材；只读 |
| `mw_edit_save` | `PUT /api/projects/{pid}/edit` | `pid, doc, ep?, base_version?`；整份保存 tracks/clips/view |
| `mw_edit_ops` | `POST /api/projects/{pid}/edit/ops` | `pid, ops, ep?, base_version?`；`add_clip/update_clip/move_clip/trim_clip/split_clip/delete_clip/set_view` |
| `mw_edit_render` | `POST /api/projects/{pid}/edit/render` | `pid, ep?, subtitles?, cards?, rate_1_25?, ai_confirm?`；**同步**（最长约 600s，不走 jobs）；返回 `files/duration_sec/subtitles/cards/report_path/warnings`；未获 AI 授权返回 `E_AI_CONFIRM_REQUIRED` |
| `mw_subtitles_get` | `GET /api/projects/{pid}/subtitles` | `pid, ep?`；返回 `{doc, version}`；只读 |
| `mw_subtitles_save` | `PUT /api/projects/{pid}/subtitles` | `pid, doc, ep?, base_version?`；整份保存 cues/style |
| `mw_subtitles_ops` | `POST /api/projects/{pid}/subtitles/ops` | `pid, ops, ep?, base_version?`；`add_cue/update_cue/delete_cue/split_cue/merge_cues/set_style/replace_cues` |
| `mw_subtitles_from_segments` | `POST /api/projects/{pid}/subtitles/from-segments` | `pid, ep?`；从段表/已选 clips 生成 cues（逐字不改台词） |
| `mw_subtitles_export` | `GET /api/projects/{pid}/subtitles/export` | `pid, ep?`；返回 `{srt, count, cues}`；只读 |
| `mw_cards_get` | `GET /api/projects/{pid}/cards` | `pid, ep?`；返回 `{doc, version}`；只读 |
| `mw_cards_save` | `PUT /api/projects/{pid}/cards` | `pid, doc, ep?, base_version?`；整份保存 canvas/pad/cards |
| `mw_cards_ops` | `POST /api/projects/{pid}/cards/ops` | `pid, ops, ep?, base_version?`；`add_card/update_card/delete_card/set_canvas` |

> 创作工作台写操作优先 `*_ops`（事务内逐条执行，任一失败 422 不写半成品）；整份 `*_save` 覆盖文档，带 `base_version` 防并发。导入 SRT（`POST /api/projects/{pid}/subtitles/import-srt`，body `{ep, text}`）无专用工具，用 `mw_api_request`。`mw_edit_render` 是同步接口，渲染前先说明影响；`files/subtitles/cards/warnings` 按实际返回汇报，不假成功。

### 5.8 通用兜底（1）

| 工具 | 后端 | 说明 / 参数 |
|---|---|---|
| `mw_api_request` | 任意 `path` | `method(GET/POST/PUT/PATCH/DELETE), path(必须以 /api/ 开头), body?, timeout_ms?(1000–300000，默认 30000), ai_confirm?`；返回 `{ok, method, path, data}`。**用于任何没有专用 `mw_*` 工具的工作流/工坊 API**；`path` 仅允许相对 `/api/`，拒绝 `http://`、`//host`、`..`、反斜杠、`#` 与编码穿越。破坏性/覆盖操作先向用户确认；被 `E_AI_CONFIRM_REQUIRED` 拦下时，用户授权后带 `ai_confirm:true` 重试 |

> 未做专用的 `mw_asset_select` / `mw_keyframe_select` / 工作流删除等：用 `mw_api_request`（如 `POST /api/assets/{aid}/select`、`DELETE /api/workflows/{wid}`）或到工作台操作。

---

## 6. AI 确认闸门与内容分级

### 6.1 `confirm` 与 `ai_confirm` 是两层确认

| 层 | 参数 | 触发场景 | 处理方式 |
|---|---|---|---|
| 业务确认 | `confirm:true`（个别工具用 `ack_warnings` / `adult_consent` 等） | >3 段/项、覆盖已有成片、全局/整集/换画风/评级/资产重出、可 ack 的 warning、adult/mixed 的 18+ 确认 | 把后端返回的 `message`/`details`（impact/confirm_reasons/count/warnings）展示给用户，用户确认后按提示带对应参数重试 |
| AI 执行授权 | `ai_confirm:true` | 生产/成片/交付/渲染/工作流运行/重试/删除生成内容等高风险操作 | 未授权时后端返回 `409 E_AI_CONFIRM_REQUIRED`；AI 必须**停下来**说明对象、数量、影响，取得用户明确“确认授权 AI 执行”后，仅对**本次请求**带 `ai_confirm:true` 重试 |

- 两者不能互相替代：`confirm:true` 只回答“业务上是否确认”，`ai_confirm:true` 只回答“用户是否授权 AI 执行本次操作”。
- `ai_confirm:true` 由插件转换为请求头 `X-Manju-AI-Confirmed: 1`；HTTP 侧也接受 `?ai_confirm=1`。`mw_api_request` 同样支持 `ai_confirm`。
- 授权按**单次请求**生效；工坊每次放行写 `events(type=ai_confirm.used)` 审计事件并记日志，不会变成永久全局放行。
- 禁止未确认就带 `ai_confirm`，禁止伪造 owner 身份、直接调 ComfyUI 或换接口绕过。
- 项目所有者在 8780 页面（owner）操作行为不变，不需要额外确认标记。

### 6.2 内容分级 / 18+（通用说明）

- `content_rating` 是唯一内容闸门：`sfw` / `adult` / `mixed`；`profile`（`red` / `huang` / `custom`）只是默认档预设，不决定内容许可。
- **公开 starter 仅含 SFW 示例配方/模板**；本仓库不包含任何非 SFW 配方、模板、模型或参考素材。
- 如你自行扩展 registry 加入 `adult` / `mixed` 内容，仍必须遵守 18+ 闸门：建项目传 `adult_consent_confirm:true`、切换传 `adult_consent:true`、导入传 `confirm_adult:true`，且必须先取得用户明确的 18+ 确认；无记录后端返回 `409 E_CONFIRM_REQUIRED`。年龄/幼态/校服/儿童/学生等词会被拦截。
- 公开 starter 下，正常 SFW 流程不需要也不应该传任何 `adult_*` 参数。

---

## 7. 使用示例

新会话可直接加载 `manju-workbench` 技能，或复制下面的提示词：

> 你是漫剧工坊操作助手。先用 `mw_status` 看 8780/ComfyUI/队列；用 `mw_projects_list` 找已有项目。
> 做新项目：`mw_styles_list` 把 `fourview_urls` 给我看（为空就说明公开 starter 未附带四视图）→ 我选画风 → `mw_project_create` → `mw_screenplay_parse` 先预览、确认后 `apply:true` → `mw_continue {confirm:true}` 逐阶段推进（资产→关键帧→视频），每步用 `mw_jobs_list`/`mw_job_get` 轮询到 succeeded → `mw_finish_run` → `mw_deliver`。
> 改组合/画风先用 `mw_plan_preview` 给我看校验/影响/ETA；需要确认的（409 `E_CONFIRM_REQUIRED` / `E_ACK_REQUIRED`）先问我，再带 `confirm:true`/`ack_warnings` 重提；被 `409 E_AI_CONFIRM_REQUIRED` 拦下时先停下来问我，得到我明确“确认授权 AI 执行”后再带 `ai_confirm:true` 重试。失败照实报 `code/message/fix`，不要假成功。详细约束见 `manju-workbench` 技能。
> 工作流：`mw_workflow_list` → `mw_workflow_get` 看 analysis/bindings → 导入/生成/改权重/LoRA → `mw_workflow_run`（提交即返回 run_id）→ `mw_workflow_run_get` 轮询；没有专用工具时用 `mw_api_request {method, path}`（所有 `/api/`，全平台操作）。创作工作台：`mw_canvas_*`（无限画布）、`mw_edit_*`（剪辑台，`mw_edit_render` 同步渲染）、`mw_subtitles_*`（字幕台）、`mw_cards_*`（悬浮卡片），先 `*_get` 拿 `version`，写操作带 `base_version`。

### A. 新项目（SFW）从 0 到成片

```text
mw_status
mw_templates_list {kind:"project"}
mw_styles_list
mw_project_create {title:"…", template:"T-PROJ-25DC-SUSPENSE", style:"d25_c", episodes:1, segments_per_episode:1}
mw_screenplay_parse {pid, text:"第1场 …\n林晚：…"}              # 预览
mw_screenplay_parse {pid, text:"第1场 …\n林晚：…", apply:true}  # 建段 + 自动编译提示词
mw_continue {pid, confirm:true}                                  # 每次推进一个阶段
mw_jobs_list {pid}  /  mw_job_get {jid}                          # 轮询 succeeded
mw_finish_run {pid, ep:1}                                        # 同步成片（首次需先取得用户授权后带 ai_confirm:true）
mw_finish_status {pid, ep:1}
mw_deliver {pid, ep:1}
```

> 也可不用 `mw_continue`，分阶段调用 `mw_assets_generate` → `mw_keyframes_generate` → `mw_video_generate`，每步轮询完成后再进入下一步。

### B. 换某段视频组合（预览 → 确认 → 应用 → 轮询）

```text
mw_plan_preview {pid, scope:{kind:"segment", ep:1, seg:3}, patch:{video_recipe:"R-VID-REF2VA"}}
mw_switch_apply {pid, scope:{kind:"segment", ep:1, seg:3}, patch:{video_recipe:"R-VID-REF2VA"}, apply:"rerun", apply_to:"existing", confirm:true, base_revision:<rev>}
mw_jobs_list {pid, run_id:"<run_id>"}
```

> `apply:"rerun"` 会入队 GPU 任务；未获用户授权时后端返回 `409 E_AI_CONFIRM_REQUIRED`，先说明将要重跑的段/影响，用户明确确认后再带 `ai_confirm:true` 重试。只想改计划不重跑用 `apply:"plan"`。

### C. 导入旧项目

```text
mw_project_import {source:"D:\\workspaces\\<ts>\\projects\\<name>"}   # 只预览：映射/体检/冲突
mw_project_import {source:"D:\\workspaces\\<ts>\\projects\\<name>", apply:true}   # 确认后导入
```

旧目录只读不改；导入副本 id 默认 `imported--<name>`。`source` 请替换为你本机的实际旧项目目录。

### D. 失败排障

```text
mw_jobs_list {pid, status:"failed"} → mw_job_get {jid} → mw_doctor / mw_models_list / mw_queue → mw_job_retry {jid}
```

### E. 工作流（生成 → 微调 → 运行 → 取产物）

```text
mw_workflow_list                                                   # 已有工作流；只读
mw_recipes_list {kind:"image"}                                     # 公开 starter：R-IMG-H3-REAL / R-IMG-25D-V1 / R-IMG-ANIME-V1 / R-IMG-25DE
mw_workflow_generate {recipe_id:"R-IMG-H3-REAL", prompt:"…", negative:"…", seed:42, steps:20, cfg:3.5, size:"1280x720"}
# 或导入已有 API JSON：mw_workflow_import {json:{...}, name:"…"}
mw_workflow_get {wid}                                              # analysis/bindings/缺失节点（默认不含 graph）
mw_workflow_weights_update {wid, updates:[{node_id:"30", field:"unet_name", value:"…"}]}
mw_workflow_lora_add {wid, lora_name:"…", strength:0.8}
mw_workflow_run {wid, prompt:"…", images:{"image_1":"D:/refs/ref.png"}, params:{seed:42, steps:20}}
mw_workflow_run_get {rid}                                          # 轮询；outputs[].url = /api/workflows/media/…
mw_workflow_runs {wid, limit:10}
# 删除工作流等无专用工具的操作：mw_api_request {method:"DELETE", path:"/api/workflows/<wid>"}（先确认）
```

> 示例中的模型/LoRA 文件名来自公开 starter 占位，实际以 `mw_models_list` 与 `mw_workflow_get` 的 `available` / bindings 为准。运行前先 `mw_workflow_get` 确认 bindings 与必填图片；工作流运行会占用 GPU，先向用户确认。

### F. 创作工作台（画布 / 剪辑 / 字幕 / 卡片 → 渲染）

```text
mw_canvas_get {pid}                                              # 拿 version
mw_canvas_ops {pid, ops:[{op:"add_node", node:{type:"text", title:"…", x:100, y:100}}], base_version:<version>}
mw_edit_get {pid, ep:1} → mw_edit_sources {pid, ep:1}
mw_edit_ops {pid, ep:1, ops:[{op:"add_clip", clip_id:"<clip id>", start:0}], base_version:<version>}
mw_subtitles_from_segments {pid, ep:1} → mw_subtitles_ops {pid, ep:1, ops:[{op:"update_cue", id:"cue_…", patch:{text:"…"}}]}
mw_cards_ops {pid, ep:1, ops:[{op:"add_card", kind:"character", text:"林晚\n24岁 · 插画师", start:0.5, end:3.2}]}
mw_subtitles_export {pid, ep:1}
mw_edit_render {pid, ep:1, subtitles:true, cards:true, rate_1_25:true}   # 同步，最长约 600s
```

> 优先用 `*_ops` 局部修改；整份 `*_save` 会覆盖并需 `base_version`。导入 SRT 用 `mw_api_request {method:"POST", path:"/api/projects/<pid>/subtitles/import-srt", body:{ep:1, text:"…"}}`。`mw_edit_render` 前确认时间线有片段，返回 `files/subtitles/cards/warnings` 按实际结果汇报。

---

## 8. 测试

测试脚本零依赖：`test/mock-ctx.test.mjs`（mock ctx + mock fetch；`--real` 可选对真实 8780 做**只读**冒烟）。

```powershell
cd <本仓库>\dsh-plugin
node --check lib/index.js
node --check test/mock-ctx.test.mjs
node test/mock-ctx.test.mjs                          # 离线 mock（默认，不访问网络）
node test/mock-ctx.test.mjs --real                   # + 真实 8780 只读冒烟；8780 不可达时自动跳过（退出码 0）
node test/mock-ctx.test.mjs --report test/run.json   # 可选：把结果写入指定文件
```

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `MANJU_WB_URL` | `http://127.0.0.1:8780` | `--real` 冒烟与 mock 插件配置使用的工坊地址 |
| `MANJU_WB_DIR` | 仓库根目录（`..`） | 仅用于 mock 的 `workspacePath` 展示值；不要求目录存在 |

- **mock 测试**完全离线，覆盖：包清单/静态约束、60 工具注册与 schema、技能注册、每个工具的 method/path/query/body 映射、精简/`full:true`、错误映射（409/422/404/401/500/非 JSON/网络/超时/取消）、参数校验与确认守卫、`ai_confirm` 请求头、DSH 桥（模型目录/切换、实时过程、取消后继续、DSH 历史与会话列表、工坊内回答阻塞式提问）。
- **`--real` 只读**：`mw_status`、`mw_doctor`、`mw_styles_list`、`mw_recipes_list`、`mw_templates_list`、`mw_models_list`、现有项目只读、`mw_plan_preview`、`mw_queue`、`mw_jobs_list`、工作流只读、创作工作台只读、`mw_finish_status`；不会导入/生成/编辑/渲染/写文档。**公开测试脚本不包含创建 smoke 项目或 `--create` 选项**——需要写操作时请在 8780 页面或通过显式工具调用自行验证。
- 8780 不可达时，`--real` 会打印跳过信息并以 0 退出（不会把“未启动工坊”误报为测试失败）。

---

## 9. 排障

| 现象 | 处理 |
|---|---|
| `E_WORKBENCH_UNREACHABLE` | 8780 未启动/重启中：在仓库根目录运行启动脚本（如 `启动漫剧工坊.cmd` / `scripts\start.ps1`）或 `.venv\Scripts\python -m app.main`；`GET /api/health` 应为 `{"ok":true,"service":"manju-workbench"}` |
| `E_UNAUTHORIZED` | 8780 上仍是要求 token 的旧进程：升级/重启工坊；插件不读/不发 token |
| `409 E_AI_CONFIRM_REQUIRED` | **先停下来**把对象/数量/影响告诉用户，得到明确“确认授权 AI 执行”后，对本次重试带 `ai_confirm:true`（请求头 `X-Manju-AI-Confirmed: 1`）；未确认不要带，不要绕过 |
| `409 E_CONFIRM_REQUIRED` | 先向用户展示 `message`/`details`（impact/confirm_reasons/count/reason）；确认后带 `confirm:true`；adult/mixed 才需 `adult_consent_confirm`/`adult_consent`/`confirm_adult`；成片 `confirm:true` |
| `409 E_ACK_REQUIRED` | 把 `details.warnings` 给用户确认后 `ack_warnings:["*"]` 或具体 code；硬拦 errors 不可 ack |
| `409 E_REVISION_CONFLICT` | 重新 `mw_project_get` 取 `revision` 再提交（带 `base_revision`） |
| `409 E_CONFLICT` | 创作工作台文档 `base_version` 过期：重新 `*_get` 取 `version` 后再提交 |
| `422 E_VALIDATION` | 看 `details.errors`（规则 code/message/fix）；用 `mw_plan_preview` 调 recipe/style；不要硬闯 |
| `422 E_MODEL_MISSING` / `503 E_COMFY_OFFLINE` | `mw_doctor` / `mw_models_list` / `mw_queue`；如实告知用户，不假成功；公开 starter 的模型名是示例，先按本机权重替换 |
| ComfyUI 报错、助手不知道 | 工坊启动会自动运行 `scripts/comfy_console_monitor.py` 捕获 ComfyUI 控制台到 `logs/comfyui-console.log`；`GET /api/comfyui/logs` 合并控制台尾部与 `/history` 的 `execution_error`。助手消息会自动注入诊断行，完整日志用 `mw_api_request` 调该接口 |
| 工具/技能在新会话看不到 | 确认 `list_plugins` 行 active；**工具清单在会话启动时固定**，请新开会话；技能在插件激活后注册（`source=runtime`），旧会话可能需重开 |
| 插件报加载/兼容错误 | 看 `plugin_manager list_plugins` 的 `fiberPhase`/error；核对当前 DSH 版本与 `engines.dsh`（`^0.3.0-rc.1`）；必要时 `remove_bundle` + `install.ps1 -Mode Rollback` |
| `install.ps1` 找不到 profile | 用 `-ProfileDir "<你的 profile 目录>"` 显式指定；默认只查 `%USERPROFILE%\.dsh\profiles\desktop` |

---

## 10. 卸载 / 回滚

### 正常卸载（推荐）

```
plugin_manager action=remove_bundle target=dsh-manju-workbench
```

会取消 bundle 选择、移除 profile 依赖与 `node_modules` link；`mw_*` 工具与 `manju-workbench` 技能随之消失；工坊 8780 独立运行不受影响。

### 应急回滚（仅当 `remove_bundle` 失败/异常时）

```powershell
pwsh -File .\install.ps1 -Mode Rollback -BackupPath "<profile>\.bak-dsh-manju-<时间戳>"
```

用备份恢复 `package.json` / `cordis.patch.yml` / `pnpm-lock.yaml`（并提示手动清理残留 link），然后**完全退出并重启 DSH**，再用 `plugin_manager list_plugins` / `list_bundles` 核对。

---

## 11. 已知限制

- **Host-only**：无 DSH 客户端设置页、无 composer 按钮、无 iframe；工作台 UI 在浏览器打开 `http://127.0.0.1:8780`。
- **任务桥（工坊 → DSH 自动唤起）未做**：无 `/manju-workbench/api/notify` 路由、无 `mw_agent_tasks_*` 工具。
- **选版/删除/归档无专用工具**：`mw_*` 不含 `asset_select`/`keyframe_select`/工作流删除/归档。生成成功且未选版时后端自动选中首版；重出保留旧版本。需要这些操作请用 `mw_api_request`（`POST /api/assets/{aid}/select`、`POST /api/keyframes/{kid}/select`、`DELETE /api/workflows/{wid}`（运行中 409）、`POST /api/projects/{pid}/archive`）或到工作台操作；破坏性操作先确认。
- **`mw_finish_validate` / `mw_deliveries` 无专用工具**：可用 `mw_api_request` 调 `POST /api/projects/{pid}/finish/validate`、`GET /api/projects/{pid}/deliveries`；主流程由 `mw_finish_status` 与 `mw_deliver` 覆盖。
- **`mw_models_list` 分页在工具侧**：后端 `/api/models` 不支持 limit/offset，工具拉全量后本地切片（默认 50 条）；`kind/family/status/q` 过滤透传后端。
- **工作流删除/归档**：没有 `mw_workflow_delete`（避免误删）；用 `mw_api_request {method:"DELETE", path:"/api/workflows/{wid}"}`（运行中的工作流会 409，先取消/等完成）。
- **成片是同步接口**：`mw_finish_run` 工具预算约 600s；超时后**不要立刻重提**，先 `mw_finish_status` 确认是否已生成（`finish` 覆盖需 `confirm:true`）。
- **剪辑渲染是同步接口**：`mw_edit_render` 最长约 600s，不走 jobs；超时先看输出目录/报告，不要重复提交。
- **工作流运行**：`mw_workflow_run` 在后台线程直连 8188、不占主任务队列，但仍占用 GPU；提交即返回 `run_id`，用 `mw_workflow_run_get` 轮询到 `succeeded/failed/cancelled`，不要重复提交或并发堆积。
- **ComfyUI 离线**：生成 job 会排队等待（worker 不抢外部任务）；工作流运行在 ComfyUI 离线时会以 `E_COMFY_OFFLINE` 失败（不排队）。
- **公开 starter 不是完整生产库**：只含 SFW 示例配置；四视图素材、模型权重、私有提示词规则、用户数据均不在仓库内。请按你的模型与业务自行扩展 `registry/`。

---

## 12. 版本记录

- **0.2.0**：新增 13 个工作流工具、`mw_api_request` 通用兜底、16 个创作工作台工具（工具总数 30 → 44 → 60）；新增 AI 授权确认（`409 E_AI_CONFIRM_REQUIRED` + `ai_confirm`）、工坊 AI 助手桥接（模型目录/切换、实时过程、中断恢复、DSH 历史同步、工坊内回答阻塞式 `ask_user_question`）；公开版脱敏：移除私有路径/品牌/示例与内部验证记录，`assistantModel` 默认改为跟随 DSH 默认模型。
- **0.1.0**：首个 Host-only 工具桥版本（30 个 `mw_*` 工具 + `manju-workbench` 技能）。

---

## 13. 许可

本仓库以 **MIT + NO CLAUDE License（MITNC-1.0）** 发布，完整条款见仓库根 [`../LICENSE`](../LICENSE)；`package.json` 的 `license` 字段为 `SEE LICENSE IN ../LICENSE`（SPDX 标识：`LicenseRef-MITNC-1.0`）。使用、修改或分发前请阅读并遵守该许可，尤其是其中对 Excluded Party 的限制。

> 插件不附带任何模型权重或第三方素材；`registry/` 中的模型名与配方均为示例配置，实际权重/素材的许可请自行核对。
