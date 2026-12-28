/**
 * dsh-manju-workbench — 漫剧工坊 DSH Host 插件（Host-only 工具桥）。
 *
 * 把本机漫剧工坊（默认 http://127.0.0.1:8780，无鉴权）包装成 60 个 mw_* 工具，
 * 并注册运行时技能 `manju-workbench`（来自 skills/manju-workbench/SKILL.md）。
 * 覆盖项目/生产/成片/交付/工作流，以及创作工作台（无限画布 / 视频剪辑台 / 字幕台 / 悬浮卡片）；
 * 其中 mw_api_request 是通用兜底：可调用任意工坊 /api/ 相对接口（全平台操作权限）。
 *
 * 约定：
 * - 不读取、不发送任何 token；工坊本地免鉴权。写请求仅附带 `X-Manju-Actor: agent` 审计标记；
 *   用户明确确认授权后，工具调用可带 `ai_confirm:true`（请求头 `X-Manju-AI-Confirmed: 1`）。
 *   授权按请求生效，不是全局放行；工坊对未确认的 agent 返回 `409 E_AI_CONFIRM_REQUIRED`。
 * - 每个工具：`execute` 不抛裸错，统一返回 `{ok:true, ...}` 或
 *   `{ok:false, code, message, fix?, details?}`；后端业务错误（409/422/404/503…）原样透传
 *   `error.code/message/fix/details`，不吞、不假成功。
 * - 工具使用 `fetch` + `AbortSignal.timeout`，并转发 `exec.signal` 以支持取消。
 * - 长任务（生成）提交即返回 run_id/job_ids，不 sleep 等待；只有成片 `POST /finish`
 *   是同步接口，给 600s HTTP 超时 / 610s 工具预算。
 *
 * 运行环境：DSH 0.3.0-rc.1（Cordis Host 插件；`inject=['tools']`，技能用可选 `ctx.inject(['skills'])`）。
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'manju-workbench'
export const inject = ['tools']

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SKILL_NAME = 'manju-workbench'
const SKILL_PATH = path.join(PKG_DIR, 'skills', SKILL_NAME, 'SKILL.md')
const BRIDGE_ROUTE = '/manju-workbench'
const BRIDGE_VERSION = '0.2.0'

const DEFAULT_CONFIG = {
  workbenchUrl: 'http://127.0.0.1:8780',
  workspacePath: '',
  // 助手会话使用的默认模型；null/省略时跟随 DSH 当前默认模型。
  // 如需固定默认模型，可配置为 { provider: '<provider id>', model: '<model id>', reasoningEffort?: '<effort>' }。
  assistantModel: null,
}

const SCOPE_KINDS = ['project', 'episode', 'episode_range', 'from_segment', 'segment']
const APPLY_MODES = ['plan', 'rerun']
const APPLY_TO_MODES = ['existing', 'future']
const VIDEO_MODES = ['ref2va', 'i2va', 'fl2va', 'auto', 'continue']
const PROFILE_VALUES = ['red', 'huang', 'custom']
const RATING_VALUES = ['sfw', 'adult', 'mixed']
const TEMPLATE_KINDS = ['project', 'prompt', 'action', 'finish']
const RECIPE_KINDS = ['image', 'keyframe', 'video', 'finish']
const WORKFLOW_KINDS = ['auto', 'image', 'video']
const WORKFLOW_SECTIONS = ['analysis', 'bindings', 'graph', 'last_run', 'source']
const WORKFLOW_LORA_CLASSES = ['LoraLoaderModelOnly', 'MiniMaxH3TurboLoRA']
const WORKFLOW_WEIGHT_FIELDS = [
  'unet_name',
  'ckpt_name',
  'clip_name',
  'clip_name1',
  'clip_name2',
  'clip_name3',
  'vae_name',
  'model_name',
  'control_net_name',
  'patch_name',
  'upscale_model_name',
]
const API_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
/** mw_workflow_run 的 params 白名单（与后端 _PARAM_KEYS 一致）。 */
const WORKFLOW_RUN_PARAM_KEYS = ['seed', 'steps', 'cfg', 'width', 'height', 'output_prefix']
/** mw_workflow_generate 按 recipe 生成时允许的 recipe 参数（直接导入模式不接受）。 */
const WORKFLOW_RECIPE_KEYS = [
  'recipe_id',
  'prompt',
  'negative',
  'seed',
  'steps',
  'cfg',
  'sampler',
  'scheduler',
  'size',
  'duration_sec',
  'fps',
  'mode',
  'refs',
  'first_frame',
  'last_frame',
  'loras',
  'base',
  'clip',
  'vae',
  'audio_vae',
]

/** 输出契约：任意对象；模型可见文本由 render 投影。 */
const OUTPUT = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: renderValue(value) }],
}

/* ------------------------------------------------------------------ errors */

class WorkbenchError extends Error {
  /**
   * @param {string} code 稳定错误码（后端错误码原样保留，或 E_INVALID_ARGS / E_CONFIRM_REQUIRED / E_TIMEOUT / E_ABORTED / E_WORKBENCH_UNREACHABLE / E_BAD_RESPONSE / E_TOOL）
   * @param {string} message 人类可读信息
   * @param {{fix?: string, details?: unknown}} [options]
   */
  constructor(code, message, options = {}) {
    super(message)
    this.name = 'WorkbenchError'
    this.code = code || 'E_TOOL'
    this.fix = options.fix
    this.details = options.details
  }
}

function fail(code, message, fix, details) {
  throw new WorkbenchError(code, message, { fix, details })
}

/** 把任意异常规范成 `{ok:false, code, message, fix?, details?}`，不泄漏栈。 */
function errorResult(error, toolName) {
  if (error instanceof WorkbenchError) {
    const out = { ok: false, code: error.code || 'E_TOOL', message: error.message || '未知错误' }
    if (error.fix !== undefined && error.fix !== null && error.fix !== '') out.fix = error.fix
    if (error.details !== undefined) out.details = error.details
    // 18+ 分级确认：后端 fix 用内部字段 adult_consent，这里补上本工具实际参数名，避免模型传错键。
    if (out.code === 'E_CONFIRM_REQUIRED' && out.details && out.details.reason === 'adult_consent') {
      const paramHint = {
        mw_project_create: 'adult_consent_confirm:true',
        mw_switch_apply: 'adult_consent:true',
        mw_project_import: 'confirm_adult:true',
      }[toolName]
      const note = paramHint ? `本工具（${toolName}）请传 ${paramHint}（须先向用户确认 18+）` : ''
      if (note) {
        if (out.fix) out.fix = out.fix.includes(paramHint) ? out.fix : `${out.fix}；${note}`
        else out.fix = note
      }
    }
    return out
  }
  if (error && (error.name === 'TimeoutError' || error.code === 'E_TIMEOUT')) {
    return { ok: false, code: 'E_TIMEOUT', message: '请求超时', fix: '用 mw_status/mw_queue 查看工坊状态后重试' }
  }
  if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
    return { ok: false, code: 'E_ABORTED', message: '调用已取消', fix: '需要时重新调用' }
  }
  const message = error && error.message ? String(error.message) : String(error)
  return {
    ok: false,
    code: 'E_TOOL',
    message: `插件内部错误：${message}`,
    fix: '重试一次；若持续失败，检查工坊 8780 与插件版本（README 排障）',
  }
}

/** 渲染成模型可见文本；永不抛。 */
function renderValue(value) {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 通过 JSON 往返保证返回值是 lossless JSON（去掉 undefined、函数等），并冻结边界。 */
function toJson(value) {
  if (value === undefined) return null
  try {
    return JSON.parse(JSON.stringify(value))
  } catch (error) {
    return {
      ok: false,
      code: 'E_TOOL',
      message: `返回值无法序列化为 JSON：${error && error.message ? error.message : error}`,
      fix: '查看插件日志',
    }
  }
}

/* -------------------------------------------------------------- validation */

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * 把 /api/comfyui/logs 的返回压成一行自动注入到助手消息里。
 * 只在有错误、监控异常或 ComfyUI 历史读不到时输出，避免正常会话变啰嗦。
 */
function formatComfyDiagnosticLine(data) {
  if (!isPlainObject(data)) return ''
  const parts = []
  const latest = isPlainObject(data.latest_execution) ? data.latest_execution : null
  const error = isPlainObject(data.last_error) ? data.last_error : null
  const monitor = isPlainObject(data.monitor) ? data.monitor : null
  if (latest) {
    parts.push(`最近一次执行=${latest.status || 'unknown'}${latest.at ? ` @ ${latest.at}` : ''}`)
  }
  if (error) {
    const bits = []
    if (error.at) bits.push(`时间=${error.at}`)
    if (error.source) {
      const sourceLabel =
        error.source === 'comfyui-history'
          ? 'ComfyUI历史'
          : error.source === 'comfyui-console'
            ? '控制台'
            : String(error.source)
      bits.push(`来源=${sourceLabel}`)
    }
    if (error.node_type) bits.push(`节点=${error.node_type}`)
    if (error.model_hint) bits.push(`模型=${String(error.model_hint).slice(0, 240)}`)
    const type =
      typeof error.exception_type === 'string'
        ? error.exception_type.split('.').pop()
        : String(error.exception_type || '')
    if (type) bits.push(`异常=${type}`)
    if (error.exception_message) {
      bits.push(`信息=${String(error.exception_message).replace(/\s+/g, ' ').slice(0, 600)}`)
    }
    parts.push(`最新错误：${bits.join(' | ')}`)
  }
  if (Number(data.error_count) > 1) parts.push(`近 ${Number(data.error_count)} 次历史错误`)
  if (data.online === false) parts.push(`ComfyUI历史不可读（${data.history_error || '离线'}）`)
  if (monitor) {
    if (!monitor.running) parts.push('控制台监控未运行')
    else if (!monitor.attached) parts.push('控制台监控未挂到 ComfyUI')
  }
  if (latest && latest.status === 'success' && error && error.source === 'comfyui-history') {
    parts.push('最近一次执行已成功，错误可能已恢复')
  }
  if (!parts.length) return ''
  return `ComfyUI 诊断（自动注入）：${parts.join('；')}。需要更多控制台日志时用 mw_api_request GET /api/comfyui/logs?tail=120&errors=3&history=50（只读）。`
}

function invalidArgs(message, fix = '按工具参数 schema 传参后重试') {
  return new WorkbenchError('E_INVALID_ARGS', message, { fix })
}

function readArgs(args) {
  if (args === undefined || args === null) return {}
  if (!isPlainObject(args)) fail('E_INVALID_ARGS', '参数必须是 JSON 对象', '按工具参数 schema 传对象')
  return args
}

function requireString(args, key, label = key) {
  const value = args[key]
  if (typeof value !== 'string' || value.trim() === '') {
    fail('E_INVALID_ARGS', `缺少参数 ${key}（${label}）或不是非空字符串`, `传入非空字符串 ${key}`)
  }
  return value.trim()
}

function optString(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') fail('E_INVALID_ARGS', `参数 ${key} 必须是字符串`, `传入字符串 ${key}`)
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/** 保留原文（不 trim），用于 prompt_text / 剧本原文。 */
function optText(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') fail('E_INVALID_ARGS', `参数 ${key} 必须是字符串`, `传入字符串 ${key}`)
  return value
}

function optBool(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'boolean') fail('E_INVALID_ARGS', `参数 ${key} 必须是布尔值（true/false）`, `传入 ${key}: true 或 false`)
  return value
}

function coerceInt(value, key) {
  if (typeof value === 'string' && /^-?\d+$/.test(value.trim())) return Number(value.trim())
  if (typeof value === 'number' && Number.isInteger(value)) return value
  fail('E_INVALID_ARGS', `参数 ${key} 必须是整数`, `传入整数 ${key}`)
}

function optInt(args, key, { min, max } = {}) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  const n = coerceInt(value, key)
  if (min !== undefined && n < min) fail('E_INVALID_ARGS', `参数 ${key} 不能小于 ${min}`, `传入 ${min}..${max ?? '∞'} 的整数`)
  if (max !== undefined && n > max) fail('E_INVALID_ARGS', `参数 ${key} 不能大于 ${max}`, `传入 ${min ?? '-∞'}..${max} 的整数`)
  return n
}

function optNumber(args, key, { min, max } = {}) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  let n = value
  if (typeof n === 'string' && n.trim() !== '' && Number.isFinite(Number(n))) n = Number(n)
  if (typeof n !== 'number' || !Number.isFinite(n)) fail('E_INVALID_ARGS', `参数 ${key} 必须是有限数字`, `传入数字 ${key}`)
  if (min !== undefined && n < min) fail('E_INVALID_ARGS', `参数 ${key} 不能小于 ${min}`, `传入 ≥ ${min} 的数字`)
  if (max !== undefined && n > max) fail('E_INVALID_ARGS', `参数 ${key} 不能大于 ${max}`, `传入 ≤ ${max} 的数字`)
  return n
}

function optEnum(args, key, allowed, label = key) {
  const value = optString(args, key)
  if (value === undefined) return undefined
  if (!allowed.includes(value)) {
    fail('E_INVALID_ARGS', `参数 ${key} 取值不支持：${value}`, `${label} 只能是：${allowed.join(' / ')}`)
  }
  return value
}

function optStringArray(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) fail('E_INVALID_ARGS', `参数 ${key} 必须是字符串数组`, `传入 ${key}: ["..."]`)
  const out = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') {
      fail('E_INVALID_ARGS', `参数 ${key} 的每一项都必须是非空字符串`, `传入 ${key}: ["..."]`)
    }
    out.push(item.trim())
  }
  return out
}

function optIntArray(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!Array.isArray(value)) fail('E_INVALID_ARGS', `参数 ${key} 必须是整数数组`, `传入 ${key}: [1,2]`)
  return value.map((item, index) => coerceInt(item, `${key}[${index}]`))
}

function optPlainObject(args, key) {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (!isPlainObject(value)) fail('E_INVALID_ARGS', `参数 ${key} 必须是 JSON 对象`, `传入对象 ${key}`)
  return value
}

function requirePlainObject(args, key) {
  const value = args[key]
  if (!isPlainObject(value)) fail('E_INVALID_ARGS', `参数 ${key} 必填且必须是 JSON 对象`, `传入对象 ${key}`)
  return value
}

/** 创作工作台 ops：必须是 JSON 对象数组（逐条交后端事务校验）。 */
function requireOps(args) {
  const value = args.ops
  if (!Array.isArray(value)) fail('E_INVALID_ARGS', '参数 ops 必填且必须是数组', '传入 ops: [{op:"..."}]')
  if (value.length === 0) fail('E_INVALID_ARGS', '参数 ops 不能为空数组', '至少传一个操作')
  for (let index = 0; index < value.length; index += 1) {
    if (!isPlainObject(value[index])) {
      fail('E_INVALID_ARGS', `参数 ops[${index}] 必须是 JSON 对象`, '每项形如 {"op":"add_node",...}')
    }
  }
  return value
}

/** 创作工作台分集参数：ep 默认 1。 */
function optEp(args) {
  return optInt(args, 'ep', { min: 1 }) ?? 1
}

function requireScope(args) {
  const scope = requirePlainObject(args, 'scope')
  const kind = scope.kind
  if (typeof kind !== 'string' || !SCOPE_KINDS.includes(kind)) {
    fail(
      'E_INVALID_ARGS',
      `scope.kind 必填且只能是：${SCOPE_KINDS.join(' / ')}`,
      '示例：{"kind":"project"}；{"kind":"segment","ep":1,"seg":3}；{"kind":"from_segment","ep":1,"seg":5}；{"kind":"episode_range","ep_from":1,"ep_to":2}；{"kind":"episode","ep":1}',
    )
  }
  return scope
}

/* ------------------------------------------------------------ model helpers */

/**
 * 归一化模型选择：{provider, model, reasoningEffort?}；provider/model 必须为非空字符串，否则返回 null。
 * 请求里的 model 与 cfg.assistantModel 都走这个归一化，保证默认行为一致。
 */
function normalizeModelSelection(value) {
  if (!isPlainObject(value)) return null
  const provider = typeof value.provider === 'string' ? value.provider.trim() : ''
  const model = typeof value.model === 'string' ? value.model.trim() : ''
  if (!provider || !model) return null
  const out = { provider, model }
  const effort = typeof value.reasoningEffort === 'string' ? value.reasoningEffort.trim() : ''
  if (effort) out.reasoningEffort = effort
  return out
}

/**
 * 给会话选模型：请求里的 model 优先，否则沿用 cfg.assistantModel（与未选模型时插件默认一致）。
 * 切换失败不阻塞助手，只返回 warning；返回 {applied, warning}。
 */
async function selectAssistantModel(sc, sessionId, requested, cfg) {
  const selection = normalizeModelSelection(requested) || normalizeModelSelection(cfg && cfg.assistantModel)
  if (!selection) return { applied: null, warning: null }
  if (!sc || typeof sc.selectModel !== 'function') {
    return { applied: null, warning: 'DSH sessionController 不支持 selectModel；沿用会话默认模型' }
  }
  try {
    await sc.selectModel({ sessionId, ...selection })
    return { applied: selection, warning: null }
  } catch (error) {
    return {
      applied: null,
      warning: `切换模型失败（${selection.provider}/${selection.model}）：${error && error.message ? error.message : error}；沿用会话默认模型`,
    }
  }
}

/** 项目/副本 id 作为路径片段前的保守校验（防止 ../ 穿越）。 */
function safeId(value, key = 'project_id') {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(value) || value.includes('..')) {
    fail('E_INVALID_ARGS', `参数 ${key} 含非法字符：${value}`, '只用字母/数字/._-，且不以 . 开头')
  }
  return value
}

/* --------------------------------------------------------- workflow helpers */

/**
 * 工作流详情投影：默认省略最大的原始 graph（analysis/bindings/last_run 足够运行），
 * 需要 graph 时显式传 sections 含 "graph"。sections 指定时只保留 summary 字段 + 指定章节。
 */
function workflowView(detail, sections) {
  if (!isPlainObject(detail)) return detail
  if (!Array.isArray(sections)) {
    const out = { ...detail }
    delete out.graph
    return out
  }
  const out = {}
  for (const key of ['id', 'name', 'kind', 'kind_hint', 'node_count', 'created_at', 'updated_at']) {
    if (detail[key] !== undefined) out[key] = detail[key]
  }
  for (const section of sections) {
    if (section === 'summary') continue
    if (detail[section] !== undefined) out[section] = detail[section]
  }
  return out
}

/** 工作流写操作统一返回：workflow 详情省略 graph，保留其余字段（如 add_lora 的 node_id）。 */
function workflowMutationResult(data, note) {
  const out = isPlainObject(data) ? { ...data } : {}
  if (out.workflow !== undefined) out.workflow = workflowView(out.workflow)
  return {
    ok: true,
    ...out,
    note: `${note || ''}${note ? '；' : ''}返回的 workflow 详情已省略原始 graph；需要时用 mw_workflow_get(sections:["graph"])。`,
  }
}

/** 校验 mw_api_request 的 path：仅允许工坊相对 /api/ 路径，禁止外域/协议/穿越。 */
function normalizeApiPath(args) {
  const raw = requireString(args, 'path', '工坊 API 相对路径')
  const reject = (reason) =>
    fail(
      'E_INVALID_ARGS',
      `path 不允许：${reason}`,
      'path 必须以 /api/ 开头的相对路径（如 /api/projects 或 /api/workflows?limit=5）；禁止 http://、//host、..、反斜杠、# 与编码穿越',
    )
  if (!raw.startsWith('/api/')) reject('不是以 /api/ 开头的相对路径')
  if (raw.includes('\\')) reject('含反斜杠')
  if (raw.includes('#')) reject('含 #')
  if (/[\u0000-\u001f\u007f]/.test(raw)) reject('含控制字符')
  let decoded
  try {
    decoded = decodeURIComponent(raw)
  } catch {
    reject('百分号编码不合法')
  }
  if (raw.includes('..') || decoded.includes('..')) reject('含 .. 路径穿越')
  let url
  try {
    url = new URL(raw, 'http://workbench.invalid')
  } catch {
    reject('URL 语法非法')
  }
  if (url.origin !== 'http://workbench.invalid') reject('指向了外域')
  if (!url.pathname.startsWith('/api/') || url.pathname.includes('//')) reject('规范化后不是合法 /api/ 路径')
  return url.pathname + url.search
}

/* ---------------------------------------------------------------- utilities */

/** 去掉 undefined / null / 空字符串；保留 false、0、空数组。 */
function compact(value) {
  if (!isPlainObject(value)) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item === undefined || item === null) continue
    if (item === '') continue
    out[key] = item
  }
  return out
}

/** 组装请求体：只去掉 undefined，保留 false / 0 / 空数组。 */
function compactBody(value) {
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = item
  }
  return out
}

/** 拼接查询串，跳过 undefined / null / 空字符串。 */
function qs(params) {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue
    search.set(key, String(value))
  }
  const text = search.toString()
  return text ? `?${text}` : ''
}

function enc(value) {
  return encodeURIComponent(String(value))
}

/** 组合调用方取消信号与超时；兼容没有 AbortSignal.any 的运行时。 */
function combineSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!signal) return timeout
  if (typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout])
  const controller = new AbortController()
  if (signal.aborted) {
    controller.abort(signal.reason)
    return controller.signal
  }
  signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true })
  timeout.addEventListener('abort', () => controller.abort(timeout.reason), { once: true })
  return controller.signal
}

function mapFetchError(error, url, timeoutMs) {
  if (error && error.name === 'TimeoutError') {
    return new WorkbenchError('E_TIMEOUT', `工坊请求超时（${Math.round(timeoutMs / 1000)}s）：${url}`, {
      fix: '工坊可能正忙或成片耗时较长；先用 mw_status / mw_queue / mw_finish_status 查看，再决定是否重试',
    })
  }
  if (error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')) {
    return new WorkbenchError('E_ABORTED', '工坊请求被调用方取消', { fix: '需要时重新调用' })
  }
  const cause = (error && error.cause && (error.cause.code || error.cause.message)) || (error && error.message) || String(error)
  return new WorkbenchError('E_WORKBENCH_UNREACHABLE', `工坊不可达（${url}）：${cause}`, {
    fix: '确认工坊已启动：浏览器打开 http://127.0.0.1:8780/api/health；在 WB 目录运行 scripts\\start.ps1（或 .venv\\Scripts\\python -m app.main）',
  })
}

/**
 * 统一 HTTP 调用与 envelope 解包。
 * 成功：返回 `data`；失败：抛 WorkbenchError（后端 `error.code/message/fix/details` 原样保留）。
 */
async function httpCall(baseUrl, pathname, options = {}) {
  const { method = 'GET', body, timeoutMs = 30000, signal, aiConfirm = false } = options
  const fetchImpl = globalThis.fetch
  if (typeof fetchImpl !== 'function') {
    throw new WorkbenchError('E_TOOL', '当前 Node 运行时没有内置 fetch（需要 Node 18+）', '升级 DSH/Node 后重试')
  }
  const url = baseUrl + pathname
  /** @type {Record<string, string>} */
  const headers = { accept: 'application/json', 'x-manju-actor': 'agent' }
  // 仅当调用方（即已获用户明确确认的工具调用）传 ai_confirm:true 时才带；
  // 后端据此按单次请求放行并写审计，不会变成永久全局授权。
  if (aiConfirm === true) headers['x-manju-ai-confirmed'] = '1'
  const init = { method, headers }
  if (body !== undefined) {
    headers['content-type'] = 'application/json; charset=utf-8'
    init.body = JSON.stringify(body)
  }
  init.signal = combineSignal(signal, timeoutMs)

  let response
  try {
    response = await fetchImpl(url, init)
  } catch (error) {
    throw mapFetchError(error, url, timeoutMs)
  }

  let text
  try {
    text = await response.text()
  } catch (error) {
    throw new WorkbenchError('E_BAD_RESPONSE', `读取工坊响应失败：${error && error.message ? error.message : error}`, {
      fix: '用 mw_status 检查工坊状态后重试',
    })
  }

  let envelope = null
  if (text) {
    try {
      envelope = JSON.parse(text)
    } catch {
      envelope = undefined
    }
  }

  // 正常成功：2xx 且 envelope.ok === true
  if (response.status >= 200 && response.status < 300) {
    if (envelope === undefined) {
      const bad = text ? text.slice(0, 200) : ''
      throw new WorkbenchError('E_BAD_RESPONSE', `工坊返回非 JSON（HTTP ${response.status}）${bad ? `：${bad}` : ''}`, {
        fix: '确认 8780 是漫剧工坊（GET /api/health 应返回 {"ok":true,"service":"manju-workbench"}）；查看 /api/doctor',
      })
    }
    if (isPlainObject(envelope) && envelope.ok === true) {
      return envelope.data === undefined ? null : envelope.data
    }
  }

  // 失败：优先使用工坊统一错误 envelope {ok:false,error:{code,message,fix,details}}
  const err = isPlainObject(envelope) && isPlainObject(envelope.error) ? envelope.error : undefined
  if (err) {
    throw new WorkbenchError(
      typeof err.code === 'string' && err.code ? err.code : `E_HTTP_${response.status}`,
      typeof err.message === 'string' && err.message ? err.message : `工坊返回 HTTP ${response.status}`,
      { fix: typeof err.fix === 'string' ? err.fix : undefined, details: err.details },
    )
  }
  // 非统一 envelope 的错误（旧进程/代理/未捕获异常）
  if (response.status === 401 || response.status === 403) {
    throw new WorkbenchError('E_UNAUTHORIZED', `工坊返回 HTTP ${response.status}：当前运行进程可能仍要求旧 token`, {
      fix: '重启工坊加载免鉴权版本（scripts\\stop.ps1 + start.ps1）；本插件不读取也不发送 token',
    })
  }
  const snippet = text ? text.slice(0, 200) : ''
  throw new WorkbenchError(
    `E_HTTP_${response.status}`,
    `工坊返回 HTTP ${response.status}${snippet ? `：${snippet}` : ''}`,
    { fix: '查看工坊日志或 GET /api/doctor；确认 8780 是漫剧工坊' },
  )
}

