# 视频「接上段尾帧」（Video Continuity）

生成第 N 段视频时，可以选择提取第 N-1 段**当前选中视频**的最后一帧，作为：

- **本段首帧**（`first_frame`，适用于 `i2va` / `fl2va`）；
- **最优先参考图**（`<Picture 1>`，适用于 `ref2va`）。

设置按段持久化；关闭时不改变任何原有生成逻辑。公开 starter 的可用视频 recipe：

| 模式 | Starter recipe |
| --- | --- |
| `ref2va` | `R-VID-NORMAL-TURBO8`、`R-VID-NORMAL-PIKA`、`R-VID-REF2VA` |
| `i2va` / `fl2va` | `R-VID-FL2VA`（首帧/首尾帧；`fl2va` 的尾帧仍取本段关键帧） |

> 这里的 `i2va` / `fl2va` 指视频模式；「接上段尾帧」只替换**首帧**或**`<Picture 1>`**，不会改变 `fl2va` 的尾帧来源。

---

## 1. 页面怎么用

视频页（`#/p/:pid/video`）：

1. 选中某段（从第 2 段起），在右侧「接上一段尾帧」下拉里选择：
   - 关闭（不接上一段尾帧）
   - 上一段尾帧 → 本段首帧（`i2va` / `fl2va`）
   - 上一段尾帧 → 最优先参考图（`<Picture 1>`，`ref2va`）
2. 修改立即保存；如果该段已有选中视频，会标记为「待重跑」，旧视频保留。
3. 段表行会显示 `接尾帧·首帧` 或 `接尾帧·参考1` 徽标；上一段未就绪时显示提示。
4. 勾选多段 → 批量操作栏「接上段尾帧」可批量设置：关闭 / 自动（按各段模式决定首帧或参考 1）/ 首帧 / 参考 1。第一段、以及与目标不兼容的段会被跳过并告知原因（不会写坏数据）。
5. 视频参考图/提示词编辑弹窗会同步显示实际占位符：
   - `ref2va`：`<Picture 1>` 是上一段尾帧；原来的第 1 张参考图被替换（想保留它，就把它移到第 2 位）；其余 `<Picture N>` 编号不变。
   - `i2va`：只有 `<Picture 1>`（上一段尾帧）。
   - `fl2va`：`<Picture 1>` 为上一段尾帧，`<Picture 2>` 仍是本段选中关键帧（用作尾帧）。
6. 「按参考图重编译提示词」/`POST /api/projects/{pid}/prompts/compile` 会读取接尾帧设置并按实际输入生成描述：`ref2va` 把 `<Picture 1>` 写成上一段尾帧、被替换的原第 1 张不再占用 `<Picture 1>`，其余参考顺延保持原编号；`i2va`/`fl2va` 的首帧说明也会标注上一段尾帧（`fl2va` 的 `<Picture 2>` 仍为本段关键帧）。

单段/批量生成、重跑、续跑都会自动按段设置生效，无需在每次生成时重复选择。

> 说明：页面操作（owner）直接生效；通过 DSH 工具/Agent 修改接尾帧设置或触发生产时，会经过 AI 确认闸门（未授权返回 `409 E_AI_CONFIRM_REQUIRED`，需用户明确确认后带 `ai_confirm` 重试）。

---

## 2. 规则与校验

- 第 1 段没有上一段，不能开启（保存与入队都会 422）。
- 目标必须与视频模式匹配：
  - `ref2va` 只有参考图，没有首帧 → 只能选 `reference`；
  - `i2va` / `fl2va` 只吃首帧/尾帧 → 只能选 `first_frame`。
- 保存设置时允许上一段还没有视频（会给出 warning，提示生成前需完成上一段）。
- 真正入队生成时：
  - 上一段已有选中视频且文件存在 → 正常入队，生成时提取尾帧；
  - 上一段未就绪、但同一批里包含上一段 → 允许入队，并提示「上一段将在本批次先生成」；
  - 上一段未就绪且不在同一批 → 422，fix 提示先生成上一段或同批勾选。
- 队列按规划顺序（同秒入队的任务使用微秒级递增时间戳）执行，因此同批的 `seg001` 一定先于 `seg002` 完成，`seg002` 执行时即可取到 `seg001` 刚生成并选中的视频。
- 上一段视频版本切换/删除（含回退）时，开启接尾帧的下一段会被标记 `video` 待重跑（项目已有成片/交付时同时标 `finish`）。

---

## 3. 执行语义

- 尾帧在**执行时**提取，而不是入队时：同批先生成的上一段视频也能被下一段使用。
- 提取文件落在 `projects/<pid>/04_clips/_continuity/<上一段code>_<clip末8位>_last.png`，同一上一段视频重复使用会复用/覆盖同名帧。
- `ref2va`：实际 `refs[0]` 被替换为尾帧；若原本没有参考图，则只使用尾帧作为 `<Picture 1>`。
- `i2va`：`first_frame` 替换为尾帧，无 `last_frame`。
- `fl2va`：`first_frame` 替换为尾帧；`last_frame` 保持本段原关键帧（形成「上一段结尾 → 本段关键帧」的过渡）。
- 提取失败（ffmpeg 缺失/视频损坏）会以 `E_CONTINUITY_FRAME` 让该任务失败并给出修复建议，不会静默降级成普通生成。
- 生成结果 `clips.params_json` 会记录：
  - `video_continuity`：入队时的连续性参数（target、上一段、上一段 clip 版本/sha、签名等）；
  - `continuity`：执行时的实际结果（`applied`、`frame_path`、`frame_sha256`、`effective_*_local`、`uploaded_*`、`kept_last_frame` 等）。
