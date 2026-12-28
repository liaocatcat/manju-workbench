/** 类型：ComfyUI API JSON 工作流导入 / 分析 / 绑定 / 运行（与后端 routes_workflows.py 对齐）。 */

export type WorkflowKind = 'image' | 'video'
export type WorkflowKindHint = 'auto' | 'image' | 'video'
export type WorkflowRunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | string

/** 可编辑绑定：指向 graph 里某节点的某个输入字段。 */
export interface WorkflowBinding {
  key: string
  node_id: string
  field: string
  label: string
  current: string | number | boolean | null
  required?: boolean
  kind?: 'text' | 'string' | 'int' | 'float' | 'image' | 'prefix' | string
  class_type?: string
  /** 原始字段是链接（如 ["43", 0]）；未显式覆盖时不会破坏链接。 */
  linked?: boolean
  /** 用户通过 PATCH 覆盖了 current；运行时若未传对应参数则使用该值。 */
  overridden?: boolean
  /** 绑定到上游原始节点（如 YL_Prompt / YL_Seed），consumer 为实际消费节点。 */
  consumer_node_id?: string
  consumer_field?: string
  /** width/height 由 ResolutionSelector / YL_Resolution 估算。 */
  estimated?: boolean
  source_node_id?: string
}

export interface WorkflowNodeInfo {
  id: string
  class_type: string
  title?: string
  category?: string
}

export interface WorkflowTextCandidate {
  node_id: string
  field: string
  class_type?: string
  current?: string | number | null
  linked?: boolean
  consumer_node_id?: string
  consumer_field?: string
  estimated?: boolean
}

export interface WorkflowLoadImage {
  key?: string
  node_id: string
  class_type?: string
  image?: string | null
  label?: string
  title?: string
}

export interface WorkflowSampler {
  node_id: string
  class_type?: string
  title?: string
  seed?: number | null
  noise_seed?: number | null
  steps?: number | null
  cfg?: number | null
  sampler_name?: string | null
  scheduler?: string | null
  denoise?: number | null
}

export interface WorkflowOutputNode {
  node_id: string
  class_type?: string
  kind?: string
  filename_prefix?: string | null
  title?: string
}

export interface WorkflowModels {
  unet?: string[]
  checkpoint?: string[]
  clip?: string[]
  vae?: string[]
  other?: string[]
}

export interface WorkflowLora {
  node_id: string
  class_type?: string
  lora_name?: string
  strength_model?: number | null
  strength_clip?: number | null
}

export interface WorkflowNodeCheck {
  checked?: boolean
  comfy_url?: string | null
  checked_at?: string | null
  reason?: string | null
}

export interface WorkflowAnalysis {
  kind?: WorkflowKind | string
  kind_hint?: string
  kind_reasons?: string[]
  node_count?: number
  nodes?: WorkflowNodeInfo[]
  node_classes?: string[]
  missing_nodes?: string[]
  node_check?: WorkflowNodeCheck
  prompt_candidates?: WorkflowTextCandidate[]
  negative_prompt_candidates?: WorkflowTextCandidate[]
  load_images?: WorkflowLoadImage[]
  samplers?: WorkflowSampler[]
  models?: WorkflowModels
  loras?: WorkflowLora[]
  outputs?: WorkflowOutputNode[]
  size?: { width?: number | null; height?: number | null; source?: string | null; estimated?: boolean }
  output_prefix?: { node_id?: string; field?: string; class_type?: string; current?: string | null } | null
  warnings?: string[]
  analyzed_at?: string
  [k: string]: unknown
}

export interface WorkflowRunError {
  code?: string
  message?: string
  fix?: string
  kind?: string
  details?: unknown
}

export interface WorkflowRunOutput {
  path?: string
  rel?: string
  url?: string
  filename?: string
  kind?: 'image' | 'video' | 'audio' | 'file' | string
  size?: number
  node_id?: string
  subfolder?: string
  [k: string]: unknown
}

export interface WorkflowRunApplied {
  key?: string
  node_id?: string
  field?: string
  value?: unknown
}

