import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import { batchSummary, runBatch } from '../api/batch'
import {
  addWorkflowLora,
  cancelWorkflowRun,
  deleteWorkflow,
  deleteWorkflowLora,
  deleteWorkflowRun,
  getWorkflow,
  getWorkflowRun,
  importWorkflow,
  importWorkflowClip,
  listWorkflowRuns,
  listWorkflows,
  patchWorkflow,
  patchWorkflowWeights,
  runWorkflow,
  updateWorkflowLora,
  workflowOutputUrl,
} from '../api/workflows'
import type {
  ImportWorkflowClipResult,
  RunWorkflowBody,
  RunWorkflowParams,
  WorkflowAnalysis,
  WorkflowBinding,
  WorkflowDetail,
  WorkflowKindHint,
  WorkflowLora,
  WorkflowRun,
  WorkflowRunSummary,
  WorkflowSampler,
  WorkflowSummary,
} from '../api/workflowTypes'
import { useApp } from '../state/AppContext'
import { buildHash, navigate, useRoute } from '../lib/router'
import { getSegmentPrompts, listModels, listSegments } from '../api/endpoints'
import type { ModelInfo, SegmentView } from '../api/types'
import { cls, fmtDateTime, fmtRelative } from '../lib/format'
import { useBatchSelection } from '../lib/useBatchSelection'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorCard,
  Field,
  IconButton,
  InlineNote,
  Modal,
  Segmented,
  Select,
  Skeleton,
  StatusBadge,
  Textarea,
  TextInput,
} from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'
import '../styles/workflows.css'

/* ========================================================================== */
/* 小工具                                                                      */
/* ========================================================================== */

interface RunFormState {
  prompt: string
  negative: string
  images: Record<string, string>
  seed: string
  steps: string
  cfg: string
  width: string
  height: string
  outputPrefix: string
}

const EMPTY_RUN_FORM: RunFormState = {
  prompt: '',
  negative: '',
  images: {},
  seed: '',
  steps: '',
  cfg: '',
  width: '',
  height: '',
  outputPrefix: '',
}

const CATEGORY_LABELS: Record<string, string> = {
  input: '输入',
  model: '模型',
  lora: 'LoRA',
  encode: '编码',
  sampler: '采样',
  decode: '解码',
  output: '输出',
  video: '视频',
  other: '其他',
}

function bindingId(b: WorkflowBinding): string {
  return `${b.key}|${b.node_id}|${b.field}`
}

function bindingValueText(b: WorkflowBinding): string {
  return b.current == null ? '' : String(b.current)
}

function previewText(value: unknown, max = 90): string {
  if (value == null) return '（空）'
  const raw = typeof value === 'string' ? value : JSON.stringify(value)
  const flat = raw.replace(/\s+/g, ' ').trim()
  if (!flat) return '（空）'
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function formatBytes(n?: number | null): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

function kindLabel(kind?: string): string {
  if (kind === 'video') return '视频'
  if (kind === 'image') return '图片'
  return kind || '—'
}

function parseNumField(label: string, raw: string, opts: { integer?: boolean; min?: number; max?: number }): number | undefined {
  const s = raw.trim()
  if (!s) return undefined
  const n = Number(s)
  if (!Number.isFinite(n)) {
    throw new ApiError('E_VALIDATION', `${label} 必须是数字`, { fix: `填写数字，例如 ${opts.integer ? '42' : '7.5'}` })
  }
  if (opts.integer && !Number.isInteger(n)) {
    throw new ApiError('E_VALIDATION', `${label} 必须是整数`, { fix: '例如 42；不能带小数' })
  }
  if (opts.min != null && n < opts.min) {
    throw new ApiError('E_VALIDATION', `${label} 不能小于 ${opts.min}`, { fix: `填写 ≥ ${opts.min} 的值` })
  }
  if (opts.max != null && n > opts.max) {
    throw new ApiError('E_VALIDATION', `${label} 不能大于 ${opts.max}`, { fix: `填写 ≤ ${opts.max} 的值` })
  }
  return n
}

/** 把运行表单整理成请求体；缺必填图片 / 非法数字在本地先拦下。 */
function buildRunBody(detail: WorkflowDetail, form: RunFormState): RunWorkflowBody {
  const body: RunWorkflowBody = {}
  if (form.prompt.trim()) body.prompt = form.prompt
  if (form.negative.trim()) body.negative_prompt = form.negative

  const missing: string[] = []
  for (const b of detail.bindings) {
    if (!b.key.startsWith('image_')) continue
    const entered = (form.images[b.key] ?? '').trim()
    if (!entered && !String(b.current ?? '').trim()) missing.push(`${b.key}（${b.label}）`)
  }
  if (missing.length) {
    throw new ApiError('E_VALIDATION', `缺少必填图片：${missing.join('、')}`, {
      fix: '在「图片输入」里填本地图片路径（绝对路径，或相对工坊目录，如 tests/fixtures/media/x.png）。',
    })
  }
  const images: Record<string, string> = {}
  for (const [k, v] of Object.entries(form.images)) {
    if (v.trim()) images[k] = v.trim()
  }
  if (Object.keys(images).length) body.images = images

  const params: RunWorkflowParams = {}
  const seed = parseNumField('seed', form.seed, { integer: true, min: 0 })
  if (seed !== undefined) params.seed = seed
  const steps = parseNumField('steps', form.steps, { integer: true, min: 1, max: 10000 })
  if (steps !== undefined) params.steps = steps
  const cfg = parseNumField('cfg', form.cfg, { min: 0, max: 100 })
  if (cfg !== undefined) params.cfg = cfg
  const width = parseNumField('width', form.width, { integer: true, min: 16, max: 16384 })
  if (width !== undefined) params.width = width
  const height = parseNumField('height', form.height, { integer: true, min: 16, max: 16384 })
  if (height !== undefined) params.height = height
  if (form.outputPrefix.trim()) params.output_prefix = form.outputPrefix.trim()
  if (Object.keys(params).length) body.params = params
  return body
}

/* ========================================================================== */
/* 导入弹窗                                                                    */
/* ========================================================================== */

function ImportDialog({
  open,
  onClose,
  onImported,
}: {
  open: boolean
  onClose: () => void
  onImported: (wf: WorkflowDetail) => void
}): JSX.Element | null {
  const [name, setName] = useState('')
  const [kindHint, setKindHint] = useState<WorkflowKindHint>('auto')
  const [jsonText, setJsonText] = useState('')
  const [fileName, setFileName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<ApiError | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setKindHint('auto')
    setJsonText('')
    setFileName('')
    setBusy(false)
    setError(null)
    if (fileRef.current) fileRef.current.value = ''
  }, [open])

  const pickFile = async (file: File | null | undefined): Promise<void> => {
    if (!file) return
    setError(null)
    if (file.size > 8 * 1024 * 1024) {
      setError(
        new ApiError('E_FILE_TOO_LARGE', 'JSON 文件超过 8MB，可能不是 API 工作流', {
          fix: '确认导出的是 API 格式（通常几十 KB）；超大文件请检查是否误选了画布/项目文件。',
        }),
      )
      return
    }
    try {
      const text = await file.text()
      setJsonText(text)
      setFileName(file.name)
      if (!name.trim()) setName(file.name.replace(/\.json$/i, ''))
    } catch (e) {
      setError(new ApiError('E_FILE_READ', `读取文件失败：${errorText(e)}`, { fix: '确认文件可读且为 UTF-8 JSON。' }))
    }
  }

  const submit = async (): Promise<void> => {
    if (busy) return
    const text = jsonText.trim()
    if (!text) {
      setError(
        new ApiError('E_VALIDATION', '请粘贴 API JSON 或选择 JSON 文件', {
          fix: '在 ComfyUI 里用「工作流 → 导出 (API)」或旧版「Save (API Format)」导出后粘贴到这里。',
        }),
      )
      return
    }
    setBusy(true)
    setError(null)
    try {
      const wf = await importWorkflow({ name: name.trim() || undefined, json: text, kind_hint: kindHint })
      onImported(wf)
    } catch (e) {
      setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busy) onClose()
      }}
      title="导入 ComfyUI API 工作流"
      subtitle="粘贴或选择「Save (API Format)」导出的 JSON；导入后自动分析节点、提示词、图片与采样参数并生成绑定。"
      icon="upload"
      size="lg"
      dismissible={!busy}
      footer={
        <div className="wf-modal-actions">
          <span className="wf-modal-actions__hint muted">画布 UI 格式会被拒绝并提示修复方式；8188 离线也能导入。</span>
          <div className="wf-modal-actions__btns">
            <Button variant="ghost" onClick={onClose} disabled={busy}>
              取消
            </Button>
            <Button variant="primary" icon="upload" loading={busy} onClick={() => void submit()} disabled={!jsonText.trim()}>
              导入并分析
            </Button>
          </div>
        </div>
      }
    >
      <div className="wf-import">
        <div className="wf-import__row">
          <Field label="名称（可选）" hint="留空按输出前缀 / 节点数自动命名；导入后可改名">
            <TextInput
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：影炉 r2v / 我的 Qwen 生图流"
              maxLength={120}
              aria-label="工作流名称"
            />
          </Field>
          <Field label="类型" hint="自动按输出节点识别（SaveImage → 图片；SaveVideo → 视频）">
            <Segmented
              ariaLabel="工作流类型"
              value={kindHint}
              onChange={(v) => setKindHint(v as WorkflowKindHint)}
              options={[
                { value: 'auto', label: '自动', icon: 'sparkles' },
                { value: 'image', label: '图片', icon: 'image' },
                { value: 'video', label: '视频', icon: 'video' },
              ]}
            />
          </Field>
        </div>
        <div className="wf-import__filebar">
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json,text/plain"
            className="wf-import__file"
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ''
              void pickFile(file)
            }}
            aria-label="选择 JSON 文件"
          />
          <Button size="sm" variant="secondary" icon="folder" onClick={() => fileRef.current?.click()} disabled={busy}>
            选择 JSON 文件
          </Button>
          {fileName ? (
            <Badge tone="success" size="sm">
              <Icon name="fileText" size={11} /> {fileName}
            </Badge>
          ) : (
            <span className="muted">或直接粘贴到下方文本框</span>
          )}
        </div>
        <Field label="API JSON" required hint={'顶层为 node_id → {class_type, inputs}；也兼容 {"prompt": {...}} 包装'}>
          <Textarea
            rows={14}
            className="wf-import__json"
            value={jsonText}
            onChange={(e) => setJsonText(e.target.value)}
            spellCheck={false}
            aria-label="ComfyUI API JSON"
            placeholder={
              '{\n  "3": { "class_type": "KSampler", "inputs": { "seed": 42, "steps": 20, "cfg": 7.5 } },\n  "8": { "class_type": "SaveImage", "inputs": { "images": ["7", 0], "filename_prefix": "out/x" } }\n}'
            }
          />
        </Field>
        <InlineNote tone="info" icon="info">
          必须是 ComfyUI <strong>API 格式</strong>：在 ComfyUI 里用「工作流 → 导出 (API)」或旧版「Save (API Format)」。画布格式（含 nodes/links）会被拒绝并提示修复方式；分析时会尝试探测 8188 的 object_info 检测缺失自定义节点，8188 离线不影响导入。
        </InlineNote>
        {error ? (
          <ErrorCard
            title="导入失败"
            error={{ code: error.code, message: error.message, fix: error.fix, details: error.details }}
          />
        ) : null}
      </div>
    </Modal>
  )
}

/* ========================================================================== */
/* 分析结果                                                                    */
/* ========================================================================== */