/* ------------------------------------------------------------- summarizers */

function briefComfyQueue(queue) {
  if (!isPlainObject(queue)) return null
  return compact({
    running: queue.running,
    pending: queue.pending,
    running_count: queue.running_count,
    pending_count: queue.pending_count,
    busy: queue.busy,
  })
}

function briefStyle(style) {
  return compact({
    id: style.id,
    name: style.name,
    content_rating: style.content_rating,
    status: style.status,
    fourview_status: style.fourview_status,
    fourview_notes: style.fourview_notes,
    fourview_urls: Array.isArray(style.fourview_urls) ? style.fourview_urls : [],
    prompt_language: style.prompt_language,
    image_preferred: style.image_preferred,
    image_alternatives: style.image_alternatives,
    video_preferred: style.video_preferred,
    video_alternatives: style.video_alternatives,
    adult_consent_required: style.adult_consent_required,
    aliases: style.aliases,
    tags: style.tags,
  })
}

function briefRecipe(recipe) {
  const ui = isPlainObject(recipe.ui) ? recipe.ui : {}
  return compact({
    id: recipe.id,
    name: recipe.name,
    kind: recipe.kind,
    status: recipe.status,
    mvp: recipe.mvp,
    summary: ui.summary || recipe.description || recipe.notes || '',
    warnings: Array.isArray(ui.warnings) && ui.warnings.length ? ui.warnings : undefined,
    toolchain: recipe.toolchain,
    motion: recipe.motion,
    content_rating: recipe.content_rating,
    style_hints: recipe.style_hints,
    estimated_seconds: recipe.estimated_seconds,
    tags: recipe.tags,
  })
}

function briefTemplate(template) {
  const ui = isPlainObject(template.ui) ? template.ui : {}
  const out = compact({
    id: template.id,
    name: template.name,
    kind: template.kind,
    status: template.status,
    mvp: template.mvp,
    summary: ui.summary || template.description || template.notes || '',
    label: ui.label,
    badge: ui.badge,
    warnings: Array.isArray(ui.warnings) && ui.warnings.length ? ui.warnings : undefined,
    episodes_default: template.episodes_default,
    tags: template.tags,
  })
  if (template.kind === 'project') {
    const definition = isPlainObject(template.definition) ? template.definition : template.defaults
    if (isPlainObject(definition)) out.definition = definition
  }
  return out
}

function briefModel(model) {
  const notes = typeof model.notes === 'string' && model.notes.length > 160 ? `${model.notes.slice(0, 157)}…` : model.notes
  return compact({
    id: model.id,
    file: model.file,
    kind: model.kind,
    family: model.family,
    status: model.status,
    available: model.available,
    size_gb: model.size_gb,
    tasks: model.tasks,
    roles: model.roles,
    notes,
  })
}

function briefJob(job) {
  return compact({
    id: job.id,
    run_id: job.run_id,
    project_id: job.project_id,
    stage: job.stage,
    target_type: job.target_type,
    target_id: job.target_id,
    engine: job.engine,
    recipe_id: job.recipe_id,
    status: job.status,
    attempts: job.attempts,
    max_attempts: job.max_attempts,
    error_code: job.error_code,
    error_message: job.error_message,
    progress: job.progress,
    created_at: job.created_at,
    started_at: job.started_at,
    finished_at: job.finished_at,
    cancel_requested_at: job.cancel_requested_at,
    logs_path: job.logs_path,
  })
}

function briefPlanEntry(entry) {
  const plan = isPlainObject(entry.plan) ? entry.plan : {}
  const validation = isPlainObject(plan.validation) ? plan.validation : {}
  return compact({
    ep: entry.ep,
    seg: entry.seg,
    plan_hash: plan.plan_hash,
    profile: plan.profile,
    content_rating: plan.content_rating,
    style: plan.style,
    motion: plan.motion,
    image_recipe: plan.image_recipe,
    video_recipe: plan.video_recipe,
    keyframe_recipe: plan.keyframe_recipe,
    finish_recipe: plan.finish_recipe,
    validation_ok: validation.ok,
    errors: (validation.errors || []).length,
    warns: (validation.warns || []).length,
  })
}

/** 生效计划摘要：保留判断/排障需要的组合 ID、引擎、采样规模、校验与 warnings；完整计划用 full:true。 */
function summarizePlan(plan) {
  if (!isPlainObject(plan)) return plan === undefined ? null : plan
  const image = isPlainObject(plan.image) ? plan.image : {}
  const video = isPlainObject(plan.video) ? plan.video : {}
  const keyframe = isPlainObject(plan.keyframe) ? plan.keyframe : {}
  const finish = isPlainObject(plan.finish) ? plan.finish : {}
  return compact({
    plan_hash: plan.plan_hash,
    stage_plan_hashes: plan.stage_plan_hashes,
    project: plan.project,
    profile: plan.profile,
    content_rating: plan.content_rating,
    style: plan.style,
    motion: plan.motion,
    aspect: plan.aspect,
    fps: plan.fps,
    segment_seconds: plan.segment_seconds,
    mode: plan.mode,
    playback_rate: plan.playback_rate,
    image_recipe: plan.image_recipe,
    video_recipe: plan.video_recipe,
    keyframe_recipe: plan.keyframe_recipe,
    finish_recipe: plan.finish_recipe,
    prompt_template: plan.prompt_template,
    toolchain: plan.toolchain,
    keyframe_policy: plan.keyframe_policy,
    quality_profile: plan.quality_profile,
    engines: compact({
      image: image.engine || image.builder,
      keyframe: keyframe.engine || keyframe.builder,
      video_base: video.base,
      video_accelerator_kind: video.accelerator_kind,
      finish: finish.recipe_id || plan.finish_recipe,
    }),
    image: compact({
      engine: image.engine || image.builder,
      base: image.base,
      steps: image.steps,
      cfg: image.cfg,
      sampler: image.sampler,
      scheduler: image.scheduler,
      size: image.size,
      loras: Array.isArray(image.loras) ? image.loras.length : undefined,
    }),
    video: compact({
      base: video.base,
      steps: video.steps,
      cfg: video.cfg,
      sampler: video.sampler,
      scheduler: video.scheduler,
      accelerator_kind: video.accelerator_kind,
      size: video.size,
      loras: Array.isArray(video.loras) ? video.loras.length : undefined,
    }),
    keyframe: compact({
      engine: keyframe.engine || keyframe.builder,
      base: keyframe.base,
      steps: keyframe.steps,
      cfg: keyframe.cfg,
      size: keyframe.size,
    }),
    validation: plan.validation,
    warnings: Array.isArray(plan.warnings) && plan.warnings.length ? plan.warnings : undefined,
    adult_consent_at: plan.adult_consent_at,
    refmods: Array.isArray(plan.refmods) && plan.refmods.length ? plan.refmods : undefined,
  })
}

function summarizePreview(data) {
  const raw = isPlainObject(data) ? data : {}
  return {
    effective_plan: summarizePlan(raw.effective_plan),
    plans: Array.isArray(raw.plans) ? raw.plans.map(briefPlanEntry) : [],
    validation: raw.validation || { ok: true, errors: [], warns: [], needs_adult_consent: false },
    impact: raw.impact || {},
    revision: raw.revision,
    scope: raw.scope,
    patch: raw.patch,
    brief: true,
    note: '默认精简（effective_plan/plans 为摘要）；需要完整计划与候选细节时带 full:true 重新调用。',
  }
}

function summarizeSwitch(data) {
  const raw = isPlainObject(data) ? data : {}
  return {
    revision: raw.revision,
    applied: raw.applied,
    apply_to: raw.apply_to,
    override_id: raw.override_id,
    validation: raw.validation || { ok: true, errors: [], warns: [], needs_adult_consent: false },
    impact: raw.impact || {},
    plan: summarizePlan(raw.plan),
    plans: Array.isArray(raw.plans) ? raw.plans.map(briefPlanEntry) : [],
    run_id: raw.run_id || null,
    job_ids: Array.isArray(raw.job_ids) ? raw.job_ids : [],
    brief: true,
    note: '默认精简；需要完整 plan/plans 时带 full:true 重新调用。apply=rerun 时用 mw_jobs_list/mw_job_get 轮询 run_id/job_ids。',
  }
}

/* ---------------------------------------------------------------- skill I/O */

/** 解析 SKILL.md 的简单 YAML frontmatter（name/description/whenToUse）。 */
function parseSkillFile(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!match) return { meta: {}, content: text }
  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf(':')
    if (index <= 0) continue
    const key = line.slice(0, index).trim()
    let value = line.slice(index + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    if (key) meta[key] = value
  }
  return { meta, content: text.slice(match[0].length).replace(/^\r?\n+/, '') }
}

/* ------------------------------------------------------------------- apply */