export interface WorkflowRun {
  run_id: string
  workflow_id: string
  workflow_name?: string
  status: WorkflowRunStatus
  kind?: string
  created_at?: string
  started_at?: string | null
  finished_at?: string | null
  prompt_id?: string | null
  polls?: number
  elapsed?: number | null
  outputs?: WorkflowRunOutput[]
  error?: WorkflowRunError | null
  log?: string[]
  applied?: WorkflowRunApplied[]
  request?: {
    prompt?: string | null
    negative_prompt?: string | null
    images?: Record<string, string | null>
    params?: Record<string, unknown>
    project_id?: string | null
  }
  output_dir?: string
  comfy_url?: string
  [k: string]: unknown
}

export interface WorkflowRunSummary {
  run_id: string
  workflow_id?: string
  workflow_name?: string
  status: WorkflowRunStatus
  kind?: string
  created_at?: string
  started_at?: string | null
  finished_at?: string | null
  output_count?: number
  outputs?: WorkflowRunOutput[]
  error?: WorkflowRunError | null
}

export interface WorkflowLastRun {
  run_id: string
  status: WorkflowRunStatus
  kind?: string
  created_at?: string
  started_at?: string | null
  finished_at?: string | null
  output_count?: number
  outputs?: WorkflowRunOutput[]
  error?: WorkflowRunError | null
}

export interface WorkflowSummary {
  id: string
  name: string
  kind: WorkflowKind | string
  node_count: number
  created_at: string
  updated_at: string
  last_run?: WorkflowLastRun | null
}

export interface WorkflowDetail extends WorkflowSummary {
  kind_hint?: string
  source?: {
    format?: string
    wrapped?: boolean
    comfy_url?: string | null
    node_check?: WorkflowNodeCheck
    [k: string]: unknown
  }
  analysis: WorkflowAnalysis
  bindings: WorkflowBinding[]
  graph?: Record<string, unknown>
  last_run?: WorkflowLastRun | null
}

export interface WorkflowListResponse {
  items: WorkflowSummary[]
  total?: number
}

export interface ImportWorkflowBody {
  name?: string
  /** ComfyUI API JSON：对象或原始字符串（也兼容 {"prompt": {...}} 包装）。 */
  json: unknown
  kind_hint?: WorkflowKindHint
}

/** PATCH /api/workflows/{wid}：bindings 可为完整数组（替换）或按 key 覆盖的对象。 */
export type WorkflowBindingsPatch =
  | WorkflowBinding[]
  | Record<
      string,
      | string
      | number
      | null
      | {
          node_id?: string
          field?: string
          current?: string | number | null
          label?: string
          required?: boolean
          kind?: string
        }
    >

export interface WorkflowPatchBody {
  name?: string
  bindings?: WorkflowBindingsPatch
}

/** POST /api/workflows/{wid}/weights：改底模 / CLIP / VAE 等权重文件名。 */
export interface WorkflowWeightUpdate {
  node_id: string
  field: string
  value: string
}

/** POST /api/workflows/{wid}/loras：新增 LoRA（插到模型链末尾）。 */
export interface WorkflowAddLoraBody {
  lora_name: string
  strength?: number
  class_type?: 'LoraLoaderModelOnly' | 'MiniMaxH3TurboLoRA'
}

/** PATCH /api/workflows/{wid}/loras/{nid}：改现有 LoRA 的文件名 / 强度。 */
export interface WorkflowUpdateLoraBody {
  lora_name?: string
  strength?: number
  strength_clip?: number
}

export interface WorkflowAddLoraResult {
  workflow: WorkflowDetail
  node_id: string
}

export interface RunWorkflowParams {
  seed?: number
  steps?: number
  cfg?: number
  width?: number
  height?: number
  output_prefix?: string
}

export interface RunWorkflowBody {
  prompt?: string
  negative_prompt?: string
  images?: Record<string, string>
  params?: RunWorkflowParams
  project_id?: string
}

export interface WorkflowRunStart {
  run_id: string
  status: WorkflowRunStatus
  workflow_id?: string
}

export interface WorkflowRunCancelResult {
  run_id: string
  cancel_requested?: boolean
  status?: string
}

export interface WorkflowDeleteResult {
  deleted: boolean
  runs_deleted?: number
}

export interface ImportWorkflowClipBody {
  run_id: string
  segment_id: string
  select?: boolean
}

export interface ImportWorkflowClipResult {
  clip_id: string
  segment_id: string
  segment_code: string
  version: number
  path?: string | null
  rel_path?: string | null
  url?: string | null
  selected: boolean
  workflow_id: string
  run_id: string
  duration_sec?: number
  width?: number
  height?: number
}
