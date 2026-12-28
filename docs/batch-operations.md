# 批量操作与关键帧卡片模型

本页说明公开版中「多选 + 一键批量操作」的统一约定、关键帧卡片（一卡一图）模型、任务取消/占用状态语义，以及各页面的批量能力。具体按钮以页面实际渲染为准。

---

## 1. 关键帧卡片模型（一卡一图）

- **卡片 = 资料**：`keyframe_cards` 表保存标题、资料提示词、参考资产 ID、所属段、备注/参数。
- **卡片下只有一张图片**：`keyframes.card_id` 唯一（`uq_keyframes_card`）。生成/重抽**原地替换**该卡片图片（旧图移到 `02_keyframes/_superseded/`），所以**列表数量 = 卡片数量**，不会因重跑增长。
- **备选请新增卡片**：同一段可以有多张卡片（主卡 + 备选），每张卡片仍只有一张图。
- **两套批量 CRUD**：
  - 卡片：批量新增（按选中段各建一张）、批量编辑资料、批量移动到段、批量设为当前、批量生成图片、批量取消/重试任务、批量删除卡片、搜索/筛选。
  - 图片：批量重跑/替换、批量设为当前、批量取消/重试任务、批量删除图片（卡片保留）。
- 旧数据迁移（`app/db/migrations/0003_keyframe_cards.sql` + `app/core/keyframe_cards.py` 懒回填）：
  - 每段补一张主卡；当前选中图挂到卡片；旧的多余无主图归档到 `_superseded/`；状态按段真实选中关系重算。
- 卡片资料提示词为空时沿用段 `keyframe_prompt` / 统一提示词 / 自动推导；清空卡片提示词不会清掉已生成图片上记录的提示词。
- 生成/重抽按 `card_ids` 入队，`params.card_id` 写入任务，方便卡片级取消/重试/进度归属。
- 关键帧图片仍保留版本号与旧文件归档，但可见列表按“卡片 + 当前图片”呈现；同一段可有多张卡片（多候选）。

---

## 2. ComfyUI 占用与视频状态

- `/api/queue` 提供 `comfy.own_busy / external_busy / own_running / own_pending / external_running_count / external_pending_count`；`own_busy` 包含 worker 当前任务与平台自己的 prompt。
- 前端徽标：`external_busy` 才显示「ComfyUI 外部占用」；`own_busy` 显示「ComfyUI 运行中（平台任务）」。AppShell、VideoPage、FinishPage、SettingsPage、OverviewPage 等均已切换。
- Worker 启动恢复：把残留 `submitting/running` 任务标 `interrupted` 的同时，**取消这些任务记录的 ComfyUI prompt**；`_external_busy` 也会清理终态任务残留的 stale prompt，避免「伪外部占用」永久阻塞队列。
- 视频页状态：`queued=排队中`、`submitting=提交中`、`running=生成中`；`submitting` 不再被写成「生成中」。并增加防旧响应回退保护（`blocked_by_external`/`blocked_by` 的真实回退仍显示排队/等待）。
- 取消运行中任务：后端只置 `cancel_requested_at` 并返回“取消中”；Worker 定向中断自有 prompt 并等待 ComfyUI 确认（默认最多 45s）后才落 `cancelled`；超时会落 `cancelled` 并带 warning（见 [`architecture.md`](architecture.md) §6.5）。

---

## 3. 公共能力

- 前端：
  - `web/src/components/BatchBar.tsx`：统一批量栏（已选计数/预览、全选、一键动作、清除选择、提示）。
  - `web/src/lib/useBatchSelection.ts`：多选状态辅助。
  - `web/src/api/batch.ts`：`cancelJobsBatch`、`retryJobsBatch`、`runBatch`、`batchSummary` 等。
- 后端：
  - `POST /api/batch/jobs/cancel`：`{job_ids?}` / `{project_id, all?}` / `{all:true}`；取消 `queued`/`submitting`/`running` 任务；有活动任务时必须 `confirm:true`（否则 409 `E_CONFIRM_REQUIRED`）；返回 `{cancelled, requested, job_ids, requested_job_ids, skipped, missing, errors, active}`。运行中任务进入“取消中”，由 Worker 确认后落 `cancelled`。
  - `POST /api/batch/jobs/retry`：`{job_ids?}` / `{all:true, project_id?, limit?}`；对 `failed`/`cancelled`/`interrupted` 任务各创建新 job（旧任务/产物保留）；默认 `confirm` 为 true（显式传 `confirm:false` 可触发 409 预览确认）。
  - 资源级批量：`POST /api/projects/{pid}/keyframe-cards/batch`、`POST /api/projects/{pid}/keyframes/batch`、`POST /api/projects/{pid}/video-continuity/batch`、`POST /api/knowledge/batch`；其余批量动作由前端循环调用单条 API 或通过 `ops` 端点（字幕/卡片/剪辑/画布）完成。