function AnalysisPanel({ analysis }: { analysis: WorkflowAnalysis }): JSX.Element {
  const nodes = analysis.nodes ?? []
  const pos = analysis.prompt_candidates ?? []
  const neg = analysis.negative_prompt_candidates ?? []
  const images = analysis.load_images ?? []
  const samplers = analysis.samplers ?? []
  const models = analysis.models ?? {}
  const loras = analysis.loras ?? []
  const outputs = analysis.outputs ?? []
  const warnings = analysis.warnings ?? []
  const missing = analysis.missing_nodes ?? []
  const check = analysis.node_check ?? {}
  const size = analysis.size
  const prefix = analysis.output_prefix

  const modelRows: { label: string; values: string[] }[] = [
    { label: 'UNET', values: models.unet ?? [] },
    { label: 'Checkpoint', values: models.checkpoint ?? [] },
    { label: 'CLIP', values: models.clip ?? [] },
    { label: 'VAE', values: models.vae ?? [] },
    { label: '其他模型', values: models.other ?? [] },
  ].filter((r) => r.values.length > 0)

  return (
    <section className="card wf-section wf-analysis">
      <div className="wf-section__head">
        <div>
          <h3>
            <Icon name="sparkles" size={15} /> 分析结果
          </h3>
          <div className="wf-section__sub">
            {kindLabel(analysis.kind)} · {analysis.kind_reasons?.join('；') || '—'} · {nodes.length} 节点 · 分析于{' '}
            {fmtDateTime(analysis.analyzed_at)}
          </div>
        </div>
        <div className="wf-section__actions">
          <Badge tone={check.checked ? (missing.length ? 'danger' : 'success') : 'neutral'} size="sm">
            {check.checked ? (missing.length ? `缺失节点 ${missing.length}` : '节点检查通过') : '节点未探测（8188 离线）'}
          </Badge>
          {size?.width && size?.height ? (
            <Badge tone="neutral" size="sm" mono>
              {size.width}×{size.height}
              {size.estimated ? ' 估算' : ''}
            </Badge>
          ) : null}
        </div>
      </div>

      {warnings.length > 0 ? (
        <div className="wf-analysis__warnings">
          {warnings.map((w, i) => (
            <InlineNote key={i} tone={w.includes('缺少自定义节点') ? 'danger' : 'warn'}>
              {w}
            </InlineNote>
          ))}
        </div>
      ) : null}

      <div className="wf-analysis-grid">
        <div className="wf-ana-card">
          <h4>
            <Icon name="fileText" size={13} /> 提示词
          </h4>
          {pos.length + neg.length === 0 ? (
            <div className="muted">未识别到提示词输入；可在绑定里手动指定节点字段。</div>
          ) : (
            <ul className="wf-ana-list">
              {pos.map((c, i) => (
                <li key={`p-${c.node_id}-${c.field}-${i}`}>
                  <Badge tone="success" size="sm">
                    正向
                  </Badge>
                  <code>
                    #{c.node_id}.{c.field}
                  </code>
                  <span className="wf-ana-val">{previewText(c.current, 80)}</span>
                  {c.linked ? (
                    <Badge tone="neutral" size="sm">
                      链接
                    </Badge>
                  ) : null}
                </li>
              ))}
              {neg.map((c, i) => (
                <li key={`n-${c.node_id}-${c.field}-${i}`}>
                  <Badge tone="warn" size="sm">
                    负向
                  </Badge>
                  <code>
                    #{c.node_id}.{c.field}
                  </code>
                  <span className="wf-ana-val">{previewText(c.current, 80)}</span>
                  {c.linked ? (
                    <Badge tone="neutral" size="sm">
                      链接
                    </Badge>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="wf-ana-card">
          <h4>
            <Icon name="image" size={13} /> 图片输入（{images.length}）
          </h4>
          {images.length === 0 ? (
            <div className="muted">未发现 LoadImage 节点（文生图 / 文生视频）。</div>
          ) : (
            <ul className="wf-ana-list">
              {images.map((img) => (
                <li key={img.node_id}>
                  <Badge tone="neutral" size="sm" mono>
                    {img.key ?? 'image'}
                  </Badge>
                  <code>#{img.node_id}</code>
                  <span className="wf-ana-val">
                    {img.image ? previewText(img.image, 50) : '（空，运行需填本地路径或已有输入名）'}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="wf-ana-card">
          <h4>
            <Icon name="sliders" size={13} /> 采样参数
          </h4>
          {samplers.length === 0 ? (
            <div className="muted">未识别到采样器 / 步数 / 种子字段。</div>
          ) : (
            <ul className="wf-ana-list">
              {samplers.map((s: WorkflowSampler) => (
                <li key={s.node_id}>
                  <code>#{s.node_id}</code>
                  <span className="wf-ana-class">{s.class_type}</span>
                  <span className="wf-ana-chips">
                    {s.seed != null ? <span>seed {String(s.seed)}</span> : null}
                    {s.noise_seed != null ? <span>seed {String(s.noise_seed)}</span> : null}
                    {s.steps != null ? <span>steps {String(s.steps)}</span> : null}
                    {s.cfg != null ? <span>cfg {String(s.cfg)}</span> : null}
                    {s.sampler_name ? <span>{String(s.sampler_name)}</span> : null}
                    {s.scheduler ? <span>{String(s.scheduler)}</span> : null}
                    {s.denoise != null ? <span>denoise {String(s.denoise)}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="wf-ana-card">
          <h4>
            <Icon name="cpu" size={13} /> 模型 / LoRA
          </h4>
          {modelRows.length === 0 && loras.length === 0 ? (
            <div className="muted">未识别到模型加载节点。</div>
          ) : (
            <>
              {modelRows.length > 0 ? (
                <ul className="wf-ana-list">
                  {modelRows.map((r) => (
                    <li key={r.label}>
                      <Badge tone="neutral" size="sm">
                        {r.label}
                      </Badge>
                      <span className="wf-ana-val">{r.values.map((v) => previewText(v, 60)).join('、')}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
              {loras.length > 0 ? (
                <ul className="wf-ana-list">
                  {loras.map((l) => (
                    <li key={`${l.node_id}-${l.lora_name}`}>
                      <Badge tone="violet" size="sm">
                        LoRA
                      </Badge>
                      <span className="wf-ana-val">
                        {previewText(l.lora_name, 60)}
                        {l.strength_model != null ? ` @${l.strength_model}` : ''}
                      </span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </>
          )}
        </div>

        <div className="wf-ana-card">
          <h4>
            <Icon name="save" size={13} /> 输出节点
          </h4>
          {outputs.length === 0 ? (
            <div className="muted">未发现 SaveImage / SaveVideo 等输出节点。</div>
          ) : (
            <ul className="wf-ana-list">
              {outputs.map((o) => (
                <li key={o.node_id}>
                  <Badge tone={o.kind === 'video' ? 'violet' : 'info'} size="sm">
                    {o.kind === 'video' ? '视频' : '图片'}
                  </Badge>
                  <code>#{o.node_id}</code>
                  <span className="wf-ana-class">{o.class_type}</span>
                  <span className="wf-ana-val">前缀 {previewText(o.filename_prefix, 40)}</span>
                </li>
              ))}
            </ul>
          )}
          {prefix ? (
            <div className="wf-ana-note muted">
              当前输出前缀：<code>{previewText(prefix.current, 60)}</code>（#{prefix.node_id}.{prefix.field}）
            </div>
          ) : null}
        </div>

        <div className="wf-ana-card">
          <h4>
            <Icon name="shield" size={13} /> 节点检查
          </h4>
          {check.checked ? (
            missing.length ? (
              <ul className="wf-ana-list">
                {missing.map((m) => (
                  <li key={m}>
                    <Badge tone="danger" size="sm">
                      缺失
                    </Badge>
                    <span className="wf-ana-val">{m}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <div className="wf-ana-ok">
                <Icon name="checkCircle" size={14} /> 8188 object_info 中全部存在
              </div>
            )
          ) : (
            <div className="muted">未探测 8188 /object_info（离线）；导入仍可继续，运行前请确认自定义节点已安装。</div>
          )}
        </div>
      </div>

      <details className="wf-nodes">
        <summary>
          <Icon name="list" size={13} /> 节点清单（{nodes.length}）
        </summary>
        <div className="wf-nodes__wrap">
          <table className="wf-nodes__table">
            <thead>
              <tr>
                <th>#</th>
                <th>class_type</th>
                <th>标题</th>
                <th>分类</th>
              </tr>
            </thead>
            <tbody>
              {nodes.map((n) => (
                <tr key={n.id}>
                  <td className="mono">{n.id}</td>
                  <td className="mono">{n.class_type}</td>
                  <td>{n.title && n.title !== n.class_type ? n.title : '—'}</td>
                  <td>
                    <Badge tone="neutral" size="sm">
                      {CATEGORY_LABELS[n.category ?? 'other'] ?? n.category ?? '其他'}
                    </Badge>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </section>
  )
}

/* ========================================================================== */
/* 底模 / 权重 / LoRA 编辑器                                                   */
/* ========================================================================== */

const WEIGHT_FIELD_LABELS: Record<string, string> = {
  unet_name: '底模（UNET）',
  ckpt_name: '底模（Checkpoint）',
  clip_name: 'CLIP',
  clip_name1: 'CLIP 1',
  clip_name2: 'CLIP 2',
  clip_name3: 'CLIP 3',
  vae_name: 'VAE',
  model_name: '模型',
  control_net_name: 'ControlNet',
  patch_name: '模型补丁',
  upscale_model_name: '放大模型',
}

const WEIGHT_FIELD_KINDS: Record<string, string[]> = {
  unet_name: ['diffusion_model'],
  clip_name: ['clip'],
  clip_name1: ['clip'],
  clip_name2: ['clip'],
  clip_name3: ['clip'],
  vae_name: ['vae'],
  upscale_model_name: ['upscaler'],
  control_net_name: ['model_patch'],
  patch_name: ['model_patch'],
}

interface WeightRow {
  node_id: string
  class_type: string
  field: string
  value: string
}

function weightRowsOf(detail: WorkflowDetail): WeightRow[] {
  const graph = (detail.graph || {}) as Record<string, { class_type?: string; inputs?: Record<string, unknown> }>
  const rows: WeightRow[] = []
  for (const [nid, node] of Object.entries(graph)) {
    const inputs = node?.inputs || {}
    for (const [field, value] of Object.entries(inputs)) {
      if (!WEIGHT_FIELD_LABELS[field] || typeof value !== 'string') continue
      rows.push({ node_id: nid, class_type: String(node?.class_type || ''), field, value })
    }
  }
  return rows.sort((a, b) => Number(a.node_id) - Number(b.node_id) || a.field.localeCompare(b.field))
}

function WeightEditor({
  detail,
  onUpdated,
}: {
  detail: WorkflowDetail
  onUpdated: (detail: WorkflowDetail) => void
}): JSX.Element {
  const { toast } = useApp()
  const [models, setModels] = useState<ModelInfo[]>([])
  const [modelsError, setModelsError] = useState('')
  const [modelsLoading, setModelsLoading] = useState(true)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState<ApiError | null>(null)
  const [newLora, setNewLora] = useState('')
  const [newStrength, setNewStrength] = useState('1.0')
  const [newClass, setNewClass] = useState<'LoraLoaderModelOnly' | 'MiniMaxH3TurboLoRA'>('LoraLoaderModelOnly')
  const [loraNames, setLoraNames] = useState<Record<string, string>>({})
  const [loraStrengths, setLoraStrengths] = useState<Record<string, string>>({})

  useEffect(() => {
    let alive = true
    setModelsLoading(true)
    listModels()
      .then((list) => {
        if (!alive) return
        setModels(list)
        setModelsError('')
      })
      .catch((e) => {
        if (alive) setModelsError(errorText(e))
      })
      .finally(() => {
        if (alive) setModelsLoading(false)
      })
    return () => {
      alive = false
    }
  }, [])

  useEffect(() => {
    const names: Record<string, string> = {}
    const strengths: Record<string, string> = {}
    for (const l of detail.analysis.loras || []) {
      names[l.node_id] = l.lora_name ?? ''
      strengths[l.node_id] = String(l.strength_model ?? 1)
    }
    setLoraNames(names)
    setLoraStrengths(strengths)
  }, [detail.id, detail.updated_at, detail.analysis.loras])

  const availableFiles = useCallback(
    (kinds: string[] | undefined): string[] => {
      const seen = new Set<string>()
      const out: string[] = []
      for (const m of models) {
        if (m.available === false) continue
        if (kinds && kinds.length && !kinds.includes(String(m.kind || ''))) continue
        const file = String(m.file || m.name || m.id || '')
        if (!file || seen.has(file)) continue
        seen.add(file)
        out.push(file)
      }
      return out.sort((a, b) => a.localeCompare(b))
    },
    [models],
  )

  const loraOptions = useMemo(
    () => availableFiles(['lora']).map((file) => ({ value: file, label: file })),
    [availableFiles],
  )

  const fail = (e: unknown): void => {
    setError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
  }

  const updateWeight = async (row: WeightRow, value: string): Promise<void> => {
    if (!value || value === row.value || busy) return
    setBusy(`w:${row.node_id}:${row.field}`)
    setError(null)
    try {
      const updated = await patchWorkflowWeights(detail.id, [{ node_id: row.node_id, field: row.field, value }])
      onUpdated(updated)
      toast('权重已更新', { tone: 'success', detail: `#${row.node_id}.${row.field} → ${value}` })
    } catch (e) {
      fail(e)
    } finally {
      setBusy('')
    }
  }

  const addLora = async (): Promise<void> => {
    const name = newLora.trim()
    const strength = Number(newStrength)
    if (!name) {
      setError(new ApiError('E_VALIDATION', '请选择要添加的 LoRA', { fix: '在「新增 LoRA」里选择在盘的 LoRA 文件' }))
      return
    }
    if (!Number.isFinite(strength)) {
      setError(new ApiError('E_VALIDATION', 'LoRA 强度必须是数字'))
      return
    }
    setBusy('add')
    setError(null)
    try {
      const res = await addWorkflowLora(detail.id, { lora_name: name, strength, class_type: newClass })
      onUpdated(res.workflow)
      setNewLora('')
      toast('LoRA 已添加', { tone: 'success', detail: `#${res.node_id} ${name} @${strength}` })
    } catch (e) {
      fail(e)
    } finally {
      setBusy('')
    }
  }

  const saveLora = async (l: WorkflowLora): Promise<void> => {
    const name = (loraNames[l.node_id] ?? l.lora_name ?? '').trim()
    const strength = Number(loraStrengths[l.node_id] ?? String(l.strength_model ?? 1))
    if (!name) {
      setError(new ApiError('E_VALIDATION', 'LoRA 名称不能为空'))
      return
    }
    if (!Number.isFinite(strength)) {
      setError(new ApiError('E_VALIDATION', 'LoRA 强度必须是数字'))
      return
    }
    setBusy(`l:${l.node_id}`)
    setError(null)
    try {
      const updated = await updateWorkflowLora(detail.id, l.node_id, { lora_name: name, strength })
      onUpdated(updated)
      toast('LoRA 已更新', { tone: 'success', detail: `#${l.node_id} ${name} @${strength}` })
    } catch (e) {
      fail(e)
    } finally {
      setBusy('')
    }
  }

  const removeLora = async (l: WorkflowLora): Promise<void> => {
    if (busy) return
    setBusy(`l:${l.node_id}`)
    setError(null)
    try {
      const updated = await deleteWorkflowLora(detail.id, l.node_id)
      onUpdated(updated)
      toast('LoRA 已删除', { tone: 'info', detail: `#${l.node_id} ${l.lora_name || ''}（模型链已自动重连）` })
    } catch (e) {
      fail(e)
    } finally {
      setBusy('')
    }
  }

  const rows = weightRowsOf(detail)
  const loras = detail.analysis.loras || []

  return (
    <section className="card wf-section wf-weights">
      <div className="wf-section__head">
        <div>
          <h3>
            <Icon name="cpu" size={15} /> 底模 / 权重 / LoRA
          </h3>
          <div className="wf-section__sub">
            直接修改 graph 里的权重文件名（底模 UNET / Checkpoint、CLIP、VAE 等）；LoRA 可不断追加、换文件或改强度、删除（自动重连模型链）。修改立即持久化到 workflows.json，重启后仍在。
          </div>
        </div>
      </div>

      {modelsError ? (
        <InlineNote tone="warn" icon="alertTriangle">
          模型库读取失败（{modelsError}），下拉选项为空；仍可保存已有值。
        </InlineNote>
      ) : modelsLoading ? (
        <div className="muted">读取模型库…</div>
      ) : null}
      {error ? (
        <div className="wf-inline-error" role="alert">
          {error.code}：{error.message}
          {error.fix ? <div className="muted">{error.fix}</div> : null}
        </div>
      ) : null}

      <div className="wf-weight-grid">
        {rows.length === 0 ? <div className="muted">未识别到可编辑的权重加载节点。</div> : null}
        {rows.map((row) => {
          const files = availableFiles(WEIGHT_FIELD_KINDS[row.field])
          const opts = files.map((file) => ({ value: file, label: file }))
          if (row.value && !files.includes(row.value)) {
            opts.unshift({ value: row.value, label: `${row.value}（模型库无此项）` })
          }
          return (
            <Field
              key={`${row.node_id}:${row.field}`}
              label={`#${row.node_id} · ${row.class_type}`}
              hint={WEIGHT_FIELD_LABELS[row.field]}
            >
              <Select
                options={opts}
                value={row.value}
                onChange={(value) => void updateWeight(row, value)}
                disabled={busy === `w:${row.node_id}:${row.field}`}
                size="sm"
              />
            </Field>
          )
        })}
      </div>

      <div className="wf-lora-head">
        <h4>
          <Icon name="layers" size={13} /> LoRA（{loras.length}）
        </h4>
        <span className="muted">新增会插到模型链末尾按顺序叠加；删除时把下游接回上游。</span>
      </div>
      {loras.length === 0 ? <div className="muted wf-lora-empty">当前没有 LoRA，可在下方添加。</div> : null}
      <div className="wf-lora-list">
        {loras.map((l) => {
          const opts = loraOptions.slice()
          const cur = loraNames[l.node_id] ?? l.lora_name ?? ''
          if (cur && !opts.some((o) => o.value === cur)) opts.unshift({ value: cur, label: `${cur}（模型库无此项）` })
          const working = busy === `l:${l.node_id}`
          return (
            <div className="wf-lora-row" key={l.node_id}>
              <span className="wf-lora-id mono" title={l.class_type || ''}>
                #{l.node_id}
              </span>
              <Select
                options={opts}
                value={cur}
                onChange={(v) => setLoraNames((prev) => ({ ...prev, [l.node_id]: v }))}
                disabled={working}
                size="sm"
                aria-label={`LoRA #${l.node_id} 文件`}
              />
              <TextInput
                value={loraStrengths[l.node_id] ?? String(l.strength_model ?? 1)}
                onChange={(e) => setLoraStrengths((prev) => ({ ...prev, [l.node_id]: e.target.value }))}
                disabled={working}
                aria-label={`LoRA #${l.node_id} 强度`}
                className="wf-lora-strength"
                inputMode="decimal"
                title="LoRA 强度（可负值；通常 0~1.5）"
              />
              <Button size="sm" variant="primary" icon="save" loading={working} onClick={() => void saveLora(l)}>
                保存
              </Button>
              <Button
                size="sm"
                variant="danger"
                icon="trash"
                disabled={working || !!busy}
                onClick={() => void removeLora(l)}
              >
                删除
              </Button>
            </div>
          )
        })}
      </div>
      <div className="wf-lora-add">
        <Select
          options={loraOptions}
          value={newLora}
          onChange={setNewLora}
          placeholder="选择要添加的在盘 LoRA"
          size="sm"
          aria-label="新增 LoRA"
          wrapperClassName="wf-lora-add__name"
        />
        <TextInput
          value={newStrength}
          onChange={(e) => setNewStrength(e.target.value)}
          aria-label="新增 LoRA 强度"
          className="wf-lora-strength"
          inputMode="decimal"
          title="新增 LoRA 强度"
        />
        <Select
          options={[
            { value: 'LoraLoaderModelOnly', label: 'LoraLoaderModelOnly（仅模型）' },
            { value: 'MiniMaxH3TurboLoRA', label: 'MiniMaxH3TurboLoRA' },
          ]}
          value={newClass}
          onChange={(v) => setNewClass(v === 'MiniMaxH3TurboLoRA' ? 'MiniMaxH3TurboLoRA' : 'LoraLoaderModelOnly')}
          size="sm"
          aria-label="新增 LoRA 节点类型"
        />
        <Button
          size="sm"
          variant="primary"
          icon="plus"
          loading={busy === 'add'}
          disabled={!!busy || !newLora}
          onClick={() => void addLora()}
        >
          添加 LoRA
        </Button>
      </div>
    </section>
  )
}

/* ========================================================================== */
/* 页面                                                                        */
/* ========================================================================== */

export function WorkflowsPage(): JSX.Element {
  const app = useApp()
  const { backendOnline, projects, status, queue, statusLoading, statusError, refreshStatus, refreshQueue, toast } = app
  const route = useRoute()
  const routeWid = route.query.get('wid') ?? ''
  const projectId = route.segments[0] === 'p' && route.segments[1] ? route.segments[1] : ''
  const currentProject = projectId ? (projects.find((p) => p.id === projectId) ?? null) : null
  const wfBase = projectId ? `/p/${projectId}/workflows` : '/workflows'
  useShellScope(null)

  const [items, setItems] = useState<WorkflowSummary[]>([])
  const [listLoading, setListLoading] = useState(true)
  const [listError, setListError] = useState<ApiError | null>(null)

  const [selectedId, setSelectedId] = useState(routeWid)
  const [detail, setDetail] = useState<WorkflowDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(false)
  const [detailError, setDetailError] = useState<ApiError | null>(null)
  const [runs, setRuns] = useState<WorkflowRunSummary[]>([])

  const [currentRun, setCurrentRun] = useState<WorkflowRun | null>(null)
  const [activeRunId, setActiveRunId] = useState('')
  const [runStarting, setRunStarting] = useState(false)
  const [runError, setRunError] = useState<ApiError | null>(null)
  const [runPollError, setRunPollError] = useState<ApiError | null>(null)
  const [cancelling, setCancelling] = useState(false)
  const [runDeleting, setRunDeleting] = useState(false)
  const [runCancelling, setRunCancelling] = useState(false)
  const [wfBatchBusy, setWfBatchBusy] = useState<string | null>(null)
  const [runForm, setRunForm] = useState<RunFormState>(EMPTY_RUN_FORM)

  /* 批量选择：工作流列表 / 运行历史（同一套全选 + 一键操作语言） */
  const wfIds = useMemo(() => items.map((w) => w.id), [items])
  const wfSel = useBatchSelection(wfIds)
  const selectedWfIds = wfSel.selectedIds
  const selectedWorkflows = useMemo(() => items.filter((w) => wfSel.selected.has(w.id)), [items, wfSel.selected])

  const runIds = useMemo(() => runs.map((r) => r.run_id), [runs])
  const runSel = useBatchSelection(runIds)
  const selectedRunIds = runSel.selectedIds
  const activeRuns = useMemo(() => runs.filter((r) => r.status === 'queued' || r.status === 'running'), [runs])
  const selectedActiveRunIds = useMemo(() => {
    const active = new Set(activeRuns.map((r) => r.run_id))
    return selectedRunIds.filter((id) => active.has(id))
  }, [selectedRunIds, activeRuns])

  /* ------------------------------------------------------ 项目工作流上下文 */
  const [projectSegments, setProjectSegments] = useState<SegmentView[]>([])
  const [projectSegmentId, setProjectSegmentId] = useState('')
  const [segmentLoading, setSegmentLoading] = useState(false)
  const [segmentError, setSegmentError] = useState<ApiError | null>(null)
  const [promptFilling, setPromptFilling] = useState(false)
  const [clipImporting, setClipImporting] = useState(false)
  const [clipImportError, setClipImportError] = useState<ApiError | null>(null)
  const [clipImportResult, setClipImportResult] = useState<ImportWorkflowClipResult | null>(null)

  const [bindingEdits, setBindingEdits] = useState<Record<string, string>>({})
  const [bindingSaving, setBindingSaving] = useState(false)
  const [bindingError, setBindingError] = useState<ApiError | null>(null)

  const [nameDraft, setNameDraft] = useState('')
  const [nameEditing, setNameEditing] = useState(false)
  const [nameSaving, setNameSaving] = useState(false)
  const [nameError, setNameError] = useState<ApiError | null>(null)

  const [importOpen, setImportOpen] = useState(false)
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; name: string } | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<ApiError | null>(null)

  const selectedIdRef = useRef(selectedId)
  const detailSeq = useRef(0)
  const initialWidRef = useRef(routeWid)

  const comfyOnline = queue?.comfy?.online ?? status?.comfy?.online ?? null
  const dshConnected = Boolean(status?.dsh?.connected)

  /* ------------------------------------------------------------ 加载列表 */
  const refreshList = useCallback(async (opts: { silent?: boolean } = {}): Promise<WorkflowSummary[]> => {
    if (!opts.silent) setListLoading(true)
    try {
      const list = await listWorkflows()
      setItems(list)
      setListError(null)
      return list
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setListError(err)
      return []
    } finally {
      if (!opts.silent) setListLoading(false)
    }
  }, [])

  const refreshRuns = useCallback(async (wid: string): Promise<WorkflowRunSummary[]> => {
    try {
      const list = await listWorkflowRuns(wid)
      if (selectedIdRef.current === wid) setRuns(list)
      return list
    } catch {
      return []
    }
  }, [])

  const refreshDetail = useCallback(async (wid: string, opts: { silent?: boolean } = {}): Promise<WorkflowDetail | null> => {
    const seq = ++detailSeq.current
    if (!opts.silent) setDetailLoading(true)
    try {
      const d = await getWorkflow(wid)
      if (seq !== detailSeq.current || selectedIdRef.current !== wid) return d
      setDetail(d)
      setDetailError(null)
      return d
    } catch (e) {
      if (seq === detailSeq.current && selectedIdRef.current === wid && !opts.silent) {
        setDetail(null)
        setDetailError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
      }
      return null
    } finally {
      if (seq === detailSeq.current && !opts.silent) setDetailLoading(false)
    }
  }, [])

  useEffect(() => {
    void (async () => {
      const list = await refreshList()
      if (!initialWidRef.current && !selectedIdRef.current && list.length > 0) {
        setSelectedId(list[0].id)
      }
    })()
  }, [refreshList])

  useEffect(() => {
    if (routeWid) setSelectedId((prev) => (prev === routeWid ? prev : routeWid))
  }, [routeWid])

  /* ------------------------------------------------------ 项目上下文加载 */
  useEffect(() => {
    setCurrentRun(null)
    setActiveRunId('')
    setClipImportResult(null)
    setClipImportError(null)
    if (!projectId) {
      setProjectSegments([])
      setProjectSegmentId('')
      setSegmentLoading(false)
      setSegmentError(null)
      return
    }
    let cancelled = false
    setSegmentLoading(true)
    setSegmentError(null)
    void listSegments(projectId)
      .then((list) => {
        if (cancelled) return
        setProjectSegments(list)
        setProjectSegmentId((prev) => (prev && list.some((s) => s.id === prev) ? prev : list[0]?.id ?? ''))
      })
      .catch((e) => {
        if (cancelled) return
        setSegmentError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
        setProjectSegments([])
      })
      .finally(() => {
        if (!cancelled) setSegmentLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [projectId])

  useEffect(() => {
    setClipImportResult(null)
    setClipImportError(null)
  }, [currentRun?.run_id, projectSegmentId])

  const segmentOptions = useMemo(
    () => projectSegments.map((s) => ({ value: s.id, label: `${s.code} · ${s.title || `第${s.idx}段`}` })),
    [projectSegments],
  )
  const canImportClip = Boolean(
    projectId
      && currentRun
      && currentRun.status === 'succeeded'
      && currentRun.kind === 'video'
      && currentRun.request?.project_id === projectId
      && projectSegmentId
      && !clipImporting
      && !clipImportResult,
  )

  /* ------------------------------------------------------------ 选中工作流 */
  const selectWorkflow = useCallback((id: string): void => {
    selectedIdRef.current = id
    setSelectedId(id)
    navigate(buildHash(wfBase, { wid: id }))
  }, [wfBase])

  useEffect(() => {
    selectedIdRef.current = selectedId
    const seq = ++detailSeq.current
    setDetail(null)
    setDetailError(null)
    setDetailLoading(false)
    setRuns([])
    setCurrentRun(null)
    setActiveRunId('')
    setRunError(null)
    setRunPollError(null)
    setBindingError(null)
    setNameError(null)
    setNameEditing(false)
    setBindingEdits({})
    setRunForm(EMPTY_RUN_FORM)
    if (!selectedId) return
    let cancelled = false
    setDetailLoading(true)
    void (async () => {
      try {
        const d = await getWorkflow(selectedId)
        if (cancelled || seq !== detailSeq.current) return
        setDetail(d)
        setDetailError(null)
      } catch (e) {
        if (!cancelled && seq === detailSeq.current) {
          setDetail(null)
          setDetailError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
        }
      } finally {
        if (!cancelled && seq === detailSeq.current) setDetailLoading(false)
      }
    })()
    void (async () => {
      try {
        const list = await listWorkflowRuns(selectedId)
        if (cancelled || seq !== detailSeq.current) return
        setRuns(list)
        if (list.length > 0) {
          try {
            const r = await getWorkflowRun(list[0].run_id)
            if (cancelled || seq !== detailSeq.current) return
            setCurrentRun(r)
            if (r.status === 'queued' || r.status === 'running') setActiveRunId(r.run_id)
          } catch {
            /* 历史详情读取失败不阻塞详情展示 */
          }
        }
      } catch {
        /* 运行历史为可选信息 */
      }
    })()
    return () => {
      cancelled = true
    }
  }, [selectedId])

  /* ------------------------------------------------------------ 轮询运行中的 run */
  useEffect(() => {
    if (!activeRunId) return
    let cancelled = false
    const tick = async (): Promise<void> => {
      try {
        const next = await getWorkflowRun(activeRunId)
        if (cancelled) return
        setRunPollError(null)
        setCurrentRun((prev) => (prev && prev.run_id === next.run_id ? next : prev))
        if (next.status === 'succeeded' || next.status === 'failed' || next.status === 'cancelled') {
          setActiveRunId('')
          const wid = next.workflow_id
          void refreshRuns(wid)
          void refreshList({ silent: true })
          void refreshDetail(wid, { silent: true })
          toast(
            next.status === 'succeeded' ? '工作流运行完成' : next.status === 'cancelled' ? '工作流运行已取消' : '工作流运行失败',
            {
              tone: next.status === 'succeeded' ? 'success' : next.status === 'cancelled' ? 'info' : 'danger',
              detail:
                next.status === 'failed'
                  ? `${next.error?.code ?? 'E_INTERNAL'}：${next.error?.message ?? '运行失败'}`
                  : `运行 ${next.run_id}`,
            },
          )
        }
      } catch (e) {
        if (!cancelled) setRunPollError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
      }
    }
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void tick()
    }, 1500)
    void tick()
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [activeRunId, refreshDetail, refreshList, refreshRuns, toast])

  /* ------------------------------------------------------------ 绑定编辑同步 */
  const bindingsSig = useMemo(
    () =>
      detail
        ? JSON.stringify(detail.bindings.map((b) => [b.key, b.node_id, b.field, b.current, b.overridden, b.required]))
        : '',
    [detail],
  )

  // 切换工作流或后端更新 bindings（保存绑定 / 重新导入）时重置编辑值；
  // 运行完成后的静默刷新不覆盖未保存编辑。
  useEffect(() => {
    if (!detail) return
    const edits: Record<string, string> = {}
    for (const b of detail.bindings) edits[bindingId(b)] = bindingValueText(b)
    setBindingEdits(edits)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.id, bindingsSig])

  // 名称同步（改名保存后收起输入框；静默刷新不打断改名输入）。
  useEffect(() => {
    if (!detail) return
    setNameDraft(detail.name)
    setNameEditing(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.id, detail?.name])

  const dirtyBindings = useMemo<WorkflowBinding[]>(() => {
    if (!detail) return []
    return detail.bindings.filter((b) => {
      const edited = bindingEdits[bindingId(b)]
      return edited !== undefined && edited !== bindingValueText(b)
    })
  }, [detail, bindingEdits])

  const bindingsByKey = useMemo<Record<string, WorkflowBinding[]>>(() => {
    const map: Record<string, WorkflowBinding[]> = {}
    for (const b of detail?.bindings ?? []) {
      const arr = map[b.key] ?? (map[b.key] = [])
      arr.push(b)
    }
    return map
  }, [detail])

  const firstBinding = (key: string): WorkflowBinding | undefined => bindingsByKey[key]?.[0]

  const hintFor = (key: string): string => {
    const b = firstBinding(key)
    if (!b) return '工作流未识别该参数；填写不会生效'
    const cur = b.current
    const txt = cur == null || String(cur) === '' ? '—' : previewText(cur, 26)
    return `当前 ${txt}${b.overridden ? '（已覆盖）' : ''}${b.estimated ? '（估算）' : ''}`
  }

  const phFor = (key: string): string => {
    const b = firstBinding(key)
    if (!b) return '未识别'
    const cur = b.current
    return cur == null || String(cur) === '' ? '留空沿用' : `留空沿用 ${previewText(cur, 18)}`
  }

  const promptCurrent = firstBinding('prompt')?.current
  const negativeCurrent = firstBinding('negative_prompt')?.current
  const imageBindings = useMemo(() => (detail?.bindings ?? []).filter((b) => b.key.startsWith('image_')), [detail])

  /* ------------------------------------------------------------ 绑定保存 */
  const editBinding = (id: string, value: string): void => {
    setBindingEdits((prev) => ({ ...prev, [id]: value }))
    setBindingError(null)
  }

  const resetBindingEdits = (): void => {
    if (!detail) return
    const edits: Record<string, string> = {}
    for (const b of detail.bindings) edits[bindingId(b)] = bindingValueText(b)
    setBindingEdits(edits)
    setBindingError(null)
  }

  const saveBindings = async (): Promise<void> => {
    if (!detail || !dirtyBindings.length || bindingSaving) return
    setBindingSaving(true)
    setBindingError(null)
    try {
      const patch: Record<string, { current: string | number }> = {}
      const seen = new Map<string, string>()
      for (const b of dirtyBindings) {
        const raw = bindingEdits[bindingId(b)] ?? ''
        let value: string | number
        if (b.kind === 'int') {
          const n = Number(raw.trim())
          if (raw.trim() === '' || !Number.isInteger(n)) {
            throw new ApiError('E_VALIDATION', `${b.label} 必须是整数`, { fix: '填写整数，例如 42；留空表示不改。' })
          }
          value = n
        } else if (b.kind === 'float') {
          const n = Number(raw.trim())
          if (raw.trim() === '' || !Number.isFinite(n)) {
            throw new ApiError('E_VALIDATION', `${b.label} 必须是数字`, { fix: '填写数字，例如 7.5；留空表示不改。' })
          }
          value = n
        } else {
          value = raw
        }
        const prev = seen.get(b.key)
        if (prev !== undefined && prev !== String(value)) {
          throw new ApiError('E_VALIDATION', `绑定 ${b.key} 有多个节点，覆盖值需保持一致`, {
            fix: '同 key 的多节点绑定（如多段提示词）会一起更新；请把这几行改成相同的值，或分别保存。',
          })
        }
        seen.set(b.key, String(value))
        patch[b.key] = { current: value }
      }
      const updated = await patchWorkflow(detail.id, { bindings: patch })
      setDetail(updated)
      const edits: Record<string, string> = {}
      for (const b of updated.bindings) edits[bindingId(b)] = bindingValueText(b)
      setBindingEdits(edits)
      void refreshList({ silent: true })
      toast('绑定已保存', { tone: 'success', detail: '运行时优先使用覆盖值；未填写的参数沿用原工作流' })
    } catch (e) {
      setBindingError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setBindingSaving(false)
    }
  }

  /* ------------------------------------------------------------ 改名 */
  const saveName = async (): Promise<void> => {
    if (!detail || nameSaving) return
    const name = nameDraft.trim()
    if (!name) {
      setNameError(new ApiError('E_VALIDATION', '名称不能为空', { fix: '输入一个名称，或点取消保留原名。' }))
      return
    }
    if (name === detail.name) {
      setNameEditing(false)
      setNameError(null)
      return
    }
    setNameSaving(true)
    setNameError(null)
    try {
      const updated = await patchWorkflow(detail.id, { name })
      setDetail(updated)
      setNameDraft(updated.name)
      setNameEditing(false)
      void refreshList({ silent: true })
      toast('已重命名', { tone: 'success', detail: updated.name })
    } catch (e) {
      setNameError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setNameSaving(false)
    }
  }

  /* ------------------------------------------------------------ 运行 */
  const updateRunForm = (patch: Partial<RunFormState>): void => {
    setRunForm((prev) => ({ ...prev, ...patch }))
    setRunError(null)
  }

  const setImageField = (key: string, value: string): void => {
    setRunForm((prev) => ({ ...prev, images: { ...prev.images, [key]: value } }))
    setRunError(null)
  }

  const submitRun = async (): Promise<void> => {
    if (!detail || runStarting) return
    setRunError(null)
    setRunPollError(null)
    let body: RunWorkflowBody
    try {
      body = buildRunBody(detail, runForm)
    } catch (e) {
      setRunError(isApiError(e) ? e : new ApiError('E_VALIDATION', errorText(e)))
      return
    }
    if (projectId) body.project_id = projectId
    setRunStarting(true)
    try {
      const res = await runWorkflow(detail.id, body)
      const optimistic: WorkflowRun = {
        run_id: res.run_id,
        workflow_id: detail.id,
        workflow_name: detail.name,
        status: res.status || 'queued',
        kind: detail.kind,
        created_at: new Date().toISOString(),
        started_at: null,
        finished_at: null,
        outputs: [],
        error: null,
        log: [],
        applied: [],
      }
      setCurrentRun(optimistic)
      setActiveRunId(res.run_id)
      setRunForm(EMPTY_RUN_FORM)
      toast('已提交运行', { tone: 'info', detail: `运行 ${res.run_id} 在后台执行；可离开页面，记录保留在运行历史` })
      void refreshRuns(detail.id)
    } catch (e) {
      setRunError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setRunStarting(false)
    }
  }

  const fillPromptFromSegment = async (): Promise<void> => {
    if (!projectSegmentId) {
      toast('请先选择导入目标段', { tone: 'warn' })
      return
    }
    if (!detail) {
      toast('请先选择工作流', { tone: 'warn' })
      return
    }
    setPromptFilling(true)
    try {
      const res = await getSegmentPrompts(projectSegmentId)
      const list = Array.isArray(res.items) ? res.items : []
      const chosen = list.find((item) => item.version === res.selected_version) ?? list[list.length - 1]
      const text = String(chosen?.prompt_text || '').trim()
      if (!text) {
        toast('该段还没有已编译的提示词', { tone: 'warn', detail: '先在「剧本分镜」页编译提示词，或直接手动填写' })
        return
      }
      setRunForm((prev) => ({ ...prev, prompt: text }))
      setRunError(null)
      toast('已带入该分镜提示词', { tone: 'success' })
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      toast('读取分镜提示词失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setPromptFilling(false)
    }
  }

  const importCurrentClip = async (): Promise<void> => {
    if (!canImportClip || !projectId || !currentRun || !projectSegmentId) return
    setClipImporting(true)
    setClipImportError(null)
    try {
      const res = await importWorkflowClip(projectId, {
        run_id: currentRun.run_id,
        segment_id: projectSegmentId,
        select: true,
      })
      setClipImportResult(res)
      toast('已导入为片段', {
        tone: 'success',
        detail: `${res.segment_code} v${res.version} 已设为当前片段；旧版本保留`,
      })
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setClipImportError(err)
      toast('导入为片段失败', { tone: 'danger', detail: `${err.code}：${err.message}` })
    } finally {
      setClipImporting(false)
    }
  }

  const cancelRun = async (): Promise<void> => {    if (!currentRun || cancelling) return
    setCancelling(true)
    try {
      const res = await cancelWorkflowRun(currentRun.run_id)
      toast(res.cancel_requested ? '已请求取消运行' : '运行已结束，无需取消', {
        tone: 'info',
        detail: `运行 ${currentRun.run_id}${res.cancel_requested ? '：等待后台确认（协作式取消）' : ` · 当前状态 ${res.status ?? '—'}`}`,
      })
      if (res.cancel_requested) setActiveRunId(currentRun.run_id)
    } catch (e) {
      setRunError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setCancelling(false)
    }
  }

  const deleteSelectedRuns = async (): Promise<void> => {
    if (!detail || runDeleting) return
    const known = new Set(runIds)
    const ids = selectedRunIds.filter((id) => known.has(id))
    if (!ids.length) return
    if (!window.confirm(`批量删除选中的 ${ids.length} 条工作流运行？\n\n将删除运行记录与输出目录中的生成文件，不可恢复。`)) return
    setRunDeleting(true)
    let ok = 0
    const errors: string[] = []
    try {
      for (const rid of ids) {
        try {
          await deleteWorkflowRun(detail.id, rid, true)
          ok += 1
        } catch (e) {
          errors.push(`${rid}: ${errorText(e)}`)
        }
      }
      toast(`批量删除工作流运行：成功 ${ok}，失败 ${errors.length}`, {
        tone: errors.length ? 'warn' : 'success',
        detail: errors.length ? errors.slice(0, 3).join('；') : '运行记录与输出目录已删除',
      })
      if (currentRun && ids.includes(currentRun.run_id)) setCurrentRun(null)
      if (currentRun && ids.includes(currentRun.run_id)) setActiveRunId('')
      runSel.clear()
      await refreshRuns(detail.id)
      void refreshList({ silent: true })
    } finally {
      setRunDeleting(false)
    }
  }

  const cancelSelectedRuns = async (): Promise<void> => {
    if (!detail || runCancelling) return
    const ids = selectedActiveRunIds
    if (!ids.length) {
      toast('所选运行中没有排队/运行中的任务', { tone: 'warn' })
      return
    }
    if (!window.confirm(`将对选中的 ${ids.length} 条排队/运行中运行请求取消？\n\n取消为协作式：后台线程会在当前步骤后停止，状态以最终轮询结果为准。`)) return
    setRunCancelling(true)
    try {
      const r = await runBatch(ids, (rid) => cancelWorkflowRun(rid), { keyOf: (rid) => rid.slice(-10) })
      const requested = r.results.filter((res) => res?.cancel_requested).length
      const sum = batchSummary('批量取消运行', r)
      toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? `已请求取消 ${requested} 条；等待后台确认（已结束的运行无需取消）`,
      })
      if (currentRun && ids.includes(currentRun.run_id)) setActiveRunId(currentRun.run_id)
      await refreshRuns(detail.id)
      void refreshList({ silent: true })
    } catch (e) {
      toast('批量取消运行失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setRunCancelling(false)
    }
  }

  const cancelAllActiveRuns = async (): Promise<void> => {
    if (!detail || runCancelling) return
    const ids = activeRuns.map((r) => r.run_id)
    if (!ids.length) {
      toast('当前没有排队/运行中的运行', { tone: 'info' })
      return
    }
    if (!window.confirm(`将对全部 ${ids.length} 条排队/运行中运行请求取消？\n\n取消为协作式：后台线程会在当前步骤后停止，状态以最终轮询结果为准。`)) return
    setRunCancelling(true)
    try {
      const r = await runBatch(ids, (rid) => cancelWorkflowRun(rid), { keyOf: (rid) => rid.slice(-10) })
      const requested = r.results.filter((res) => res?.cancel_requested).length
      const sum = batchSummary('取消全部运行中', r)
      toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? `已请求取消 ${requested} 条；等待后台确认`,
      })
      if (currentRun && ids.includes(currentRun.run_id)) setActiveRunId(currentRun.run_id)
      await refreshRuns(detail.id)
      void refreshList({ silent: true })
    } catch (e) {
      toast('取消全部运行失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setRunCancelling(false)
    }
  }

  const deleteCurrentRun = async (): Promise<void> => {
    if (!currentRun || !detail || runDeleting) return
    if (currentRun.status === 'queued' || currentRun.status === 'running') return
    if (!window.confirm(`删除工作流运行 ${currentRun.run_id}？\n\n将删除运行记录与输出目录中的生成文件，不可恢复。`)) return
    setRunDeleting(true)
    try {
      await deleteWorkflowRun(detail.id, currentRun.run_id, true)
      toast('已删除工作流运行', { tone: 'success', detail: `${currentRun.run_id} 的输出目录与记录已删除` })
      setCurrentRun(null)
      setActiveRunId('')
      await refreshRuns(detail.id)
    } catch (e) {
      setRunError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setRunDeleting(false)
    }
  }

  const selectRun = async (rid: string): Promise<void> => {
    setRunError(null)
    try {
      const r = await getWorkflowRun(rid)
      setCurrentRun(r)
      if (r.status === 'queued' || r.status === 'running') setActiveRunId(r.run_id)
    } catch (e) {
      setRunError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    }
  }

  /* ------------------------------------------------------------ 工作流列表批量操作 */
  const wfNameOf = (wid: string): string => items.find((i) => i.id === wid)?.name ?? wid

  const batchRunWorkflows = async (): Promise<void> => {
    if (wfBatchBusy) return
    const ids = selectedWfIds
    if (!ids.length) return
    const names = selectedWorkflows.map((w) => w.name)
    if (
      !window.confirm(
        `将运行选中的 ${ids.length} 个工作流：\n${names
          .slice(0, 6)
          .map((n) => `· ${n}`)
          .join('\n')}${names.length > 6 ? `\n· … 共 ${names.length} 个` : ''}\n\n使用各工作流当前绑定与默认参数提交运行（不填提示词/参考图；缺少必填图片的工作流会跳过并报告）。${
          projectId ? '运行会关联当前项目。' : ''
        }确认提交？`,
      )
    )
      return
    setWfBatchBusy('run')
    try {
      const r = await runBatch(
        ids,
        async (wid) => {
          const d = await getWorkflow(wid)
          const body = buildRunBody(d, EMPTY_RUN_FORM)
          if (projectId) body.project_id = projectId
          return runWorkflow(wid, body)
        },
        { keyOf: wfNameOf },
      )
      const sum = batchSummary('批量运行工作流', r)
      toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? `已提交 ${r.ok} 个运行；可在各自运行历史查看进度与输出`,
      })
      await refreshList({ silent: true })
      if (selectedId && ids.includes(selectedId)) {
        const idx = ids.indexOf(selectedId)
        const res = r.results[idx]
        await refreshRuns(selectedId)
        if (res?.run_id) {
          setActiveRunId(res.run_id)
          await selectRun(res.run_id)
        }
      }
    } catch (e) {
      toast('批量运行工作流失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setWfBatchBusy(null)
    }
  }

  const batchDeleteWorkflows = async (): Promise<void> => {
    if (wfBatchBusy) return
    const ids = selectedWfIds
    if (!ids.length) return
    const names = selectedWorkflows.map((w) => w.name)
    if (
      !window.confirm(
        `将删除选中的 ${ids.length} 个工作流：\n${names
          .slice(0, 6)
          .map((n) => `· ${n}`)
          .join('\n')}${names.length > 6 ? `\n· … 共 ${names.length} 个` : ''}\n\n将同时清理其运行记录（输出文件保留在 exports/workflows/ 下）。运行中的工作流无法删除（会跳过并报告）。确认删除？`,
      )
    )
      return
    setWfBatchBusy('delete')
    try {
      const r = await runBatch(ids, (wid) => deleteWorkflow(wid), { keyOf: wfNameOf })
      const sum = batchSummary('批量删除工作流', r)
      toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? '工作流与运行记录已删除；输出文件保留在 exports/workflows/',
      })
      wfSel.clear()
      const list = await refreshList({ silent: true })
      if (ids.includes(selectedIdRef.current)) {
        const next = list[0]?.id ?? ''
        selectedIdRef.current = next
        setSelectedId(next)
        navigate(next ? buildHash(wfBase, { wid: next }) : wfBase, { replace: true })
      }
    } catch (e) {
      toast('批量删除工作流失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setWfBatchBusy(null)
    }
  }

  /* ------------------------------------------------------------ 导入 / 删除 */
  const onImported = (wf: WorkflowDetail): void => {
    setImportOpen(false)
    selectedIdRef.current = wf.id
    setSelectedId(wf.id)
    navigate(buildHash(wfBase, { wid: wf.id }))
    void refreshList({ silent: true })
    toast('工作流已导入', { tone: 'success', detail: `${wf.name} · ${wf.node_count} 节点 · ${kindLabel(wf.kind)}` })
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    setDeleteError(null)
    try {
      const res = await deleteWorkflow(deleteTarget.id)
      const wasSelected = selectedIdRef.current === deleteTarget.id
      setDeleteTarget(null)
      toast('工作流已删除', { tone: 'success', detail: `${deleteTarget.name}${res.runs_deleted ? `（同时清理 ${res.runs_deleted} 条运行记录）` : ''}` })
      const list = await refreshList({ silent: true })
      if (wasSelected) {
        const next = list[0]?.id ?? ''
        selectedIdRef.current = next
        setSelectedId(next)
        navigate(next ? buildHash(wfBase, { wid: next }) : wfBase, { replace: true })
      }
    } catch (e) {
      setDeleteError(isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e)))
    } finally {
      setDeleting(false)
    }
  }

  /* ------------------------------------------------------------ 渲染 */
  const detailIsActive = Boolean(detail && selectedId === detail.id)

  return (
    <div className="page workflows-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="gitBranch" size={13} /> {projectId ? '项目工作流' : '工作流'}
            <Badge tone="accent" size="sm">
              API JSON
            </Badge>
          </div>
          <h1 className="page-title">{projectId ? '项目工作流' : '工作流导入'}</h1>
          <div className="page-sub">
            {projectId
              ? '在项目中选用工作流：从左侧选择已导入工作流，编辑绑定并用本机 8188 运行；成功后可将视频产物导入所选分镜，作为该段的新片段版本。'
              : '像影炉一样导入 ComfyUI「Save (API Format)」工作流：自动分析节点与参数绑定 → 编辑覆盖 → 用本机 8188 运行并预览输出。独立后台线程执行，不占主任务队列。'}
          </div>
        </div>
        <div className="page-head__actions">
          {projectId ? (
            <Button
              size="sm"
              variant="ghost"
              icon="arrowLeft"
              onClick={() => navigate(`/p/${projectId}`)}
            >
              项目总览
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            icon="refresh"
            onClick={() => {
              void refreshList()
              void refreshStatus()
              void refreshQueue()
            }}
            disabled={listLoading}
          >
            刷新
          </Button>
          <Button variant="primary" icon="upload" onClick={() => setImportOpen(true)}>
            导入工作流
          </Button>
        </div>
      </div>

      <div className="wf-statusbar">
        <Badge tone={backendOnline ? 'success' : 'danger'} size="sm" dot>
          后端 {backendOnline ? '在线' : '离线'}
        </Badge>
        <Badge tone={comfyOnline === true ? 'success' : comfyOnline === false ? 'danger' : 'neutral'} size="sm" dot>
          ComfyUI 8188 {comfyOnline === true ? '在线' : comfyOnline === false ? '离线' : '未知'}
        </Badge>
        <Badge tone={dshConnected ? 'success' : 'neutral'} size="sm" dot>
          DSH {dshConnected ? '已连接' : '未连接'}
        </Badge>
        <span className="wf-statusbar__spacer" />
        <span className="wf-statusbar__hint muted">
          <Icon name="shield" size={12} /> 本机 127.0.0.1 · 输出落 <code>exports/workflows/</code> · 不改原工作流
        </span>
      </div>

      {projectId ? (
        <section className="wf-projectbar" aria-label="项目工作流">
          <div className="wf-projectbar__head">
            <span className="wf-projectbar__title">
              <Icon name="folder" size={14} /> {currentProject?.title ?? projectId}
              <Badge tone="accent" size="sm">项目工作流</Badge>
            </span>
            <span className="wf-projectbar__hint muted">
              选工作流 → 点击左侧条目后填提示词/参考图并运行 → 成功后导入所选分镜
            </span>
          </div>
          <div className="wf-projectbar__controls">
            <span className="wf-projectbar__label muted">导入目标段</span>
            <Select
              options={segmentOptions}
              value={projectSegmentId}
              onChange={setProjectSegmentId}
              size="sm"
              wrapperClassName="wf-projectbar__select"
              aria-label="导入目标分镜段"
              disabled={segmentLoading || projectSegments.length === 0}
              placeholder={segmentLoading ? '读取分镜…' : '项目暂无分镜段'}
            />
            <Button
              size="sm"
              variant="ghost"
              icon="book"
              onClick={() => void fillPromptFromSegment()}
              disabled={segmentLoading || !projectSegmentId || !detail || promptFilling}
              loading={promptFilling}
              title="把所选分镜已编译的提示词填入当前工作流运行表单"
            >
              带入分镜提示词
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon="download"
              onClick={() => void importCurrentClip()}
              disabled={!canImportClip}
              loading={clipImporting}
              title={
                currentRun && currentRun.status === 'succeeded' && currentRun.request?.project_id !== projectId
                  ? '当前运行未关联本项目；请在本页重新运行工作流后再导入'
                  : currentRun && currentRun.kind !== 'video'
                    ? '只有视频工作流的 succeeded 产物可以导入为片段'
                    : currentRun && currentRun.status !== 'succeeded'
                      ? '先运行工作流，等待成功后再导入'
                      : '把运行成功的视频导入为所选分镜的新片段（设为当前片段）'
              }
            >
              导入为片段
            </Button>
          </div>
          {segmentError ? (
            <InlineNote tone="danger">分镜列表加载失败：{segmentError.message}</InlineNote>
          ) : null}
          {currentRun && currentRun.status === 'succeeded' && currentRun.request?.project_id !== projectId ? (
            <InlineNote tone="warn">
              当前显示的工作流运行没有关联项目 {currentProject?.title ?? projectId}；请在本页重新运行后再导入。
            </InlineNote>
          ) : null}
          {clipImportError ? (
            <InlineNote tone="danger">导入失败：{clipImportError.code} {clipImportError.message}</InlineNote>
          ) : null}
          {clipImportResult ? (
            <InlineNote tone="success">
              已导入 {clipImportResult.segment_code} v{clipImportResult.version}（已设为当前片段，旧版保留）。
              <Button
                size="sm"
                variant="ghost"
                iconRight="arrowRight"
                onClick={() => navigate(`/p/${projectId}/video`)}
              >
                打开视频页
              </Button>
            </InlineNote>
          ) : null}
        </section>
      ) : null}

      {!backendOnline && !statusLoading ? (
        <ErrorCard
          title="无法连接到漫剧工坊后端"
          error={{
            code: statusError?.code ?? 'E_NETWORK',
            message: statusError?.message ?? '127.0.0.1:8780 未响应',
            fix: '在 漫剧工坊/ 目录启动后端：pwsh -File .\\scripts\\start.ps1（或 .venv\\Scripts\\python -m app.main）；启动后点重试。',
          }}
          onRetry={() => {
            void refreshStatus()
            void refreshList()
            void refreshQueue()
          }}
          retryLabel="重试连接"
        />
      ) : null}

      {backendOnline && comfyOnline === false ? (
        <InlineNote tone="warn" icon="cpu">
          ComfyUI 8188 离线或未探测到：仍可导入、分析、编辑绑定；点击运行会快速失败并提示 <code>E_COMFY_OFFLINE</code>。先启动本机 8188 再运行。
        </InlineNote>
      ) : null}

      {backendOnline && !dshConnected ? (
        <InlineNote tone="info" icon="sparkles">
          DSH 未连接：不影响工作流导入与运行；AI 助手对话需先在「设置 / 智能体」配置 DSH。
        </InlineNote>
      ) : null}

      {listError && backendOnline ? (
        <ErrorCard
          title="工作流列表加载失败"
          error={{ code: listError.code, message: listError.message, fix: listError.fix }}
          onRetry={() => void refreshList()}
        />
      ) : null}

      <div className="wf-layout">
        {/* ---------------------------------------------------------- 左：列表 */}
        <aside className="wf-side" aria-label="工作流列表">
          <div className="wf-list">
            <div className="wf-list__head">
              <span className="wf-list__title">
                <Icon name="layers" size={14} /> 已导入（{items.length}）
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                {items.length > 0 ? (
                  <Checkbox
                    checked={wfSel.allSelected}
                    indeterminate={wfSel.someSelected && !wfSel.allSelected}
                    onChange={(checked) => {
                      if (checked) wfSel.selectAll()
                      else wfSel.clear()
                    }}
                    label="全选"
                    ariaLabel="全选工作流"
                  />
                ) : null}
                <Button size="sm" variant="ghost" icon="plus" onClick={() => setImportOpen(true)}>
                  导入
                </Button>
              </span>
            </div>
            {listLoading ? (
              <div className="wf-list__skel">
                <Skeleton height={72} radius={10} />
                <Skeleton height={72} radius={10} />
                <Skeleton height={72} radius={10} />
              </div>
            ) : items.length === 0 ? (
              <div className="wf-list__empty">
                <EmptyState
                  compact
                  icon="gitBranch"
                  title="还没有工作流"
                  description="导入 ComfyUI「Save (API Format)」导出的 API JSON，自动分析节点 / 提示词 / 图片 / 采样参数并生成绑定。"
                  action={
                    <Button size="sm" variant="primary" icon="upload" onClick={() => setImportOpen(true)}>
                      导入工作流
                    </Button>
                  }
                />
              </div>
            ) : (
              <div className="wf-list__items">
                {items.map((wf) => (
                  <div
                    key={wf.id}
                    role="button"
                    tabIndex={0}
                    className={cls('wf-item', selectedId === wf.id && 'is-active')}
                    aria-current={selectedId === wf.id ? 'true' : undefined}
                    onClick={() => selectWorkflow(wf.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        selectWorkflow(wf.id)
                      }
                    }}
                  >
                    <div className="wf-item__top">
                      <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 6, minWidth: 0, flex: 1 }}>
                        <span
                          style={{ display: 'inline-flex', alignItems: 'center', paddingTop: 1 }}
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => e.stopPropagation()}
                        >
                          <Checkbox
                            checked={wfSel.selected.has(wf.id)}
                            onChange={(checked) => wfSel.toggle(wf.id, checked)}
                            ariaLabel={`选择工作流 ${wf.name}`}
                          />
                        </span>
                        <span className="wf-item__name" title={wf.name}>
                          {wf.name}
                        </span>
                      </span>
                      <Badge tone={wf.kind === 'video' ? 'violet' : 'info'} size="sm">
                        {kindLabel(wf.kind)}
                      </Badge>
                    </div>
                    <div className="wf-item__meta">
                      <span>
                        <Icon name="layers" size={11} /> {wf.node_count} 节点
                      </span>
                      <span>
                        <Icon name="clock" size={11} /> {fmtRelative(wf.updated_at)}
                      </span>
                    </div>
                    <div className="wf-item__foot">
                      {wf.last_run ? (
                        <StatusBadge status={wf.last_run.status} size="sm" />
                      ) : (
                        <span className="muted">尚未运行</span>
                      )}
                      <IconButton
                        icon="trash"
                        label={`删除工作流 ${wf.name}`}
                        size="sm"
                        variant="ghost"
                        className="wf-item__del"
                        onClick={(e) => {
                          e.stopPropagation()
                          setDeleteError(null)
                          setDeleteTarget({ id: wf.id, name: wf.name })
                        }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
          <BatchBar
            count={selectedWfIds.length}
            total={items.length}
            label="个工作流"
            names={`${selectedWorkflows
              .slice(0, 3)
              .map((w) => w.name)
              .join('、')}${selectedWorkflows.length > 3 ? '…' : ''}`}
            actions={[
              {
                key: 'run',
                label: `批量运行（${selectedWfIds.length}）`,
                icon: 'play',
                variant: 'primary',
                onClick: batchRunWorkflows,
                loading: wfBatchBusy === 'run',
                disabled: wfBatchBusy !== null,
                title: '以各工作流当前绑定与默认参数提交运行（缺少必填图片的会跳过并报告）',
              },
              {
                key: 'delete',
                label: `批量删除（${selectedWfIds.length}）`,
                icon: 'trash',
                variant: 'danger',
                onClick: batchDeleteWorkflows,
                loading: wfBatchBusy === 'delete',
                disabled: wfBatchBusy !== null,
                title: '删除选中的工作流及其运行记录（运行中的会跳过并报告）',
              },
            ]}
            onClear={wfSel.clear}
            onSelectAll={wfSel.selectAll}
            allSelected={wfSel.allSelected}
            someSelected={wfSel.someSelected}
            sticky={false}
            hint="批量运行使用默认参数（不填提示词/参考图），需要自定义参数请逐个打开后运行；删除工作流会清理运行记录，输出文件保留。"
          />
        </aside>

        {/* ---------------------------------------------------------- 右：详情 */}
        <section className="wf-main" aria-label="工作流详情">
          {!selectedId ? (
            <div className="card">
              <EmptyState
                icon="gitBranch"
                title="选择或导入一个工作流"
                description="从左侧选择已导入的工作流查看节点、参数绑定与运行；或点击「导入工作流」粘贴 / 选择 ComfyUI API JSON。"
                action={
                  <Button variant="primary" icon="upload" onClick={() => setImportOpen(true)}>
                    导入工作流
                  </Button>
                }
              />
            </div>
          ) : detailLoading && !detail ? (
            <div className="card wf-loading">
              <Skeleton height={26} width="45%" />
              <Skeleton height={14} width="70%" />
              <Skeleton height={160} radius={10} />
              <Skeleton height={160} radius={10} />
            </div>
          ) : detailError ? (
            <ErrorCard
              title="工作流详情加载失败"
              error={{ code: detailError.code, message: detailError.message, fix: detailError.fix }}
              onRetry={() => void refreshDetail(selectedId)}
              actions={
                <Button
                  size="sm"
                  variant="secondary"
                  icon="arrowLeft"
                  onClick={() => {
                    selectedIdRef.current = ''
                    setSelectedId('')
                    navigate(wfBase, { replace: true })
                  }}
                >
                  返回列表
                </Button>
              }
            />
          ) : detail && detailIsActive ? (
            <div className="wf-detail">
              {/* 标题 */}
              <section className="card wf-detail__head">
                <div className="wf-detail__title-row">
                  <div className="wf-detail__titles">
                    <div className="eyebrow">
                      <Icon name="gitBranch" size={12} /> {kindLabel(detail.kind)}工作流 · {detail.node_count} 节点
                    </div>
                    {nameEditing ? (
                      <div className="wf-rename">
                        <TextInput
                          value={nameDraft}
                          onChange={(e) => setNameDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') void saveName()
                            if (e.key === 'Escape') {
                              setNameEditing(false)
                              setNameDraft(detail.name)
                              setNameError(null)
                            }
                          }}
                          aria-label="工作流名称"
                          autoFocus
                        />
                        <Button size="sm" variant="primary" icon="save" loading={nameSaving} onClick={() => void saveName()}>
                          保存
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          icon="x"
                          onClick={() => {
                            setNameEditing(false)
                            setNameDraft(detail.name)
                            setNameError(null)
                          }}
                          disabled={nameSaving}
                        >
                          取消
                        </Button>
                      </div>
                    ) : (
                      <h2 className="wf-detail__name">{detail.name}</h2>
                    )}
                    {nameError ? <div className="wf-inline-error">{nameError.code}：{nameError.message}</div> : null}
                    <div className="wf-detail__meta">
                      <Badge tone={detail.kind === 'video' ? 'violet' : 'info'}>
                        {detail.kind === 'video' ? '视频 video' : '图片 image'}
                      </Badge>
                      <Badge tone="neutral" size="sm">
                        <Icon name="layers" size={11} /> {detail.node_count} 节点
                      </Badge>
                      <span className="muted">
                        <Icon name="clock" size={11} /> 导入 {fmtDateTime(detail.created_at)} · 更新 {fmtRelative(detail.updated_at)}
                      </span>
                      {detail.last_run ? <StatusBadge status={detail.last_run.status} size="sm" /> : null}
                      {detail.source?.wrapped ? (
                        <Badge tone="neutral" size="sm">
                          兼容 prompt 包装
                        </Badge>
                      ) : null}
                    </div>
                  </div>
                  <div className="wf-detail__actions">
                    {!nameEditing ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        icon="fileText"
                        onClick={() => {
                          setNameDraft(detail.name)
                          setNameError(null)
                          setNameEditing(true)
                        }}
                      >
                        改名
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="danger"
                      icon="trash"
                      onClick={() => {
                        setDeleteError(null)
                        setDeleteTarget({ id: detail.id, name: detail.name })
                      }}
                    >
                      删除
                    </Button>
                  </div>
                </div>
              </section>

              {/* 分析 */}
              <AnalysisPanel analysis={detail.analysis} />

              {/* 底模 / 权重 / LoRA */}
              <WeightEditor
                detail={detail}
                onUpdated={(updated) => {
                  setDetail(updated)
                  void refreshList({ silent: true })
                }}
              />

              {/* 绑定 */}
              <section className="card wf-section">
                <div className="wf-section__head">
                  <div>
                    <h3>
                      <Icon name="sliders" size={15} /> 参数绑定
                    </h3>
                    <div className="wf-section__sub">
                      绑定指向 graph 的具体节点字段（<code>#node_id.field</code>）；修改后保存为覆盖值，运行时未填写的参数会使用覆盖值。链接字段（如提示词链）在未覆盖时保持原链接。
                    </div>
                  </div>
                  <div className="wf-section__actions">
                    {dirtyBindings.length > 0 ? (
                      <Badge tone="warn" size="sm">
                        未保存 {dirtyBindings.length}
                      </Badge>
                    ) : null}
                    <Button size="sm" variant="ghost" icon="undo" onClick={resetBindingEdits} disabled={!dirtyBindings.length || bindingSaving}>
                      重置
                    </Button>
                    <Button size="sm" variant="primary" icon="save" loading={bindingSaving} onClick={() => void saveBindings()} disabled={!dirtyBindings.length}>
                      保存绑定
                    </Button>
                  </div>
                </div>
                {bindingError ? (
                  <ErrorCard
                    title="保存绑定失败"
                    error={{ code: bindingError.code, message: bindingError.message, fix: bindingError.fix, details: bindingError.details }}
                  />
                ) : null}
                {detail.bindings.length === 0 ? (
                  <InlineNote tone="warn" icon="alertTriangle">
                    未识别到可绑定参数；可在下方查看节点清单，或重新导入工作流。
                  </InlineNote>
                ) : (
                  <div className="wf-bindings">
                    {detail.bindings.map((b) => {
                      const id = bindingId(b)
                      const dirty = bindingEdits[id] !== undefined && bindingEdits[id] !== bindingValueText(b)
                      const isText = b.key === 'prompt' || b.key === 'negative_prompt' || b.kind === 'text'
                      return (
                        <div key={id} className={cls('wf-binding', dirty && 'is-dirty')}>
                          <div className="wf-binding__meta">
                            <div className="wf-binding__label">
                              {b.label}
                              <Badge tone="neutral" size="sm" mono>
                                {b.key}
                              </Badge>
                              {b.overridden ? (
                                <Badge tone="violet" size="sm">
                                  已覆盖
                                </Badge>
                              ) : null}
                              {b.required ? (
                                <Badge tone="warn" size="sm">
                                  必填
                                </Badge>
                              ) : null}
                              {dirty ? (
                                <Badge tone="accent" size="sm">
                                  未保存
                                </Badge>
                              ) : null}
                            </div>
                            <div className="wf-binding__target">
                              <code>
                                #{b.node_id}.{b.field}
                              </code>
                              <span className="muted">{b.class_type}</span>
                              {b.consumer_node_id ? (
                                <span className="muted">
                                  → 消费节点 #{b.consumer_node_id}.{b.consumer_field}
                                </span>
                              ) : null}
                              {b.linked ? <span className="muted">· 链接字段</span> : null}
                              {b.estimated ? <span className="muted">· 估算值</span> : null}
                            </div>
                          </div>
                          <div className="wf-binding__edit">
                            {isText ? (
                              <Textarea
                                rows={2}
                                value={bindingEdits[id] ?? ''}
                                onChange={(e) => editBinding(id, e.target.value)}
                                placeholder={b.key === 'negative_prompt' ? '负向提示词' : '正向提示词'}
                                aria-label={`${b.label} 当前值`}
                              />
                            ) : (
                              <TextInput
                                type={b.kind === 'int' || b.kind === 'float' ? 'number' : 'text'}
                                step={b.kind === 'float' ? 'any' : undefined}
                                value={bindingEdits[id] ?? ''}
                                onChange={(e) => editBinding(id, e.target.value)}
                                placeholder={b.key.startsWith('image_') ? 'ComfyUI 输入文件名（运行表单里可填本地路径上传）' : '当前值'}
                                aria-label={`${b.label} 当前值`}
                              />
                            )}
                          </div>
                        </div>
                      )
                    })}
                  </div>
                )}
                <div className="wf-section__hint muted">
                  <Icon name="info" size={12} /> 保存只写入覆盖值；未改动的绑定与链接保持原样。同 key 的多节点绑定（如多段提示词）会一起更新，需填相同覆盖值。
                </div>
              </section>

              {/* 运行 */}
              <section className="card wf-section">
                <div className="wf-section__head">
                  <div>
                    <h3>
                      <Icon name="play" size={15} /> 运行工作流
                    </h3>
                    <div className="wf-section__sub">
                      提交后由独立后台线程调用本机 ComfyUI 8188（不占主任务队列）；输出落 <code>exports/workflows/&lt;wid&gt;/&lt;run_id&gt;/</code>，前端每 1.5s 轮询状态。
                    </div>
                  </div>
                  <div className="wf-section__actions">
                    <Badge tone={comfyOnline === true ? 'success' : comfyOnline === false ? 'danger' : 'neutral'} size="sm" dot>
                      ComfyUI {comfyOnline === true ? '在线' : comfyOnline === false ? '离线' : '未知'}
                    </Badge>
                    {activeRunId ? (
                      <Badge tone="info" size="sm">
                        <Icon name="loader" size={11} className="spin" /> 运行中 {activeRunId.slice(-6)}
                      </Badge>
                    ) : null}
                  </div>
                </div>

                {runError ? (
                  <ErrorCard
                    title="运行请求失败"
                    error={{ code: runError.code, message: runError.message, fix: runError.fix, details: runError.details }}
                    onRetry={() => void submitRun()}
                    retryLabel="重试"
                  />
                ) : null}

                <div className="wf-runform">
                  <div className="wf-runform__col">
                    <Field
                      label="正向提示词（prompt）"
                      hint={`当前：${promptCurrent == null || String(promptCurrent) === '' ? '（空）' : previewText(promptCurrent, 60)}；留空沿用`}
                    >
                      <Textarea
                        rows={4}
                        value={runForm.prompt}
                        onChange={(e) => updateRunForm({ prompt: e.target.value })}
                        placeholder="留空 = 沿用绑定当前值 / 原工作流提示词"
                        aria-label="正向提示词"
                        disabled={!firstBinding('prompt')}
                      />
                    </Field>
                    <Field
                      label="负向提示词（negative_prompt，可选）"
                      hint={`当前：${negativeCurrent == null || String(negativeCurrent) === '' ? '（空）' : previewText(negativeCurrent, 60)}；留空沿用`}
                    >
                      <Textarea
                        rows={2}
                        value={runForm.negative}
                        onChange={(e) => updateRunForm({ negative: e.target.value })}
                        placeholder="留空 = 沿用绑定当前值 / 原工作流负向提示词"
                        aria-label="负向提示词"
                        disabled={!firstBinding('negative_prompt')}
                      />
                    </Field>

                    {imageBindings.length > 0 ? (
                      <div className="wf-runform__group">
                        <div className="wf-runform__group-title">
                          <Icon name="image" size={13} /> 图片输入（本地路径；运行前上传到 ComfyUI）
                        </div>
                        {imageBindings.map((b) => (
                          <Field
                            key={b.key}
                            label={
                              <span>
                                {b.label}{' '}
                                <Badge tone={b.required ? 'warn' : 'neutral'} size="sm">
                                  {b.required ? '必填' : '可选'}
                                </Badge>
                              </span>
                            }
                            hint={
                              b.current
                                ? `当前 ComfyUI 输入：${previewText(b.current, 50)}；留空沿用`
                                : '当前为空，必填：填本地图片路径'
                            }
                          >
                            <TextInput
                              value={runForm.images[b.key] ?? ''}
                              onChange={(e) => setImageField(b.key, e.target.value)}
                              placeholder={b.required ? '必填：本地图片路径（绝对路径或相对工坊目录）' : '留空沿用当前图片；或填本地路径上传'}
                              aria-label={`${b.label} 本地图片路径`}
                            />
                          </Field>
                        ))}
                        <div className="wf-runform__hint muted">
                          支持绝对路径或相对工坊目录（如 <code>tests/fixtures/media/x.png</code>）；上传后写入对应 LoadImage.image。
                        </div>
                      </div>
                    ) : null}
                  </div>

                  <div className="wf-runform__col">
                    <div className="wf-runform__group">
                      <div className="wf-runform__group-title">
                        <Icon name="sliders" size={13} /> 参数（留空沿用原值 / 覆盖值）
                      </div>
                      <div className="wf-runform__grid">
                        <Field label="seed" hint={hintFor('seed')}>
                          <TextInput
                            type="number"
                            min={0}
                            value={runForm.seed}
                            onChange={(e) => updateRunForm({ seed: e.target.value })}
                            placeholder={phFor('seed')}
                            aria-label="seed"
                            disabled={!firstBinding('seed')}
                          />
                        </Field>
                        <Field label="steps" hint={hintFor('steps')}>
                          <TextInput
                            type="number"
                            min={1}
                            value={runForm.steps}
                            onChange={(e) => updateRunForm({ steps: e.target.value })}
                            placeholder={phFor('steps')}
                            aria-label="steps"
                            disabled={!firstBinding('steps')}
                          />
                        </Field>
                        <Field label="cfg" hint={hintFor('cfg')}>
                          <TextInput
                            type="number"
                            step="any"
                            min={0}
                            value={runForm.cfg}
                            onChange={(e) => updateRunForm({ cfg: e.target.value })}
                            placeholder={phFor('cfg')}
                            aria-label="cfg"
                            disabled={!firstBinding('cfg')}
                          />
                        </Field>
                        <Field label="width" hint={hintFor('width')}>
                          <TextInput
                            type="number"
                            min={16}
                            value={runForm.width}
                            onChange={(e) => updateRunForm({ width: e.target.value })}
                            placeholder={phFor('width')}
                            aria-label="width"
                            disabled={!firstBinding('width')}
                          />
                        </Field>
                        <Field label="height" hint={hintFor('height')}>
                          <TextInput
                            type="number"
                            min={16}
                            value={runForm.height}
                            onChange={(e) => updateRunForm({ height: e.target.value })}
                            placeholder={phFor('height')}
                            aria-label="height"
                            disabled={!firstBinding('height')}
                          />
                        </Field>
                        <Field label="output_prefix" hint={hintFor('output_prefix')}>
                          <TextInput
                            value={runForm.outputPrefix}
                            onChange={(e) => updateRunForm({ outputPrefix: e.target.value })}
                            placeholder={phFor('output_prefix')}
                            aria-label="output_prefix"
                            disabled={!firstBinding('output_prefix')}
                          />
                        </Field>
                      </div>
                    </div>
                    <InlineNote tone="info" icon="info">
                      留空 = 沿用绑定当前值（含已保存的覆盖）或原工作流；填写则本次覆盖。SaveVideo 输出前缀若不带 <code>/</code> 会自动补 <code>video/</code>。
                    </InlineNote>
                    <div className="wf-runform__actions">
                      <Button
                        variant="primary"
                        icon="play"
                        loading={runStarting}
                        onClick={() => void submitRun()}
                        disabled={Boolean(activeRunId) || runStarting}
                      >
                        运行工作流
                      </Button>
                      {activeRunId ? (
                        <span className="muted">当前有运行中的任务（{activeRunId}）；完成或取消后可再次提交。</span>
                      ) : (
                        <span className="muted">实际生成由本机 ComfyUI 8188 执行；离线会快速失败并给出 E_COMFY_OFFLINE。</span>
                      )}
                    </div>
                  </div>
                </div>
              </section>

              {/* 运行状态与输出 */}
              <section className="card wf-section">
                <div className="wf-section__head">
                  <div>
                    <h3>
                      <Icon name="history" size={15} /> 运行状态与输出
                    </h3>
                    <div className="wf-section__sub">
                      轮询 <code>GET /api/workflows/runs/&lt;rid&gt;</code>；输出经 <code>/api/workflows/media/&lt;rel&gt;</code> 预览（现有 /api/media 仅服务 projects/）。
                    </div>
                  </div>
                  <div className="wf-section__actions">
                    {currentRun ? <StatusBadge status={currentRun.status} /> : null}
                    {currentRun && (currentRun.status === 'queued' || currentRun.status === 'running') ? (
                      <Button size="sm" variant="danger" icon="x" loading={cancelling} onClick={() => void cancelRun()}>
                        取消运行
                      </Button>
                    ) : null}
                  </div>
                </div>
                {runPollError ? (
                  <InlineNote tone="warn" icon="alertTriangle">
                    轮询失败（将自动重试）：{runPollError.code}：{runPollError.message}
                  </InlineNote>
                ) : null}
                {!currentRun ? (
                  <div className="wf-run-empty">
                    <EmptyState
                      compact
                      icon="play"
                      title="尚未运行"
                      description="填写上方运行表单并点击「运行工作流」；或从下方运行历史里选择一条查看输出。"
                    />
                  </div>
                ) : (
                  <div className="wf-run">
                    <div className="wf-run__meta">
                      <span>
                        <span className="muted">run_id</span> <code>{currentRun.run_id}</code>
                      </span>
                      <span>
                        <span className="muted">workflow</span> <code>{currentRun.workflow_id}</code>
                      </span>
                      {currentRun.prompt_id ? (
                        <span>
                          <span className="muted">prompt_id</span> <code>{previewText(currentRun.prompt_id, 24)}</code>
                        </span>
                      ) : null}
                      <span>
                        <span className="muted">创建</span> {fmtDateTime(currentRun.created_at)}
                      </span>
                      {currentRun.started_at ? (
                        <span>
                          <span className="muted">开始</span> {fmtDateTime(currentRun.started_at)}
                        </span>
                      ) : null}
                      {currentRun.finished_at ? (
                        <span>
                          <span className="muted">结束</span> {fmtDateTime(currentRun.finished_at)}
                        </span>
                      ) : null}
                      {currentRun.elapsed != null ? (
                        <span>
                          <span className="muted">耗时</span> {currentRun.elapsed}s
                        </span>
                      ) : null}
                      {currentRun.polls ? (
                        <span>
                          <span className="muted">轮询</span> {currentRun.polls}
                        </span>
                      ) : null}
                    </div>
                    {currentRun.status === 'queued' || currentRun.status === 'running' ? (
                      <InlineNote tone="info" icon="loader">
                        运行中… 每 1.5s 自动刷新；可离开页面，运行记录与输出保留。
                      </InlineNote>
                    ) : null}
                    {currentRun.error ? (
                      <ErrorCard
                        title="运行失败"
                        error={{
                          code: currentRun.error.code,
                          message: currentRun.error.message ?? '运行失败',
                          fix: currentRun.error.fix,
                          details: currentRun.error.details,
                        }}
                      />
                    ) : null}
                    {(currentRun.outputs ?? []).length > 0 ? (
                      <div className="wf-outputs">
                        {(currentRun.outputs ?? []).map((o, i) => {
                          const src = workflowOutputUrl(o)
                          const kind = o.kind === 'video' ? 'video' : o.kind === 'audio' ? 'audio' : o.kind === 'image' ? 'image' : 'file'
                          return (
                            <figure key={`${o.filename ?? 'out'}-${i}`} className="wf-output">
                              <div className="wf-output__media">
                                {!src ? (
                                  <span className="muted">无法生成预览地址</span>
                                ) : kind === 'video' ? (
                                  <video src={src} controls preload="metadata" playsInline />
                                ) : kind === 'audio' ? (
                                  <audio src={src} controls />
                                ) : kind === 'image' ? (
                                  <a href={src} target="_blank" rel="noreferrer">
                                    <img src={src} alt={o.filename ?? '输出图片'} loading="lazy" />
                                  </a>
                                ) : (
                                  <a href={src} target="_blank" rel="noreferrer">
                                    打开文件
                                  </a>
                                )}
                              </div>
                              <figcaption className="wf-output__cap">
                                <span className="wf-output__name mono" title={o.filename}>
                                  {o.filename ?? 'output'}
                                </span>
                                <span className="wf-output__badges">
                                  <Badge tone={kind === 'video' ? 'violet' : kind === 'image' ? 'info' : 'neutral'} size="sm">
                                    {kind === 'video' ? '视频' : kind === 'image' ? '图片' : kind === 'audio' ? '音频' : '文件'}
                                  </Badge>
                                  {o.size != null ? <span className="muted">{formatBytes(o.size)}</span> : null}
                                </span>
                                {src ? (
                                  <span className="wf-output__links">
                                    <a href={src} target="_blank" rel="noreferrer">
                                      新窗口打开
                                    </a>
                                    <a href={src} download={o.filename ?? undefined}>
                                      下载
                                    </a>
                                  </span>
                                ) : null}
                              </figcaption>
                            </figure>
                          )
                        })}
                      </div>
                    ) : currentRun.status === 'succeeded' ? (
                      <InlineNote tone="warn" icon="alertTriangle">
                        运行成功但没有输出文件：检查 SaveImage / SaveVideo 是否接线。
                      </InlineNote>
                    ) : null}
                    {(currentRun.applied ?? []).length > 0 ? (
                      <details className="wf-run__details">
                        <summary>
                          <Icon name="sliders" size={12} /> 本次应用的绑定（{currentRun.applied?.length}）
                        </summary>
                        <ul className="wf-run__applied">
                          {(currentRun.applied ?? []).map((a, i) => (
                            <li key={`${a.key ?? 'k'}-${a.node_id ?? ''}-${a.field ?? ''}-${i}`}>
                              <Badge tone="neutral" size="sm" mono>
                                {a.key}
                              </Badge>
                              <code>
                                #{a.node_id}.{a.field}
                              </code>
                              <span className="wf-ana-val">{previewText(a.value, 80)}</span>
                            </li>
                          ))}
                        </ul>
                      </details>
                    ) : null}
                    {(currentRun.log ?? []).length > 0 ? (
                      <details className="wf-run__details">
                        <summary>
                          <Icon name="terminal" size={12} /> 运行日志（{currentRun.log?.length} 行）
                        </summary>
                        <pre className="wf-run__log">{(currentRun.log ?? []).join('\n')}</pre>
                      </details>
                    ) : null}
                    {currentRun.output_dir ? (
                      <div className="wf-run__dir muted">
                        输出目录：<code>{currentRun.output_dir}</code>
                      </div>
                    ) : null}
                  </div>
                )}
              </section>

              {/* 运行历史 */}
              <section className="card wf-section">
                <div className="wf-section__head">
                  <div>
                    <h3>
                      <Icon name="history" size={15} /> 运行历史
                    </h3>
                    <div className="wf-section__sub">该工作流最近 {runs.length} 条运行记录；点击查看状态与输出；勾选后可批量取消/删除。</div>
                  </div>
                  <div className="wf-section__actions">
                    <Checkbox
                      checked={runSel.allSelected}
                      indeterminate={runSel.someSelected && !runSel.allSelected}
                      disabled={!runs.length}
                      onChange={(checked) => {
                        if (checked) runSel.selectAll()
                        else runSel.clear()
                      }}
                      label={`全选运行（${runs.length}）`}
                    />
                    {activeRuns.length > 0 ? (
                      <Button
                        size="sm"
                        variant="secondary"
                        icon="x"
                        loading={runCancelling}
                        disabled={runCancelling || runDeleting}
                        onClick={() => void cancelAllActiveRuns()}
                        title="对全部排队/运行中运行请求协作式取消"
                      >
                        取消全部运行中（{activeRuns.length}）
                      </Button>
                    ) : null}
                    {currentRun ? (
                      <Button
                        size="sm"
                        variant="danger"
                        icon="trash"
                        loading={runDeleting}
                        disabled={runDeleting || currentRun.status === 'queued' || currentRun.status === 'running'}
                        onClick={() => void deleteCurrentRun()}
                        title="删除当前选中的运行记录与输出目录（运行中不可删除）"
                      >
                        删除当前运行
                      </Button>
                    ) : null}
                    <Button size="sm" variant="ghost" icon="refresh" onClick={() => void refreshRuns(detail.id)}>
                      刷新历史
                    </Button>
                  </div>
                </div>
                <BatchBar
                  count={selectedRunIds.length}
                  total={runs.length}
                  label="条运行"
                  names={`${selectedRunIds
                    .slice(0, 4)
                    .map((id) => id.slice(-8))
                    .join('、')}${selectedRunIds.length > 4 ? '…' : ''}`}
                  actions={[
                    {
                      key: 'cancel',
                      label: `批量取消运行（${selectedActiveRunIds.length}）`,
                      icon: 'x',
                      onClick: cancelSelectedRuns,
                      loading: runCancelling,
                      disabled: !selectedActiveRunIds.length || runCancelling || runDeleting,
                      title: '对选中的排队/运行中运行请求协作式取消（已结束的运行跳过）',
                    },
                    {
                      key: 'delete',
                      label: `批量删除（${selectedRunIds.length}）`,
                      icon: 'trash',
                      variant: 'danger',
                      onClick: deleteSelectedRuns,
                      loading: runDeleting,
                      disabled: runDeleting || runCancelling,
                      title: '删除选中的运行记录与输出目录（运行中不可删除，会跳过并报告）',
                    },
                  ]}
                  onClear={runSel.clear}
                  onSelectAll={runSel.selectAll}
                  allSelected={runSel.allSelected}
                  someSelected={runSel.someSelected}
                  sticky={false}
                  hint="批量取消仅对 queued/running 生效（协作式，等待后台确认）；批量删除会移除运行记录与输出目录，不可恢复。"
                />
                {runs.length === 0 ? (
                  <div className="muted">暂无运行记录。</div>
                ) : (
                  <ul className="wf-history">
                    {runs.map((r) => (
                      <li key={r.run_id}>
                        <Checkbox
                          checked={runSel.selected.has(r.run_id)}
                          onChange={(checked) => runSel.toggle(r.run_id, checked)}
                          ariaLabel={`选择运行 ${r.run_id}`}
                        />
                        <button
                          type="button"
                          className={cls('wf-history__item', currentRun?.run_id === r.run_id && 'is-active')}
                          onClick={() => void selectRun(r.run_id)}
                        >
                          <StatusBadge status={r.status} size="sm" />
                          <code className="wf-history__id">{r.run_id}</code>
                          <span className="wf-history__meta">
                            {fmtDateTime(r.created_at)}
                            {r.finished_at ? ` → ${fmtDateTime(r.finished_at)}` : ''}
                          </span>
                          <span className="wf-history__meta">
                            {r.output_count ?? 0} 个输出
                            {r.error?.code ? ` · ${r.error.code}` : ''}
                          </span>
                          {activeRunId === r.run_id ? (
                            <Badge tone="info" size="sm">
                              <Icon name="loader" size={11} className="spin" /> 轮询中
                            </Badge>
                          ) : null}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          ) : null}
        </section>
      </div>

      <ImportDialog open={importOpen} onClose={() => setImportOpen(false)} onImported={onImported} />

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => {
          if (!deleting) {
            setDeleteTarget(null)
            setDeleteError(null)
          }
        }}
        title="删除工作流"
        icon="trash"
        tone="danger"
        size="sm"
        dismissible={!deleting}
        footer={
          <div className="wf-modal-actions">
            <span className="wf-modal-actions__hint muted">输出文件保留在 exports/workflows/ 下</span>
            <div className="wf-modal-actions__btns">
              <Button
                variant="ghost"
                onClick={() => {
                  setDeleteTarget(null)
                  setDeleteError(null)
                }}
                disabled={deleting}
              >
                取消
              </Button>
              <Button variant="danger" icon="trash" loading={deleting} onClick={() => void confirmDelete()}>
                删除
              </Button>
            </div>
          </div>
        }
      >
        <div className="wf-delete">
          <p>
            确定删除工作流「<strong>{deleteTarget?.name}</strong>」？
          </p>
          <p className="muted">将同时清理其运行记录；已生成的输出文件保留在 exports/workflows/ 下。运行中的工作流不能删除（先取消或等待完成）。</p>
          {deleteError ? (
            <ErrorCard
              title="删除失败"
              error={{ code: deleteError.code, message: deleteError.message, fix: deleteError.fix, details: deleteError.details }}
            />
          ) : null}
        </div>
      </Modal>
    </div>
  )
}