export function apply(ctx, rawConfig) {
  const cfg = { ...DEFAULT_CONFIG, ...(isPlainObject(rawConfig) ? rawConfig : {}) }
  let baseUrl = typeof cfg.workbenchUrl === 'string' ? cfg.workbenchUrl.trim() : ''
  if (!/^https?:\/\//i.test(baseUrl)) baseUrl = DEFAULT_CONFIG.workbenchUrl
  baseUrl = baseUrl.replace(/\/+$/, '')
  const workspacePath = typeof cfg.workspacePath === 'string' ? cfg.workspacePath.trim() : ''

  /** 绑定 baseUrl 的调用入口（测试可替换 globalThis.fetch）。 */
  const call = (pathname, options) => httpCall(baseUrl, pathname, options)

  /** 读取 ComfyUI 控制台/历史错误；失败不影响对话。 */
  const readComfyDiagnostics = async () => {
    try {
      return await call('/api/comfyui/logs?tail=30&errors=1&history=50', { timeoutMs: 4500 })
    } catch {
      return null
    }
  }

  /** 已注册工具数（health capabilities 动态汇报，避免写死）。 */
  let toolCount = 0

  /**
   * 高风险生产/审批/删除工具：后端设有用户确认闸门。
   * 未获用户明确授权时 agent 调用返回 409 E_AI_CONFIRM_REQUIRED（软提示，不再是
   * 永久 403）；AI 必须先向用户说明对象/数量/影响，得到确认后才带 ai_confirm:true
   * 重试。schema 自动补充 ai_confirm，handler 通过 rt.aiConfirm 透传到请求头。
   */
  const HUMAN_ONLY_TOOLS = new Set([
    'mw_assets_generate',
    'mw_keyframes_generate',
    'mw_video_generate',
    'mw_continue',
    'mw_finish_run',
    'mw_deliver',
    'mw_edit_render',
    'mw_workflow_run',
    'mw_job_retry',
  ])

  /** 未确认的 agent 调用会得到的软提示；各工具原业务参数 + ai_confirm 语义保持不变。 */
  const AI_CONFIRM_PARAM = {
    type: 'boolean',
    description:
      '可选：仅当已向用户说明本次操作的对象/数量/影响，并得到用户明确“确认授权 AI 执行”后传 true。' +
      '会随请求发送 X-Manju-AI-Confirmed: 1 以通过 E_AI_CONFIRM_REQUIRED 闸门；未确认时不要传。',
  }

  /** 工坊 AI 助手系统提示共用：遇到 E_AI_CONFIRM_REQUIRED 时的硬性行为规则。 */
  const AI_CONFIRM_RULE =
    'AI 授权规则：如果工具返回 409 E_AI_CONFIRM_REQUIRED，必须立即停下来，向用户说明将要执行的操作、对象、数量与影响，' +
    '并请用户明确确认授权 AI 执行；只有用户明确确认后，才能对本次重试传 ai_confirm:true。' +
    '禁止在用户未明确确认时自行带 ai_confirm，也禁止伪造 owner 身份、直接调 ComfyUI 或其他绕过方式。'

  /**
   * 注册一个工具：统一参数校验、错误映射、output/render、timeoutMs。
   * @param {string} toolName
   * @param {string} description
   * @param {object} parameters
   * @param {(args: Record<string, any>, rt: {signal?: AbortSignal, httpTimeoutMs: number, exec?: any, aiConfirm?: boolean}) => Promise<any>} handler
   * @param {{timeoutMs?: number, httpTimeoutMs?: number}} [options]
   */
  const tool = (toolName, description, parameters, handler, options = {}) => {
    const isHumanOnly = HUMAN_ONLY_TOOLS.has(toolName)
    // 只在需要确认的工具 schema 上追加可选 ai_confirm；不影响原业务参数。
    const effectiveParameters = isHumanOnly
      ? {
          ...parameters,
          properties: { ...((parameters && parameters.properties) || {}), ai_confirm: AI_CONFIRM_PARAM },
        }
      : parameters
    const effectiveDescription = isHumanOnly
      ? `【需用户确认】未获用户明确授权时，agent 调用返回 409 E_AI_CONFIRM_REQUIRED；` +
        `先向用户说明对象/数量/影响，得到确认后带 ai_confirm:true 重试。 ${description}`
      : description
    const toolTimeoutMs = options.timeoutMs ?? 35000
    const httpTimeoutMs = options.httpTimeoutMs ?? Math.max(5000, toolTimeoutMs - 5000)
    const allowedKeys = Object.keys((effectiveParameters && effectiveParameters.properties) || {})
    const requiredKeys = Array.isArray(effectiveParameters && effectiveParameters.required)
      ? effectiveParameters.required
      : []
    ctx.effect(
      () =>
        ctx.tools.register({
          name: toolName,
          description: effectiveDescription,
          parameters: effectiveParameters,
          output: OUTPUT,
          timeoutMs: toolTimeoutMs,
          async execute(args, exec) {
            try {
              const input = readArgs(args)
              const unknown = Object.keys(input).filter((key) => !allowedKeys.includes(key))
              if (unknown.length > 0) {
                throw invalidArgs(
                  `未知参数：${unknown.join(', ')}（${toolName} 允许：${allowedKeys.length ? allowedKeys.join(', ') : '无'}）`,
                )
              }
              const missing = requiredKeys.filter((key) => input[key] === undefined || input[key] === null)
              if (missing.length > 0) {
                throw invalidArgs(`缺少必填参数：${missing.join(', ')}`, `按 ${toolName} 的参数 schema 补齐后重试`)
              }
              const aiConfirm = isHumanOnly && optBool(input, 'ai_confirm') === true
              // 业务 handler 只看原参数；授权标记通过 rt.aiConfirm 透传，避免与原 confirm 混淆。
              let handlerInput = input
              if (isHumanOnly) {
                handlerInput = { ...input }
                delete handlerInput.ai_confirm
              }
              const value = await handler(handlerInput, {
                exec,
                signal: exec && exec.signal,
                httpTimeoutMs,
                aiConfirm,
              })
              return toJson(value)
            } catch (error) {
              return toJson(errorResult(error, toolName))
            }
          },
        }),
      `manju-workbench: tool ${toolName}`,
    )
    toolCount += 1
  }

  /* ====================================================================== */
  /* 系统 / 只读目录                                                         */
  /* ====================================================================== */

  tool(
    'mw_status',
    '工坊总览：读取 8780 状态与队列（ComfyUI/tela/磁盘、worker 存活/暂停/当前任务/外部占用、任务计数），并附插件配置。开场先调；只读。可选 self_check:true 追加 DSH↔工坊双向程序性探针（心跳+收件箱回执，不发起 AI 对话、不创建会话历史）。',
    {
      type: 'object',
      properties: {
        self_check: {
          type: 'boolean',
          description: 'true 时额外调用 POST /api/health/check 做 DSH↔工坊双向程序性探针（不调用 AI、不创建会话）；默认 false。',
        },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const selfCheck = optBool(a, 'self_check') === true
      const [workbench, queue, check] = await Promise.all([
        call('/api/status', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs }),
        call('/api/queue', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs }),
        selfCheck
          ? call('/api/health/check', { method: 'POST', body: {}, signal: rt.signal, timeoutMs: rt.httpTimeoutMs })
          : Promise.resolve(null),
      ])
      const worker = isPlainObject(queue && queue.worker) ? queue.worker : {}
      const comfy = isPlainObject(workbench && workbench.comfy) ? workbench.comfy : {}
      const comfyQueue = briefComfyQueue(queue && queue.comfy && queue.comfy.queue)
      return {
        ok: true,
        workbench,
        queue: {
          worker,
          counts: (queue && queue.counts) || {},
          comfy: {
            url: queue && queue.comfy && queue.comfy.url,
            online: queue && queue.comfy && queue.comfy.online,
            queue: comfyQueue,
            detail: queue && queue.comfy && queue.comfy.detail,
          },
        },
        ...(check ? { self_check: check } : {}),
        summary: {
          comfy_online: comfy.online === true,
          comfy_detail: typeof comfy.detail === 'string' ? comfy.detail : null,
          tela_online: Boolean(workbench && workbench.tela && workbench.tela.online),
          worker_alive: worker.alive === true,
          queue_paused: worker.paused === true,
          current_job_id: worker.current_job_id ?? null,
          job_counts: (queue && queue.counts) || {},
          external_busy: comfyQueue ? Boolean(comfyQueue.busy) : null,
          ...(check ? { self_check_ok: check.ok === true } : {}),
        },
        plugin: compact({
          name: 'dsh-manju-workbench',
          workbenchUrl: baseUrl,
          workspacePath: workspacePath || undefined,
          auth: 'none',
        }),
      }
    },
  )

  tool(
    'mw_doctor',
    '工坊体检：registry/ComfyUI/tela/ffmpeg/磁盘/DB 检查项与缺件；healthy=false 时按 checks 的 detail 排障。只读。',
    { type: 'object', properties: {}, additionalProperties: false },
    async (_args, rt) => {
      const data = (await call('/api/doctor', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const checks = Array.isArray(data.checks) ? data.checks : []
      return {
        ok: true,
        healthy: data.ok === true,
        version: data.version,
        checks,
        failed_checks: checks.filter((check) => check && check.ok === false).map((check) => check.name),
        note: 'ComfyUI 离线不阻塞设计/建项目/计划/提示词；生成任务会排队等待（不抢占外部任务）。',
      }
    },
  )

  tool(
    'mw_styles_list',
    '列出画风（含 fourview_urls 参考四视图地址、推荐图/视频 recipe、内容分级）。选画风前先让用户看四视图；公开 starter 不附带四视图素材时 fourview_urls 为空，可让用户自带参考图或直接按文字风格选择。默认精简，full:true 返回完整字段。只读。',
    {
      type: 'object',
      properties: {
        full: { type: 'boolean', description: 'true 返回后端完整画风字段（含 pitfalls/notes/尺寸/seed 等）；默认 false 精简' },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const full = optBool(a, 'full') === true
      const data = (await call('/api/styles', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      if (full) return { ok: true, items, total: data.total ?? items.length }
      return {
        ok: true,
        items: items.map(briefStyle),
        total: data.total ?? items.length,
        brief: true,
        note: 'brief=true 精简；fourview_urls 是 8780 上的参考图地址（/api/styles/<id>/fourview/<i>），可能为空（公开 starter 不附带四视图素材）；DSH 不内联显示图片，请让用户在浏览器打开或到工作台查看。完整字段带 full:true。',
      }
    },
  )

  tool(
    'mw_recipes_list',
    '列出组合 recipe（image/keyframe/video/finish），可按 kind/rating/status/style/motion/toolchain/q 过滤；默认精简，full:true 返回完整定义。只读。',
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: RECIPE_KINDS, description: 'recipe 类型：image / keyframe / video / finish' },
        rating: { type: 'string', enum: ['sfw', 'adult', 'any'], description: '按 recipe.content_rating 过滤（sfw / adult / any）' },
        status: { type: 'string', description: '状态过滤，如 active / candidate / reference / optional / experimental' },
        style: { type: 'string', description: '画风 id（如 real_a / d25_c），按 style_hints 过滤' },
        motion: { type: 'string', description: '动作类型过滤，如 dialogue / action / dynamic' },
        toolchain: { type: 'string', description: '工具链过滤，如 comfy / ffmpeg' },
        q: { type: 'string', description: '全文关键词过滤（id/名称/备注等）' },
        full: { type: 'boolean', description: 'true 返回后端完整 recipe 定义；默认 false 精简' },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const body = {
        kind: optEnum(a, 'kind', RECIPE_KINDS),
        rating: optEnum(a, 'rating', ['sfw', 'adult', 'any']),
        status: optString(a, 'status'),
        style: optString(a, 'style'),
        motion: optString(a, 'motion'),
        toolchain: optString(a, 'toolchain'),
        q: optString(a, 'q'),
      }
      const data = (await call(`/api/recipes${qs(body)}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      if (optBool(a, 'full') === true) return { ok: true, items, total: data.total ?? items.length }
      return {
        ok: true,
        items: items.map(briefRecipe),
        total: data.total ?? items.length,
        brief: true,
        note: 'brief=true 精简（含 ui.summary/warnings）；完整定义（steps/loras/size 等）带 full:true。',
      }
    },
  )

  tool(
    'mw_templates_list',
    '列出模板（project/prompt/action/finish）；project 模板含默认配置 definition。默认精简，full:true 返回完整定义。只读。',
    {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: TEMPLATE_KINDS, description: '模板类型：project / prompt / action / finish' },
        full: { type: 'boolean', description: 'true 返回后端完整模板；默认 false 精简' },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const kind = optEnum(a, 'kind', TEMPLATE_KINDS)
      const data = (await call(`/api/templates${qs({ kind })}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      if (optBool(a, 'full') === true) return { ok: true, items, total: data.total ?? items.length }
      return {
        ok: true,
        items: items.map(briefTemplate),
        total: data.total ?? items.length,
        brief: true,
        note: 'brief=true 精简（project 模板保留 definition 默认配置）；完整模板带 full:true。',
      }
    },
  )

  tool(
    'mw_models_list',
    '查询模型/LoRA registry（kind/family/status/q 过滤；含是否在盘 available、大小与备注）。默认精简+最多 50 条，可 limit/offset 翻页或 full:true 取完整。只读，不编造模型。',
    {
      type: 'object',
      properties: {
        kind: { type: 'string', description: '模型类型，如 diffusion_model / lora / vae / clip / refmod / upscaler' },
        family: { type: 'string', description: '模型家族，如 h3 / qwen / moss / flux2 / zimage / h3_image' },
        status: { type: 'string', description: '状态过滤，如 available / candidate / missing / deprecated / experimental / risky' },
        q: { type: 'string', description: '关键词过滤（文件名/备注等）' },
        limit: { type: 'integer', description: '最多返回条数（1–500，默认 50）' },
        offset: { type: 'integer', description: '跳过前 N 条（默认 0），用于翻页' },
        full: { type: 'boolean', description: 'true 返回完整模型条目（含 license/comfy_path 等）；默认精简' },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const filters = {
        kind: optString(a, 'kind'),
        family: optString(a, 'family'),
        status: optString(a, 'status'),
        q: optString(a, 'q'),
      }
      const limit = optInt(a, 'limit', { min: 1, max: 500 }) ?? 50
      const offset = optInt(a, 'offset', { min: 0, max: 100000 }) ?? 0
      const full = optBool(a, 'full') === true
      const data = (await call(`/api/models${qs(filters)}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const all = Array.isArray(data.items) ? data.items : []
      const total = typeof data.total === 'number' ? data.total : all.length
      const slice = all.slice(offset, offset + limit)
      const shown = slice.length
      return {
        ok: true,
        items: full ? slice : slice.map(briefModel),
        total,
        shown,
        offset,
        limit,
        brief: !full,
        truncated: offset + shown < total,
        note:
          offset + shown < total
            ? `仅显示第 ${offset + 1}–${offset + shown} 条（共 ${total} 条）；用 kind/family/status/q 过滤，或调大 limit / 调整 offset（limit 最大 500）。`
            : '完整字段（license/comfy_path/provenance 等）用 full:true。',
      }
    },
  )

  /* ====================================================================== */
  /* 项目                                                                    */
  /* ====================================================================== */

  tool(
    'mw_projects_list',
    '列出项目摘要（标题/画风/内容分级/段数/完成度/修订号）。只读。',
    { type: 'object', properties: {}, additionalProperties: false },
    async (_args, rt) => {
      const data = (await call('/api/projects', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      return { ok: true, items, total: data.total ?? items.length }
    },
  )

  tool(
    'mw_project_get',
    '读取项目详情：project（defaults/18+ 同意记录/修订号）、episodes、段清单 summary、registry_fingerprint。只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id（如 p_01MAE...）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const data = (await call(`/api/projects/${enc(pid)}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_project_create',
    '新建项目（可套 project 模板）。非 SFW（adult/mixed）分级须先获用户 18+ 确认并传 adult_consent_confirm:true，否则后端 409 E_CONFIRM_REQUIRED；公开 starter 仅含 SFW 模板/配方。返回 project/summary/plan 摘要。',
    {
      type: 'object',
      properties: {
        title: { type: 'string', description: '项目标题（必填）' },
        template: { type: 'string', description: 'project 模板 id，如 T-PROJ-REAL-A-DRAMA / T-PROJ-25DC-SUSPENSE / T-PROJ-ACTION-H3 / T-PROJ-25DE-STYLE（先 mw_templates_list 查看本机可用模板）' },
        profile: { type: 'string', enum: PROFILE_VALUES, description: '默认档预设：red / huang / custom（仅默认值，不决定内容许可）' },
        content_rating: { type: 'string', enum: RATING_VALUES, description: '内容分级：sfw / adult / mixed（唯一内容闸门；与 profile 解耦）' },
        style: { type: 'string', description: '画风 id，如 real_a / d25_c / anime（先用 mw_styles_list 让用户选）' },
        motion: { type: 'string', description: '动作类型，如 dialogue / action' },
        episodes: { type: 'integer', description: '集数（1–100，默认 1）' },
        segments_per_episode: { type: 'integer', description: '每集预建段数（0–500）；不传则建 0 段，可之后解析原文生成' },
        adult_consent_confirm: { type: 'boolean', description: '仅当用户已明确确认 18+ 且项目为 adult/mixed 时传 true；会写入 adult_consent 记录' },
        defaults: { type: 'object', description: '额外默认配置（扁平键，如 image_recipe/video_recipe/finish_recipe/prompt_template/aspect/fps 等）；不要嵌套' },
        full: { type: 'boolean', description: 'true 返回后端完整 plan；默认 false 返回 plan 摘要' },
      },
      required: ['title'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const body = compactBody({
        title: requireString(a, 'title', '项目标题'),
        template: optString(a, 'template'),
        profile: optEnum(a, 'profile', PROFILE_VALUES, '默认档'),
        content_rating: optEnum(a, 'content_rating', RATING_VALUES, '内容分级'),
        style: optString(a, 'style'),
        motion: optString(a, 'motion'),
        episodes: optInt(a, 'episodes', { min: 1, max: 100 }),
        segments_per_episode: optInt(a, 'segments_per_episode', { min: 0, max: 500 }),
        defaults: optPlainObject(a, 'defaults'),
      })
      if (optBool(a, 'adult_consent_confirm') === true) {
        body.adult_consent = { confirmed: true, version: '2026-12-22' }
      }
      const data = (await call('/api/projects', { method: 'POST', body, signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      if (optBool(a, 'full') === true) return { ok: true, ...data }
      return {
        ok: true,
        project: data.project,
        summary: data.summary,
        plan: summarizePlan(data.plan),
        revision: data.project && data.project.revision,
        brief: true,
        note: 'plan 为摘要；完整计划用 mw_plan_preview(full:true) 查看。',
      }
    },
    { timeoutMs: 35000 },
  )

  tool(
    'mw_project_import',
    '导入旧项目：apply 省略/false 只预览（映射、体检、冲突）；apply:true 才复制创建 imported--* 新项目（adult/mixed 项目需先确认 18+ 再传 confirm_adult:true）。旧目录只读不改。',
    {
      type: 'object',
      properties: {
        source: { type: 'string', description: '旧项目目录绝对路径（如 ...\\workspaces\\<ts>\\projects\\<name>）' },
        apply: { type: 'boolean', description: 'false/省略=只预览；true=执行导入（创建新副本项目）' },
        confirm_adult: { type: 'boolean', description: '目标为 adult/mixed 项目时，仅在用户确认 18+ 后传 true；否则后端 409' },
        project_id: { type: 'string', description: '可选：指定新项目 id（默认 imported--<name>）' },
        title: { type: 'string', description: '可选：覆盖导入后的项目标题' },
      },
      required: ['source'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const source = requireString(a, 'source', '旧项目目录')
      const apply = optBool(a, 'apply') === true
      if (!apply) {
        const data =
          (await call('/api/import/preview', {
            method: 'POST',
            body: { source },
            signal: rt.signal,
            timeoutMs: Math.min(rt.httpTimeoutMs, 60000),
          })) || {}
        const { ok: importable, ...rest } = data
        return {
          ok: true,
          mode: 'preview',
          importable: importable !== false,
          ...rest,
          note: '仅预览，未写入任何项目；确认后带 apply:true 再调（adult/mixed 项目需 confirm_adult:true）。',
        }
      }
      const projectId = optString(a, 'project_id')
      if (projectId !== undefined) safeId(projectId, 'project_id')
      const body = compactBody({
        source,
        confirm_adult: optBool(a, 'confirm_adult') === true,
        project_id: projectId,
        title: optString(a, 'title'),
      })
      const data =
        (await call('/api/import/apply', {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: Math.min(rt.httpTimeoutMs, 120000),
        })) || {}
      return { ok: true, mode: 'apply', ...data }
    },
    { timeoutMs: 125000 },
  )

  /* ====================================================================== */
  /* 段表 / 计划 / 切换 / 校验                                                */
  /* ====================================================================== */

  tool(
    'mw_segments_list',
    '列出项目段表：状态、各阶段状态、stale、选中提示词/关键帧/视频、生效组合；ep 可过滤。只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '只列第 ep 集（从 1 开始）；省略=全部集' },
        view: { type: 'boolean', description: 'true（默认）返回含 effective/selected 的视图；false 返回原始行' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optInt(a, 'ep', { min: 1 })
      const view = optBool(a, 'view')
      const data =
        (await call(`/api/projects/${enc(pid)}/segments${qs({ ep, view })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      return { ok: true, items, total: data.total ?? items.length }
    },
  )

  tool(
    'mw_plan_preview',
    '只读预览切换：校验 errors/warns、影响段与阶段、需确认原因、ETA、生效组合摘要；零写入。改配置前先 preview，再 switch。默认精简，full:true 返回完整计划。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        scope: { type: 'object', description: '作用域：{kind:"project"} / {kind:"episode",ep} / {kind:"episode_range",ep_from,ep_to} / {kind:"from_segment",ep,seg} / {kind:"segment",ep,seg}' },
        patch: { type: 'object', description: '扁平配置补丁（只写要改的键）：profile/content_rating/style/motion/aspect/fps/segment_seconds/mode/playback_rate/image_recipe/video_recipe/keyframe_recipe/finish_recipe/prompt_template/toolchain/keyframe_policy/video{...} 等；不要嵌套 defaults' },
        apply_to: { type: 'string', enum: APPLY_TO_MODES, description: 'existing（默认，影响已有段）/ future（只影响未来新段，不需确认）' },
        base_revision: { type: 'integer', description: '可选：项目 revision 防并发（不一致返回 409 E_REVISION_CONFLICT）' },
        expected_plan_hash: { type: 'string', description: '可选：期望的当前 plan_hash（不一致返回 409 E_CONFLICT）' },
        full: { type: 'boolean', description: 'true 返回后端完整 effective_plan/plans；默认 false 精简' },
      },
      required: ['pid', 'scope', 'patch'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const scope = requireScope(a)
      const patch = requirePlainObject(a, 'patch')
      const body = compactBody({
        scope,
        patch,
        apply_to: optEnum(a, 'apply_to', APPLY_TO_MODES),
        base_revision: optInt(a, 'base_revision', { min: 0 }),
        expected_plan_hash: optString(a, 'expected_plan_hash'),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/plan/preview`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      if (optBool(a, 'full') === true) return { ok: true, ...data }
      return { ok: true, ...summarizePreview(data) }
    },
    { timeoutMs: 65000 },
  )

  tool(
    'mw_switch_apply',
    '应用配置切换（写 override）：apply=plan 只改计划，apply=rerun 触发重跑受影响段。全局/整集/评级/换画风/资产重出/≥4 段等后端返回 409 E_CONFIRM_REQUIRED：先向用户确认影响，再带 confirm:true；apply=rerun 若返回 409 E_AI_CONFIRM_REQUIRED，先向用户说明将要重跑的段/影响，得到明确授权后再带 ai_confirm:true 重试。可 ack 警告用 ack_warnings:["*"] 或具体 code；adult/mixed 需先确认 18+ 再传 adult_consent:true。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        scope: { type: 'object', description: '作用域：{kind:"project"} / {kind:"episode",ep} / {kind:"episode_range",ep_from,ep_to} / {kind:"from_segment",ep,seg} / {kind:"segment",ep,seg}' },
        patch: { type: 'object', description: '扁平配置补丁（至少一个键；不要嵌套 defaults）；键同 mw_plan_preview' },
        apply: { type: 'string', enum: APPLY_MODES, description: 'plan=只写计划/overrides（默认推荐先做）；rerun=应用并入队重跑受影响段（高风险，通常需 confirm:true）' },
        apply_to: { type: 'string', enum: APPLY_TO_MODES, description: 'existing=影响已有段；future=只影响未来新段' },
        confirm: { type: 'boolean', description: '仅在已向用户展示影响并获确认后传 true；后端需要确认而未带时返回 409 E_CONFIRM_REQUIRED（details 含 impact/confirm_reasons）' },
        ai_confirm: { type: 'boolean', description: '仅当 apply=rerun 被 409 E_AI_CONFIRM_REQUIRED 拦下，且已向用户说明将要重跑的段/影响并获明确“确认授权 AI 执行”后传 true；会发送 X-Manju-AI-Confirmed: 1。未确认不要传' },
        ack_warnings: { type: 'array', items: { type: 'string' }, description: '确认可 ack 的警告：传 ["*"] 或具体规则 code（以 mw_plan_preview 返回的 warns 为准）；硬拦错误不可 force/ack' },
        adult_consent: { type: 'boolean', description: '仅当用户已确认 18+ 且切换涉及 adult/mixed 内容时传 true（会写入 adult_consent 记录）' },
        base_revision: { type: 'integer', description: '可选：项目 revision 防并发（不一致返回 409 E_REVISION_CONFLICT）' },
        expected_plan_hash: { type: 'string', description: '可选：期望的当前 plan_hash（不一致返回 409 E_CONFLICT）' },
        full: { type: 'boolean', description: 'true 返回后端完整 plan/plans；默认 false 精简' },
      },
      required: ['pid', 'scope', 'patch', 'apply', 'apply_to'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const scope = requireScope(a)
      const patch = requirePlainObject(a, 'patch')
      if (Object.keys(patch).length === 0) {
        fail('E_INVALID_ARGS', 'patch 不能为空对象：至少包含一个要修改的键', '先在 mw_plan_preview 验证 patch，再带非空 patch 应用')
      }
      const apply = optEnum(a, 'apply', APPLY_MODES, 'apply')
      const applyTo = optEnum(a, 'apply_to', APPLY_TO_MODES, 'apply_to')
      const ackWarnings = optStringArray(a, 'ack_warnings')
      const body = compactBody({
        scope,
        patch,
        apply,
        apply_to: applyTo,
        base_revision: optInt(a, 'base_revision', { min: 0 }),
        expected_plan_hash: optString(a, 'expected_plan_hash'),
      })
      if (optBool(a, 'confirm') === true) body.confirm = true
      if (ackWarnings !== undefined && ackWarnings.length > 0) body.ack_warnings = ackWarnings
      if (optBool(a, 'adult_consent') === true) body.adult_consent = { confirmed: true, version: '2026-12-22' }
      const data =
        (await call(`/api/projects/${enc(pid)}/switch`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: optBool(a, 'ai_confirm') === true,
        })) || {}
      if (optBool(a, 'full') === true) return { ok: true, ...data }
      return { ok: true, ...summarizeSwitch(data) }
    },
    { timeoutMs: 65000 },
  )

  tool(
    'mw_validate',
    '执行项目校验（C 规则/内容/18+/缺件）：返回 valid、errors、warns、needs_adult_consent。只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const data =
        (await call(`/api/projects/${enc(pid)}/validate`, {
          method: 'POST',
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return {
        ok: true,
        project_id: data.project_id ?? pid,
        valid: data.ok === true,
        errors: Array.isArray(data.errors) ? data.errors : [],
        warns: Array.isArray(data.warns) ? data.warns : [],
        needs_adult_consent: data.needs_adult_consent === true,
      }
    },
  )

  /* ====================================================================== */
  /* 剧本 / 提示词                                                            */
  /* ====================================================================== */

  tool(
    'mw_screenplay_parse',
    '把原文解析成段表：默认只预览；apply:true 才建段（auto_prompts 默认 true 自动编译提示词）；replace:true 覆盖本集段表，已有选帧/视频时须 confirm:true；传 text 会同时保存为 00_source.md。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        text: { type: 'string', description: '原文（不传则读取项目已保存的 00_source.md）；传了会同时保存为 source' },
        ep: { type: 'integer', description: '目标集（从 1 开始，默认 1）' },
        apply: { type: 'boolean', description: 'false/省略=只解析预览；true=写入段表' },
        replace: { type: 'boolean', description: 'true=覆盖本集段表（旧产物文件保留）；仅对 apply 生效' },
        confirm: { type: 'boolean', description: 'replace 且该集已有选中关键帧/视频时，需先确认再传 true；否则后端 409 E_CONFIRM_REQUIRED' },
        auto_prompts: { type: 'boolean', description: 'apply 时自动编译新段提示词（默认 true；传 false 关闭）' },
        default_duration: { type: 'number', description: '无时长信息的段默认时长秒（默认 8.0）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const text = optText(a, 'text')
      if (text !== undefined && text.trim() === '') fail('E_INVALID_ARGS', 'text 不能为空字符串；不传则读取已保存原文', '去掉 text 或传入非空原文')
      const body = {
        apply: optBool(a, 'apply') === true,
        replace: optBool(a, 'replace') === true,
        confirm: optBool(a, 'confirm') === true,
        auto_prompts: optBool(a, 'auto_prompts') !== false,
        ep: optInt(a, 'ep', { min: 1 }),
        default_duration: optNumber(a, 'default_duration', { min: 1, max: 120 }),
        text,
      }
      for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key]
      const data =
        (await call(`/api/projects/${enc(pid)}/screenplay/parse`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data, note: data.applied === true ? '已写入段表' : '仅预览，未写入段表；确认后带 apply:true 再调' }
    },
    { timeoutMs: 65000 },
  )

  tool(
    'mw_prompts_compile',
    '编译/重编段视频提示词并 lint：ep/segs 可限定范围；默认复用已选版本，force:true 强制重编。返回各段版本与 lint。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '只编译第 ep 集；省略=全部集' },
        segs: { type: 'array', items: { type: 'integer' }, description: '只编译指定段序号（配合 ep；跨集请用 ep 或留空）' },
        force: { type: 'boolean', description: 'true=强制重编新版本（默认复用已选版本）' },
        auto: { type: 'boolean', description: '标记为自动编译（默认 false；continue 自动编译时由后端写入）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const segs = optIntArray(a, 'segs')
      const body = compactBody({
        ep: optInt(a, 'ep', { min: 1 }),
        segs: segs && segs.length ? segs : undefined,
        force: optBool(a, 'force') === true,
        auto: optBool(a, 'auto') === true,
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/prompts/compile`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      return { ok: true, items, total: data.total ?? items.length }
    },
    { timeoutMs: 65000 },
  )

  tool(
    'mw_prompt_update',
    '手工写入某段的新提示词版本（默认设为选中）：prompt_text 必填；可指定 dialect/format/select；返回新版本与 lint。',
    {
      type: 'object',
      properties: {
        sid: { type: 'string', description: '段 id（s_...，取自 mw_segments_list 的 items[].id；不是 seg001）' },
        prompt_text: { type: 'string', description: '完整提示词文本（必填、非空）' },
        dialect: { type: 'string', description: '方言标记：zh（默认）/ en' },
        format: { type: 'string', description: '提示词格式：ref2va（默认）/ i2va / fl2va / t2va 等；省略跟随段 mode' },
        select: { type: 'boolean', description: '是否设为该段选中版本（默认 true）' },
      },
      required: ['sid', 'prompt_text'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const sid = requireString(a, 'sid', '段 id')
      const promptText = optText(a, 'prompt_text')
      if (promptText === undefined || promptText.trim() === '') {
        fail('E_INVALID_ARGS', 'prompt_text 必填且不能为空', '传入完整提示词文本')
      }
      const body = compactBody({
        prompt_text: promptText,
        dialect: optString(a, 'dialect'),
        format: optString(a, 'format'),
        select: optBool(a, 'select') !== false,
      })
      const data =
        (await call(`/api/segments/${enc(sid)}/prompts`, {
          method: 'PUT',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
    { timeoutMs: 35000 },
  )

  /* ====================================================================== */
  /* 资产 / 关键帧 / 视频 / 继续生产                                          */
  /* ====================================================================== */

  tool(
    'mw_assets_list',
    '列出项目资产（char/env/prop/refmod）及版本、选中版本、图片路径/状态。只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const data = (await call(`/api/projects/${enc(pid)}/assets`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      return { ok: true, items, total: data.total ?? items.length }
    },
  )

  tool(
    'mw_assets_generate',
    '入队资产生成（图）：不传 targets=全部未生成/未选中资产；>3 个未带 confirm 时后端返回 409 E_CONFIRM_REQUIRED，向用户确认后带 confirm:true 重提。提交即返回 run_id/job_ids，用 mw_jobs_list/mw_job_get 轮询，不等待。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        targets: { type: 'array', items: { type: 'string' }, description: '资产 id 或名称列表；省略=全部待生成资产' },
        force: { type: 'boolean', description: 'true=即使已有选中版本也重出（旧版本保留）' },
        confirm: { type: 'boolean', description: '仅当已向用户确认（本次 >3 个或重出资产）后传 true' },
        base_revision: { type: 'integer', description: '可选：项目 revision 防并发（不一致返回 409 E_REVISION_CONFLICT）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const targets = optStringArray(a, 'targets')
      const body = compactBody({
        targets: targets && targets.length ? targets : undefined,
        force: optBool(a, 'force') === true ? true : undefined,
        confirm: optBool(a, 'confirm') === true ? true : undefined,
        base_revision: optInt(a, 'base_revision', { min: 0 }),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/assets/generate`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return {
        ok: true,
        ...data,
        poll: '提交即返回；用 mw_jobs_list(pid) 或 mw_job_get(jid) 轮询，succeeded 后再进入下一阶段。',
      }
    },
  )

  tool(
    'mw_keyframes_generate',
    '入队关键帧生成：ep/segs/segments/segment_ids 限定范围（不传=全部段）；>3 段需 confirm:true（否则 409）。提交即返回 run_id/job_ids，用 mw_jobs_list/mw_job_get 轮询。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '目标集（从 1 开始）' },
        segs: { type: 'array', items: { type: 'integer' }, description: '段序号，如 [1,2]（配合 ep）' },
        segments: { type: 'array', items: { type: 'string' }, description: '段 code 列表，如 ["seg001","seg002"]' },
        segment_ids: { type: 'array', items: { type: 'string' }, description: '段 id 列表（s_...）' },
        confirm: { type: 'boolean', description: '仅当已向用户确认（本次 >3 段等）后传 true' },
        force: { type: 'boolean', description: 'true=强制重出关键帧（旧版本保留）' },
        base_revision: { type: 'integer', description: '可选：项目 revision 防并发' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const segs = optIntArray(a, 'segs')
      const segments = optStringArray(a, 'segments')
      const segmentIds = optStringArray(a, 'segment_ids')
      const body = compactBody({
        ep: optInt(a, 'ep', { min: 1 }),
        segs: segs && segs.length ? segs : undefined,
        segments: segments && segments.length ? segments : undefined,
        segment_ids: segmentIds && segmentIds.length ? segmentIds : undefined,
        confirm: optBool(a, 'confirm') === true ? true : undefined,
        force: optBool(a, 'force') === true ? true : undefined,
        base_revision: optInt(a, 'base_revision', { min: 0 }),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/keyframes/generate`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return {
        ok: true,
        ...data,
        poll: '提交即返回；用 mw_jobs_list(pid) / mw_job_get(jid) 轮询，succeeded 后再进入视频阶段。',
      }
    },
  )

  tool(
    'mw_continue',
    '继续生产：按 资产→关键帧→视频 自动入队下一个缺失阶段（每次调用只推进一步，完成后再次调用）；必须传 confirm:true（会入队 GPU 任务）。提交即返回 run_id/job_ids/stage，用 mw_jobs_list/mw_job_get 轮询。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '目标集（从 1 开始）；省略=全部集' },
        segs: { type: 'array', items: { type: 'integer' }, description: '段序号列表（配合 ep）' },
        segments: { type: 'array', items: { type: 'string' }, description: '段 code 列表（如 ["seg001"]）' },
        segment_ids: { type: 'array', items: { type: 'string' }, description: '段 id 列表（s_...）' },
        force: { type: 'boolean', description: 'true=重出当前阶段（旧版本保留）' },
        base_revision: { type: 'integer', description: '可选：项目 revision 防并发' },
        confirm: { type: 'boolean', description: '必须为 true：确认会入队 GPU 生成任务（先向用户确认；返回 done:true 表示所选段已全部完成）' },
      },
      required: ['pid', 'confirm'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      if (optBool(a, 'confirm') !== true) {
        fail(
          'E_CONFIRM_REQUIRED',
          'mw_continue 会入队 GPU 生成任务（资产/关键帧/视频），需要显式确认',
          '先向用户确认目标范围与阶段，再带 confirm:true 重新调用；若只想预览影响，先用 mw_plan_preview 或 mw_segments_list',
        )
      }
      const segs = optIntArray(a, 'segs')
      const segments = optStringArray(a, 'segments')
      const segmentIds = optStringArray(a, 'segment_ids')
      const body = compactBody({
        ep: optInt(a, 'ep', { min: 1 }),
        segs: segs && segs.length ? segs : undefined,
        segments: segments && segments.length ? segments : undefined,
        segment_ids: segmentIds && segmentIds.length ? segmentIds : undefined,
        force: optBool(a, 'force') === true ? true : undefined,
        base_revision: optInt(a, 'base_revision', { min: 0 }),
        confirm: true,
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/continue`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return {
        ok: true,
        ...data,
        poll:
          data.done === true
            ? '所选段已全部完成，可进入 mw_finish_run / mw_deliver。'
            : `已入队 ${data.stage || '下一'} 阶段；用 mw_jobs_list(pid) / mw_job_get(jid) 轮询，成功后再次调用 mw_continue(confirm:true) 推进下一阶段。`,
      }
    },
  )

  tool(
    'mw_video_generate',
    '入队视频生成：ep/segs/segments/segment_ids/mode 可限定；需已有提示词与选中参考图/关键帧；>3 段需 confirm:true（否则 409）。提交即返回 run_id/job_ids，用 mw_jobs_list/mw_job_get 轮询，不等待。段上已开启「接上段尾帧」（video_continuity）时生成会自动生效；批量生成时上一段须在同批里先跑或已完成。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '目标集（从 1 开始）' },
        segs: { type: 'array', items: { type: 'integer' }, description: '段序号，如 [1,2]（配合 ep）' },
        segments: { type: 'array', items: { type: 'string' }, description: '段 code 列表（如 ["seg001"]）' },
        segment_ids: { type: 'array', items: { type: 'string' }, description: '段 id 列表（s_...）' },
        mode: { type: 'string', enum: VIDEO_MODES, description: '视频模式：ref2va / i2va / fl2va；auto/continue 跟随计划（省略=跟随计划）' },
        force: { type: 'boolean', description: 'true=重出视频（旧版本保留）' },
        confirm: { type: 'boolean', description: '仅当已向用户确认（本次 >3 段等）后传 true' },
        base_revision: { type: 'integer', description: '可选：项目 revision 防并发' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const segs = optIntArray(a, 'segs')
      const segments = optStringArray(a, 'segments')
      const segmentIds = optStringArray(a, 'segment_ids')
      const body = compactBody({
        ep: optInt(a, 'ep', { min: 1 }),
        segs: segs && segs.length ? segs : undefined,
        segments: segments && segments.length ? segments : undefined,
        segment_ids: segmentIds && segmentIds.length ? segmentIds : undefined,
        mode: optEnum(a, 'mode', VIDEO_MODES, '视频模式'),
        force: optBool(a, 'force') === true ? true : undefined,
        confirm: optBool(a, 'confirm') === true ? true : undefined,
        base_revision: optInt(a, 'base_revision', { min: 0 }),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/video/generate`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return {
        ok: true,
        ...data,
        poll: '提交即返回；用 mw_jobs_list(pid) / mw_job_get(jid) 轮询，succeeded 后再 mw_finish_run。',
      }
    },
  )

  /* ====================================================================== */
  /* 任务 / 队列                                                              */
  /* ====================================================================== */

  tool(
    'mw_jobs_list',
    '列出任务（可按项目 pid/status/stage/run_id 过滤，默认最近 20 条精简字段）；用于轮询进度与失败原因。full:true 返回完整 params/result。只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id（可与 project 二选一；不传=全部项目）' },
        project: { type: 'string', description: '项目 id（pid 的别名，兼容 /api/jobs?project=）' },
        status: { type: 'string', description: '状态过滤：queued / submitting / running / succeeded / failed / cancelled / interrupted' },
        stage: { type: 'string', description: '阶段过滤：assets / keyframes / video / prompts / finish' },
        run_id: { type: 'string', description: '只列某个 run 的任务' },
        limit: { type: 'integer', description: '最多返回条数（1–500，默认 20）' },
        full: { type: 'boolean', description: 'true 返回完整任务（含 params/result）；默认精简' },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const pidArg = optString(a, 'pid')
      const projectArg = optString(a, 'project')
      const pid = pidArg || projectArg
      const status = optString(a, 'status')
      const stage = optString(a, 'stage')
      const runId = optString(a, 'run_id')
      const limit = optInt(a, 'limit', { min: 1, max: 500 }) ?? 20
      const full = optBool(a, 'full') === true
      let pathname
      if (pidArg && !runId) {
        pathname = `/api/projects/${enc(pidArg)}/jobs${qs({ status, stage, limit })}`
      } else {
        pathname = `/api/jobs${qs({ project: pid, status, stage, run_id: runId, limit })}`
      }
      const data = (await call(pathname, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      if (full) return { ok: true, items, total: data.total ?? items.length }
      return {
        ok: true,
        items: items.map(briefJob),
        total: data.total ?? items.length,
        shown: items.length,
        limit,
        brief: true,
        note: '默认精简（不含 params/result）；单个任务详情用 mw_job_get，完整列表用 full:true。',
      }
    },
  )

  tool(
    'mw_job_get',
    '读取单个任务完整详情（状态/进度/错误码/消息/params/result/logs_path），排障与轮询用。只读。',
    {
      type: 'object',
      properties: {
        jid: { type: 'string', description: '任务 id（j_...，来自 mw_jobs_list/mw_*_generate 的 job_ids）' },
      },
      required: ['jid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const jid = requireString(a, 'jid', '任务 id')
      const data = (await call(`/api/jobs/${enc(jid)}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_job_cancel',
    '取消任务：queued 立即取消；running/submitting 置取消请求（合作式，需轮询确认）；已结束任务返回 409。',
    {
      type: 'object',
      properties: {
        jid: { type: 'string', description: '任务 id（j_...）' },
      },
      required: ['jid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const jid = requireString(a, 'jid', '任务 id')
      const data =
        (await call(`/api/jobs/${enc(jid)}/cancel`, {
          method: 'POST',
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data, note: 'running 任务的取消是合作式的，请用 mw_job_get 轮询直到 cancelled/interrupted。' }
    },
  )

  tool(
    'mw_job_retry',
    '重试任务：以相同参数新建 queued 任务（新 run/job），旧任务与产物保留；返回 run_id/job。',
    {
      type: 'object',
      properties: {
        jid: { type: 'string', description: '要重试的任务 id（j_...）' },
      },
      required: ['jid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const jid = requireString(a, 'jid', '任务 id')
      const data =
        (await call(`/api/jobs/${enc(jid)}/retry`, {
          method: 'POST',
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return { ok: true, ...data, poll: '已新建 queued 任务；用 mw_job_get(新 job id) 或 mw_jobs_list 轮询。' }
    },
  )

  tool(
    'mw_queue',
    '读取队列与 worker 状态（存活/暂停/当前任务/任务计数/ComfyUI 占用），用于判断外部占用与排队。只读。',
    { type: 'object', properties: {}, additionalProperties: false },
    async (_args, rt) => {
      const data = (await call('/api/queue', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const worker = isPlainObject(data.worker) ? data.worker : {}
      const comfy = isPlainObject(data.comfy) ? data.comfy : {}
      const queue = briefComfyQueue(comfy.queue)
      return {
        ok: true,
        worker,
        counts: data.counts || {},
        comfy: compact({ url: comfy.url, online: comfy.online, queue, detail: comfy.detail }),
        summary: {
          worker_alive: worker.alive === true,
          queue_paused: worker.paused === true,
          current_job_id: worker.current_job_id ?? null,
          job_counts: data.counts || {},
          comfy_online: comfy.online === true,
          comfy_busy: queue ? Boolean(queue.busy) : null,
          external_running: queue ? (queue.running_count ?? null) : null,
          external_pending: queue ? (queue.pending_count ?? null) : null,
        },
        note: '工坊 worker 不抢占外部 ComfyUI 任务；ComfyUI 离线或外部忙时队列会等待，直到 8188 空闲。',
      }
    },
  )

  /* ====================================================================== */
  /* 成片 / 交付                                                              */
  /* ====================================================================== */

  tool(
    'mw_finish_run',
    '同步出成片（硬字幕/多档交付；ffmpeg 在请求内跑完，最长约 600s，不走 jobs 队列）。ep 默认 1、template 默认 FT-STD-HARDSUB；FT-CARDS-HARDSUB 会叠加本集悬浮卡片，FT-RAW 不烧字幕/不叠卡片/不用配乐；已有同集成片/交付时返回 409 E_CONFIRM_REQUIRED，先向用户确认再带 confirm:true（旧版保留，新开时间戳目录）；缺视频段返回 422，先 mw_video_generate。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '目标集（默认 1）' },
        template: { type: 'string', description: '成片模板，如 FT-STD-HARDSUB（默认）/ FT-CARDS-HARDSUB（叠加本集悬浮卡片）/ FT-MUSIC-1.25X / FT-RAW（不烧字幕、不叠卡片、不用配乐）' },
        confirm: { type: 'boolean', description: '仅当该集已有成片/交付、已向用户确认覆盖（旧版保留）后传 true；否则后端 409' },
        subtitles: { type: 'boolean', description: '是否烧硬字幕（默认 true；libass 不可用会明确 burned=false+warning，不假成功）' },
        music: { type: 'string', description: '可选：配乐音频路径（文件存在则出 1x_music/1.25x_music 四档；不存在会提示 music_missing，仍出两档）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const body = compactBody({
        ep: optInt(a, 'ep', { min: 1 }),
        template: optString(a, 'template'),
        confirm: optBool(a, 'confirm') === true ? true : undefined,
        subtitles: optBool(a, 'subtitles'),
        music: optString(a, 'music'),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/finish`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return {
        ok: true,
        ...data,
        note: '成片为同步接口（无 job/run）；用 mw_finish_status 查看历史成片与交付状态，用 mw_deliver 写交付清单。若调用超时，先查 mw_finish_status，不要重复提交。',
      }
    },
    { timeoutMs: 610000, httpTimeoutMs: 600000 },
  )

  tool(
    'mw_finish_status',
    '查看成片/交付状态（available/latest/deliveries：档位文件、字幕、报告、是否已交付）；ep 可过滤。只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '只查看第 ep 集；省略=跨集最新' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optInt(a, 'ep', { min: 1 })
      const data =
        (await call(`/api/projects/${enc(pid)}/finish${qs({ ep })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_deliver',
    '交付：把该集成片写入交付清单并标记 delivered（不覆盖/不删除成片）。传 delivery_id 按该成片；传 ep 取该集最新成片；两者都省略=交付最新成片（各 ep 取最新）。无成片返回 404，交付文件缺失返回 422。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '目标集（不传 delivery_id 时取该集最新成片；与 delivery_id 都省略时交付最新成片）' },
        delivery_id: { type: 'string', description: '可选：指定成片记录 id（来自 mw_finish_status 的 deliveries[].delivery_id）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const body = compactBody({
        ep: optInt(a, 'ep', { min: 1 }),
        delivery_id: optString(a, 'delivery_id'),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/deliver`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return { ok: true, ...data }
    },
    { timeoutMs: 65000, httpTimeoutMs: 60000 },
  )

  /* ====================================================================== */
  /* 工作流（ComfyUI API JSON：导入 / 生成 / 改权重 / LoRA / 运行）              */
  /* ====================================================================== */

  tool(
    'mw_workflow_list',
    '列出已导入的工作流（id/名称/kind/节点数/最近一次运行摘要）。只读。工作流是 ComfyUI API JSON，可导入/按 recipe 生成/改权重与 LoRA/运行并查看运行历史。',
    { type: 'object', properties: {}, additionalProperties: false },
    async (_args, rt) => {
      const data = (await call('/api/workflows', { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      return {
        ok: true,
        items,
        total: data.total ?? items.length,
        note: '工作流详情用 mw_workflow_get；运行用 mw_workflow_run（提交即返回 run_id，用 mw_workflow_run_get 轮询）。',
      }
    },
  )

  tool(
    'mw_workflow_get',
    '读取工作流详情（id/名称/kind/analysis 模型与 LoRA 清单/bindings/last_run）。默认省略最大的原始 graph；需要时 sections 显式含 graph。只读。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...，来自 mw_workflow_list）' },
        sections: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：只返回指定章节（analysis / bindings / graph / last_run / source）；省略=除 graph 外全部',
        },
      },
      required: ['wid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const sections = optStringArray(a, 'sections')
      if (sections !== undefined) {
        if (sections.length === 0) fail('E_INVALID_ARGS', 'sections 不能为空数组', '省略 sections 或传入 analysis/bindings/graph/last_run/source')
        for (const section of sections) {
          if (!WORKFLOW_SECTIONS.includes(section)) {
            fail('E_INVALID_ARGS', `sections 含不支持章节：${section}`, `只能是：${WORKFLOW_SECTIONS.join(' / ')}`)
          }
        }
      }
      const data =
        (await call(`/api/workflows/${enc(wid)}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      const view = workflowView(data, sections)
      if (sections !== undefined) return { ok: true, ...view }
      return {
        ok: true,
        ...view,
        brief: true,
        note: '默认省略原始 graph；需要原始 graph 时传 sections:["graph"]（或 sections 含 analysis/bindings/last_run/source 指定章节）。',
      }
    },
  )

  tool(
    'mw_workflow_import',
    '导入 ComfyUI API JSON 工作流（body {json, name?, kind_hint?}）：自动分析节点/模型/绑定。json 是对象或 JSON 字符串；画布格式（nodes/links）会被拒绝。写入 workflows.json。',
    {
      type: 'object',
      properties: {
        json: { type: 'object', description: 'ComfyUI API 格式 JSON（对象；也接受 JSON 字符串或 {"prompt": {...}} 包装）' },
        name: { type: 'string', description: '可选：工作流名称' },
        kind_hint: { type: 'string', enum: WORKFLOW_KINDS, description: '可选：auto（默认）/ image / video' },
      },
      required: ['json'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const rawJson = a.json
      if (!isPlainObject(rawJson) && !(typeof rawJson === 'string' && rawJson.trim() !== '')) {
        fail('E_INVALID_ARGS', 'json 必须是非空 JSON 对象或 JSON 字符串', '把 ComfyUI「Workflow → Export (API)」的 JSON 放到 json')
      }
      const body = compactBody({
        json: rawJson,
        name: optString(a, 'name'),
        kind_hint: optEnum(a, 'kind_hint', WORKFLOW_KINDS, 'kind_hint'),
      })
      const data =
        (await call('/api/workflows/import', {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: Math.min(rt.httpTimeoutMs, 60000),
        })) || {}
      return workflowMutationResult(data, '已导入并分析工作流；用 mw_workflow_run 可直接运行')
    },
    { timeoutMs: 65000 },
  )

  tool(
    'mw_workflow_generate',
    '生成并导入新工作流（POST /api/workflows/generate，返回 {workflow, source}）。两种模式：① recipe 模式传 recipe_id + prompt/negative/seed/steps/cfg/sampler/scheduler/size/duration_sec/fps/mode/refs/first_frame/last_frame/loras/base/clip/vae/audio_vae；② 直接导入传 json 或 graph。recipe_id 与 json/graph 互斥。生成后可直接 mw_workflow_run。',
    {
      type: 'object',
      properties: {
        recipe_id: { type: 'string', description: '按 recipe 生成：recipe id（先 mw_recipes_list）；与 json/graph 二选一' },
        name: { type: 'string', description: '可选：工作流名称' },
        kind_hint: { type: 'string', enum: WORKFLOW_KINDS, description: '可选：auto / image / video（直接导入时生效）' },
        json: { type: 'object', description: '直接导入：ComfyUI API JSON（对象；也接受 JSON 字符串）；与 recipe_id 二选一' },
        graph: { type: 'object', description: '直接导入：graph 对象（等价于 json）；与 recipe_id 二选一' },
        prompt: { type: 'string', description: '正向提示词（按 recipe 写入绑定）' },
        negative: { type: 'string', description: '负向提示词（注意参数名是 negative）' },
        seed: { type: 'integer', description: '随机种子' },
        steps: { type: 'integer', description: '采样步数' },
        cfg: { type: 'number', description: 'CFG scale' },
        sampler: { type: 'string', description: '采样器名（如 euler / res_multistep）' },
        scheduler: { type: 'string', description: '调度器名（如 simple / normal）' },
        size: { type: 'string', description: '输出尺寸（如 "1280x720" / "1024x1024"，按 recipe 约定）' },
        duration_sec: { type: 'number', description: '视频时长（秒）' },
        fps: { type: 'number', description: '帧率' },
        mode: { type: 'string', description: '生成模式（按 recipe 约定，如 ref2va / i2va / fl2va）' },
        refs: { type: 'array', description: '参考图列表（路径字符串或对象，按 recipe 约定）' },
        first_frame: { type: 'string', description: '首帧图片路径（i2va/fl2va）' },
        last_frame: { type: 'string', description: '尾帧图片路径（fl2va）' },
        loras: { type: 'array', description: 'LoRA 列表（名称字符串或 {name/lora_name, strength} 对象，按 recipe 约定）' },
        base: { type: 'string', description: '底模权重文件名覆盖' },
        clip: { type: 'string', description: 'CLIP 权重文件名覆盖' },
        vae: { type: 'string', description: 'VAE 权重文件名覆盖' },
        audio_vae: { type: 'string', description: '音频 VAE 权重文件名覆盖' },
      },
      additionalProperties: false,
    },
    async (a, rt) => {
      const recipeId = optString(a, 'recipe_id')
      const rawJson = a.json === null ? undefined : a.json
      const rawGraph = a.graph === null ? undefined : a.graph
      const hasJson = rawJson !== undefined
      const hasGraph = rawGraph !== undefined
      if (recipeId && (hasJson || hasGraph)) {
        fail('E_INVALID_ARGS', 'recipe_id 与 json/graph 互斥，只能选一种生成模式', 'recipe 模式传 recipe_id；直接导入传 json 或 graph')
      }
      if (!recipeId && !hasJson && !hasGraph) {
        fail('E_INVALID_ARGS', '缺少 recipe_id，或 json/graph（直接导入）', '按 recipe 生成传 recipe_id + 参数；或直接传 json/graph')
      }
      if (hasJson && hasGraph) {
        fail('E_INVALID_ARGS', 'json 与 graph 只能传一个', '直接导入传 json（含 prompt 包装）或 graph')
      }
      if (hasJson && !isPlainObject(rawJson) && !(typeof rawJson === 'string' && rawJson.trim() !== '')) {
        fail('E_INVALID_ARGS', 'json 必须是非空 JSON 对象或 JSON 字符串', '传入 ComfyUI API JSON')
      }
      if (hasGraph && !isPlainObject(rawGraph)) {
        fail('E_INVALID_ARGS', 'graph 必须是 JSON 对象', '传入 graph 对象')
      }
      let body
      if (recipeId) {
        const refs = a.refs === null ? undefined : a.refs
        const loras = a.loras === null ? undefined : a.loras
        if (refs !== undefined && !Array.isArray(refs)) fail('E_INVALID_ARGS', 'refs 必须是数组', '传入参考图数组')
        if (loras !== undefined && !Array.isArray(loras)) fail('E_INVALID_ARGS', 'loras 必须是数组', '传入 LoRA 数组')
        const size = a.size === null ? undefined : a.size
        if (size !== undefined && typeof size !== 'string' && !isPlainObject(size)) {
          fail('E_INVALID_ARGS', 'size 必须是字符串（如 "1280x720"）或对象', '按 recipe 约定传入 size')
        }
        body = compactBody({
          recipe_id: recipeId,
          name: optString(a, 'name'),
          prompt: optText(a, 'prompt'),
          negative: optText(a, 'negative'),
          seed: optInt(a, 'seed', { min: 0 }),
          steps: optInt(a, 'steps', { min: 1, max: 10000 }),
          cfg: optNumber(a, 'cfg', { min: 0, max: 100 }),
          sampler: optString(a, 'sampler'),
          scheduler: optString(a, 'scheduler'),
          size,
          duration_sec: optNumber(a, 'duration_sec', { min: 0 }),
          fps: optNumber(a, 'fps', { min: 0 }),
          mode: optString(a, 'mode'),
          refs,
          first_frame: optString(a, 'first_frame'),
          last_frame: optString(a, 'last_frame'),
          loras,
          base: optString(a, 'base'),
          clip: optString(a, 'clip'),
          vae: optString(a, 'vae'),
          audio_vae: optString(a, 'audio_vae'),
        })
      } else {
        const extra = []
        for (const key of WORKFLOW_RECIPE_KEYS) {
          if (key === 'recipe_id') continue
          if (a[key] !== undefined && a[key] !== null) extra.push(key)
        }
        if (extra.length > 0) {
          fail(
            'E_INVALID_ARGS',
            `直接导入（json/graph）模式不支持 recipe 参数：${extra.join(', ')}`,
            '直接导入只传 name/kind_hint/json/graph；要按 recipe 生成请传 recipe_id',
          )
        }
        body = compactBody({
          name: optString(a, 'name'),
          kind_hint: optEnum(a, 'kind_hint', WORKFLOW_KINDS, 'kind_hint'),
          json: rawJson,
          graph: rawGraph,
        })
      }
      const data =
        (await call('/api/workflows/generate', {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: Math.min(rt.httpTimeoutMs, 90000),
        })) || {}
      const out = {}
      if (isPlainObject(data)) {
        for (const [key, value] of Object.entries(data)) {
          if (key === 'workflow') out.workflow = workflowView(value)
          else out[key] = value
        }
      }
      return {
        ok: true,
        ...out,
        note: '新工作流已生成；可直接 mw_workflow_run(workflow.id) 运行，或 mw_workflow_get 查看分析/绑定。返回的 workflow 已省略原始 graph。',
      }
    },
    { timeoutMs: 95000, httpTimeoutMs: 90000 },
  )

  tool(
    'mw_workflow_patch',
    '修改工作流名称或绑定（body {name?, bindings?}）：bindings 可为按 key 覆盖的对象，或完整绑定数组（整体替换）；至少传 name 或 bindings。写入 workflows.json。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        name: { type: 'string', description: '可选：新名称' },
        bindings: { type: 'object', description: '可选：绑定覆盖对象 {key: value|{node_id,field,current,label,required,kind}}，或完整绑定数组（整体替换）' },
      },
      required: ['wid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const name = optString(a, 'name')
      const bindingsRaw = a.bindings === null ? undefined : a.bindings
      if (bindingsRaw !== undefined && !isPlainObject(bindingsRaw) && !Array.isArray(bindingsRaw)) {
        fail('E_INVALID_ARGS', 'bindings 必须是对象或数组', '传 {key: value} 覆盖对象，或完整绑定数组')
      }
      if (name === undefined && bindingsRaw === undefined) {
        fail('E_INVALID_ARGS', 'mw_workflow_patch 至少需要 name 或 bindings', '传 name 或 bindings 后重试')
      }
      const body = compactBody({ name, bindings: bindingsRaw })
      const data =
        (await call(`/api/workflows/${enc(wid)}`, {
          method: 'PATCH',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return workflowMutationResult({ workflow: data }, '已更新工作流名称/绑定')
    },
  )

  tool(
    'mw_workflow_weights_update',
    '修改工作流权重文件名（body {updates:[{node_id, field, value}]}）：可改 unet_name/ckpt_name/clip_name*/vae_name/model_name/control_net_name/patch_name/upscale_model_name。自动重算 analysis 并持久化。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        updates: {
          type: 'array',
          items: {
            type: 'object',
            description: '{node_id, field, value}',
            properties: {
              node_id: { type: 'string', description: '节点 id（analysis.nodes[].id / loaders）' },
              field: { type: 'string', description: '权重字段名（unet_name / ckpt_name / clip_name* / vae_name 等）' },
              value: { type: 'string', description: '新的权重文件名' },
            },
            required: ['node_id', 'field', 'value'],
            additionalProperties: false,
          },
          description: '要修改的权重项数组（至少一项）',
        },
      },
      required: ['wid', 'updates'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      if (!Array.isArray(a.updates) || a.updates.length === 0) {
        fail('E_INVALID_ARGS', 'updates 必须是非空数组（每项 {node_id, field, value}）', '按 schema 传入 updates')
      }
      const updates = a.updates.map((item, index) => {
        if (!isPlainObject(item)) fail('E_INVALID_ARGS', `updates[${index}] 必须是对象`, '每项 {node_id, field, value}')
        const nodeId = typeof item.node_id === 'string' ? item.node_id.trim() : ''
        const field = typeof item.field === 'string' ? item.field.trim() : ''
        const value = typeof item.value === 'string' ? item.value.trim() : ''
        if (!nodeId || !field || !value) {
          fail('E_INVALID_ARGS', `updates[${index}] 需要非空字符串 node_id/field/value`, '按 schema 传入 updates')
        }
        if (!WORKFLOW_WEIGHT_FIELDS.includes(field)) {
          fail(
            'E_INVALID_ARGS',
            `updates[${index}].field 不支持：${field}`,
            `可改字段：${WORKFLOW_WEIGHT_FIELDS.join(' / ')}`,
          )
        }
        return { node_id: nodeId, field, value }
      })
      const data =
        (await call(`/api/workflows/${enc(wid)}/weights`, {
          method: 'POST',
          body: { updates },
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return workflowMutationResult(data, `已修改 ${updates.length} 项权重`)
    },
  )

  tool(
    'mw_workflow_lora_add',
    '给工作流新增 LoRA（body {lora_name, strength?, class_type?}）：插到模型链末尾并自动重连下游。class_type 仅 LoraLoaderModelOnly（默认）/ MiniMaxH3TurboLoRA。返回 workflow 与新节点 id。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        lora_name: { type: 'string', description: 'LoRA 文件名（来自 mw_models_list 的 lora）' },
        strength: { type: 'number', description: '模型强度（默认 1.0；后端范围 -10~10）' },
        class_type: { type: 'string', enum: WORKFLOW_LORA_CLASSES, description: 'LoRA 节点类型：LoraLoaderModelOnly / MiniMaxH3TurboLoRA' },
      },
      required: ['wid', 'lora_name'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const body = compactBody({
        lora_name: requireString(a, 'lora_name', 'LoRA 文件名'),
        strength: optNumber(a, 'strength', { min: -10, max: 10 }),
        class_type: optEnum(a, 'class_type', WORKFLOW_LORA_CLASSES, 'class_type'),
      })
      const data =
        (await call(`/api/workflows/${enc(wid)}/loras`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return workflowMutationResult(data, '已插入 LoRA 并重连模型链（新节点 id 见 node_id）')
    },
  )

  tool(
    'mw_workflow_lora_update',
    '修改已有 LoRA 节点（PATCH /api/workflows/{wid}/loras/{nid}，body {lora_name?, strength?, strength_clip?}）；至少改一项。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        nid: { type: 'string', description: 'LoRA 节点 id（来自 analysis.loras[].node_id 或 add 返回的 node_id）' },
        lora_name: { type: 'string', description: '可选：新的 LoRA 文件名' },
        strength: { type: 'number', description: '可选：模型强度（-10~10）' },
        strength_clip: { type: 'number', description: '可选：CLIP 强度（-10~10）' },
      },
      required: ['wid', 'nid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const nid = safeId(requireString(a, 'nid', 'LoRA 节点 id'), 'nid')
      const body = compactBody({
        lora_name: optString(a, 'lora_name'),
        strength: optNumber(a, 'strength', { min: -10, max: 10 }),
        strength_clip: optNumber(a, 'strength_clip', { min: -10, max: 10 }),
      })
      if (Object.keys(body).length === 0) {
        fail('E_INVALID_ARGS', '至少需要 lora_name / strength / strength_clip 之一', '传入要修改的字段后重试')
      }
      const data =
        (await call(`/api/workflows/${enc(wid)}/loras/${enc(nid)}`, {
          method: 'PATCH',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return workflowMutationResult(data, `已更新 LoRA 节点 ${nid}`)
    },
  )

  tool(
    'mw_workflow_lora_delete',
    '删除工作流里的 LoRA 节点并把下游接回上游（DELETE /api/workflows/{wid}/loras/{nid}）；自动重算 analysis 并持久化。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        nid: { type: 'string', description: 'LoRA 节点 id（来自 analysis.loras[].node_id）' },
      },
      required: ['wid', 'nid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const nid = safeId(requireString(a, 'nid', 'LoRA 节点 id'), 'nid')
      const data =
        (await call(`/api/workflows/${enc(wid)}/loras/${enc(nid)}`, {
          method: 'DELETE',
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return workflowMutationResult(data, `已删除 LoRA 节点 ${nid} 并重连模型链`)
    },
  )

  tool(
    'mw_workflow_run',
    '运行工作流（POST /api/workflows/{wid}/run）：后台线程执行、不占主任务队列，提交即返回 {run_id,status}，不等待；用 mw_workflow_run_get 轮询。images 是 {绑定key: 本地图片路径}，params 支持 seed/steps/cfg/width/height/output_prefix。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        prompt: { type: 'string', description: '可选：正向提示词（写入 prompt 绑定）' },
        negative_prompt: { type: 'string', description: '可选：负向提示词（写入 negative 绑定）' },
        images: { type: 'object', description: '可选：{绑定key: 本地图片路径}，键如 image_1/image_2（见 mw_workflow_get 的 bindings）' },
        params: { type: 'object', description: '可选：{seed?, steps?, cfg?, width?, height?, output_prefix?}' },
        project_id: { type: 'string', description: '可选：关联项目 id（p_...，仅记录在运行请求中）' },
      },
      required: ['wid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const images = a.images === null ? undefined : a.images
      if (images !== undefined) {
        if (!isPlainObject(images)) fail('E_INVALID_ARGS', 'images 必须是对象 {绑定key: 本地图片路径}', '传入 {"image_1": "D:/path.png"}')
        for (const [key, value] of Object.entries(images)) {
          if (typeof value !== 'string' || value.trim() === '') {
            fail('E_INVALID_ARGS', `images.${key} 必须是非空本地图片路径`, '传入图片绝对路径或相对工坊目录的路径')
          }
        }
      }
      const params = optPlainObject(a, 'params')
      const projectId = optString(a, 'project_id')
      if (projectId !== undefined) safeId(projectId, 'project_id')
      const body = compactBody({
        prompt: optText(a, 'prompt'),
        negative_prompt: optText(a, 'negative_prompt'),
        images,
        params,
        project_id: projectId,
      })
      const data =
        (await call(`/api/workflows/${enc(wid)}/run`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return {
        ok: true,
        ...data,
        poll: '提交即返回 run_id；用 mw_workflow_run_get(rid) 轮询到 succeeded/failed/cancelled；需要停止用 mw_workflow_run_cancel(rid)。',
      }
    },
  )

  tool(
    'mw_workflow_run_get',
    '读取工作流运行详情（状态/输出/错误/日志/log/outputs/applied）。只读；用于轮询 mw_workflow_run 返回的 rid。',
    {
      type: 'object',
      properties: {
        rid: { type: 'string', description: '运行 id（wfr_...，来自 mw_workflow_run 或 mw_workflow_runs）' },
      },
      required: ['rid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const rid = safeId(requireString(a, 'rid', '运行 id'), 'rid')
      const data =
        (await call(`/api/workflows/runs/${enc(rid)}`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_workflow_run_cancel',
    '请求取消工作流运行（POST /api/workflows/runs/{rid}/cancel，协作式）：queued/running 置取消请求，需轮询确认；已结束返回 cancel_requested=false。',
    {
      type: 'object',
      properties: {
        rid: { type: 'string', description: '运行 id（wfr_...）' },
      },
      required: ['rid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const rid = safeId(requireString(a, 'rid', '运行 id'), 'rid')
      const data =
        (await call(`/api/workflows/runs/${enc(rid)}/cancel`, {
          method: 'POST',
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return {
        ok: true,
        ...data,
        note: '取消是合作式的；用 mw_workflow_run_get 轮询直到 cancelled/failed/succeeded。',
      }
    },
  )

  tool(
    'mw_workflow_runs',
    '列出某工作流的运行历史（默认最近 30 条）。只读。',
    {
      type: 'object',
      properties: {
        wid: { type: 'string', description: '工作流 id（wf_...）' },
        limit: { type: 'integer', description: '最多返回条数（1–200，默认 30）' },
      },
      required: ['wid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const wid = safeId(requireString(a, 'wid', '工作流 id'), 'wid')
      const limit = optInt(a, 'limit', { min: 1, max: 200 }) ?? 30
      const data =
        (await call(`/api/workflows/${enc(wid)}/runs${qs({ limit })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      const items = Array.isArray(data.items) ? data.items : []
      return { ok: true, items, total: data.total ?? items.length, limit }
    },
  )

  /* ====================================================================== */
  /* 创作工作台：无限画布 / 视频剪辑台 / 字幕台 / 悬浮卡片                      */
  /* ====================================================================== */

  tool(
    'mw_canvas_get',
    '读取项目无限画布文档（schema_version/viewport/nodes/edges）与版本号；只读。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const data =
        (await call(`/api/projects/${enc(pid)}/canvas`, { signal: rt.signal, timeoutMs: rt.httpTimeoutMs })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_canvas_save',
    '整份保存项目无限画布文档（PUT /api/projects/{pid}/canvas，body {doc, base_version?}）：覆盖 viewport/nodes/edges；返回 {doc, version}。base_version 过期返回 409 E_CONFLICT；只想改局部节点/连线优先用 mw_canvas_ops。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        doc: {
          type: 'object',
          description: '完整画布文档（schema_version/viewport/nodes/edges）。节点 type 支持 note/text/image/project/episode/segment/asset/keyframe/clip/workflow/group/subtitle/edit；边含 from/from_port/to/to_port/label/style',
        },
        base_version: { type: 'number', description: '可选：基于哪个版本保存（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'doc'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const doc = requirePlainObject(a, 'doc')
      const body = compactBody({ doc, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/canvas`, {
          method: 'PUT',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_canvas_ops',
    '对项目无限画布逐条执行局部操作（POST /api/projects/{pid}/canvas/ops，body {ops, base_version?}，事务内任一 op 失败返回 422 且不写半成品）。op：add_node {node:{id?,type?,title?,ref_id?,x?,y?,w?,h?,color?,collapsed?,data?}}（缺 id 自动 n_…，返回 created_ids）/ update_node {id,patch} / delete_node {id}（同时删除关联边）/ add_edge {edge:{id?,from,from_port?,to,to_port?,label?,style?}} / update_edge {id,patch} / delete_edge {id} / set_viewport {x?,y?,zoom?}（zoom 夹 0.2–3）。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ops: { type: 'array', items: { type: 'object' }, description: '操作数组，每项是 {op:"add_node"|"update_node"|"delete_node"|"add_edge"|"update_edge"|"delete_edge"|"set_viewport", ...} 对象；字段见工具描述' },
        base_version: { type: 'number', description: '可选：基于哪个版本写入（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'ops'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ops = requireOps(a)
      const body = compactBody({ ops, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/canvas/ops`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_edit_get',
    '读取某集视频剪辑台文档（tracks/clips/view）与版本号；只读。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const data =
        (await call(`/api/projects/${enc(pid)}/edit${qs({ ep })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_edit_sources',
    '读取可加入剪辑时间线的视频素材（项目 clips 表：id/segment_id/segment_code/segment_title/version/video_path/rel_path/url/duration_sec/width/height/selected/created_at）；只读。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const data =
        (await call(`/api/projects/${enc(pid)}/edit/sources${qs({ ep })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_edit_save',
    '整份保存某集剪辑台文档（PUT /api/projects/{pid}/edit?ep=N，body {ep, doc, base_version?}）：覆盖 tracks/clips/view；返回 {doc, version}。ep 默认 1；base_version 过期 409 E_CONFLICT。局部增删改片段优先用 mw_edit_ops。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        doc: {
          type: 'object',
          description: '完整剪辑文档（schema_version/ep/tracks/view）。tracks 每条含 id/kind/name/locked/hidden/clips；clip 含 id/source{kind,clip_id,label,path,duration}/start/in/duration',
        },
        base_version: { type: 'number', description: '可选：基于哪个版本保存（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'doc'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const doc = requirePlainObject(a, 'doc')
      const body = compactBody({ ep, doc, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/edit${qs({ ep })}`, {
          method: 'PUT',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_edit_ops',
    '对某集剪辑台逐条执行局部操作（POST /api/projects/{pid}/edit/ops?ep=N，body {ep, ops, base_version?}）。op：add_clip {track_id?, clip_id?, start?, in?, duration?, source?}（clip_id 从 clips 表解析；source 形如 {kind:"clip", path:"<项目内相对路径>", duration, label?}；track_id 省略用第一条视频轨；start 省略放轨尾）/ update_clip {track_id, clip_id, patch:{start?,in?,duration?}} / move_clip {track_id, clip_id, start} / trim_clip {track_id, clip_id, in?, duration?} / split_clip {track_id, clip_id, at}（时间线绝对秒，须在片段内）/ delete_clip {track_id, clip_id} / set_view {zoom?, scroll?}。校验：源文件须在项目内且存在、时间不重叠；失败 422 不写半成品。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        ops: { type: 'array', items: { type: 'object' }, description: '操作数组，每项是 {op:"add_clip"|"update_clip"|"move_clip"|"trim_clip"|"split_clip"|"delete_clip"|"set_view", ...} 对象；字段见工具描述' },
        base_version: { type: 'number', description: '可选：基于哪个版本写入（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'ops'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const ops = requireOps(a)
      const body = compactBody({ ep, ops, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/edit/ops${qs({ ep })}`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_edit_render',
    '同步渲染某集剪辑台成片（POST /api/projects/{pid}/edit/render?ep=N，body {ep, subtitles?, cards?, rate_1_25?}）：按 edit 文档拼接视频，可烧录 subtitles 文档字幕、叠加 cards 文档悬浮卡片；输出到 06_edit/epNN/<timestamp>/（edit_1x.mp4、edit_1.25x.mp4、subtitles.srt、report.json）。同步执行最长约 600s，不走 jobs 队列；返回 files/duration_sec/subtitles/cards/report_path/warnings。缺视频段/字体等会结构化报错，不假成功。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        subtitles: { type: 'boolean', description: '是否烧录 subtitles 文档字幕（省略按后端默认）' },
        cards: { type: 'boolean', description: '是否叠加 cards 文档悬浮卡片（省略按后端默认）' },
        rate_1_25: { type: 'boolean', description: '是否额外输出 1.25× 版本（省略按后端默认 true）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const body = compactBody({
        ep,
        subtitles: optBool(a, 'subtitles'),
        cards: optBool(a, 'cards'),
        rate_1_25: optBool(a, 'rate_1_25'),
      })
      const data =
        (await call(`/api/projects/${enc(pid)}/edit/render${qs({ ep })}`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
          aiConfirm: rt.aiConfirm === true,
        })) || {}
      return { ok: true, ...data }
    },
    { timeoutMs: 610000, httpTimeoutMs: 600000 },
  )

  tool(
    'mw_subtitles_get',
    '读取某集字幕文档（cues/style）与版本号；只读。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const data =
        (await call(`/api/projects/${enc(pid)}/subtitles${qs({ ep })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_subtitles_save',
    '整份保存某集字幕文档（PUT /api/projects/{pid}/subtitles?ep=N，body {ep, doc, base_version?}）：cues 按 start 排序、end>start、文本非空；style 含 font/font_size/color/outline/outline_color/position/margin_v/alignment；返回 {doc, version}。ep 默认 1。局部编辑优先 mw_subtitles_ops。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        doc: {
          type: 'object',
          description: '完整字幕文档（schema_version/ep/cues/style）。cue 含 id/start/end/text/speaker',
        },
        base_version: { type: 'number', description: '可选：基于哪个版本保存（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'doc'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const doc = requirePlainObject(a, 'doc')
      const body = compactBody({ ep, doc, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/subtitles${qs({ ep })}`, {
          method: 'PUT',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_subtitles_ops',
    '对某集字幕逐条执行局部操作（POST /api/projects/{pid}/subtitles/ops?ep=N，body {ep, ops, base_version?}）。op：add_cue {start,end,text,speaker?} / update_cue {id,patch:{start?,end?,text?,speaker?}} / delete_cue {id} / split_cue {id,at}（at 在 start/end 内，按比例分字）/ merge_cues {ids:[...]}（连续 cue 按序拼接）/ set_style {style:{...}}（白名单字段）/ replace_cues {cues:[...]}。失败 422 不写半成品。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        ops: { type: 'array', items: { type: 'object' }, description: '操作数组，每项是 {op:"add_cue"|"update_cue"|"delete_cue"|"split_cue"|"merge_cues"|"set_style"|"replace_cues", ...} 对象；字段见工具描述' },
        base_version: { type: 'number', description: '可选：基于哪个版本写入（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'ops'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const ops = requireOps(a)
      const body = compactBody({ ep, ops, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/subtitles/ops${qs({ ep })}`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_subtitles_from_segments',
    '从项目段表/已选 clips 生成某集字幕 cues（POST /api/projects/{pid}/subtitles/from-segments?ep=N，body {ep}）：逐字取自 meta.dialogue 或提示词 <d>，时间按段内字数分配；不得改写台词；返回 {doc, version}。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const data =
        (await call(`/api/projects/${enc(pid)}/subtitles/from-segments${qs({ ep })}`, {
          method: 'POST',
          body: { ep },
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_subtitles_export',
    '导出某集字幕 SRT（GET /api/projects/{pid}/subtitles/export?ep=N）：返回 {srt, count, cues}（UTF-8 LF，块间空行，最后换行）；只读。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const data =
        (await call(`/api/projects/${enc(pid)}/subtitles/export${qs({ ep })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_cards_get',
    '读取某集悬浮卡片文档（canvas/pad/cards）与版本号；只读。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
      },
      required: ['pid'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const data =
        (await call(`/api/projects/${enc(pid)}/cards${qs({ ep })}`, {
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_cards_save',
    '整份保存某集悬浮卡片文档（PUT /api/projects/{pid}/cards?ep=N，body {ep, doc, base_version?}）：canvas [w,h]、pad、cards[]（kind character/scene/text、title/text、start/end、anchor{x,y}、size[w,h]、style、fade、visible）；end>start、text 非空；返回 {doc, version}。ep 默认 1。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        doc: {
          type: 'object',
          description: '完整卡片文档（schema_version/ep/canvas/pad/cards）。card 含 id/kind/title/text/start/end/anchor/size/style/fade/visible',
        },
        base_version: { type: 'number', description: '可选：基于哪个版本保存（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'doc'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const doc = requirePlainObject(a, 'doc')
      const body = compactBody({ ep, doc, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/cards${qs({ ep })}`, {
          method: 'PUT',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  tool(
    'mw_cards_ops',
    '对某集悬浮卡片逐条执行局部操作（POST /api/projects/{pid}/cards/ops?ep=N，body {ep, ops, base_version?}）。op：add_card {kind?, title?, text, start, end, anchor?, size?, style?, fade?, visible?} / update_card {id, patch} / delete_card {id} / set_canvas {canvas?, pad?}。校验：end>start、text 非空、anchor/size 数值、style 白名单；失败 422 不写半成品。',
    {
      type: 'object',
      properties: {
        pid: { type: 'string', description: '项目 id' },
        ep: { type: 'integer', description: '集号（从 1 开始，默认 1）' },
        ops: { type: 'array', items: { type: 'object' }, description: '操作数组，每项是 {op:"add_card"|"update_card"|"delete_card"|"set_canvas", ...} 对象；字段见工具描述' },
        base_version: { type: 'number', description: '可选：基于哪个版本写入（防并发覆盖；版本过期后端 409 E_CONFLICT）' },
      },
      required: ['pid', 'ops'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const pid = requireString(a, 'pid', '项目 id')
      const ep = optEp(a)
      const ops = requireOps(a)
      const body = compactBody({ ep, ops, base_version: optInt(a, 'base_version', { min: 0 }) })
      const data =
        (await call(`/api/projects/${enc(pid)}/cards/ops${qs({ ep })}`, {
          method: 'POST',
          body,
          signal: rt.signal,
          timeoutMs: rt.httpTimeoutMs,
        })) || {}
      return { ok: true, ...data }
    },
  )

  /* ====================================================================== */
  /* 通用兜底：调用任意工坊 /api/ 接口（全平台操作权限）                         */
  /* ====================================================================== */

  tool(
    'mw_api_request',
    '通用兜底：调用任意工坊 /api/ 接口（全平台操作权限）——没有专用 mw_* 工具时用它，例如 /api/runs、/api/assets/{aid}/select、/api/workflows/{wid}/media。method=GET/POST/PUT/PATCH/DELETE；path 必须是以 /api/ 开头的相对路径（禁止 http://、外域、..、反斜杠）；body 为 JSON 对象；timeout_ms 默认 30000。若返回 409 E_AI_CONFIRM_REQUIRED：先向用户说明对象/数量/影响，得到明确“确认授权 AI 执行”后带 ai_confirm:true 重试；未确认时不要传。',
    {
      type: 'object',
      properties: {
        method: { type: 'string', enum: API_METHODS, description: 'HTTP 方法：GET / POST / PUT / PATCH / DELETE' },
        path: { type: 'string', description: '工坊 API 相对路径，必须以 /api/ 开头（如 /api/projects 或 /api/workflows?limit=5）' },
        body: { type: 'object', description: '可选：JSON 请求体（DELETE/GET 也可省略）' },
        timeout_ms: { type: 'integer', description: 'HTTP 超时毫秒（1000–300000，默认 30000；如成片接口可传 300000）' },
        ai_confirm: { type: 'boolean', description: '可选：仅当已向用户说明本次操作的对象/数量/影响，并得到用户明确“确认授权 AI 执行”后传 true；会发送 X-Manju-AI-Confirmed: 1 以通过 E_AI_CONFIRM_REQUIRED。未确认时不要传' },
      },
      required: ['method', 'path'],
      additionalProperties: false,
    },
    async (a, rt) => {
      const method = optEnum(a, 'method', API_METHODS, 'method')
      const path = normalizeApiPath(a)
      const body = optPlainObject(a, 'body')
      const timeoutMs = optInt(a, 'timeout_ms', { min: 1000, max: 300000 }) ?? 30000
      const data = await call(path, {
        method,
        body,
        signal: rt.signal,
        timeoutMs,
        aiConfirm: optBool(a, 'ai_confirm') === true,
      })
      return { ok: true, method, path, data: data === undefined ? null : data }
    },
    { timeoutMs: 310000, httpTimeoutMs: 300000 },
  )

  /* ====================================================================== */
  /* 运行时技能（可选；skills 服务不可用时自动跳过）                            */
  /* ====================================================================== */

  ctx.inject(['skills'], (scope) => {
    let raw
    try {
      raw = readFileSync(SKILL_PATH, 'utf8')
    } catch (error) {
      try {
        scope.logger?.warn?.(`manju-workbench: 读取技能失败（${SKILL_PATH}）：${error && error.message ? error.message : error}`)
      } catch {
        /* 日志失败不影响工具 */
      }
      return
    }
    const { meta, content } = parseSkillFile(raw)
    const skill = {
      name: meta.name || SKILL_NAME,
      description: meta.description || '漫剧工坊：用 mw_* 工具操作本机 8780 工坊（项目/计划/提示词/资产/关键帧/视频/任务/成片/交付/工作流/创作工作台/通用 API）。',
      ...(meta.whenToUse ? { whenToUse: meta.whenToUse } : {}),
      content,
      source: 'runtime',
      path: SKILL_PATH,
      resourceBase: { kind: 'directory', path: path.dirname(SKILL_PATH) },
    }
    try {
      scope.effect(() => scope.skills.register(skill), `manju-workbench: skill ${skill.name}`)
    } catch (error) {
      try {
        scope.logger?.warn?.(`manju-workbench: 注册技能失败：${error && error.message ? error.message : error}`)
      } catch {
        /* 忽略 */
      }
    }
  })

  /* ====================================================================== */
  /* DSH 桥：给工坊「AI 助手」提供 HTTP 路由 + 自动向工坊报到                    */
  /* ====================================================================== */
  ctx.inject(['webServer'], (scope) => {
    const webServer = scope.webServer || (typeof scope.get === 'function' ? scope.get('webServer') : undefined)
    if (!webServer || typeof webServer.register !== 'function') return

    const getService = (serviceName) => {
      try {
        if (typeof scope.get === 'function') {
          const svc = scope.get(serviceName)
          if (svc) return svc
        }
      } catch {
        /* ignore */
      }
      try {
        return scope[serviceName]
      } catch {
        return undefined
      }
    }

    const jsonResponse = (payload, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      })

    const failPayload = (code, message, fix, details) => ({
      ok: false,
      error: {
        code,
        message,
        ...(fix ? { fix } : {}),
        ...(details !== undefined ? { details } : {}),
      },
    })

    const originOf = () => {
      try {
        return String(webServer.getOrigin() || '').replace(/\/+$/, '')
      } catch {
        return ''
      }
    }

    const readJsonBody = async (request) => {
      const text = await request.text()
      if (!text || !text.trim()) return {}
      try {
        const parsed = JSON.parse(text)
        return isPlainObject(parsed) ? parsed : {}
      } catch {
        throw new Error('请求体不是合法 JSON')
      }
    }

    /** 从 DSH 会话事件中提取文本（兼容 assistant/message 与 user/message 形状）。 */
    const textOfEvent = (record) => {
      const ev = record && record.event ? record.event : record
      if (!ev || typeof ev !== 'object') return ''
      const data = isPlainObject(ev.data) ? ev.data : {}
      const msg = isPlainObject(data.message) ? data.message : data
      const blocks = Array.isArray(msg.content) ? msg.content : Array.isArray(msg.blocks) ? msg.blocks : []
      return blocks
        .map((block) => {
          if (typeof block === 'string') return block
          if (isPlainObject(block) && typeof block.text === 'string') {
            // 只取用户可见正文；跳过 reasoning/thinking/tool-call 等块
            if (block.type && block.type !== 'text') return ''
            return block.text
          }
          return ''
        })
        .join('')
    }

    const summarizeRecords = (records) => {
      let reply = ''
      const toolCalls = []
      const eventTypes = []
      for (const record of Array.isArray(records) ? records : []) {
        const ev = record && record.event ? record.event : record
        if (!ev || typeof ev !== 'object') continue
        const type = String(ev.type || '')
        eventTypes.push(type)
        if (type === 'assistant/message') {
          const text = textOfEvent(record).trim()
          if (text) reply = text
        } else if (type === 'tool/call') {
          const data = isPlainObject(ev.data) ? ev.data : {}
          toolCalls.push({ name: String(data.name || 'tool'), arguments: String(data.arguments || '').slice(0, 500) })
        }
      }
      return { reply, toolCalls: toolCalls.slice(-12), eventTypes: eventTypes.slice(-20) }
    }

    const normalizeWaitMs = (value, fallback = 60000) => {
      const num = Number(value)
      if (!Number.isFinite(num)) return fallback
      return Math.max(0, Math.min(120000, Math.round(num)))
    }

    const waitForSession = async (sc, sessionId, { waitMs, afterSeq }) => {
      if (waitMs <= 0) {
        const state = await sc.state({ sessionId }, AbortSignal.timeout(5000))
        let records = []
        try {
          const page = await sc.events({ address: { kind: 'session', sessionId }, maxMessages: 40 }, AbortSignal.timeout(5000))
          records = Array.isArray(page && page.records) ? page.records : []
        } catch {
          /* 事件读取失败不阻塞状态返回 */
        }
        return { reason: state && state.running ? 'timeout' : state && state.pendingInput && state.pendingInput.length ? 'input-required' : 'idle', state: state || {}, output: { records, truncated: false } }
      }
      const req = { sessionId, timeoutMs: waitMs, maxMessages: 40 }
      if (Number.isFinite(Number(afterSeq)) && Number(afterSeq) >= 0) req.afterSeq = Number(afterSeq)
      return sc.wait(req, AbortSignal.timeout(waitMs + 10000))
    }

    const handleChat = async (request, sessionIdFromPath) => {
      const sc = getService('sessionController')
      if (!sc || typeof sc.create !== 'function' || typeof sc.prompt !== 'function') {
        return jsonResponse(
          failPayload('E_DSH_SESSION', 'DSH sessionController 不可用', '确认 DSH profile 已启用 session-controller 并重启 DSH'),
          503,
        )
      }
      let body = {}
      try {
        body = await readJsonBody(request)
      } catch (error) {
        return jsonResponse(failPayload('E_VALIDATION', String(error && error.message ? error.message : error)), 400)
      }
      const message = typeof body.message === 'string' ? body.message.trim() : ''
      let sessionId = sessionIdFromPath || (typeof body.session_id === 'string' ? body.session_id.trim() : '')
      const waitMs = normalizeWaitMs(body.wait_ms, 60000)
      const afterSeqInput = body.after_seq !== undefined ? Number(body.after_seq) : undefined
      let created = false
      let baselineSeq = Number.isFinite(afterSeqInput) && afterSeqInput >= 0 ? afterSeqInput : undefined

      if (!sessionId) {
        if (!message) return jsonResponse(failPayload('E_VALIDATION', '缺少 message'), 422)
        try {
          let createdRes
          const cwd = typeof workspacePath === 'string' && workspacePath ? workspacePath : ''
          try {
            createdRes = await sc.create(cwd ? { cwd } : {})
          } catch {
            createdRes = await sc.create({})
          }
          sessionId = createdRes && createdRes.sessionId ? String(createdRes.sessionId) : ''
          if (!sessionId) throw new Error('sessionController.create 未返回 sessionId')
          created = true
        } catch (error) {
          return jsonResponse(
            failPayload('E_DSH_CREATE', `创建 DSH 会话失败：${error && error.message ? error.message : error}`, '确认 DSH 正在运行且 sessionController 可用'),
            502,
          )
        }
      }

      // 助手会话自动放行工具审批（仅对该会话设置 'never'；用户显式要求「万能助手」）
      try {
        if (typeof sc.resolveAgent === 'function') {
          const resolved = await sc.resolveAgent(sessionId)
          const agent = resolved && resolved.agent
          const approvalService = getService('approval')
          if (agent && approvalService && typeof approvalService.setPolicy === 'function') {
            approvalService.setPolicy(agent, 'never')
          }
        }
      } catch {
        /* 审批服务不可用时保持默认；工具可能需在 DSH 中批准 */
      }

      let modelInfo = null
      if (message) {
        const comfyDataPromise = readComfyDiagnostics()
        // 请求体带 model 时覆盖默认模型；否则沿用 cfg.assistantModel。失败不阻塞助手。
        modelInfo = await selectAssistantModel(sc, sessionId, body.model, cfg)
        let beforeSeq
        try {
          const beforeState = await sc.state({ sessionId }, AbortSignal.timeout(5000))
          if (beforeState && Number.isFinite(Number(beforeState.cursor))) beforeSeq = Number(beforeState.cursor)
        } catch {
          /* ignore */
        }
        baselineSeq = beforeSeq !== undefined ? beforeSeq : baselineSeq
        const context = isPlainObject(body.context) ? body.context : null
        const comfyDiagnosticLine = formatComfyDiagnosticLine(await comfyDataPromise)
        const promptText = [
          '[漫剧工坊 AI 助手]',
          '你是漫剧工坊（Manju Workbench，本机 http://127.0.0.1:8780）的万能 AI 助手。你可以使用 mw_* 工具操作工坊：新建项目、写剧本/提示词、生成资产/关键帧/视频、切换组合、出成片与交付；也可以操作工作流（导入 ComfyUI API JSON / 按 recipe 生成 / 改权重 / 增删改 LoRA / 运行 / 查运行 / 取消）；还可以直接操作创作工作台：无限画布（mw_canvas_get/save/ops 增删节点与连线）、视频剪辑台（mw_edit_get/sources/save/ops 编辑时间线，mw_edit_render 渲染 1x/1.25x 成片）、字幕台（mw_subtitles_get/save/ops/from_segments/export）、悬浮卡片（mw_cards_get/save/ops）；另外可用 mw_api_request 调任意工坊 /api/ 接口（全平台操作权限，path 必须以 /api/ 开头）。',
          '规则：优先调用 mw_* 工具完成用户请求，不要编造执行结果；高风险操作（生成/运行/覆盖/删除）先说明影响并按工具要求传确认参数；用 mw_workflow_generate 生成新工作流后可直接用 mw_workflow_run 运行；创作工作台写操作带 base_version 防并发，mw_edit_render 同步渲染（最长约 600s）前先说明影响；完成后用简洁中文汇报关键结果（项目 id / 工作流 id / run_id / 任务 id / 文件路径 / 错误码）。',
          AI_CONFIRM_RULE,
          '接上段尾帧：若「当前上下文」里出现 video_continuity（enabled=true），表示这些段生成时平台会自动提取上一段选中视频的最后一帧，替换本段首帧（i2va/fl2va）或最优先参考图 <Picture 1>（ref2va）；分析/改写提示词、排查画面连续性或说明生成参数时请按其中的 prompt_effect 对齐 <Picture N> 含义。',
          '排查 ComfyUI / 模型加载 / 显存 / 节点报错：先看下面自动注入的「ComfyUI 诊断」；需要完整控制台日志或更多历史错误时，用 mw_api_request GET /api/comfyui/logs?tail=120&errors=3&history=50（只读）。',
          comfyDiagnosticLine,
          context ? `当前上下文：${JSON.stringify(context)}` : '',
          '',
          '[用户消息]',
          message,
        ]
          .filter((line) => line !== '')
          .join('\n')
        try {
          await sc.prompt(
            {
              requestId: `mw-${randomUUID()}`,
              sessionId,
              mode: 'queue',
              content: [{ type: 'text', text: promptText }],
              clientTimeZone: 'Asia/Shanghai',
            },
            AbortSignal.timeout(15000),
          )
        } catch (error) {
          return jsonResponse(
            failPayload('E_DSH_PROMPT', `提交给 DSH 失败：${error && error.message ? error.message : error}`, '确认会话可用；冷会话可稍后重试 poll'),
            502,
          )
        }
      }

      let waitResult
      try {
        waitResult = await waitForSession(sc, sessionId, { waitMs, afterSeq: baselineSeq })
      } catch (error) {
        return jsonResponse(
          failPayload('E_DSH_WAIT', `等待 DSH 回复失败：${error && error.message ? error.message : error}`, '可在 DSH 中查看该会话；稍后重试 poll'),
          502,
        )
      }

      const state = isPlainObject(waitResult && waitResult.state) ? waitResult.state : {}
      const pendingInput = Array.isArray(state.pendingInput) ? state.pendingInput.map((x) => String(x)) : []
      const records = waitResult && waitResult.output && Array.isArray(waitResult.output.records) ? waitResult.output.records : []
      const summary = summarizeRecords(records)
      const reason = String((waitResult && waitResult.reason) || '')
      let status = 'idle'
      if (pendingInput.length > 0) status = 'input-required'
      else if (reason === 'timeout' || state.running === true) status = 'running'
      else if (reason === 'input-required') status = 'input-required'
      else status = 'idle'
      const cursor = Number.isFinite(Number(state.cursor)) ? Number(state.cursor) : null
      const payload = {
        ok: true,
        session_id: sessionId,
        created,
        status,
        reply: summary.reply,
        pending_input: pendingInput,
        tool_calls: summary.toolCalls,
        reason,
        after_seq: baselineSeq !== undefined ? baselineSeq : null,
        cursor,
        state: {
          active: state.active === true,
          running: state.running === true,
          pendingInput,
          queue: Array.isArray(state.queue) ? state.queue.length : 0,
        },
      }
      if (modelInfo && modelInfo.applied) payload.model = modelInfo.applied
      if (modelInfo && modelInfo.warning) payload.model_warning = modelInfo.warning
      if (body.debug === true) {
        payload.debug = {
          records_count: records.length,
          event_types: summary.eventTypes,
          truncated: Boolean(waitResult && waitResult.output && waitResult.output.truncated),
        }
      }
      return jsonResponse(payload)
    }

    const handle = async (request) => {
      const url = new URL(request.url)
      const pathname = url.pathname
      const method = String(request.method || 'GET').toUpperCase()
      if (pathname === `${BRIDGE_ROUTE}/api/health` && method === 'GET') {
        const sc = getService('sessionController')
        return jsonResponse({
          ok: true,
          service: 'dsh-manju-workbench',
          version: BRIDGE_VERSION,
          assistant: Boolean(sc && typeof sc.create === 'function'),
          origin: originOf(),
          route: BRIDGE_ROUTE,
          workbench_url: baseUrl,
          workspace_path: workspacePath || null,
          capabilities: ['assistant', 'chat', 'model_catalog', 'model_switch', 'canvas', 'edit', 'subtitles', 'cards', `tools:${toolCount}`],
        })
      }
      if (pathname === `${BRIDGE_ROUTE}/api/chat` && method === 'POST') {
        return handleChat(request, '')
      }
      const chatMatch = pathname.match(new RegExp(`^${BRIDGE_ROUTE}/api/chat/([^/]+)(?:/(cancel))?$`))
      if (chatMatch) {
        let sid = ''
        try {
          sid = decodeURIComponent(chatMatch[1])
        } catch {
          sid = chatMatch[1]
        }
        if (chatMatch[2] === 'cancel') {
          if (method !== 'POST') return jsonResponse(failPayload('E_METHOD', '仅支持 POST'), 405)
          const sc = getService('sessionController')
          if (!sc || typeof sc.cancel !== 'function') {
            return jsonResponse(failPayload('E_DSH_SESSION', 'DSH sessionController 不可用'), 503)
          }
          try {
            await sc.cancel({ sessionId: sid })
            return jsonResponse({ ok: true, session_id: sid, cancelled: true })
          } catch (error) {
            return jsonResponse(failPayload('E_DSH_CANCEL', `取消失败：${error && error.message ? error.message : error}`), 502)
          }
        }
        if (method === 'GET' || method === 'POST') {
          return handleChat(request, sid)
        }
        return jsonResponse(failPayload('E_METHOD', '仅支持 GET/POST'), 405)
      }
      return jsonResponse(failPayload('E_NOT_FOUND', `未知路由：${method} ${pathname}`), 404)
    }

    try {
      scope.effect(
        () =>
          webServer.register({
            kind: 'prefix',
            path: BRIDGE_ROUTE,
            auth: 'anonymous',
            resource: handle,
          }),
        'manju-workbench: http bridge',
      )
    } catch (error) {
      try {
        scope.logger?.warn?.(`manju-workbench: 注册 webServer 路由失败：${error && error.message ? error.message : error}`)
      } catch {
        /* ignore */
      }
    }

    // DSH 模型目录：hello 上报给工坊供「切换助手模型」使用；缓存 60s，避免每 10s 心跳都拉目录。
    const MODEL_CATALOG_TTL_MS = 60000
    const MODEL_CATALOG_LIMIT = 300
    let modelCatalog = { at: 0, models: [] }
    let modelCatalogPending = null

    /** 等 promise 最多 ms 毫秒；超时/失败返回 null（不阻塞 hello）。 */
    const settleWithin = (promise, ms) =>
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve(null), ms)
        Promise.resolve(promise).then(
          (value) => {
            clearTimeout(timer)
            resolve(value)
          },
          () => {
            clearTimeout(timer)
            resolve(null)
          },
        )
      })

    const MODEL_REASONING_LOOKUP_LIMIT = 120

    /** 只保留 DSH 可选的思考深度范围（resolveModelInfo 返回的 reasoning）。 */
    const cleanReasoningInfo = (raw) => {
      if (!isPlainObject(raw)) return null
      const efforts = []
      const seen = new Set()
      const rawEfforts = Array.isArray(raw.efforts) ? raw.efforts : []
      for (const item of rawEfforts.slice(0, 20)) {
        if (!isPlainObject(item)) continue
        const id = typeof item.id === 'string' ? item.id.trim() : ''
        if (!id || seen.has(id)) continue
        seen.add(id)
        const effort = { id, name: (typeof item.name === 'string' && item.name.trim()) || id }
        if (typeof item.description === 'string' && item.description.trim()) {
          effort.description = item.description.trim().slice(0, 300)
        }
        efforts.push(effort)
      }
      if (!efforts.length) return null
      const out = { efforts }
      const defaultEffort = typeof raw.defaultEffort === 'string' ? raw.defaultEffort.trim() : ''
      if (defaultEffort && efforts.some((e) => e.id === defaultEffort)) out.defaultEffort = defaultEffort
      return out
    }

    const loadModelCatalog = async () => {
      if (Date.now() - modelCatalog.at < MODEL_CATALOG_TTL_MS) return modelCatalog.models
      if (modelCatalogPending) return modelCatalogPending
      modelCatalogPending = (async () => {
        const models = []
        const seen = new Set()
        try {
          const llm = getService('llm')
          if (llm && typeof llm.listProviders === 'function' && typeof llm.listModels === 'function') {
            const providers = await settleWithin(llm.listProviders(), 2000)
            for (const provider of Array.isArray(providers) ? providers.slice(0, 50) : []) {
              if (models.length >= MODEL_CATALOG_LIMIT) break
              const providerId = provider && typeof provider.id === 'string' ? provider.id.trim() : ''
              if (!providerId) continue
              const listed = await settleWithin(llm.listModels(providerId), 3000)
              for (const item of Array.isArray(listed) ? listed : []) {
                if (models.length >= MODEL_CATALOG_LIMIT) break
                const modelId = item && typeof item.id === 'string' ? item.id.trim() : ''
                if (!modelId) continue
                const key = `${providerId}\u0000${modelId}`
                if (seen.has(key)) continue
                seen.add(key)
                const entry = { provider: providerId, model: modelId }
                const name = typeof item.name === 'string' ? item.name.trim() : ''
                entry.name = name || modelId
                const description = typeof item.description === 'string' ? item.description.trim() : ''
                if (description) entry.description = description.slice(0, 500)
                const providerName = typeof provider.name === 'string' ? provider.name.trim() : ''
                if (providerName) entry.provider_name = providerName
                // DSH 的 listModels 只含基础信息；思考深度范围要问 resolveModelInfo。
                let reasoning = cleanReasoningInfo(item.reasoning)
                if (
                  !reasoning
                  && models.length < MODEL_REASONING_LOOKUP_LIMIT
                  && typeof llm.resolveModelInfo === 'function'
                ) {
                  const info = await settleWithin(llm.resolveModelInfo(providerId, modelId), 1500)
                  reasoning = cleanReasoningInfo(info && info.reasoning)
                }
                if (reasoning) entry.reasoning = reasoning
                models.push(entry)
              }
            }
          }
        } catch {
          /* llm 不可用：模型目录为空 */
        }
        modelCatalog = { at: Date.now(), models }
        return models
      })()
      try {
        return await modelCatalogPending
      } finally {
        modelCatalogPending = null
      }
    }

    /** DSH 全局默认模型（参考值）；服务不可用时为 null。 */
    const currentDshDefaultModel = () => {
      try {
        const service = getService('agentDefaultModel')
        if (service && typeof service.currentSelection === 'function') {
          return normalizeModelSelection(service.currentSelection())
        }
      } catch {
        /* ignore */
      }
      return null
    }

    // 自动向工坊报到（工坊据此显示 DSH 在线、AI 助手可用）；每 10s 重试一次。
    const announce = async () => {
      const origin = originOf()
      if (!origin) return
      try {
        const models = await loadModelCatalog()
        const dshDefault = currentDshDefaultModel()
        const configuredDefault = normalizeModelSelection(cfg.assistantModel)
        const payload = {
          origin,
          route: BRIDGE_ROUTE,
          assistant: true,
          version: BRIDGE_VERSION,
          workbench_url: baseUrl,
          workspace_path: workspacePath || null,
          models,
          // 与未选模型时插件实际使用的一致：cfg.assistantModel 优先，否则跟随 DSH 默认。
          default_model: configuredDefault || dshDefault || null,
        }
        if (dshDefault) payload.dsh_default_model = dshDefault
        const response = await fetch(`${baseUrl}/api/integrations/dsh/hello`, {
          method: 'POST',
          headers: { 'content-type': 'application/json; charset=utf-8' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(3000),
        })
        if (!response.ok) {
          try {
            scope.logger?.warn?.(`manju-workbench: 向工坊报到失败 HTTP ${response.status}`)
          } catch {
            /* ignore */
          }
        }
      } catch {
        /* 工坊未启动/重启中：下个周期再试 */
      }
    }
    try {
      scope.effect(() => {
        void announce()
        const timer = setInterval(() => void announce(), 10000)
        return () => clearInterval(timer)
      }, 'manju-workbench: announce')
    } catch {
      /* ignore */
    }
  })

  /* ====================================================================== */
  /* DSH 桥（轮询收件箱）：DSH Desktop 默认禁止普通浏览器访问 50747，          */
  /* 因此由插件主动轮询工坊 8780 的收件箱，再把助手回合结果回传工坊。            */
  /* 这样无需打开 DSH 的 browserAccess，也无需 token。                          */
  /* ====================================================================== */
  ctx.inject(['sessionController'], (scope) => {
    const sc =
      scope.sessionController || (typeof scope.get === 'function' ? scope.get('sessionController') : undefined)
    if (!sc || typeof sc.create !== 'function' || typeof sc.prompt !== 'function') return
    const getService = (serviceName) => {
      try {
        if (typeof scope.get === 'function') {
          const svc = scope.get(serviceName)
          if (svc) return svc
        }
      } catch {
        /* ignore */
      }
      try {
        return scope[serviceName]
      } catch {
        return undefined
      }
    }
    const approval = getService('approval')
    const active = new Map()
    // Cancellation is tracked per request id, not per session: after a turn is
    // interrupted, a later turn on the same DSH session must run normally.
    // (A session-wide Set here used to make every later turn exit immediately
    // without posting a final result, leaving the workbench "running" forever.)
    const cancelledRequests = new Set()
    // sessionId -> Promise of a cancel request currently being processed, so a
    // new chat/poll on that session waits for sc.cancel() to land first instead
    // of racing its brand-new prompt against the old cancel.
    const pendingCancelOps = new Map()
    const markCancelledRequests = (ids) => {
      for (const id of Array.isArray(ids) ? ids : []) {
        const value = typeof id === 'string' ? id.trim() : ''
        if (value) cancelledRequests.add(value)
      }
    }
    const isRequestCancelled = (requestId) => {
      const value = String(requestId || '')
      return Boolean(value && cancelledRequests.has(value))
    }
    const waitPendingCancel = async (sessionId) => {
      const sid = String(sessionId || '')
      if (!sid) return
      const pending = pendingCancelOps.get(sid)
      if (!pending) return
      try {
        await pending
      } catch {
        /* cancel ack failure must not block the next turn */
      }
    }
    let polling = false

    const postResult = async (payload) => {
      const body = JSON.stringify(payload)
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          const response = await fetch(`${baseUrl}/api/assistant/inbox/result`, {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body,
            signal: AbortSignal.timeout(10000),
          })
          if (response.ok) return true
        } catch {
          /* 工坊重启中，重试 */
        }
        await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)))
      }
      return false
    }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /* ------------------------------------------- 工坊内回答 ask_user_question */
    // A workbench turn can call the blocking ask_user_question tool.  The DSH
    // Web client would normally own that request, but then the workbench (which
    // launched the turn) could not answer it.  For sessions with a live chat/poll
    // request we claim the request first, publish the question to the workbench,
    // and resume the waiter when the user answers there.  Other DSH sessions
    // pass straight through (next()) so their question UI is unchanged.
    const QUESTION_GRACE_MS = 4000
    const pendingQuestionBatches = new Map() // batchId -> waiter entry
    const questionBatchesBySession = new Map() // sessionId -> Set(batchId)
    const questionGraceUntil = new Map() // sessionId -> timestamp after an answer

    const questionForBridge = (raw, index) => {
      if (!isPlainObject(raw)) return null
      const out = {
        id: String(raw.id || `q${index + 1}`),
        question: String(raw.question || ''),
      }
      if (raw.header) out.header = String(raw.header)
      if (raw.detail) out.detail = String(raw.detail)
      if (Array.isArray(raw.options)) {
        out.options = raw.options
          .map((option) => {
            if (!isPlainObject(option)) return null
            const label = String(option.label || '')
            if (!label) return null
            return {
              label,
              ...(option.description ? { description: String(option.description) } : {}),
            }
          })
          .filter(Boolean)
      }
      if (raw.multiSelect === true || raw.multi_select === true) out.multiSelect = true
      if (isPlainObject(raw.intent)) out.intent = raw.intent
      return out.question ? out : null
    }

    const pendingQuestionSnapshots = (sessionId) => {
      const out = []
      for (const entry of pendingQuestionBatches.values()) {
        if (!entry || entry.sessionId !== sessionId) continue
        if (entry.state !== 'pending' && entry.state !== 'continued') continue
        out.push({
          id: entry.batchId,
          session_id: entry.sessionId,
          call_id: entry.callId,
          timed: entry.timed === true,
          questions: entry.questions,
          status: entry.state === 'continued' ? 'continued' : 'pending',
          created_at: entry.createdAt,
        })
      }
      return out.sort((a, b) => String(a.created_at || '').localeCompare(String(b.created_at || '')))
    }

    const hasPendingQuestion = (sessionId) => {
      for (const entry of pendingQuestionBatches.values()) {
        if (entry && entry.sessionId === sessionId && entry.state === 'pending') return true
      }
      return false
    }

    const findActiveTurnRequest = (sessionId) => {
      for (const [requestId, info] of active) {
        if (!info || !sessionId || info.sessionId !== sessionId) continue
        const type = info.type
        if (type && type !== 'chat' && type !== 'poll') continue
        return requestId
      }
      return ''
    }

    const detachQuestionEntry = (entry) => {
      if (!entry || entry.detached) return
      entry.detached = true
      pendingQuestionBatches.delete(entry.batchId)
      const set = questionBatchesBySession.get(entry.sessionId)
      if (set) {
        set.delete(entry.batchId)
        if (!set.size) questionBatchesBySession.delete(entry.sessionId)
      }
      if (entry.signal && entry.onAbort) {
        try {
          entry.signal.removeEventListener('abort', entry.onAbort)
        } catch {
          /* ignore */
        }
      }
    }

    const rejectPendingQuestions = (sessionId, message) => {
      for (const entry of [...pendingQuestionBatches.values()]) {
        if (!entry || entry.settled) continue
        if (sessionId && entry.sessionId !== sessionId) continue
        entry.settled = true
        entry.state = 'closed'
        detachQuestionEntry(entry)
        const reject = entry.reject
        entry.resolve = null
        entry.reject = null
        try {
          if (reject) reject(new Error(message || '问题已取消'))
        } catch {
          /* ignore */
        }
      }
    }

    const notifyPendingQuestions = async (sessionId) => {
      const requestId = findActiveTurnRequest(sessionId)
      if (!requestId) return
      const batches = pendingQuestionSnapshots(sessionId)
      try {
        await postResult({
          request_id: requestId,
          final: false,
          session_id: sessionId,
          status: batches.length ? 'input-required' : 'running',
          reply: '',
          pending_input: batches.length ? ['question'] : [],
          pending_questions: batches,
        })
      } catch {
        /* best effort; the wait loop will publish the same snapshot */
      }
    }

    const handleQuestionRequest = async (request, next) => {
      // Only blocking questions are claimed here.  Timed questions keep their
      // DSH Web / projection answerer so the standalone DSH experience and the
      // continued-reply protocol stay intact.
      if (!request || request.wait !== undefined) return next()
      const agent = request.agent
      const sessionId = String((agent && agent.session && agent.session.id) || (agent && agent.id) || '')
      if (!agent || !sessionId) return next()
      const activeTurn = findActiveTurnRequest(sessionId)
      if (!activeTurn) return next()
      const questions = (Array.isArray(request.questions) ? request.questions : [])
        .map(questionForBridge)
        .filter(Boolean)
      if (!questions.length) return next()

      const batchId = `q_${randomUUID().replace(/-/g, '').slice(0, 16)}`
      const callId = request.wait && request.wait.callId ? String(request.wait.callId) : null
      const entry = {
        batchId,
        sessionId,
        agent,
        callId,
        timed: Boolean(request.wait && request.wait.timed),
        questions,
        state: 'pending',
        createdAt: new Date().toISOString(),
        settled: false,
        detached: false,
        signal: null,
        onAbort: null,
        resolve: null,
        reject: null,
      }
      const answerPromise = new Promise((resolve, reject) => {
        entry.resolve = resolve
        entry.reject = reject
      })
      pendingQuestionBatches.set(batchId, entry)
      let set = questionBatchesBySession.get(sessionId)
      if (!set) {
        set = new Set()
        questionBatchesBySession.set(sessionId, set)
      }
      set.add(batchId)

      const onAbort = () => {
        if (entry.settled) return
        entry.settled = true
        entry.state = 'closed'
        detachQuestionEntry(entry)
        const reject = entry.reject
        entry.resolve = null
        entry.reject = null
        try {
          if (reject) reject(new Error('DSH 已取消这个问题'))
        } catch {
          /* ignore */
        }
      }
      if (request.signal) {
        if (request.signal.aborted) {
          onAbort()
        } else {
          entry.signal = request.signal
          entry.onAbort = onAbort
          request.signal.addEventListener('abort', onAbort, { once: true })
        }
      }
      void notifyPendingQuestions(sessionId)
      try {
        const answer = await answerPromise
        entry.settled = true
        entry.state = 'answered'
        detachQuestionEntry(entry)
        return answer
      } catch (error) {
        detachQuestionEntry(entry)
        throw error
      }
    }

    const handleQuestionAnswer = async (request) => {
      const batchId = String(request.question_id || '')
      const base = {
        request_id: request.id,
        final: true,
        type: 'question_answer',
        session_id: request.session_id || null,
      }
      const fail = async (message) => {
        await postResult({ ...base, result: { ok: false, error: message, question_id: batchId } })
      }
      const entry = pendingQuestionBatches.get(batchId)
      if (!entry || entry.settled || entry.state !== 'pending') {
        await fail('问题已结束或已过期')
        return
      }
      const rawAnswers = Array.isArray(request.answers) ? request.answers : null
      if (!rawAnswers || rawAnswers.length !== entry.questions.length) {
        await fail('回答与问题数量不一致')
        return
      }
      const expected = new Map(entry.questions.map((q) => [q.id, q]))
      const seen = new Set()
      const answers = []
      for (const raw of rawAnswers) {
        if (!isPlainObject(raw)) {
          await fail('回答格式无效')
          return
        }
        const qid = String(raw.id || '')
        const question = expected.get(qid)
        if (!question || seen.has(qid)) {
          await fail('回答包含未知或重复的问题 id')
          return
        }
        seen.add(qid)
        const allowed = new Set((question.options || []).map((option) => option.label))
        const selected = Array.isArray(raw.selected)
          ? raw.selected.filter((label) => typeof label === 'string')
          : []
        if (selected.some((label) => !allowed.has(label))) {
          await fail('回答选择了不存在的选项')
          return
        }
        const custom = typeof raw.custom === 'string' ? raw.custom.trim() : ''
        const normalized = {
          id: qid,
          selected: custom === '' || question.multiSelect === true ? [...new Set(selected)] : [],
        }
        if (custom) normalized.custom = custom
        answers.push(normalized)
      }
      if (seen.size !== entry.questions.length) {
        await fail('缺少部分问题的回答')
        return
      }
      entry.settled = true
      entry.state = 'answered'
      const resolve = entry.resolve
      entry.resolve = null
      entry.reject = null
      detachQuestionEntry(entry)
      questionGraceUntil.set(entry.sessionId, Date.now() + QUESTION_GRACE_MS)
      try {
        if (resolve) resolve({ answers })
      } catch {
        /* ignore */
      }
      await postResult({
        ...base,
        result: { ok: true, question_id: batchId, delivered: 'foreground' },
      })
    }

    // Register first in the answerer waterfall so a workbench-launched turn is
    // answered here instead of by the DSH Web client.  All other sessions call
    // next() synchronously and behave exactly as before.
    if (typeof scope.on === 'function') {
      try {
        scope.on('user-questions/request', handleQuestionRequest, { prepend: true })
      } catch {
        /* older DSH without user-questions: no inline answering, manual DSH fallback remains */
      }
      try {
        scope.effect(
          () => () => {
            rejectPendingQuestions('', '漫剧工坊插件已重载，问题已取消')
          },
          'manju-workbench: pending user questions',
        )
      } catch {
        /* ignore */
      }
    }

    /* --------------------------------------------------- 实时过程（思考/工具） */
    // DSH exposes durable assistant/message + tool/call + tool/result events and
    // an opt-in live assistant stream. We turn those into one ordered process
    // list (reasoning / text / tool) so the workbench can render thinking and
    // every step while the turn is still running, then keep it after the reply.
    const PROCESS_LIMITS = {
      items: 240,
      reasoning: 32000,
      text: 12000,
      arguments: 4000,
      result: 8000,
    }
    let lastProcessTs = 0
    const nextProcessTs = () => {
      const now = Date.now()
      lastProcessTs = now > lastProcessTs ? now : lastProcessTs + 1
      return lastProcessTs
    }
    const clipProcessText = (value, limit) => {
      const text = value == null ? '' : String(value)
      if (text.length <= limit) return text
      return `${text.slice(0, limit)}\n…（已截断 ${text.length - limit} 字）`
    }
    const textOfBlocks = (content, { onlyText = false } = {}) => {
      const blocks = Array.isArray(content) ? content : []
      const parts = []
      for (const block of blocks) {
        if (typeof block === 'string') {
          if (!onlyText) parts.push(block)
          continue
        }
        if (!isPlainObject(block)) continue
        if (onlyText && block.type && block.type !== 'text') continue
        if (typeof block.text === 'string') parts.push(block.text)
      }
      return parts.join('')
    }
    const eventSeq = (record, fallback = 0) => {
      const ev = record && record.event ? record.event : record
      const seq = Number(ev && ev.seq)
      return Number.isFinite(seq) ? seq : fallback
    }
    const sortRecordsBySeq = (records) =>
      (Array.isArray(records) ? records : [])
        .map((record, index) => ({ record, seq: eventSeq(record, index) }))
        .sort((a, b) => a.seq - b.seq)
        .map((x) => x.record)

    class ProcessTracker {
      constructor(onChange) {
        this.onChange = typeof onChange === 'function' ? onChange : () => {}
        this.items = new Map()
        this.order = []
        this.seq = 0
        this.live = null
        this.toolNames = new Map()
      }

      _notify() {
        this.seq += 1
        this.onChange(this)
      }

      _ensure(id, defaults = {}) {
        let item = this.items.get(id)
        if (!item) {
          item = { id, ...defaults }
          this.items.set(id, item)
          this.order.push(id)
          while (this.order.length > PROCESS_LIMITS.items) {
            const drop = this.order.shift()
            this.items.delete(drop)
          }
        }
        return item
      }

      _upsert(id, defaults, patch) {
        const item = this._ensure(id, defaults)
        Object.assign(item, patch)
        return item
      }

      _remove(id) {
        if (!this.items.has(id)) return
        this.items.delete(id)
        this.order = this.order.filter((x) => x !== id)
      }

      _moveItem(oldId, newId) {
        if (!oldId || oldId === newId) return
        const old = this.items.get(oldId)
        if (!old) return
        const existing = this.items.get(newId)
        this.items.delete(oldId)
        const idx = this.order.indexOf(oldId)
        if (idx >= 0) this.order.splice(idx, 1)
        if (existing) {
          for (const [key, value] of Object.entries(old)) {
            if (existing[key] === undefined || existing[key] === '' || existing[key] === null) existing[key] = value
          }
        } else {
          old.id = newId
          this.items.set(newId, old)
          this.order.push(newId)
        }
      }

      snapshot() {
        return this.order.map((id) => ({ ...this.items.get(id) })).filter((item) => item && item.id)
      }

      _markDone(turn, outcome = 'done', { keepToolRunning = false } = {}) {
        for (const item of this.items.values()) {
          if (turn !== undefined && item.turn !== undefined && item.turn !== turn) continue
          if (item.status !== 'streaming' && item.status !== 'running') continue
          if (keepToolRunning && item.kind === 'tool') continue
          if (outcome === 'error' && item.kind === 'tool') item.status = 'error'
          else item.status = 'done'
        }
      }

      _applyLiveChunk(rawChunk) {
        const live = this.live
        if (!live || !isPlainObject(rawChunk)) return
        let chunk = rawChunk
        if (chunk.type === 'chunk' && isPlainObject(chunk.chunk)) chunk = chunk.chunk
        const index = Number.isFinite(Number(chunk.index)) ? Number(chunk.index) : 0
        if (chunk.type === 'block-start') {
          const kind =
            chunk.blockType === 'reasoning' ? 'reasoning'
              : chunk.blockType === 'text' ? 'text'
                : chunk.blockType === 'tool-call' ? 'tool' : ''
          if (!kind) return
          const block = { kind, text: '', callId: '', name: '', args: '', itemId: '' }
          live.blocks.set(index, block)
          if (kind === 'reasoning' || kind === 'text') {
            const id = `${kind === 'reasoning' ? 'r' : 't'}:${live.turn}:${live.step}:${index}`
            block.itemId = id
            this._upsert(id, { kind, text: '', status: 'streaming', turn: live.turn, step: live.step }, {})
          }
          return
        }
        if (chunk.type === 'reasoning-delta' || chunk.type === 'text-delta') {
          const kind = chunk.type === 'reasoning-delta' ? 'reasoning' : 'text'
          let block = live.blocks.get(index)
          if (!block || block.kind !== kind) {
            block = { kind, text: '', callId: '', name: '', args: '', itemId: '' }
            live.blocks.set(index, block)
          }
          if (typeof chunk.text === 'string') block.text += chunk.text
          if (!block.itemId) block.itemId = `${kind === 'reasoning' ? 'r' : 't'}:${live.turn}:${live.step}:${index}`
          this._upsert(block.itemId, { kind, turn: live.turn, step: live.step }, {
            text: clipProcessText(block.text, kind === 'reasoning' ? PROCESS_LIMITS.reasoning : PROCESS_LIMITS.text),
            status: 'streaming',
          })
          return
        }
        if (chunk.type === 'tool-call-delta') {
          let block = live.blocks.get(index)
          if (!block || block.kind !== 'tool') {
            block = { kind: 'tool', text: '', callId: '', name: '', args: '', itemId: '' }
            live.blocks.set(index, block)
          }
          if (typeof chunk.id === 'string' && chunk.id) block.callId = chunk.id
          if (typeof chunk.name === 'string' && chunk.name) block.name = chunk.name
          if (typeof chunk.argumentsDelta === 'string') block.args += chunk.argumentsDelta
          const pendingId = `tool:pending:${live.turn}:${live.step}:${index}`
          const desired = block.callId ? `tool:${block.callId}` : pendingId
          if (block.itemId !== desired) {
            this._moveItem(block.itemId || pendingId, desired)
            block.itemId = desired
          }
          if (block.callId) this.toolNames.set(block.callId, block.name || this.toolNames.get(block.callId) || '')
          this._upsert(desired, { kind: 'tool', turn: live.turn, step: live.step }, {
            name: block.name || '',
            arguments: clipProcessText(block.args, PROCESS_LIMITS.arguments),
            call_id: block.callId || '',
            status: 'running',
          })
          return
        }
        if (chunk.type === 'block-end') {
          const blockData = isPlainObject(chunk.block) ? chunk.block : null
          if (!blockData) return
          if (blockData.type === 'reasoning' || blockData.type === 'text') {
            const kind = blockData.type
            let block = live.blocks.get(index)
            if (!block) {
              block = { kind, text: '', callId: '', name: '', args: '', itemId: '' }
              live.blocks.set(index, block)
            }
            if (typeof blockData.text === 'string') block.text = blockData.text
            const id = `${kind === 'reasoning' ? 'r' : 't'}:${live.turn}:${live.step}:${index}`
            block.itemId = id
            this._upsert(id, { kind, turn: live.turn, step: live.step }, {
              text: clipProcessText(block.text, kind === 'reasoning' ? PROCESS_LIMITS.reasoning : PROCESS_LIMITS.text),
              status: 'done',
            })
            return
          }
          if (blockData.type === 'tool-call') {
            let block = live.blocks.get(index)
            if (!block) {
              block = { kind: 'tool', text: '', callId: '', name: '', args: '', itemId: '' }
              live.blocks.set(index, block)
            }
            if (typeof blockData.id === 'string' && blockData.id) block.callId = blockData.id
            if (typeof blockData.name === 'string' && blockData.name) block.name = blockData.name
            if (typeof blockData.arguments === 'string') block.args = blockData.arguments
            const pendingId = `tool:pending:${live.turn}:${live.step}:${index}`
            const desired = block.callId ? `tool:${block.callId}` : pendingId
            if (block.itemId !== desired) {
              this._moveItem(block.itemId || pendingId, desired)
              block.itemId = desired
            }
            if (block.callId) this.toolNames.set(block.callId, block.name || this.toolNames.get(block.callId) || '')
            this._upsert(desired, { kind: 'tool', turn: live.turn, step: live.step }, {
              name: block.name || '',
              arguments: clipProcessText(block.args, PROCESS_LIMITS.arguments),
              call_id: block.callId || '',
              status: 'running',
            })
          }
        }
      }

      acceptLiveFrame(frame) {
        if (!isPlainObject(frame)) return
        if (frame.type === 'start') {
          this.live = {
            attemptId: String(frame.attemptId || ''),
            turn: Number.isFinite(Number(frame.turn)) ? Number(frame.turn) : 0,
            step: Number.isFinite(Number(frame.step)) ? Number(frame.step) : 0,
            blocks: new Map(),
          }
          this._notify()
          return
        }
        if (frame.type === 'chunk') {
          if (!this.live || this.live.attemptId !== String(frame.attemptId || '')) return
          this._applyLiveChunk(frame.chunk)
          this._notify()
          return
        }
        if (frame.type === 'end') {
          this.live = null
          this._notify()
        }
      }

      restoreAttempt(attempt) {
        if (!isPlainObject(attempt) || !attempt.attemptId) return
        const live = {
          attemptId: String(attempt.attemptId),
          turn: Number.isFinite(Number(attempt.turn)) ? Number(attempt.turn) : 0,
          step: Number.isFinite(Number(attempt.step)) ? Number(attempt.step) : 0,
          blocks: new Map(),
        }
        this.live = live
        const stream = Array.isArray(attempt.stream) ? attempt.stream : []
        for (const record of stream) {
          if (!isPlainObject(record)) continue
          const type = String(record.type || '')
          if (type === 'chunk' && isPlainObject(record.chunk)) {
            this._applyLiveChunk(record.chunk)
          } else if (type === 'reasoning-chunks' && Array.isArray(record.texts)) {
            this._applyLiveChunk({ type: 'block-start', index: record.index, blockType: 'reasoning' })
            for (const text of record.texts) {
              this._applyLiveChunk({ type: 'reasoning-delta', index: record.index, text: String(text || '') })
            }
          } else if (type === 'text-chunks' && Array.isArray(record.texts)) {
            this._applyLiveChunk({ type: 'block-start', index: record.index, blockType: 'text' })
            for (const text of record.texts) {
              this._applyLiveChunk({ type: 'text-delta', index: record.index, text: String(text || '') })
            }
          } else if (type === 'tool-call-chunks' && Array.isArray(record.args)) {
            this._applyLiveChunk({ type: 'block-start', index: record.index, blockType: 'tool-call' })
            record.args.forEach((arg, i) => {
              this._applyLiveChunk({
                type: 'tool-call-delta',
                index: record.index,
                ...(i === 0 ? { id: record.id, name: record.name } : {}),
                argumentsDelta: String(arg || ''),
              })
            })
          }
        }
        this._notify()
      }

      acceptDurableEvent(rawEvent) {
        const ev = rawEvent && rawEvent.event ? rawEvent.event : rawEvent
        if (!isPlainObject(ev)) return
        const data = isPlainObject(ev.data) ? ev.data : {}
        const type = String(ev.type || '')
        if (type === 'assistant/message') {
          const turn = Number.isFinite(Number(data.turn)) ? Number(data.turn) : 0
          const step = Number.isFinite(Number(data.step)) ? Number(data.step) : 0
          const msg = isPlainObject(data.message) ? data.message : {}
          const blocks = Array.isArray(msg.content) ? msg.content : Array.isArray(msg.blocks) ? msg.blocks : []
          // Replace any live-only pending tool items for this step with the
          // canonical call ids carried by the settled assistant message.
          for (const id of [...this.order]) {
            const item = this.items.get(id)
            if (item && item.kind === 'tool' && item.turn === turn && item.step === step && String(id).startsWith('tool:pending:')) {
              this._remove(id)
            }
          }
          blocks.forEach((block, index) => {
            if (!isPlainObject(block)) return
            const blockType = String(block.type || '')
            if (blockType === 'reasoning' || blockType === 'text') {
              const kind = blockType
              const id = `${kind === 'reasoning' ? 'r' : 't'}:${turn}:${step}:${index}`
              this._upsert(id, { kind, turn, step }, {
                text: clipProcessText(block.text || '', kind === 'reasoning' ? PROCESS_LIMITS.reasoning : PROCESS_LIMITS.text),
                status: 'done',
                turn,
                step,
              })
            } else if (blockType === 'tool-call') {
              const callId = String(block.id || '')
              const id = callId ? `tool:${callId}` : `tool:${turn}:${step}:${index}`
              if (callId) this.toolNames.set(callId, String(block.name || this.toolNames.get(callId) || ''))
              const existing = this.items.get(id)
              this._upsert(id, { kind: 'tool', turn, step }, {
                name: String(block.name || ''),
                arguments: clipProcessText(block.arguments || '', PROCESS_LIMITS.arguments),
                call_id: callId,
                turn,
                step,
                status: existing && existing.result != null ? existing.status : 'running',
              })
            }
          })
          if (this.live && this.live.turn === turn && this.live.step === step) this.live = null
          this._notify()
          return
        }
        if (type === 'tool/call') {
          const callId = String(data.callId || '')
          if (!callId) return
          const id = `tool:${callId}`
          const name = String(data.name || '')
          this.toolNames.set(callId, name || this.toolNames.get(callId) || '')
          const existing = this.items.get(id)
          const patch = {
            name: name || existing?.name || '',
            arguments: clipProcessText(data.arguments || '', PROCESS_LIMITS.arguments),
            call_id: callId,
            status: existing && existing.result != null ? existing.status : 'running',
          }
          if (Number.isFinite(Number(data.turn))) patch.turn = Number(data.turn)
          if (Number.isFinite(Number(data.step))) patch.step = Number(data.step)
          this._upsert(id, { kind: 'tool' }, patch)
          this._notify()
          return
        }
        if (type === 'tool/result') {
          const msg = isPlainObject(data.message) ? data.message : {}
          const callId = String(msg.toolCallId || data.callId || '')
          if (!callId) return
          const id = `tool:${callId}`
          const resultText = typeof msg.content === 'string' ? msg.content : textOfBlocks(msg.content)
          const isError = Boolean(msg.isError)
          const patch = {
            name: this.toolNames.get(callId) || this.items.get(id)?.name || '工具',
            call_id: callId,
            result: clipProcessText(resultText, PROCESS_LIMITS.result),
            is_error: isError,
            status: isError ? 'error' : 'done',
          }
          if (Number.isFinite(Number(data.turn))) patch.turn = Number(data.turn)
          if (Number.isFinite(Number(data.step))) patch.step = Number(data.step)
          this._upsert(id, { kind: 'tool' }, patch)
          this._notify()
          return
        }
        if (type === 'turn/end') {
          const turn = Number.isFinite(Number(data.turn)) ? Number(data.turn) : undefined
          const error = isPlainObject(data.reason) && data.reason.kind === 'error'
          this._markDone(turn, error ? 'error' : 'done')
          this.live = null
          this._notify()
        }
      }

      finalize(outcome = 'done', options = {}) {
        this._markDone(undefined, outcome, options)
        this.live = null
        this._notify()
      }
    }

    const createProcessReporter = (request, sessionId) => {
      let stopped = false
      let timer = null
      let posting = false
      let dirty = false
      let lastSeq = -1
      let trackerRef = null
      const flush = async () => {
        if (stopped || posting || !trackerRef) return
        const snapshot = trackerRef.snapshot()
        const seq = trackerRef.seq
        if (!snapshot.length || seq === lastSeq) return
        posting = true
        try {
          const response = await fetch(`${baseUrl}/api/assistant/inbox/progress`, {
            method: 'POST',
            headers: { 'content-type': 'application/json; charset=utf-8' },
            body: JSON.stringify({
              request_id: request.id,
              conversation_id: request.conversation_id,
              session_id: sessionId,
              process: snapshot,
              process_ts: nextProcessTs(),
            }),
            signal: AbortSignal.timeout(8000),
          })
          if (response.ok) lastSeq = seq
        } catch {
          /* 工坊重启/忙时忽略单次进度；最终结果仍会带完整 process */
        } finally {
          posting = false
          if (dirty && !stopped) {
            dirty = false
            schedule()
          }
        }
      }
      const schedule = () => {
        if (stopped) return
        if (posting) {
          dirty = true
          return
        }
        if (timer) return
        timer = setTimeout(() => {
          timer = null
          void flush()
        }, 250)
      }
      const stop = () => {
        stopped = true
        if (timer) {
          clearTimeout(timer)
          timer = null
        }
      }
      return {
        setTracker: (tracker) => {
          trackerRef = tracker
        },
        schedule,
        stop,
      }
    }

    /**
     * Follow the live session for durable events (assistant/message, tool/call,
     * tool/result, turn/end) and opt-in assistant-stream frames (reasoning/text/
     * tool-call deltas). Falls back to wait+events if unsupported.
     */
    const startLiveFollow = (sessionId, tracker, baseline) => {
      if (typeof sc.follow !== 'function') return null
      const controller = new AbortController()
      const state = { active: false, ready: false, stopped: false }
      let failures = 0
      const stop = () => {
        if (state.stopped) return
        state.stopped = true
        state.active = false
        try {
          controller.abort()
        } catch {
          /* ignore */
        }
      }
      const task = (async () => {
        while (!state.stopped) {
          try {
            const stream = sc.follow(
              { address: { kind: 'session', sessionId }, assistantStream: true, maxMessages: 40 },
              controller.signal,
            )
            for await (const frame of stream) {
              if (state.stopped) break
              if (!isPlainObject(frame)) continue
              if (frame.type === 'snapshot') {
                if (!Number.isFinite(baseline.value)) {
                  baseline.value = Number.isFinite(Number(frame.cursor)) ? Number(frame.cursor) : 0
                }
                if (frame.assistantStream && frame.assistantStream.activeAttempt) {
                  tracker.restoreAttempt(frame.assistantStream.activeAttempt)
                }
                for (const record of Array.isArray(frame.records) ? frame.records : []) {
                  const ev = record && record.event ? record.event : record
                  if (!ev) continue
                  const seq = Number(ev.seq)
                  if (!Number.isFinite(seq) || seq > baseline.value) tracker.acceptDurableEvent(ev)
                }
                state.active = true
                state.ready = true
                failures = 0
              } else if (frame.type === 'event') {
                const ev = frame.event || (isPlainObject(frame.data) ? frame.data.event : null)
                if (!ev) continue
                const seq = Number(ev.seq)
                if (!Number.isFinite(seq) || !Number.isFinite(baseline.value) || seq > baseline.value) {
                  tracker.acceptDurableEvent(ev)
                }
              } else if (frame.type === 'assistant-stream') {
                tracker.acceptLiveFrame(frame.frame)
                state.active = true
              }
            }
            if (state.stopped) break
            failures += 1
            if (failures >= 3) break
            await sleep(300)
          } catch {
            if (state.stopped) break
            failures += 1
            if (failures >= 3) break
            await sleep(500)
          }
        }
        state.active = false
        state.ready = false
      })()
      task.catch(() => {})
      return { stop, task, state }
    }

    const textOfEvent = (record) => {
      const ev = record && record.event ? record.event : record
      if (!ev || typeof ev !== 'object') return ''
      const data = isPlainObject(ev.data) ? ev.data : {}
      const msg = isPlainObject(data.message) ? data.message : data
      const blocks = Array.isArray(msg.content) ? msg.content : Array.isArray(msg.blocks) ? msg.blocks : []
      return blocks
        .map((block) => {
          if (typeof block === 'string') return block
          if (isPlainObject(block) && typeof block.text === 'string') {
            if (block.type && block.type !== 'text') return ''
            return block.text
          }
          return ''
        })
        .join('')
    }

    const summarizeRecords = (records) => {
      let reply = ''
      const toolCalls = []
      const eventTypes = []
      for (const record of sortRecordsBySeq(records)) {
        const ev = record && record.event ? record.event : record
        if (!ev || typeof ev !== 'object') continue
        const type = String(ev.type || '')
        eventTypes.push(type)
        if (type === 'assistant/message') {
          const text = textOfEvent(record).trim()
          if (text) reply = text
          const data = isPlainObject(ev.data) ? ev.data : {}
          const msg = isPlainObject(data.message) ? data.message : data
          const blocks = Array.isArray(msg.content) ? msg.content : Array.isArray(msg.blocks) ? msg.blocks : []
          for (const block of blocks) {
            if (isPlainObject(block) && block.type === 'tool-call') {
              toolCalls.push({
                name: String(block.name || 'tool'),
                arguments: String(block.arguments || '').slice(0, 500),
              })
            }
          }
        } else if (type === 'tool/call') {
          const data = isPlainObject(ev.data) ? ev.data : {}
          toolCalls.push({ name: String(data.name || 'tool'), arguments: String(data.arguments || '').slice(0, 500) })
        }
      }
      return { reply, toolCalls: toolCalls.slice(-12), eventTypes: eventTypes.slice(-20) }
    }

    const runWaitLoop = async (request) => {
      const sessionId = String(request.session_id || '')
      const requestId = String(request.id || '')
      if (isRequestCancelled(requestId)) {
        cancelledRequests.delete(requestId)
        return
      }
      if (!sessionId) {
        await postResult({ request_id: request.id, final: true, session_id: null, status: 'error', reply: '', error: '缺少 session_id' })
        return
      }
      let afterSeq = Number.isFinite(Number(request.after_seq)) ? Number(request.after_seq) : undefined
      let feedSeq = afterSeq
      const started = Date.now()
      // DSH is authoritative for whether a turn is still running.  Long
      // production turns routinely exceed five minutes (tools, jobs, subagents),
      // so the old 5-minute cutoff truncated them and left the UI polling stale.
      // Keep waiting while DSH reports running; only guard against a runaway
      // request with a 24-hour ceiling.
      const maxMs = 24 * 60 * 60 * 1000
      const modelExtra = {}
      const selectedModel = normalizeModelSelection(request.model)
      if (selectedModel) modelExtra.model = selectedModel
      if (typeof request.model_warning === 'string' && request.model_warning) modelExtra.model_warning = request.model_warning

      const reporter = createProcessReporter(request, sessionId)
      const tracker = new ProcessTracker(() => reporter.schedule())
      reporter.setTracker(tracker)
      const followBaseline = { value: afterSeq }
      const follow = startLiveFollow(sessionId, tracker, followBaseline)
      const stopFollow = () => {
        if (follow) follow.stop()
      }
      const feedRecentEvents = async () => {
        if (typeof sc.events !== 'function' || !Number.isFinite(feedSeq)) return
        try {
          const page = await sc.events(
            { address: { kind: 'session', sessionId }, maxMessages: 200 },
            AbortSignal.timeout(6000),
          )
          const records = Array.isArray(page && page.records) ? page.records : []
          let maxSeq = feedSeq
          for (const record of sortRecordsBySeq(records)) {
            const ev = record && record.event ? record.event : record
            if (!ev) continue
            const seq = Number(ev.seq)
            if (!Number.isFinite(seq) || seq <= feedSeq) continue
            tracker.acceptDurableEvent(ev)
            if (seq > maxSeq) maxSeq = seq
          }
          feedSeq = maxSeq
        } catch {
          /* fallback only; wait/follow still deliver */
        }
      }
      const finish = async ({ status, reply, pending, cursor, reason, toolCalls, error }) => {
        stopFollow()
        reporter.stop()
        // Pull the durable tail so tool results / final assistant messages that
        // landed just before settlement are included even if follow lagged.
        await feedRecentEvents()
        tracker.finalize(status === 'error' ? 'error' : 'done', {
          keepToolRunning: status === 'input-required',
        })
        const process = tracker.snapshot()
        const payload = {
          request_id: request.id,
          final: true,
          session_id: sessionId,
          status,
          reply: reply || '',
          pending_input: Array.isArray(pending) ? pending : [],
          pending_questions: pendingQuestionSnapshots(sessionId),
          tool_calls: Array.isArray(toolCalls) ? toolCalls : [],
          after_seq: afterSeq !== undefined ? afterSeq : null,
          cursor: cursor ?? null,
          reason: reason || '',
          ...modelExtra,
        }
        if (process.length) {
          payload.process = process
          payload.process_ts = nextProcessTs()
        }
        if (error) payload.error = error
        // A cancel may have landed while we were collecting the tail; the
        // workbench has already settled this turn and marked the request done.
        if (isRequestCancelled(requestId)) return
        await postResult(payload)
      }

      try {
        while (true) {
          if (isRequestCancelled(requestId)) {
            stopFollow()
            reporter.stop()
            return
          }
          let waitResult
          try {
            const waitReq = { sessionId, timeoutMs: 2000, maxMessages: 60 }
            if (afterSeq !== undefined && afterSeq >= 0) waitReq.afterSeq = afterSeq
            waitResult = await sc.wait(waitReq, AbortSignal.timeout(15000))
          } catch (error) {
            if (isRequestCancelled(requestId)) {
              stopFollow()
              reporter.stop()
              return
            }
            await finish({
              status: 'error',
              reply: '',
              pending: [],
              cursor: null,
              reason: 'wait-error',
              toolCalls: [],
              error: `DSH 等待失败：${error && error.message ? error.message : error}`,
            })
            return
          }
          if (isRequestCancelled(requestId)) {
            stopFollow()
            reporter.stop()
            return
          }
          const state = isPlainObject(waitResult && waitResult.state) ? waitResult.state : {}
          const pending = Array.isArray(state.pendingInput) ? state.pendingInput.map((x) => String(x)) : []
          const records = waitResult && waitResult.output && Array.isArray(waitResult.output.records) ? waitResult.output.records : []
          const ordered = sortRecordsBySeq(records)
          const summary = summarizeRecords(ordered)
          for (const record of ordered) {
            const ev = record && record.event ? record.event : record
            if (ev) tracker.acceptDurableEvent(ev)
          }
          if (!follow || !follow.state.ready) await feedRecentEvents()
          const reason = String((waitResult && waitResult.reason) || '')
          let status = 'idle'
          if (pending.length > 0) status = 'input-required'
          else if (reason === 'timeout' || state.running === true) status = 'running'
          else if (reason === 'input-required') status = 'input-required'
          else status = 'idle'
          const cursor = Number.isFinite(Number(state.cursor)) ? Number(state.cursor) : null
          if (cursor !== null && (afterSeq === undefined || cursor >= afterSeq)) afterSeq = cursor
          const timedOut = Date.now() - started > maxMs
          // A blocking ask_user_question is still owned by our waiter even if
          // the DSH wait reports input-required (or briefly idle).  Keep the
          // workbench request alive until the user answers; otherwise the
          // plugin would abandon the question and the workbench card would have
          // no live consumer to receive the reply.  A short grace window after
          // an answer bridges the moment before DSH clears its pendingInput.
          const ownQuestionPending = hasPendingQuestion(sessionId)
          const questionGrace = (questionGraceUntil.get(sessionId) || 0) > Date.now()
          const waitingForQuestion = ownQuestionPending || (status === 'input-required' && questionGrace)
          let effectiveStatus = status
          if (ownQuestionPending && status !== 'error') effectiveStatus = 'input-required'
          const effectivePending = ownQuestionPending && !pending.includes('question')
            ? [...pending, 'question']
            : pending
          const final = (effectiveStatus !== 'running' && !waitingForQuestion) || timedOut
          if (final) {
            const reply = effectiveStatus === 'running' ? '' : summary.reply
            await finish({
              status: effectiveStatus,
              reply,
              pending: effectivePending,
              cursor,
              reason,
              toolCalls: summary.toolCalls,
              error: effectiveStatus === 'error' ? (summary.reply || 'DSH 助手返回错误') : undefined,
            })
            return
          }
          const process = tracker.snapshot()
          const payload = {
            request_id: request.id,
            final: false,
            session_id: sessionId,
            status: effectiveStatus,
            // Running status keeps content empty so intermediate assistant text
            // lives in the process timeline instead of looking like a final answer.
            reply: effectiveStatus === 'input-required' ? summary.reply : '',
            pending_input: effectivePending,
            pending_questions: pendingQuestionSnapshots(sessionId),
            tool_calls: summary.toolCalls,
            after_seq: afterSeq !== undefined ? afterSeq : null,
            cursor,
            reason,
            ...modelExtra,
          }
          if (process.length) {
            payload.process = process
            payload.process_ts = nextProcessTs()
          }
          if (isRequestCancelled(requestId)) {
            stopFollow()
            reporter.stop()
            return
          }
          await postResult(payload)
          await sleep(300)
        }
      } finally {
        stopFollow()
        reporter.stop()
        cancelledRequests.delete(requestId)
      }
    }

    const handleChat = async (request) => {
      const requestId = String(request.id || '')
      if (isRequestCancelled(requestId)) {
        cancelledRequests.delete(requestId)
        return
      }
      let sessionId = typeof request.session_id === 'string' ? request.session_id : ''
      let baseline = Number.isFinite(Number(request.after_seq)) ? Number(request.after_seq) : undefined
      const comfyDataPromise = readComfyDiagnostics()
      try {
        // If a cancel for this session is still being processed, let it land
        // first so it cannot race and kill the brand-new prompt below.
        if (sessionId) await waitPendingCancel(sessionId)
        if (isRequestCancelled(requestId)) {
          cancelledRequests.delete(requestId)
          return
        }
        if (!sessionId) {
          let createdRes
          try {
            createdRes = await sc.create(workspacePath ? { cwd: workspacePath } : {})
          } catch {
            createdRes = await sc.create({})
          }
          sessionId = createdRes && createdRes.sessionId ? String(createdRes.sessionId) : ''
          if (!sessionId) throw new Error('sessionController.create 未返回 sessionId')
        }
        if (active.has(request.id)) active.set(request.id, { ...(active.get(request.id) || {}), sessionId })
        await waitPendingCancel(sessionId)
        if (isRequestCancelled(requestId)) {
          cancelledRequests.delete(requestId)
          return
        }
        try {
          if (typeof sc.resolveAgent === 'function') {
            const resolved = await sc.resolveAgent(sessionId)
            const agent = resolved && resolved.agent
            if (agent && approval && typeof approval.setPolicy === 'function') approval.setPolicy(agent, 'never')
          }
        } catch {
          /* ignore */
        }
        // 工坊请求带 model 时覆盖默认模型；否则沿用 cfg.assistantModel。失败不阻塞助手。
        let modelInfo = { applied: null, warning: null }
        try {
          modelInfo = await selectAssistantModel(sc, sessionId, request.model, cfg)
        } catch {
          /* 模型切换失败时沿用会话默认模型；不阻塞助手 */
        }
        try {
          const beforeState = await sc.state({ sessionId }, AbortSignal.timeout(5000))
          if (beforeState && Number.isFinite(Number(beforeState.cursor))) baseline = Number(beforeState.cursor)
        } catch {
          /* ignore */
        }
        const contextText = isPlainObject(request.context) ? JSON.stringify(request.context) : ''
        const comfyDiagnosticLine = formatComfyDiagnosticLine(await comfyDataPromise)
        const promptText = [
          '[漫剧工坊 AI 助手]',
          '你是漫剧工坊（Manju Workbench，本机 http://127.0.0.1:8780）的万能 AI 助手。你可以使用 mw_* 工具操作工坊：新建项目、写剧本/提示词、生成资产/关键帧/视频、切换组合、出成片与交付；也可以操作工作流（导入 ComfyUI API JSON / 按 recipe 生成 / 改权重 / 增删改 LoRA / 运行 / 查运行 / 取消）；还可以直接操作创作工作台：无限画布（mw_canvas_get/save/ops 增删节点与连线）、视频剪辑台（mw_edit_get/sources/save/ops 编辑时间线，mw_edit_render 渲染 1x/1.25x 成片）、字幕台（mw_subtitles_get/save/ops/from_segments/export）、悬浮卡片（mw_cards_get/save/ops）；另外可用 mw_api_request 调任意工坊 /api/ 接口（全平台操作权限，path 必须以 /api/ 开头）。',
          '规则：优先调用 mw_* 工具完成用户请求，不要编造执行结果；高风险操作（生成/运行/覆盖/删除）先说明影响并按工具要求传确认参数；用 mw_workflow_generate 生成新工作流后可直接用 mw_workflow_run 运行；创作工作台写操作带 base_version 防并发，mw_edit_render 同步渲染（最长约 600s）前先说明影响；完成后用简洁中文汇报关键结果（项目 id / 工作流 id / run_id / 任务 id / 文件路径 / 错误码）。',
          AI_CONFIRM_RULE,
          '接上段尾帧：若「当前上下文」里出现 video_continuity（enabled=true），表示这些段生成时平台会自动提取上一段选中视频的最后一帧，替换本段首帧（i2va/fl2va）或最优先参考图 <Picture 1>（ref2va）；分析/改写提示词、排查画面连续性或说明生成参数时请按其中的 prompt_effect 对齐 <Picture N> 含义。',
          '排查 ComfyUI / 模型加载 / 显存 / 节点报错：先看下面自动注入的「ComfyUI 诊断」；需要完整控制台日志或更多历史错误时，用 mw_api_request GET /api/comfyui/logs?tail=120&errors=3&history=50（只读）。',
          comfyDiagnosticLine,
          contextText ? `当前上下文：${contextText}` : '',
          '',
          '[用户消息]',
          String(request.message || ''),
        ]
          .filter((line) => line !== '')
          .join('\n')
        if (isRequestCancelled(requestId)) {
          cancelledRequests.delete(requestId)
          return
        }
        await sc.prompt(
          {
            requestId: `mw-${request.id}`,
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
            clientTimeZone: 'Asia/Shanghai',
          },
          AbortSignal.timeout(15000),
        )
        await postResult({
          request_id: request.id,
          final: false,
          session_id: sessionId,
          status: 'running',
          reply: '',
          pending_input: [],
          after_seq: baseline !== undefined ? baseline : null,
          cursor: null,
          ...(modelInfo.applied ? { model: modelInfo.applied } : {}),
          ...(modelInfo.warning ? { model_warning: modelInfo.warning } : {}),
        })
        await runWaitLoop({
          ...request,
          session_id: sessionId,
          after_seq: baseline,
          model: modelInfo.applied || undefined,
          model_warning: modelInfo.warning || undefined,
        })
      } catch (error) {
        if (isRequestCancelled(requestId)) {
          cancelledRequests.delete(requestId)
          return
        }
        await postResult({
          request_id: request.id,
          final: true,
          session_id: sessionId || null,
          status: 'error',
          reply: '',
          error: `DSH 助手失败：${error && error.message ? error.message : error}`,
        })
      }
    }

    const handleHealth = async (request) => {
      // Programmatic round-trip probe for GET/POST /api/health/check.  It must
      // never call the DSH session controller, submit a prompt or create a
      // conversation: the status check is self-contained and leaves no chat
      // history behind.
      await postResult({
        request_id: request.id,
        final: true,
        type: 'health',
        result: {
          ok: true,
          service: 'dsh-manju-workbench',
          version: BRIDGE_VERSION,
          route: BRIDGE_ROUTE,
          workbench_url: baseUrl,
          poll_ts: Date.now(),
          session_controller: Boolean(sc),
          auth: 'none',
          note: 'programmatic probe; no AI turn and no DSH session created',
        },
      })
    }

    /* ------------------------------------------- DSH 会话历史读取（工坊 AI 助手同步） */
    const DSH_WORKBENCH_PREFIX = '[漫剧工坊 AI 助手]'
    const DSH_USER_MARKER = '[用户消息]'
    const dshIsoFromMs = (ms) => {
      const n = Number(ms)
      if (!Number.isFinite(n) || n <= 0) return new Date().toISOString()
      try {
        return new Date(n).toISOString()
      } catch {
        return new Date().toISOString()
      }
    }
    /** 去掉工坊发给 DSH 的固定前缀，取回用户原始消息（兼容新旧 prompt）。 */
    const stripWorkbenchPrompt = (text) => {
      const raw = String(text || '').trim()
      if (!raw.startsWith(DSH_WORKBENCH_PREFIX)) return raw
      const marker = `\n${DSH_USER_MARKER}\n`
      const idx = raw.indexOf(marker)
      if (idx >= 0) return raw.slice(idx + marker.length).trim()
      const lines = raw.split('\n')
      const prefixes = [
        DSH_WORKBENCH_PREFIX,
        '你是漫剧工坊',
        '规则：优先调用',
        'AI 授权规则：',
        '排查 ComfyUI',
        'ComfyUI 诊断（自动注入）：',
        '当前上下文：',
      ]
      let i = 0
      while (i < lines.length && prefixes.some((p) => lines[i].startsWith(p))) i += 1
      return lines.slice(i).join('\n').trim()
    }
    /** 把 DSH 事件流还原成按 turn 分组的历史（只保留真实用户消息与最终可见回复）。 */
    const extractDshTurns = (records) => {
      const sorted = sortRecordsBySeq(records)
      const turns = []
      let cur = null
      const normalizeTurnNo = (value) => {
        if (value === null || value === undefined || value === '') return null
        const n = Number(value)
        return Number.isFinite(n) ? n : null
      }
      const ensureTurn = (turnNo, ts) => {
        const n = normalizeTurnNo(turnNo)
        if (!cur || (n !== null && cur.turn !== null && n !== cur.turn)) {
          cur = { turn: n, startedAt: ts ?? null, endedAt: null, endReason: '', users: [], assistants: [], open: true }
          turns.push(cur)
        } else if (n !== null && cur.turn === null) {
          cur.turn = n
        }
        return cur
      }
      for (const record of sorted) {
        const ev = record && record.event ? record.event : record
        if (!ev || typeof ev !== 'object') continue
        const type = String(ev.type || '')
        const data = isPlainObject(ev.data) ? ev.data : {}
        if (type === 'turn/start') {
          const n = normalizeTurnNo(data.turn)
          cur = { turn: n, startedAt: ev.time ?? null, endedAt: null, endReason: '', users: [], assistants: [], open: true }
          turns.push(cur)
          continue
        }
        if (type === 'user/message') {
          const sourceKind = String((data.source && data.source.kind) || '')
          if (sourceKind !== 'user') continue
          const rawText = textOfEvent(record).trim()
          if (!rawText) continue
          const turnNo = normalizeTurnNo(data.turn)
          const t = ensureTurn(turnNo, ev.time)
          const wrapped = rawText.startsWith(DSH_WORKBENCH_PREFIX)
          t.users.push({
            text: wrapped ? stripWorkbenchPrompt(rawText) : rawText,
            ts: dshIsoFromMs(ev.time),
            seq: Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : null,
            wrapped,
          })
          continue
        }
        if (type === 'assistant/message') {
          const text = textOfEvent(record).trim()
          if (!text) continue
          const turnNo = normalizeTurnNo(data.turn)
          const t = ensureTurn(turnNo, ev.time)
          t.assistants.push({
            text,
            ts: dshIsoFromMs(ev.time),
            seq: Number.isFinite(Number(ev.seq)) ? Number(ev.seq) : null,
            step: Number.isFinite(Number(data.step)) ? Number(data.step) : 0,
          })
          continue
        }
        if (type === 'turn/end') {
          const turnNo = normalizeTurnNo(data.turn)
          let target = cur
          if (!target || (turnNo !== null && target.turn !== null && target.turn !== turnNo)) {
            target = turns.find((t) => t.open && (turnNo === null || t.turn === turnNo)) || null
          }
          if (target) {
            target.open = false
            target.endedAt = ev.time ?? null
            target.endReason = String((data.reason && data.reason.kind) || '')
          }
          cur = null
        }
      }
      const out = []
      for (const t of turns) {
        const assistant = t.assistants.length ? t.assistants[t.assistants.length - 1] : null
        if (!t.users.length && !assistant) continue
        out.push({
          turn: t.turn,
          open: Boolean(t.open),
          end_reason: t.endReason || '',
          started_at: t.startedAt ? dshIsoFromMs(t.startedAt) : null,
          ended_at: t.endedAt ? dshIsoFromMs(t.endedAt) : null,
          users: t.users,
          assistant: assistant
            ? { text: assistant.text, ts: assistant.ts, seq: assistant.seq, step: assistant.step }
            : null,
        })
      }
      return out
    }
    /** 读取 DSH 会话事件（自动向前翻页，尽量拿到完整历史）。 */
    const fetchSessionRecords = async (sessionController, sessionId, { maxMessages = 1000 } = {}) => {
      const pageSize = Math.max(50, Math.min(Number(maxMessages) || 1000, 3000))
      const address = { kind: 'session', sessionId }
      let page = await sessionController.events({ address, maxMessages: pageSize }, AbortSignal.timeout(15000))
      let records = Array.isArray(page && page.records) ? page.records.slice() : []
      let hasMore = Boolean(page && page.hasMore)
      let cursor = Number.isFinite(Number(page && page.cursor)) ? Number(page.cursor) : null
      let guard = 0
      while (hasMore && guard < 8) {
        const seqs = records
          .map((r) => Number((r && r.event ? r.event : r).seq))
          .filter((n) => Number.isFinite(n))
        if (!seqs.length) break
        const first = Math.min(...seqs)
        if (!Number.isFinite(first) || first <= 0) break
        let older
        try {
          older = await sessionController.events({ address, beforeSeq: first, maxMessages: pageSize }, AbortSignal.timeout(15000))
        } catch {
          break
        }
        const olderRecords = Array.isArray(older && older.records) ? older.records : []
        if (!olderRecords.length) break
        records = olderRecords.concat(records)
        hasMore = Boolean(older && older.hasMore)
        guard += 1
      }
      const bySeq = new Map()
      for (const r of records) {
        const ev = r && r.event ? r.event : r
        const seq = Number(ev && ev.seq)
        if (Number.isFinite(seq)) bySeq.set(seq, r)
        else bySeq.set(`n-${bySeq.size}`, r)
      }
      const ordered = [...bySeq.entries()]
        .sort((a, b) => {
          const sa = Number((a[1] && a[1].event ? a[1].event : a[1]).seq)
          const sb = Number((b[1] && b[1].event ? b[1].event : b[1]).seq)
          return (Number.isFinite(sa) ? sa : 0) - (Number.isFinite(sb) ? sb : 0)
        })
        .map((x) => x[1])
      return { records: ordered, hasMore, cursor }
    }
    const sessionTitleFromItem = (item) => {
      if (!isPlainObject(item)) return ''
      const proj = isPlainObject(item.projections) ? item.projections : {}
      const vals = isPlainObject(proj.values) ? proj.values : proj
      const candidates = [
        vals && vals.title,
        vals && vals.titleSnapshot && vals.titleSnapshot.title,
        item.title,
        item.name,
      ]
      for (const c of candidates) {
        if (typeof c === 'string' && c.trim()) return c.trim()
      }
      return ''
    }
    const getSessionTitle = async (sessionController, sessionId) => {
      try {
        if (typeof sessionController.projections === 'function') {
          const proj = await sessionController.projections({ sessionId }, AbortSignal.timeout(5000))
          const vals = isPlainObject(proj && proj.values) ? proj.values : {}
          const t = vals.title || (vals.titleSnapshot && vals.titleSnapshot.title)
          if (typeof t === 'string' && t.trim()) return t.trim()
        }
      } catch {
        /* fall through */
      }
      try {
        if (typeof sessionController.list === 'function') {
          const listed = await sessionController.list({}, AbortSignal.timeout(5000))
          const items = Array.isArray(listed && listed.items) ? listed.items : []
          const hit = items.find((x) => x && String(x.sessionId || '') === String(sessionId))
          return sessionTitleFromItem(hit)
        }
      } catch {
        /* ignore */
      }
      return ''
    }
    const handleDshHistory = async (request) => {
      const sessionId = String(request.session_id || '')
      const fail = async (message) => {
        await postResult({
          request_id: request.id,
          final: true,
          type: 'dsh_history',
          result: { ok: false, error: message },
        })
      }
      const sessionController = getService('sessionController')
      if (!sessionController || typeof sessionController.events !== 'function') {
        return fail('DSH sessionController 不可用（无法读取会话历史）')
      }
      if (!sessionId) return fail('缺少 session_id')
      try {
        const maxMessages = Number.isFinite(Number(request.max_messages)) ? Number(request.max_messages) : 1000
        const { records, hasMore, cursor } = await fetchSessionRecords(sessionController, sessionId, { maxMessages })
        let state = null
        try {
          state = await sessionController.state({ sessionId }, AbortSignal.timeout(8000))
        } catch {
          /* state 读取失败时仍返回历史 */
        }
        const turns = extractDshTurns(records)
        const pendingInput = Array.isArray(state && state.pendingInput)
          ? state.pendingInput.map((x) => String(x))
          : []
        const title = await getSessionTitle(sessionController, sessionId)
        const stateCursor = Number.isFinite(Number(state && state.cursor)) ? Number(state.cursor) : null
        await postResult({
          request_id: request.id,
          final: true,
          type: 'dsh_history',
          result: {
            ok: true,
            session_id: sessionId,
            title,
            turns,
            running: Boolean(state && state.running),
            pending_input: pendingInput,
            cursor: stateCursor !== null ? stateCursor : cursor,
            records_count: records.length,
            has_more: Boolean(hasMore),
            state: {
              active: Boolean(state && state.active),
              running: Boolean(state && state.running),
              pendingInput,
              cursor: stateCursor,
            },
          },
        })
      } catch (error) {
        await fail(`读取 DSH 历史失败：${error && error.message ? error.message : error}`)
      }
    }
    const handleDshSessions = async (request) => {
      const sessionController = getService('sessionController')
      const fail = async (message) => {
        await postResult({
          request_id: request.id,
          final: true,
          type: 'dsh_sessions',
          result: { ok: false, error: message },
        })
      }
      if (!sessionController || typeof sessionController.list !== 'function') {
        return fail('DSH sessionController.list 不可用')
      }
      try {
        const listed = await sessionController.list({}, AbortSignal.timeout(10000))
        const items = Array.isArray(listed && listed.items) ? listed.items : []
        const sessions = items
          .map((item) => {
            const sid = String((item && item.sessionId) || '').trim()
            if (!sid) return null
            return {
              session_id: sid,
              title: sessionTitleFromItem(item),
              updated_at_ms: Number.isFinite(Number(item && item.updatedAt)) ? Number(item.updatedAt) : 0,
              running: Boolean(item && item.running),
              blank: Boolean(item && item.blank),
              cwd: typeof (item && item.cwd) === 'string' ? item.cwd : '',
              parent_session_id: item && item.parentSessionId ? String(item.parentSessionId) : null,
              origin: item && item.origin ? String(item.origin) : null,
              agent_available: !(item && item.agentAvailable === false),
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.updated_at_ms - a.updated_at_ms)
        await postResult({
          request_id: request.id,
          final: true,
          type: 'dsh_sessions',
          result: { ok: true, sessions },
        })
      } catch (error) {
        await fail(`读取 DSH 会话列表失败：${error && error.message ? error.message : error}`)
      }
    }

    const handlePoll = async (request) => {
      const requestId = String(request.id || '')
      if (isRequestCancelled(requestId)) {
        cancelledRequests.delete(requestId)
        return
      }
      const sid = String(request.session_id || '')
      if (!sid) {
        await postResult({ request_id: request.id, final: true, session_id: null, status: 'idle', reply: '' })
        return
      }
      await waitPendingCancel(sid)
      if (isRequestCancelled(requestId)) {
        cancelledRequests.delete(requestId)
        return
      }
      await runWaitLoop(request)
    }

    const handleCancel = async (request) => {
      const sid = String(request.session_id || '')
      const ids = []
      if (Array.isArray(request.cancelled_request_ids)) ids.push(...request.cancelled_request_ids)
      if (request.target_request_id) ids.push(String(request.target_request_id))
      if (!ids.length && sid) {
        // Legacy cancel request without target ids: stop every in-flight request
        // currently known to belong to this session.
        for (const [rid, info] of active) {
          if (info && typeof info === 'object' && info.sessionId === sid) ids.push(rid)
        }
      }
      markCancelledRequests(ids)
      if (sid) rejectPendingQuestions(sid, '用户已停止任务，问题已取消')
      const run = (async () => {
        if (sid) {
          try {
            // Never let a hung sessionController.cancel() block the cancel ack
            // (and therefore every later turn on this session).
            await Promise.race([
              Promise.resolve(sc.cancel({ sessionId: sid })),
              new Promise((_, reject) => setTimeout(() => reject(new Error('cancel timeout')), 4000)),
            ])
          } catch {
            /* ignore cancel timeout/error; the turn is already settled locally */
          }
        }
        await postResult({
          request_id: request.id,
          final: true,
          session_id: request.session_id || null,
          status: 'idle',
          reply: '（已停止）',
          pending_input: [],
          cancelled: true,
          cancelled_request_ids: ids,
        })
      })()
      if (sid) {
        pendingCancelOps.set(sid, run)
        run.finally(() => {
          if (pendingCancelOps.get(sid) === run) pendingCancelOps.delete(sid)
        })
      }
      await run
    }

    const pollInbox = async () => {
      if (polling) return
      polling = true
      try {
        const response = await fetch(`${baseUrl}/api/assistant/inbox`, {
          headers: { accept: 'application/json' },
          signal: AbortSignal.timeout(4000),
        })
        if (!response.ok) return
        const payload = await response.json()
        const data = isPlainObject(payload) && isPlainObject(payload.data) ? payload.data : payload
        const requests = Array.isArray(data && data.requests) ? data.requests : []
        for (const request of requests) {
          if (!request || !request.id || active.has(request.id)) continue
          const requestType = String(request.type || 'chat')
          active.set(request.id, {
            sessionId: typeof request.session_id === 'string' ? request.session_id : '',
            type: requestType,
          })
          const type = requestType
          const task =
            type === 'health'
              ? handleHealth(request)
              : type === 'dsh_history'
                ? handleDshHistory(request)
                : type === 'dsh_sessions'
                  ? handleDshSessions(request)
                  : type === 'chat'
                    ? handleChat(request)
                    : type === 'cancel'
                      ? handleCancel(request)
                      : type === 'question_answer'
                        ? handleQuestionAnswer(request)
                        : handlePoll(request)
          Promise.resolve(task).finally(() => {
            active.delete(request.id)
          })
        }
      } catch {
        /* 工坊未启动/重启中：下个周期再试 */
      } finally {
        polling = false
      }
    }

    try {
      scope.effect(() => {
        void pollInbox()
        const timer = setInterval(() => void pollInbox(), 1000)
        return () => clearInterval(timer)
      }, 'manju-workbench: inbox poll')
    } catch {
      /* ignore */
    }
  })
}