- 确认与授权：
  - 业务确认 `confirm:true`：取消活动任务、删除生成内容、>3 段生成、覆盖成片等。
  - AI 授权 `ai_confirm:true`：Agent 调用生产/取消/重试/删除等接口时，未获用户授权返回 `409 E_AI_CONFIRM_REQUIRED`；授权按请求生效并写审计。
  - 批量任务/资源操作失败时尽量按项报告 `skipped` / `failed` / `errors`，不吞错；前端展示部分完成结果。

---

## 4. 各页面批量操作一览

| 页面 | 批量选择 | 一键操作 |
| --- | --- | --- |
| 视频与时间线 | 段多选 + 全选筛选段；任务横幅可勾选活动任务 | 批量生成、批量重跑、**批量取消生成**（排队/提交中/运行中）、批量重试失败、批量删除当前视频/全部版本、取消全部生成、仅取消视频、取消选中任务；**批量设置接上一段尾帧**（关闭/自动/首帧/参考 1） |
| 资产与关键帧 | 资产多选；卡片多选 + 全选卡片；图片多选 + 全选图片 | 资产：批量生成/重抽/取消/重试/删除；卡片：批量新增/生成图片/编辑资料/移动到段/设为当前/取消/重试/删除；图片：批量重跑替换/设为当前/取消/重试/删除 |
| 总览 | 段多选 + 表头全选 | 批量生成缺失、重跑视频、批量编译提示词、换组合、标记通过、取消生成、重试失败、删除选中段 |
| 剧本分镜 | 段多选 + 全选段表；提示词版本独立批量 | 批量编译提示词、生成关键帧、生成视频、取消生成、重试失败、标记通过/取消通过、删除段；提示词版本批量删除 |
| Combo Studio | 批量选段 + 全选 | 批量应用当前组合（逐段预览/确认/只改计划或应用并重跑）、批量重跑视频、取消生成、重试失败 |
| 成片与运行 | 可操作任务多选 + 全选；多集多选；交付历史多选 | 批量取消/重试任务、取消全部运行中、重试全部失败/取消、批量出成片、批量交付、批量继续生产、批量删除成片/交付 |
| 项目工作流 | 工作流多选 + 全选；运行历史多选 + 全选 | 批量运行工作流、批量删除工作流；批量取消运行、批量删除运行记录 |
| 项目列表 | 项目多选 + 全选 | 批量归档、打开第一个、刷新（项目无删除接口，未虚构） |
| 设置 / 智能体 | 跨项目任务多选 + 全选 | 批量取消选中、重试选中、取消全部运行中与排队、重试全部失败/取消 |
| 字幕与卡片 | 字幕行多选 + 全选；卡片多选 + 全选 | 字幕：批量删除、合并连续、提前/延后；卡片：批量删除、显示/隐藏、复制 |
| 视频剪辑台 | 时间线片段多选 + 全选；素材多选 + 全选 | 片段：批量删除、中点分割、复制到末尾、首尾对齐；素材：批量加入时间线 |
| 无限画布 | 节点多选（框选/Shift/Ctrl+A）+ 全选 | 批量生成关键帧/视频/资产、克隆、取消任务、重试任务、删除 |
| AI 助手 | 历史会话多选 + 全选 | 批量删除会话（运行中同时取消）；无批量置顶/归档接口 |
| 技能与经验 | 条目多选 + 全选 | 批量删除（文件来源进回收站）、批量改分类、批量加标签 |

---

## 5. 已知边界

- 批量出成片/交付/继续生产为逐集**串行**长任务；批量应用组合为逐段 `scope=segment` 请求（部分成功会保留已应用结果并报告）。
- 工作流批量运行使用默认绑定；缺必填图片等不满足条件的项会跳过并报告。
- 项目无删除接口，仅提供批量归档。
- AI 助手无批量置顶/归档接口，仅提供批量删除（运行中会话会同时取消）。
- 取消是合作式的：运行中任务需要等待 ComfyUI 确认停止（视频模型加载期可能较慢）；取消后已生成文件保留。
- 批量删除/覆盖类操作通常需要 `confirm:true`；Agent 调用还受 `E_AI_CONFIRM_REQUIRED` 约束。
- 部分页面批量动作依赖具体数据（如字幕/卡片/剪辑/画布/助手会话）；空数据时批量栏不显示或不适用。以页面与测试为准。

---

## 6. 验证建议

```powershell
cd web
npm run typecheck
npm run build

cd ..
.venv\Scripts\python.exe -m pytest tests -q
```

- 成片/剪辑渲染相关用例需要 `ffmpeg`/`ffprobe` 在 PATH（或通过 `FFMPEG`/`FFPROBE` 指定）。
- 批量任务取消/重试、关键帧卡片、接尾帧批量、知识库批量等后端行为在 `tests/` 中有对应用例（公开版测试集已精简，具体以仓库为准）。
- 页面级批量动作建议在浏览器中勾选实际数据后验证：确认弹窗、部分成功提示、取消中→已取消、旧版保留与回退语义。
