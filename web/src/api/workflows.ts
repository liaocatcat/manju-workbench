/** API：ComfyUI API JSON 工作流导入 / 绑定 / 运行（对应后端 /api/workflows/*）。 */
import { apiRequest, mediaUrl } from './client'
import type {
  ImportWorkflowBody,
  ImportWorkflowClipBody,
  ImportWorkflowClipResult,
  RunWorkflowBody,
  WorkflowAddLoraBody,
  WorkflowAddLoraResult,
  WorkflowDeleteResult,
  WorkflowDetail,
  WorkflowListResponse,
  WorkflowPatchBody,
  WorkflowRun,
  WorkflowRunCancelResult,
  WorkflowRunStart,
  WorkflowRunSummary,
  WorkflowSummary,
  WorkflowUpdateLoraBody,
  WorkflowWeightUpdate,
} from './workflowTypes'

export type * from './workflowTypes'

function widPath(wid: string): string {
  return `/workflows/${encodeURIComponent(wid)}`
}

/** GET /api/workflows → 列表（含 last_run 摘要）。 */
export async function listWorkflows(): Promise<WorkflowSummary[]> {
  const res = await apiRequest<WorkflowListResponse>('/workflows')
  return Array.isArray(res?.items) ? res.items : []
}

/** POST /api/workflows/import → 详情（含 analysis / bindings / graph）。 */
export async function importWorkflow(body: ImportWorkflowBody): Promise<WorkflowDetail> {
  const res = await apiRequest<{ workflow: WorkflowDetail }>('/workflows/import', {
    method: 'POST',
    body,
    timeoutMs: 30000,
  })
  return res.workflow
}

/** GET /api/workflows/{wid} → 详情。 */
export function getWorkflow(wid: string): Promise<WorkflowDetail> {
  return apiRequest<WorkflowDetail>(widPath(wid))
}

/** PATCH /api/workflows/{wid} → 更新后的详情。 */
export function patchWorkflow(wid: string, body: WorkflowPatchBody): Promise<WorkflowDetail> {
  return apiRequest<WorkflowDetail>(widPath(wid), { method: 'PATCH', body })
}

/** POST /api/workflows/{wid}/weights → 改底模 / CLIP / VAE 等权重名（返回详情）。 */
export async function patchWorkflowWeights(wid: string, updates: WorkflowWeightUpdate[]): Promise<WorkflowDetail> {
  const res = await apiRequest<{ workflow: WorkflowDetail }>(`${widPath(wid)}/weights`, {
    method: 'POST',
    body: { updates },
  })
  return res.workflow
}

/** POST /api/workflows/{wid}/loras → 新增 LoRA（返回详情 + 新节点 id）。 */
export function addWorkflowLora(wid: string, body: WorkflowAddLoraBody): Promise<WorkflowAddLoraResult> {
  return apiRequest<WorkflowAddLoraResult>(`${widPath(wid)}/loras`, { method: 'POST', body })
}

/** PATCH /api/workflows/{wid}/loras/{nid} → 改 LoRA 名称 / 强度（返回详情）。 */
export async function updateWorkflowLora(
  wid: string,
  nid: string,
  body: WorkflowUpdateLoraBody,
): Promise<WorkflowDetail> {
  const res = await apiRequest<{ workflow: WorkflowDetail }>(
    `${widPath(wid)}/loras/${encodeURIComponent(nid)}`,
    { method: 'PATCH', body },
  )
  return res.workflow
}

/** DELETE /api/workflows/{wid}/loras/{nid} → 删除 LoRA 并重连模型链（返回详情）。 */
export async function deleteWorkflowLora(wid: string, nid: string): Promise<WorkflowDetail> {
  const res = await apiRequest<{ workflow: WorkflowDetail }>(
    `${widPath(wid)}/loras/${encodeURIComponent(nid)}`,
    { method: 'DELETE' },
  )
  return res.workflow
}

/** DELETE /api/workflows/{wid} → {deleted:true}（运行中的工作流返回 409）。 */
export function deleteWorkflow(wid: string): Promise<WorkflowDeleteResult> {
  return apiRequest<WorkflowDeleteResult>(widPath(wid), { method: 'DELETE' })
}

/** DELETE /api/workflows/{wid}/runs/{rid} → 删除运行记录与输出目录（仅平台 owner）。 */
export function deleteWorkflowRun(wid: string, rid: string, confirm = true): Promise<{ deleted: boolean; run_id: string; outputs_removed?: boolean }> {
  return apiRequest(`${widPath(wid)}/runs/${encodeURIComponent(rid)}`, {
    method: 'DELETE',
    query: confirm ? { confirm: 'true' } : undefined,
    timeoutMs: 15000,
  })
}

/** POST /api/workflows/{wid}/run → {run_id,status:"queued"}（后台线程执行）。 */
export function runWorkflow(wid: string, body: RunWorkflowBody): Promise<WorkflowRunStart> {
  return apiRequest<WorkflowRunStart>(`${widPath(wid)}/run`, { method: 'POST', body, timeoutMs: 30000 })
}

/** 把成功的视频工作流运行输出导入为某个项目分镜的新片段版本。 */
export function importWorkflowClip(pid: string, body: ImportWorkflowClipBody): Promise<ImportWorkflowClipResult> {
  return apiRequest<ImportWorkflowClipResult>(
    `/projects/${encodeURIComponent(pid)}/workflows/import-clip`,
    { method: 'POST', body, timeoutMs: 120000 },
  )
}

/** GET /api/workflows/runs/{rid} → 运行详情（状态/输出/错误/日志）。 */
export function getWorkflowRun(rid: string): Promise<WorkflowRun> {
  return apiRequest<WorkflowRun>(`/workflows/runs/${encodeURIComponent(rid)}`)
}

/** GET /api/workflows/{wid}/runs → 该工作流运行历史。 */
export async function listWorkflowRuns(wid: string, limit = 30): Promise<WorkflowRunSummary[]> {
  const res = await apiRequest<{ items: WorkflowRunSummary[]; total?: number }>(`${widPath(wid)}/runs`, {
    query: { limit },
  })
  return Array.isArray(res?.items) ? res.items : []
}

/** POST /api/workflows/runs/{rid}/cancel → 协作式取消（已结束的运行返回 cancel_requested=false）。 */
export function cancelWorkflowRun(rid: string): Promise<WorkflowRunCancelResult> {
  return apiRequest<WorkflowRunCancelResult>(`/workflows/runs/${encodeURIComponent(rid)}/cancel`, {
    method: 'POST',
    body: {},
  })
}

/**
 * 工作流产物 URL：后端 outputs[].url 已是 `/api/workflows/media/<rel>`（exports 目录下），
 * 这里再兜底用 rel 拼一次；mediaUrl 兼容本机绝对地址。
 */
export function workflowOutputUrl(output: { url?: string; rel?: string } | null | undefined): string | undefined {
  if (!output) return undefined
  const direct = mediaUrl(output.url)
  if (direct) return direct
  if (output.rel) {
    const rel = output.rel
      .split('/')
      .filter(Boolean)
      .map((seg) => encodeURIComponent(seg))
      .join('/')
    return `/api/workflows/media/${rel}`
  }
  return undefined
}