- 种子/幂等键包含上一段视频 identity（clip id + sha + 目标 + 模式）：上一段换视频后，下一段不会被旧的幂等结果复用。上一段尚未生成（同批）时该任务不做幂等复用，避免复用旧结果。

---

## 4. 接口

### 4.1 单段读取/设置

- `GET /api/segments/{sid}/video-refs` → 返回 `continuity`（及按实际输入调整后的 `placeholders`）。
- `GET /api/projects/{pid}/segments` → 每段带 `video_continuity` 摘要（目标、模式、上一段、是否就绪、warnings）。
- `PUT /api/segments/{sid}/video-continuity`
  ```json
  {"enabled": true, "target": "reference"}   // 或 "first_frame"；关闭传 {"enabled": false}
  ```
  兼容 `target: "auto"`（按该段模式解析）、`mode`/`target_mode` 字段；返回最新 refs 选项 + `changed` + `saved` + `warnings`。
  该写接口需要 owner 或已获用户授权的 agent（`X-Manju-Actor: agent` + `X-Manju-AI-Confirmed: 1` / `?ai_confirm=1`）。
- `PUT /api/segments/{sid}/video-refs` 相关校验不变；保存参考图顺序不会改变接尾帧设置。

### 4.2 批量设置

`POST /api/projects/{pid}/video-continuity/batch`

```json
{"segment_ids": ["s_...", "s_..."], "enabled": true, "target": "auto"}
```

- `target=auto`：按每段模式分别解析为 `first_frame` 或 `reference`；
- 返回 `{updated:[...], skipped:[...], failed:[...], total}`；
- 第一段/不兼容段/不存在段进入 `skipped` 并带原因；非法 target 直接 422。
- 同样经过 AI 确认闸门（agent 需 `ai_confirm`）。

### 4.3 生成/入队

现有 `POST /api/projects/{pid}/video/generate`、`POST /api/segments/{sid}/video/generate`、`POST /api/projects/{pid}/continue` 不变；`params.video_continuity` 记录设置，Worker 执行时自动解析。DSH 工具对应 `mw_video_generate` / `mw_continue`。

---

## 5. AI 助手如何「注意到」

助手请求入队前，后端 `routes_assistant._enrich_assistant_context` 会读取项目/当前视频页段，把摘要合并进 `context.video_continuity`：

- 项目内所有开启接尾帧的段（`segments[]`：code、模式、target、上一段、是否就绪、`note`、`prompt_effect`、warnings）；
- 当前段（`current_segment`，由悬浮助手从视频页 URL 传入的 `video_ep` / `video_segment_idx` 或 `video_segment_id` / `video_segment_code` 匹配）；
- `summary` 与 `hint` 文案；没有开启的段时不注入该字段。

DSH 插件把 `context` 序列化进「当前上下文」，并在系统提示中说明：出现 `video_continuity` 时，生成会自动用上一段尾帧替换本段首帧或 `<Picture 1>`，分析/改写提示词时按 `prompt_effect` 对齐 `<Picture N>` 的含义。`mw_video_generate` 工具描述也提示了该自动行为。

---

## 6. 测试

`tests/test_video_continuity.py` 覆盖：

- 单段/批量 API 校验、保存、关闭、自动目标、不兼容跳过、warnings；
- 入队校验（上一段未就绪、同批、跨集不误判）、参数签名与幂等；
- 提示词编译与接尾帧对齐（ref2va / i2va / fl2va，中英文）；
- 执行时 `ref2va` / `i2va` / `fl2va` 的实际输入替换与上传映射；
- 上一段 version 切换/删除触发下一段 stale（并保持 `clip/select` 响应契约不变）；
- 助手 context 注入与关闭后不注入；
- FakeComfy 批次端到端：`seg001` 生成 → 提取尾帧 → `seg002` 引用 `<Picture 1>` 生成，检查 clip 参数、上传文件与媒体预览。

测试用 monkeypatch 把 `continuity.extract_last_frame` 替换为确定性 PNG 复制，不依赖真实 ffmpeg；`FakeComfy` 也不占真实 8188。运行：

```powershell
.venv\Scripts\python.exe -m pytest tests/test_video_continuity.py -q
```

相关实现：`app/core/continuity.py`、`app/core/stages.py`、`app/core/prompts.py`、`app/api/routes_jobs.py`、`app/api/routes_assistant.py`；前端：`web/src/pages/VideoPage.tsx`、`web/src/components/SlotEditor.tsx`、`web/src/api/videoRefs.ts`。
