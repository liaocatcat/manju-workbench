#!/usr/bin/env node
/**
 * dsh-manju-workbench 测试（零依赖，Node 24 内置 fetch/Response）。
 *
 * 用法（在 dsh-plugin 目录或任意目录）：
 *   node test/mock-ctx.test.mjs                         # 仅 mock（不访问网络，离线可跑）
 *   node test/mock-ctx.test.mjs --real                  # + 真实 8780 只读冒烟（不可达时自动跳过）
 *   node test/mock-ctx.test.mjs --real --report out.json # 可选：把结果写入指定报告文件
 *
 * 环境变量：
 *   MANJU_WB_URL  工坊地址（默认 http://127.0.0.1:8780）
 *   MANJU_WB_DIR  工坊仓库目录（默认本插件目录的 ..；仅用于 mock 的 workspacePath 展示值）
 *
 * 覆盖：
 *   A. 包清单/文件/技能/静态约束（零依赖、无 token、Host-only、engines.dsh、license）
 *   B. mock ctx：60 个 mw_* 工具注册、参数 schema、output.schema/render、技能注册
 *   C. mock fetch：每个工具的 method/path/query/body 映射（parity）、精简摘要、full 模式
 *   D. 错误映射：409/422/404/401/500/非 JSON/网络/超时/取消，参数校验与确认守卫
 *   E. 真实 8780（--real）：只读冒烟；不创建项目、不调用生成/成片/渲染/写入接口
 *   F. DSH 桥：hello 上报模型目录/默认模型；chat 的 model 覆盖与失败不阻塞
 *   G/H. DSH 桥：中断后继续对话、DSH 历史与会话列表
 *
 * 公开版说明：真实 8780 测试只做只读检查；如 8780 未启动会 clean skip（退出码 0）。
 * 需要写入验证时，请在工坊页面或通过显式工具调用自行操作，不要依赖本测试脚本。
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply, inject as pluginInject, name as pluginName } from '../lib/index.js'

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(TEST_DIR, '..')
const FLAGS = new Set(process.argv.slice(2))
const REAL = FLAGS.has('--real')
const REPORT_INDEX = process.argv.indexOf('--report')
const REPORT_PATH = REPORT_INDEX > 0 ? path.resolve(process.argv[REPORT_INDEX + 1]) : null

const WORKBENCH_URL = (process.env.MANJU_WB_URL || 'http://127.0.0.1:8780').replace(/\/+$/, '')
const WORKBENCH_DIR = process.env.MANJU_WB_DIR ? path.resolve(process.env.MANJU_WB_DIR) : path.resolve(PKG_DIR, '..')

const EXPECTED_TOOLS = [
  'mw_status',
  'mw_doctor',
  'mw_styles_list',
  'mw_recipes_list',
  'mw_templates_list',
  'mw_models_list',
  'mw_projects_list',
  'mw_project_get',
  'mw_project_create',
  'mw_project_import',
  'mw_segments_list',
  'mw_plan_preview',
  'mw_switch_apply',
  'mw_validate',
  'mw_screenplay_parse',
  'mw_prompts_compile',
  'mw_prompt_update',
  'mw_assets_list',
  'mw_assets_generate',
  'mw_keyframes_generate',
  'mw_continue',
  'mw_video_generate',
  'mw_jobs_list',
  'mw_job_get',
  'mw_job_cancel',
  'mw_job_retry',
  'mw_queue',
  'mw_finish_run',
  'mw_finish_status',
  'mw_deliver',
  'mw_workflow_list',
  'mw_workflow_get',
  'mw_workflow_import',
  'mw_workflow_generate',
  'mw_workflow_patch',
  'mw_workflow_weights_update',
  'mw_workflow_lora_add',
  'mw_workflow_lora_update',
  'mw_workflow_lora_delete',
  'mw_workflow_run',
  'mw_workflow_run_get',
  'mw_workflow_run_cancel',
  'mw_workflow_runs',
  'mw_canvas_get',
  'mw_canvas_save',
  'mw_canvas_ops',
  'mw_edit_get',
  'mw_edit_sources',
  'mw_edit_save',
  'mw_edit_ops',
  'mw_edit_render',
  'mw_subtitles_get',
  'mw_subtitles_save',
  'mw_subtitles_ops',
  'mw_subtitles_from_segments',
  'mw_subtitles_export',
  'mw_cards_get',
  'mw_cards_save',
  'mw_cards_ops',
  'mw_api_request',
]

/** 需要用户确认的生产/审批/删除工具（schema 应带可选 ai_confirm）。 */
const AI_CONFIRM_TOOLS = [
  'mw_assets_generate',
  'mw_keyframes_generate',
  'mw_video_generate',
  'mw_continue',
  'mw_finish_run',
  'mw_deliver',
  'mw_edit_render',
  'mw_workflow_run',
  'mw_job_retry',
]

/* ------------------------------------------------------------------ harness */

let passed = 0
let failed = 0
const results = []
const realObservations = []

function record(name, ok, error) {
  results.push({ name, ok, ...(error ? { error: String(error && error.stack ? error.stack : error).slice(0, 2000) } : {}) })
  if (ok) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    console.log(`  FAIL ${name}\n       ${error && error.message ? error.message : error}`)
  }
}

async function test(name, fn) {
  try {
    await fn()
    record(name, true)
  } catch (error) {
    record(name, false, error)
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function show(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

function stable(value) {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = stable(value[key])
    return out
  }
  return value
}

function assertEqual(actual, expected, message) {
  if (show(stable(actual)) !== show(stable(expected))) throw new Error(`${message}\n  actual:   ${show(actual)}\n  expected: ${show(expected)}`)
}

function assertIncludes(haystack, needle, message) {
  if (typeof haystack !== 'string' || !haystack.includes(needle)) {
    throw new Error(`${message}（未找到 ${show(needle)}）`)
  }
}

/* ------------------------------------------------------------- mock context */

function createMockCtx(options = {}) {
  const tools = new Map()
  const skills = []
  const routes = []
  const warnings = []
  const disposers = []
  const services = options.services || {}
  const webServerEnabled = options.webServer === true
  const sessionControllerEnabled = options.sessionController === true
  const eventListeners = new Map()
  const addEventListener = (name, listener, listenerOptions) => {
    const list = eventListeners.get(name) || []
    if (listenerOptions === true || (listenerOptions && listenerOptions.prepend)) list.unshift(listener)
    else list.push(listener)
    eventListeners.set(name, list)
    const dispose = () => {
      const current = eventListeners.get(name)
      if (!current) return false
      const index = current.indexOf(listener)
      if (index < 0) return false
      current.splice(index, 1)
      return true
    }
    disposers.push(dispose)
    return dispose
  }
  const ctx = {
    logger: { warn: (message) => warnings.push(String(message)), info: () => {}, debug: () => {} },
    tools: {
      register(definition) {
        if (tools.has(definition.name)) throw new Error(`duplicate tool registration: ${definition.name}`)
        tools.set(definition.name, definition)
        return () => tools.delete(definition.name)
      },
    },
    effect(execute, label) {
      const disposer = execute()
      if (typeof disposer === 'function') disposers.push(disposer)
      return disposer
    },
    inject(deps, callback) {
      if (!Array.isArray(deps)) return
      const wantsSkills = deps.includes('skills')
      const wantsWebServer = deps.includes('webServer') && webServerEnabled
      const wantsSessionController = deps.includes('sessionController') && sessionControllerEnabled
      if (!wantsSkills && !wantsWebServer && !wantsSessionController) return
      const scope = {
        logger: ctx.logger,
        effect: (execute) => {
          const disposer = execute()
          if (typeof disposer === 'function') disposers.push(disposer)
          return disposer
        },
        get(serviceName) {
          return services[serviceName]
        },
        on(name, listener, listenerOptions) {
          return addEventListener(name, listener, listenerOptions)
        },
      }
      if (wantsSkills) {
        scope.skills = {
          register(skill) {
            skills.push(skill)
            return () => {
              const index = skills.indexOf(skill)
              if (index >= 0) skills.splice(index, 1)
            }
          },
        }
      }
      if (wantsWebServer) {
        scope.webServer = {
          register(definition) {
            routes.push(definition)
            return () => {
              const index = routes.indexOf(definition)
              if (index >= 0) routes.splice(index, 1)
            }
          },
          getOrigin: () => 'http://127.0.0.1:50747',
        }
      }
      if (wantsSessionController) {
        scope.sessionController = services.sessionController
      }
      callback(scope)
    },
  }
  return {
    ctx,
    tools,
    skills,
    routes,
    warnings,
    /** Simulate a Cordis waterfall (listener order; prepend first). */
    async waterfall(name, ...args) {
      const callbacks = [...(eventListeners.get(name) || [])]
      const inner = typeof args[args.length - 1] === 'function'
        ? args.pop()
        : () => Promise.reject(new Error(`no ${name} answerer`))
      const dispatch = () => {
        const callback = callbacks.shift()
        if (!callback) return inner()
        let called = false
        const next = () => {
          if (called) throw new Error('next() called multiple times')
          called = true
          return dispatch()
        }
        return callback(...args, next)
      }
      return dispatch()
    },
    dispose() {
      for (const disposer of disposers.reverse()) {
        try {
          disposer()
        } catch {
          /* ignore */
        }
      }
    },
  }
}

function createPlugin(overrides = {}, mockOptions = {}) {
  const mock = createMockCtx(mockOptions)
  apply(mock.ctx, { workbenchUrl: WORKBENCH_URL, workspacePath: WORKBENCH_DIR, ...overrides })
  return mock
}

/** 等异步条件成立（mock 定时器/心跳用）；超时抛错。 */
async function waitFor(predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`waitFor 超时（${timeoutMs}ms）`)
}

/** mock sessionController：记录 create/prompt/selectModel/state/wait 调用。 */
function createMockSessionController() {
  const calls = { create: [], prompt: [], selectModel: [], state: [], events: [], wait: [], cancel: [], resolveAgent: [] }
  const sc = {
    async create(args) {
      calls.create.push(args)
      return { sessionId: 'sess-mock-1' }
    },
    async prompt(args) {
      calls.prompt.push(args)
      return { ok: true }
    },
    async selectModel(args) {
      calls.selectModel.push(args)
      return { ok: true }
    },
    async state(args) {
      calls.state.push(args)
      return { cursor: 0, running: false }
    },
    async events(args) {
      calls.events.push(args)
      return { records: [] }
    },
    async wait(args) {
      calls.wait.push(args)
      return { reason: 'idle', state: { cursor: 1 }, output: { records: [] } }
    },
    async resolveAgent(args) {
      calls.resolveAgent.push(args)
      return { agent: { id: 'agent-mock' } }
    },
    async cancel(args) {
      calls.cancel.push(args)
      return { ok: true }
    },
  }
  return { sc, calls }
}

async function runTool(mock, name, args = {}, exec) {
  const definition = mock.tools.get(name)
  assert(definition, `tool not registered: ${name}`)
  return definition.execute(args, exec)
}

/* --------------------------------------------------------------- mock fetch */

function jsonResponse(status, body) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

function defaultStub(req) {
  const url = new URL(req.url)
  const p = url.pathname
  const m = req.method
  if (m === 'GET' && p === '/api/status') {
    return {
      ok: true,
      data: {
        app_version: '0.1.0',
        rules_version: '2.22',
        projects_dir: 'D:/projects',
        comfy: { url: 'http://127.0.0.1:8188', online: false, detail: 'connection refused' },
        tela: { url: 'http://127.0.0.1:8765', online: false, exe_exists: true },
        disk: { total_gb: 1000, free_gb: 500 },
        web_dist_exists: true,
      },
    }
  }
  if (m === 'GET' && p === '/api/queue') {
    return {
      ok: true,
      data: {
        worker: { id: 'worker-x', alive: true, current_job_id: null, paused: false, started_at: 't0', last_error: null },
        counts: { queued: 2, running: 0 },
        comfy: { url: 'http://127.0.0.1:8188', online: false, queue: null },
      },
    }
  }
  if (m === 'GET' && p === '/api/doctor') {
    return {
      ok: true,
      data: {
        ok: true,
        checks: [
          { name: 'registry', ok: true, detail: { models: 128 } },
          { name: 'comfyui', ok: false, detail: { online: false, detail: 'ConnectTimeout' } },
          { name: 'ffmpeg', ok: true, detail: 'ffmpeg.exe' },
        ],
        version: '0.1.0',
      },
    }
  }
  if (m === 'GET' && p === '/api/styles') {
    return {
      ok: true,
      data: {
        items: [
          {
            id: 'd25_c',
            name: '2.5D C · 暗黑蔷薇（少女冷艳）',
            content_rating: 'sfw',
            status: 'active',
            fourview_status: 'ok',
            fourview_urls: ['http://127.0.0.1:8780/api/styles/d25_c/fourview/0'],
            prompt_language: 'zh',
            image_preferred: ['R-IMG-25D-V1'],
            video_preferred: ['R-VID-REF2VA'],
            pitfalls: ['should only appear with full:true'],
          },
        ],
        total: 1,
      },
    }
  }
  if (m === 'GET' && p === '/api/recipes') {
    return {
      ok: true,
      data: {
        items: [
          {
            id: 'R-VID-REF2VA',
            name: 'Ref2VA 示例',
            kind: 'video',
            status: 'active',
            mvp: true,
            toolchain: 'comfy',
            motion: ['dialogue', 'action'],
            content_rating: ['sfw', 'adult'],
            style_hints: ['d25_c'],
            estimated_seconds: 500,
            tags: ['video'],
            notes: 'big raw field should only appear with full:true',
            ui: { label: 'Ref2VA', summary: 'Ref2VA 20 步', warnings: ['不挂 turbo'] },
          },
        ],
        total: 1,
      },
    }
  }
  if (m === 'GET' && p === '/api/templates') {
    return {
      ok: true,
      data: {
        items: [
          {
            id: 'T-PROJ-25DC-SUSPENSE',
            name: '2.5D C · 悬疑（示例）',
            kind: 'project',
            status: 'active',
            mvp: true,
            definition: { profile: 'red', content_rating: 'sfw', style: 'd25_c', motion: 'dialogue' },
            ui: { summary: '2.5D C 悬疑 8 集默认' },
            tags: ['project'],
          },
          {
            id: 'PT-H3-REF2VA-BASE',
            name: 'H3 Ref2VA 基础',
            kind: 'prompt',
            status: 'active',
            template: 'raw prompt template should only appear with full:true',
            ui: { summary: '' },
          },
        ],
        total: 2,
      },
    }
  }
  if (m === 'GET' && p === '/api/models') {
    return {
      ok: true,
      data: {
        items: [
          { id: 'm1', file: 'a.safetensors', kind: 'lora', family: 'h3', status: 'available', available: true, size_gb: 1.2, notes: 'first' },
          { id: 'm2', file: 'b.safetensors', kind: 'lora', family: 'h3', status: 'available', available: true, size_gb: 2.3, notes: 'second' },
          { id: 'm3', file: 'c.safetensors', kind: 'lora', family: 'h3', status: 'candidate', available: false, size_gb: 3.4, notes: 'third' },
        ],
        total: 3,
      },
    }
  }
  if (m === 'GET' && p === '/api/projects') {
    return { ok: true, data: { items: [{ id: 'p_test', title: '测试', style: 'd25_c', progress: { done: 0, total: 1 } }], total: 1 } }
  }
  if (m === 'POST' && p === '/api/projects') {
    return {
      ok: true,
      data: {
        project: { id: 'p_new', title: '新项目', revision: 1 },
        summary: { project_id: 'p_new', revision: 1, episode_count: 2, segment_count: 2 },
        plan: {
          plan_hash: 'ph-new',
          style: 'd25_c',
          image: { engine: 'qwen_t2i', base: 'qwen.safetensors', steps: 18 },
          video: { base: 'example_video_base.safetensors', accelerator_kind: 'none', steps: 20 },
          keyframe: { engine: 'qwen_edit', base: 'qwen.safetensors' },
          validation: { ok: true, errors: [], warns: [] },
          raw_heavy_field: 'only when full:true',
        },
      },
    }
  }
  if (m === 'GET' && p === '/api/projects/p_test') {
    return {
      ok: true,
      data: {
        project: { id: 'p_test', title: '测试', revision: 2, profile: 'red', content_rating: 'sfw', defaults: { style: 'd25_c' } },
        episodes: [{ idx: 1, title: '第1集' }],
        segment_count: 1,
        summary: { segments: [{ ep: 1, seg: 1 }] },
        registry_fingerprint: 'fp',
      },
    }
  }
  if (m === 'GET' && p === '/api/projects/p_test/segments') {
    return {
      ok: true,
      data: {
        items: [{ id: 's_1', ep: 1, idx: 1, code: 'seg001', stage_states: { video: 'missing' }, stale: [], selected: { clip_id: null } }],
        total: 1,
      },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/plan/preview') {
    return {
      ok: true,
      data: {
        effective_plan: {
          plan_hash: 'ph1',
          profile: 'red',
          content_rating: 'sfw',
          style: 'd25_a',
          motion: 'dialogue',
          image_recipe: 'R-IMG-25D-V1',
          video_recipe: 'R-VID-REF2VA',
          keyframe_recipe: 'R-KF-COMPOSE-QWEN',
          finish_recipe: 'FT-STD-HARDSUB',
          image: { engine: 'qwen_t2i', base: 'qwen.safetensors', steps: 18, cfg: 1.0, loras: [] },
          video: { base: 'example_video_base.safetensors', steps: 20, cfg: 1.0, accelerator_kind: 'none', loras: [] },
          keyframe: { engine: 'qwen_edit', base: 'qwen.safetensors', steps: 14 },
          finish: { recipe_id: 'FT-STD-HARDSUB' },
          validation: { ok: true, errors: [], warns: [], needs_adult_consent: false },
          warnings: [],
          raw_heavy_field: 'only when full:true',
        },
        plans: [
          {
            ep: 1,
            seg: 1,
            plan: {
              plan_hash: 'ph1',
              style: 'd25_a',
              image_recipe: 'R-IMG-25D-V1',
              video_recipe: 'R-VID-REF2VA',
              validation: { ok: true, errors: [], warns: [] },
              raw_marker: 'raw-plan-only-in-full',
            },
          },
        ],
        validation: { ok: true, errors: [], warns: [], needs_adult_consent: false },
        impact: {
          requires_confirm: true,
          confirm_reasons: ['影响 1 段', '项目级切换含画风/内容/资产变化'],
          affected: [{ ep: 1, seg: 1, stages: ['prompts', 'assets', 'keyframes', 'video', 'finish'], groups: ['style'], reasons: ['画风'] }],
          estimated_seconds: 760,
        },
        revision: 2,
        scope: { kind: 'segment', ep: 1, seg: 2 },
        patch: { video_recipe: 'R-VID-REF2VA' },
      },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/switch') {
    return {
      ok: true,
      data: {
        revision: 3,
        applied: 'rerun',
        apply_to: 'existing',
        override_id: 'o_1',
        validation: { ok: true, errors: [], warns: [] },
        impact: { requires_confirm: true, affected: [{ ep: 1, seg: 1, stages: ['video'] }] },
        plan: { plan_hash: 'ph2', style: 'd25_a', image: { engine: 'qwen_t2i' }, video: { base: 'example_video_base.safetensors', accelerator_kind: 'none' }, validation: { ok: true, errors: [], warns: [] } },
        plans: [{ ep: 1, seg: 1, plan: { plan_hash: 'ph2', style: 'd25_a', validation: { ok: true, errors: [], warns: [] }, raw_marker: 'x' } }],
        run_id: 'r_1',
        job_ids: ['j_1', 'j_2'],
      },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/validate') {
    return { ok: true, data: { project_id: 'p_test', ok: true, errors: [], warns: [], needs_adult_consent: false } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/screenplay/parse') {
    return {
      ok: true,
      data: {
        ep: 1,
        segments: [{ seg: 1, title: '第1场', duration_sec: 6.5, dialogue: [{ speaker: '林晚', text: '台词' }] }],
        total: 1,
        dialogue_lines: 1,
        existing_segments: 0,
        replace_will_delete: 0,
        applied: false,
        added: 0,
        deleted: 0,
      },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/prompts/compile') {
    return {
      ok: true,
      data: {
        items: [{ segment_id: 's_1', version: 1, prompt_text: '[Shot 1] ...', prompt_hash: 'h', lint: { ok: true, errors: [], warns: [] } }],
        total: 1,
      },
    }
  }
  if (m === 'PUT' && p === '/api/segments/s_1/prompts') {
    return {
      ok: true,
      data: { segment_id: 's_1', version: 2, prompt_text: '提示词', prompt_hash: 'h2', dialect: 'zh', format: 'ref2va', lint: { ok: true, errors: [], warns: [] } },
    }
  }
  if (m === 'GET' && p === '/api/projects/p_test/assets') {
    return { ok: true, data: { items: [{ id: 'a_1', kind: 'char', name: '林晚', versions: [] }], total: 1 } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/assets/generate') {
    return { ok: true, data: { run_id: 'r_1', job_ids: ['j_1'], reused: false, reused_jobs: [], run: { id: 'r_1' } } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/keyframes/generate') {
    return { ok: true, data: { run_id: 'r_2', job_ids: ['j_2'], reused: false } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/continue') {
    return { ok: true, data: { run_id: 'r_3', job_ids: ['j_3'], stage: 'assets', done: false, message: '生成 1 个资产' } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/video/generate') {
    return { ok: true, data: { run_id: 'r_4', job_ids: ['j_4'], reused: false } }
  }
  if (m === 'GET' && p === '/api/projects/p_test/jobs') {
    return {
      ok: true,
      data: {
        items: [
          {
            id: 'j_1',
            run_id: 'r_1',
            project_id: 'p_test',
            stage: 'video',
            status: 'running',
            attempts: 1,
            max_attempts: 2,
            error_code: null,
            error_message: null,
            progress: { step: 3 },
            params: { huge: 'should be hidden in brief' },
            result: { big: 'hidden' },
            created_at: 't0',
          },
        ],
        total: 1,
      },
    }
  }
  if (m === 'GET' && p === '/api/jobs') {
    return {
      ok: true,
      data: {
        items: [{ id: 'j_9', run_id: 'r_9', project_id: 'p_test', stage: 'video', status: 'failed', error_code: 'E_OOM', error_message: 'CUDA out of memory', params: { huge: 'hidden' } }],
        total: 1,
      },
    }
  }
  if (m === 'GET' && p === '/api/jobs/j_1') {
    return { ok: true, data: { id: 'j_1', status: 'failed', error_code: 'E_OOM', error_message: 'CUDA out of memory', params: { prompt: 'x' }, result: {}, logs_path: 'logs/j_1.log' } }
  }
  if (m === 'POST' && p === '/api/jobs/j_1/cancel') {
    return { ok: true, data: { id: 'j_1', status: 'cancelled' } }
  }
  if (m === 'POST' && p === '/api/jobs/j_1/retry') {
    return { ok: true, data: { run_id: 'r_new', job: { id: 'j_new', status: 'queued' } } }
  }
  if (m === 'GET' && p === '/api/projects/p_test/finish') {
    return {
      ok: true,
      data: {
        available: true,
        latest: { delivery_id: 'd_1', ep: 1, status: 'succeeded', files: [{ tier: '1x', path: '05_finish/ep01/x/成片_1x.mp4' }] },
        deliveries: [{ delivery_id: 'd_1', ep: 1, status: 'succeeded' }],
      },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/finish') {
    return {
      ok: true,
      data: {
        delivery_id: 'd_1',
        ep: 1,
        status: 'succeeded',
        files: [{ tier: '1x', path: '05_finish/ep01/x/成片_1x.mp4', url: '/api/media/p_test/05_finish/ep01/x/成片_1x.mp4' }],
        subtitles: { cues: 2, burned: true, srt_path: 'x.srt' },
        report: { warnings: [] },
        duration_sec: 8.0,
      },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/deliver') {
    return {
      ok: true,
      data: {
        delivery_id: 'd_1',
        ep: 1,
        files: [{ tier: '1x', path: 'x.mp4' }],
        manifest_path: 'D:/projects/p_test/05_finish/deliver-manifest.json',
        manifest_rel_path: '05_finish/deliver-manifest.json',
        manifest_url: '/api/media/p_test/05_finish/deliver-manifest.json',
        delivered_at: 't1',
      },
    }
  }
  const canvasDoc = {
    schema_version: 1,
    viewport: { x: 0, y: 0, zoom: 1 },
    nodes: [],
    edges: [],
  }
  if (m === 'GET' && p === '/api/projects/p_test/canvas') {
    return { ok: true, data: { doc: canvasDoc, version: 1 } }
  }
  if (m === 'PUT' && p === '/api/projects/p_test/canvas') {
    return { ok: true, data: { doc: (req.body && req.body.doc) || canvasDoc, version: 2 } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/canvas/ops') {
    return {
      ok: true,
      data: {
        doc: { ...canvasDoc, nodes: [{ id: 'n_1', type: 'text', title: '节点' }] },
        version: 3,
        created_ids: ['n_1'],
      },
    }
  }
  const editDoc = {
    schema_version: 1,
    ep: 1,
    tracks: [{ id: 'v1', kind: 'video', name: '主视频', locked: false, hidden: false, clips: [] }],
    view: { zoom: 80, scroll: 0 },
  }
  if (m === 'GET' && p === '/api/projects/p_test/edit') {
    return { ok: true, data: { doc: editDoc, version: 1 } }
  }
  if (m === 'GET' && p === '/api/projects/p_test/edit/sources') {
    return {
      ok: true,
      data: {
        items: [
          {
            id: 'clip_1',
            segment_id: 's_1',
            segment_code: 'seg001',
            segment_title: '第1段',
            version: 1,
            video_path: '04_clips/seg001_v1.mp4',
            rel_path: '04_clips/seg001_v1.mp4',
            url: '/api/media/p_test/04_clips/seg001_v1.mp4',
            duration_sec: 5.167,
            width: 672,
            height: 1216,
            selected: true,
            created_at: 't0',
          },
        ],
        total: 1,
      },
    }
  }
  if (m === 'PUT' && p === '/api/projects/p_test/edit') {
    return { ok: true, data: { doc: (req.body && req.body.doc) || editDoc, version: 2 } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/edit/ops') {
    return { ok: true, data: { doc: editDoc, version: 3, created_ids: ['c_1'] } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/edit/render') {
    return {
      ok: true,
      data: {
        files: [
          {
            tier: '1x',
            path: '06_edit/ep01/x/edit_1x.mp4',
            rel_path: '06_edit/ep01/x/edit_1x.mp4',
            url: '/api/media/p_test/06_edit/ep01/x/edit_1x.mp4',
            duration_sec: 5.167,
            width: 672,
            height: 1216,
            size_bytes: 1234,
          },
        ],
        duration_sec: 5.167,
        subtitles: { cues: 2, burned: true, srt_path: '06_edit/ep01/x/subtitles.srt' },
        cards: { count: 1, burned: true },
        report_path: '06_edit/ep01/x/report.json',
        warnings: [],
      },
    }
  }
  const subtitlesDoc = {
    schema_version: 1,
    ep: 1,
    cues: [{ id: 'cue_1', start: 0.5, end: 2.8, text: '台词', speaker: '' }],
    style: {
      font: 'Microsoft YaHei',
      font_size: 48,
      color: '#FFFFFF',
      outline: 2,
      outline_color: '#000000',
      position: 'bottom',
      margin_v: 80,
      alignment: 2,
    },
  }
  if (m === 'GET' && p === '/api/projects/p_test/subtitles') {
    return { ok: true, data: { doc: subtitlesDoc, version: 1 } }
  }
  if (m === 'PUT' && p === '/api/projects/p_test/subtitles') {
    return { ok: true, data: { doc: (req.body && req.body.doc) || subtitlesDoc, version: 2 } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/subtitles/ops') {
    return { ok: true, data: { doc: subtitlesDoc, version: 3, created_ids: ['cue_2'] } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/subtitles/from-segments') {
    return { ok: true, data: { doc: subtitlesDoc, version: 2 } }
  }
  if (m === 'GET' && p === '/api/projects/p_test/subtitles/export') {
    return {
      ok: true,
      data: { srt: '1\n00:00:00,500 --> 00:00:02,800\n台词\n', count: 1, cues: subtitlesDoc.cues },
    }
  }
  if (m === 'POST' && p === '/api/projects/p_test/subtitles/import-srt') {
    return { ok: true, data: { doc: subtitlesDoc, version: 2 } }
  }
  const cardsDoc = {
    schema_version: 1,
    ep: 1,
    canvas: [1088, 1920],
    pad: 96,
    cards: [
      {
        id: 'card_1',
        kind: 'character',
        title: '角色名片',
        text: '林晚\n24岁 · 插画师',
        start: 0.5,
        end: 3.2,
        anchor: { x: 60, y: 120 },
        size: [360, 140],
        style: { font: 'Microsoft YaHei', font_size: 36, color: '#FFFFFF' },
        fade: { in: 0.25, out: 0.3 },
        visible: true,
      },
    ],
  }
  if (m === 'GET' && p === '/api/projects/p_test/cards') {
    return { ok: true, data: { doc: cardsDoc, version: 1 } }
  }
  if (m === 'PUT' && p === '/api/projects/p_test/cards') {
    return { ok: true, data: { doc: (req.body && req.body.doc) || cardsDoc, version: 2 } }
  }
  if (m === 'POST' && p === '/api/projects/p_test/cards/ops') {
    return { ok: true, data: { doc: cardsDoc, version: 3, created_ids: ['card_2'] } }
  }
  if (m === 'POST' && p === '/api/import/preview') {
    return {
      ok: true,
      data: {
        ok: true,
        source: 'D:/samples/old-project',
        project_id: 'imported--proj',
        mapping: { profile: 'red', content_rating: 'sfw', style: '真人A', segments: 10 },
        counts: { shots: 10, segments: 10, keyframes: 1 },
        warnings: [],
      },
    }
  }
  if (m === 'POST' && p === '/api/import/apply') {
    return {
      ok: true,
      data: {
        project_id: 'imported--proj',
        target: 'D:/projects/imported--proj',
        counts: { episodes: 1, segments: 10 },
        warnings: [],
        missing: { in_fixture: [], declared: [] },
      },
    }
  }
  const workflowDetail = {
    id: 'wf_test',
    name: '测试工作流',
    kind: 'image',
    kind_hint: 'auto',
    node_count: 2,
    created_at: 't0',
    updated_at: 't1',
    analysis: {
      kind: 'image',
      kind_reasons: ['KSampler'],
      node_count: 2,
      nodes: [
        { id: '1', class_type: 'UNETLoader' },
        { id: '4', class_type: 'CLIPTextEncode' },
      ],
      models: { unet: ['base.safetensors'] },
      loras: [{ node_id: '8', class_type: 'LoraLoaderModelOnly', lora_name: 'a.safetensors', strength_model: 1 }],
      prompt_candidates: [{ node_id: '4', field: 'text', current: 'old prompt' }],
      warnings: [],
    },
    bindings: [
      { key: 'prompt', node_id: '4', field: 'text', label: '提示词', current: 'old prompt', required: true, kind: 'text' },
    ],
    graph: {
      '1': { class_type: 'UNETLoader', inputs: { unet_name: 'base.safetensors' } },
      '4': { class_type: 'CLIPTextEncode', inputs: { text: 'old prompt' } },
    },
    last_run: null,
  }
  if (m === 'GET' && p === '/api/workflows') {
    return {
      ok: true,
      data: {
        items: [{ id: 'wf_test', name: '测试工作流', kind: 'image', node_count: 2, created_at: 't0', updated_at: 't1', last_run: null }],
        total: 1,
      },
    }
  }
  if (m === 'POST' && p === '/api/workflows/import') {
    return { ok: true, data: { workflow: { ...workflowDetail, name: (req.body && req.body.name) || workflowDetail.name } } }
  }
  if (m === 'POST' && p === '/api/workflows/generate') {
    return { ok: true, data: { workflow: { ...workflowDetail, id: 'wf_gen' }, source: { type: 'recipe', recipe_id: 'R-IMG-25D-V1' } } }
  }
  if (m === 'GET' && p === '/api/workflows/wf_test') {
    return { ok: true, data: workflowDetail }
  }
  if (m === 'PATCH' && p === '/api/workflows/wf_test') {
    return { ok: true, data: { ...workflowDetail, name: (req.body && req.body.name) || workflowDetail.name } }
  }
  if (m === 'POST' && p === '/api/workflows/wf_test/weights') {
    return { ok: true, data: { workflow: workflowDetail } }
  }
  if (m === 'POST' && p === '/api/workflows/wf_test/loras') {
    return { ok: true, data: { workflow: workflowDetail, node_id: '9' } }
  }
  if (m === 'PATCH' && p === '/api/workflows/wf_test/loras/8') {
    return { ok: true, data: { workflow: workflowDetail } }
  }
  if (m === 'DELETE' && p === '/api/workflows/wf_test/loras/8') {
    return { ok: true, data: { workflow: workflowDetail } }
  }
  if (m === 'POST' && p === '/api/workflows/wf_test/run') {
    return { ok: true, data: { run_id: 'wfr_1', status: 'queued', workflow_id: 'wf_test' } }
  }
  if (m === 'GET' && p === '/api/workflows/runs/wfr_1') {
    return {
      ok: true,
      data: {
        run_id: 'wfr_1',
        workflow_id: 'wf_test',
        status: 'succeeded',
        outputs: [{ filename: 'out.png', rel: 'workflows/wf_test/wfr_1/out.png', url: '/api/workflows/media/workflows/wf_test/wfr_1/out.png', kind: 'image' }],
        error: null,
        log: ['done'],
      },
    }
  }
  if (m === 'POST' && p === '/api/workflows/runs/wfr_1/cancel') {
    return { ok: true, data: { run_id: 'wfr_1', cancel_requested: true, status: 'running' } }
  }
  if (m === 'GET' && p === '/api/workflows/wf_test/runs') {
    return { ok: true, data: { items: [{ run_id: 'wfr_1', status: 'succeeded', output_count: 1, created_at: 't0' }], total: 1 } }
  }
  return { ok: true, data: { stub: true } }
}

/**
 * 安装假 fetch：记录请求；overrides 以 "METHOD /path" 为 key，返回
 * {json, status} / {__raw, status} / {__throw} / 自定义函数。
 */
function installStub(overrides = {}) {
  const original = globalThis.fetch
  const calls = []
  globalThis.fetch = async (url, init) => {
    const req = {
      url: String(url),
      method: String((init && init.method) || 'GET').toUpperCase(),
      headers: (init && init.headers) || {},
      body: init && typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init && init.signal,
    }
    calls.push(req)
    const pathname = new URL(req.url).pathname
    const handler = overrides[`${req.method} ${pathname}`] ?? overrides['*']
    if (handler !== undefined) {
      if (typeof handler === 'function') {
        const out = await handler(req)
        if (out && out.__throw) throw out.__throw
        if (out && out.__raw !== undefined) return new Response(out.__raw, { status: out.status ?? 200, headers: out.headers || { 'content-type': 'text/plain' } })
        return jsonResponse(out && out.status !== undefined ? out.status : 200, out && out.json !== undefined ? out.json : out)
      }
      if (handler.__throw) throw handler.__throw
      const raw = handler.__raw !== undefined ? handler.__raw : handler.raw
      if (raw !== undefined) return new Response(raw, { status: handler.status ?? 200, headers: handler.headers || { 'content-type': 'text/plain' } })
      return jsonResponse(handler.status !== undefined ? handler.status : 200, handler.json !== undefined ? handler.json : handler)
    }
    return jsonResponse(200, defaultStub(req))
  }
  return {
    calls,
    restore() {
      globalThis.fetch = original
    },
  }
}

/** 在假 fetch 下执行一个工具调用。 */
async function withStub(overrides, fn) {
  const stub = installStub(overrides)
  try {
    return await fn(stub)
  } finally {
    stub.restore()
  }
}

/* ------------------------------------------------------------------- tests */

function readJson(relative) {
  return JSON.parse(readFileSync(path.join(PKG_DIR, relative), 'utf8'))
}

async function testManifest() {
  console.log('\n[A] 清单 / 文件 / 技能 / 静态约束')
  const pkg = readJson('package.json')
  const patchText = readFileSync(path.join(PKG_DIR, 'cordis.patch.yml'), 'utf8')
  const indexText = readFileSync(path.join(PKG_DIR, 'lib', 'index.js'), 'utf8')
  const skillText = readFileSync(path.join(PKG_DIR, 'skills', 'manju-workbench', 'SKILL.md'), 'utf8')
  const readmeText = readFileSync(path.join(PKG_DIR, 'README.md'), 'utf8')

  await test('package.json：name/type/exports/dsh.bundle/engines/files 合规', () => {
    assertEqual(pkg.name, 'dsh-manju-workbench', 'name')
    assertEqual(pkg.version, '0.2.0', 'version（工作流工具版本）')
    assertEqual(pkg.type, 'module', 'type')
    assertEqual(pkg.private, true, 'private（不发布到 npm）')
    assertEqual(pkg.license, 'SEE LICENSE IN ../LICENSE', 'license 指向仓库根 LICENSE')
    assert(!pkg.repository && !pkg.homepage, '不声明私有 repo/homepage URL')
    assertEqual(pkg.exports['.'], './lib/index.js', 'exports["."]')
    assertEqual(pkg.dsh.bundle.patch, './cordis.patch.yml', 'dsh.bundle.patch')
    assert(typeof pkg.engines?.dsh === 'string' && pkg.engines.dsh.includes('0.3.0-rc.1'), 'engines.dsh 应含 ^0.3.0-rc.1')
    assertEqual(pkg.engines.dsh, '^0.3.0-rc.1', 'engines.dsh')
    assert(!pkg.dsh.client, 'Host-only：不应声明 dsh.client')
    assert(!pkg.dependencies && !pkg.devDependencies, '零依赖：不应有 dependencies/devDependencies')
    assert(Array.isArray(pkg.files), 'files 应为数组')
    for (const needed of ['lib/index.js', 'cordis.patch.yml', 'skills/**', 'README.md', 'locale/*.json', 'icon.svg', 'install.ps1', 'test/mock-ctx.test.mjs']) {
      assert(pkg.files.includes(needed), `files 缺少 ${needed}`)
    }
    assert(existsSync(path.join(PKG_DIR, 'lib', 'index.js')), 'lib/index.js 存在')
    assert(existsSync(path.join(PKG_DIR, 'cordis.patch.yml')), 'cordis.patch.yml 存在')
    assert(existsSync(path.join(PKG_DIR, 'skills', 'manju-workbench', 'SKILL.md')), 'SKILL.md 存在')
    assert(existsSync(path.join(PKG_DIR, 'README.md')), 'README.md 存在')
    assert(existsSync(path.join(PKG_DIR, 'install.ps1')), 'install.ps1 存在')
  })

  await test('locale 元数据与图标：meta.title/description 合规且不声明 meta.detail（走 README 回退），icon.svg 有效且 <256KiB', () => {
    for (const locale of ['zh', 'en']) {
      const data = readJson(`locale/${locale}.json`)
      assert(typeof data.meta?.title === 'string' && data.meta.title.length > 0, `${locale} meta.title`)
      assert(typeof data.meta?.description === 'string' && data.meta.description.length > 20, `${locale} meta.description`)
      assertEqual(data.meta.detail, undefined, `${locale} 不声明 meta.detail（无特性图；插件管理页回退 package README）`)
      assert(!data.meta.description.includes('300s'), `${locale} 不再写 300s 旧超时`)
      assert(data.meta.description.includes('600s'), `${locale} 同步接口超时说明为 600s`)
      assert(!data.meta.description.includes('无任务桥与助手模型切换'), `${locale} 不再声明“助手模型切换未做”`)
    }
    const iconPath = path.join(PKG_DIR, 'icon.svg')
    const icon = readFileSync(iconPath, 'utf8')
    assert(statSync(iconPath).size < 256 * 1024, 'icon < 256KiB')
    assert(icon.trimStart().startsWith('<svg') && icon.includes('</svg>'), 'icon 是 SVG')
    assert(pkg.exports['./icon'] === './icon.svg', 'exports ./icon')
    assert(pkg.exports['./locale/*.json'] === './locale/*.json', 'exports ./locale/*.json')
  })

  await test('cordis.patch.yml：插入 manju-workbench 行、workbenchUrl/空 workspacePath、无 tokenFile/私有路径', () => {
    assertIncludes(patchText, '- insert:', 'insert 行')
    assertIncludes(patchText, 'id: manju-workbench', 'row id')
    assertIncludes(patchText, 'name: dsh-manju-workbench', 'row name')
    assertIncludes(patchText, "workbenchUrl: 'http://127.0.0.1:8780'", 'workbenchUrl')
    assertIncludes(patchText, "workspacePath: ''", 'workspacePath 默认留空（中性）')
    for (const forbidden of ['tokenFile', 'X-Manju-Token', 'customSkillDirs', 'skill-filesystem', 'authorization']) {
      assert(!patchText.toLowerCase().includes(forbidden.toLowerCase()), `patch 不应包含 ${forbidden}`)
    }
    assert(!/F:[\\/]/.test(patchText), 'patch 不应包含本机 F: 路径')
    assert(!/C:[\\]Users/.test(patchText), 'patch 不应包含用户目录路径')
    assert(!/I:[\\]/.test(patchText), 'patch 不应包含本机 I: 路径')
    assert(!indexText.includes('X-Manju-Token') && !indexText.includes('x-manju-token'), '插件不发送 X-Manju-Token')
    assert(!/headers\s*\[?['"]authorization['"]\]?/i.test(indexText), '插件不发送 Authorization')
    assert(!indexText.includes('tokenFile') && !indexText.includes('data/token.txt'), '插件不读取 token 文件')
    assert(!indexText.includes('data/token') && !indexText.includes('read_token'), '插件不读取 token')
  })

  await test('SKILL.md：frontmatter 合规，含 3 分钟上手/约束/工具索引', () => {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(skillText)
    assert(match, 'frontmatter 存在')
    assertIncludes(match[1], 'name: manju-workbench', 'frontmatter name')
    assert(/description:\s*\S+/.test(match[1]), 'frontmatter description')
    for (const needle of ['mw_status', 'mw_project_create', 'mw_continue', 'mw_jobs_list', 'mw_finish_run', 'mw_deliver', 'mw_workflow_run', 'mw_workflow_generate', 'mw_canvas_get', 'mw_canvas_ops', 'mw_edit_render', 'mw_subtitles_from_segments', 'mw_subtitles_export', 'mw_cards_ops', 'mw_api_request', '无限画布', '视频剪辑台', '字幕台', '悬浮卡片', '60 个', 'C01', 'C13', '18+', 'confirm', '旧版保留', '不假成功', '工具索引', 'E_AI_CONFIRM_REQUIRED', 'ai_confirm', '确认授权', 'T-PROJ-25DC-SUSPENSE', 'T-PROJ-ACTION-H3', 'R-VID-REF2VA', 'FT-STD-HARDSUB']) {
      assertIncludes(skillText, needle, `SKILL.md 关键内容 ${needle}`)
    }
    assert(!skillText.includes('E_HUMAN_ONLY'), 'SKILL.md 不再使用 E_HUMAN_ONLY 旧口径')
    assert(!/F:[\\/]/.test(skillText), 'SKILL.md 不应包含本机 F: 路径')
    assert(!/C:[\\]Users/.test(skillText), 'SKILL.md 不应包含用户目录路径')
    assert(!/I:[\\]/.test(skillText), 'SKILL.md 不应包含本机 I: 路径')
  })

  await test('README.md：公开安装/配置/工具/确认/测试/排障/许可章节齐全，无本机路径', () => {
    for (const needle of ['60 个', 'install_bundle', 'workbenchUrl', 'workspacePath', 'ai_confirm', 'confirm', 'MITNC-1.0', 'mock-ctx.test.mjs', 'MANJU_WB_URL', 'T-PROJ-25DC-SUSPENSE', 'R-VID-REF2VA', 'FT-STD-HARDSUB', '排障', '卸载', '18+']) {
      assertIncludes(readmeText, needle, `README.md 关键内容 ${needle}`)
    }
    assert(!/F:[\\/]/.test(readmeText), 'README.md 不应包含本机 F: 路径')
    assert(!/C:[\\]Users/.test(readmeText), 'README.md 不应包含用户目录路径')
    assert(!/I:[\\]/.test(readmeText), 'README.md 不应包含本机 I: 路径')
  })

  await test('lib/index.js：使用 ctx.effect/ctx.tools.register/output:{schema,render}/fetch+AbortSignal.timeout', () => {
    for (const needle of ['ctx.effect', 'ctx.tools.register', 'output: OUTPUT', 'additionalProperties: true', 'AbortSignal.timeout', 'x-manju-actor', "inject(['skills']", 'skills.register', 'tools:${toolCount}', 'mw_canvas_get', 'mw_canvas_save', 'mw_canvas_ops', 'mw_edit_get', 'mw_edit_sources', 'mw_edit_save', 'mw_edit_ops', 'mw_edit_render', 'mw_subtitles_get', 'mw_subtitles_save', 'mw_subtitles_ops', 'mw_subtitles_from_segments', 'mw_subtitles_export', 'mw_cards_get', 'mw_cards_save', 'mw_cards_ops', 'base_version', '无限画布', '视频剪辑台', '字幕台', '悬浮卡片', 'E_AI_CONFIRM_REQUIRED', 'x-manju-ai-confirmed', 'ai_confirm', 'AI_CONFIRM_RULE']) {
      assertIncludes(indexText, needle, `实现包含 ${needle}`)
    }
    assert(!indexText.includes('E_HUMAN_ONLY'), 'index.js 不再使用 E_HUMAN_ONLY 旧口径')
    assert(!indexText.includes("'tools:30'") && !indexText.includes('"tools:30"'), 'health capabilities 不再写死 tools:30')
    assert(!indexText.includes("'tools:44'") && !indexText.includes('"tools:44"'), 'health capabilities 不写死 tools:44')
    assertIncludes(indexText, "'canvas', 'edit', 'subtitles', 'cards'", 'health capabilities 声明创作工作台能力')
    assertIncludes(indexText, 'timeoutMs: 610000, httpTimeoutMs: 600000', 'mw_edit_render 长超时')
    assertIncludes(indexText, 'assistantModel: null', '默认助手模型跟随 DSH 默认')
    assertIncludes(indexText, 'T-PROJ-ACTION-H3', 'project 模板示例对齐公开 starter')
    assert(!/F:[\\/]/.test(indexText), 'lib/index.js 不应包含本机 F: 路径')
    assert(!/C:[\\]Users/.test(indexText), 'lib/index.js 不应包含用户目录路径')
    assert(!/I:[\\]/.test(indexText), 'lib/index.js 不应包含本机 I: 路径')
  })
}

async function testMockPlugin() {
  console.log('\n[B] mock ctx：工具注册 / schema / output / 技能')
  const mock = createPlugin()

  await test('插件导出 name/inject/apply 合规', () => {
    assertEqual(pluginName, 'manju-workbench', 'export name')
    assert(Array.isArray(pluginInject) && pluginInject.includes('tools'), 'export inject 含 tools')
    assertEqual(typeof apply, 'function', 'export apply')
  })

  await test('60 个 mw_* 工具全部注册、名称唯一且与清单一致', () => {
    assertEqual(mock.tools.size, 60, '工具数量')
    assertEqual([...mock.tools.keys()], EXPECTED_TOOLS, '工具名与顺序')
    assert(new Set(EXPECTED_TOOLS).size === 60, '清单无重复')
    for (const toolName of mock.tools.keys()) assert(toolName.startsWith('mw_'), `${toolName} 应以 mw_ 开头`)
  })

  await test('每个工具：description 非空、parameters 对象 schema、additionalProperties:false、required ⊆ properties、output 合规、timeoutMs 合理', () => {
    for (const [toolName, definition] of mock.tools) {
      assert(typeof definition.description === 'string' && definition.description.length >= 12, `${toolName} description 太短`)
      const params = definition.parameters
      assert(params && typeof params === 'object' && params.type === 'object', `${toolName} parameters.type=object`)
      assert(params.properties && typeof params.properties === 'object' && !Array.isArray(params.properties), `${toolName} properties`)
      assertEqual(params.additionalProperties, false, `${toolName} additionalProperties:false`)
      if (params.required !== undefined) {
        assert(Array.isArray(params.required), `${toolName} required 是数组`)
        for (const key of params.required) assert(Object.hasOwn(params.properties, key), `${toolName} required ${key} 应在 properties 中`)
      }
      for (const [key, prop] of Object.entries(params.properties)) {
        assert(prop && typeof prop === 'object' && typeof prop.type === 'string', `${toolName}.${key} 应有 type`)
        assert(typeof prop.description === 'string' && prop.description.length > 0, `${toolName}.${key} 应有 description`)
        assert(!['oneOf', 'anyOf', '$ref', 'minimum', 'pattern', 'format'].some((k) => k in prop), `${toolName}.${key} 不应使用不支持关键字`)
      }
      assertEqual(definition.output.schema, { type: 'object', additionalProperties: true }, `${toolName} output.schema`)
      assertEqual(typeof definition.output.render, 'function', `${toolName} output.render`)
      assert(typeof definition.timeoutMs === 'number' && definition.timeoutMs > 0 && definition.timeoutMs <= 610000, `${toolName} timeoutMs`)
      assertEqual(typeof definition.execute, 'function', `${toolName} execute`)
    }
    assertEqual(mock.tools.get('mw_finish_run').timeoutMs, 610000, 'mw_finish_run 预算 610s（HTTP 600s）')
    assertEqual(mock.tools.get('mw_edit_render').timeoutMs, 610000, 'mw_edit_render 预算 610s（HTTP 600s）')
    for (const readTool of ['mw_status', 'mw_doctor', 'mw_projects_list', 'mw_queue', 'mw_workflow_list']) {
      assertEqual(mock.tools.get(readTool).parameters.required, undefined, `${readTool} 无必填参数`)
    }
    assertEqual(mock.tools.get('mw_continue').parameters.required, ['pid', 'confirm'], 'mw_continue 必填 pid+confirm')
    assertEqual(mock.tools.get('mw_switch_apply').parameters.required, ['pid', 'scope', 'patch', 'apply', 'apply_to'], 'mw_switch_apply 必填')
    assertEqual(mock.tools.get('mw_workflow_get').parameters.required, ['wid'], 'mw_workflow_get 必填 wid')
    assertEqual(mock.tools.get('mw_workflow_import').parameters.required, ['json'], 'mw_workflow_import 必填 json')
    assertEqual(mock.tools.get('mw_workflow_generate').parameters.required, undefined, 'mw_workflow_generate 模式决定必填（工具内校验）')
    for (const [toolName, required] of [
      ['mw_workflow_patch', ['wid']],
      ['mw_workflow_weights_update', ['wid', 'updates']],
      ['mw_workflow_lora_add', ['wid', 'lora_name']],
      ['mw_workflow_lora_update', ['wid', 'nid']],
      ['mw_workflow_lora_delete', ['wid', 'nid']],
      ['mw_workflow_run', ['wid']],
      ['mw_workflow_run_get', ['rid']],
      ['mw_workflow_run_cancel', ['rid']],
      ['mw_workflow_runs', ['wid']],
      ['mw_canvas_get', ['pid']],
      ['mw_canvas_save', ['pid', 'doc']],
      ['mw_canvas_ops', ['pid', 'ops']],
      ['mw_edit_get', ['pid']],
      ['mw_edit_sources', ['pid']],
      ['mw_edit_save', ['pid', 'doc']],
      ['mw_edit_ops', ['pid', 'ops']],
      ['mw_edit_render', ['pid']],
      ['mw_subtitles_get', ['pid']],
      ['mw_subtitles_save', ['pid', 'doc']],
      ['mw_subtitles_ops', ['pid', 'ops']],
      ['mw_subtitles_from_segments', ['pid']],
      ['mw_subtitles_export', ['pid']],
      ['mw_cards_get', ['pid']],
      ['mw_cards_save', ['pid', 'doc']],
      ['mw_cards_ops', ['pid', 'ops']],
      ['mw_api_request', ['method', 'path']],
    ]) {
      assertEqual(mock.tools.get(toolName).parameters.required, required, `${toolName} 必填参数`)
    }
    for (const toolName of ['mw_canvas_ops', 'mw_edit_ops', 'mw_subtitles_ops', 'mw_cards_ops']) {
      const ops = mock.tools.get(toolName).parameters.properties.ops
      assertEqual(ops.type, 'array', `${toolName}.ops 是数组`)
      assertEqual(ops.items.type, 'object', `${toolName}.ops.items 是对象`)
    }
    for (const toolName of ['mw_canvas_save', 'mw_edit_save', 'mw_subtitles_save', 'mw_cards_save']) {
      assertEqual(mock.tools.get(toolName).parameters.properties.doc.type, 'object', `${toolName}.doc 是对象`)
      assertEqual(mock.tools.get(toolName).parameters.properties.base_version.type, 'number', `${toolName}.base_version 是数字`)
    }
    for (const toolName of ['mw_edit_render']) {
      const props = mock.tools.get(toolName).parameters.properties
      assertEqual(props.subtitles.type, 'boolean', `${toolName}.subtitles`)
      assertEqual(props.cards.type, 'boolean', `${toolName}.cards`)
      assertEqual(props.rate_1_25.type, 'boolean', `${toolName}.rate_1_25`)
    }
    const generateProps = Object.keys(mock.tools.get('mw_workflow_generate').parameters.properties)
    for (const key of ['recipe_id', 'json', 'graph', 'prompt', 'negative', 'seed', 'steps', 'cfg', 'sampler', 'scheduler', 'size', 'duration_sec', 'fps', 'mode', 'refs', 'first_frame', 'last_frame', 'loras', 'base', 'clip', 'vae', 'audio_vae']) {
      assert(generateProps.includes(key), `mw_workflow_generate 缺少参数 ${key}`)
    }
    assert(mock.tools.get('mw_api_request').parameters.properties.method.enum.includes('PATCH'), 'mw_api_request method 含 PATCH')
    for (const toolName of [...AI_CONFIRM_TOOLS, 'mw_api_request', 'mw_switch_apply']) {
      const definition = mock.tools.get(toolName)
      const prop = definition.parameters.properties.ai_confirm
      assert(prop && prop.type === 'boolean', `${toolName}.ai_confirm 是可选布尔参数`)
      assert(!definition.parameters.required?.includes('ai_confirm'), `${toolName}.ai_confirm 不是必填`)
      assertIncludes(definition.description, 'E_AI_CONFIRM_REQUIRED', `${toolName} 描述改为软提示`)
      assert(!definition.description.includes('E_HUMAN_ONLY'), `${toolName} 描述不应再提 E_HUMAN_ONLY`)
    }
    assertIncludes(mock.tools.get('mw_api_request').description, 'ai_confirm:true', 'mw_api_request 描述提示 ai_confirm')
  })

  await test('ai_confirm 通过 X-Manju-AI-Confirmed 请求头发送；未确认时不带', async () => {
    await withStub({}, async (stub) => {
      await runTool(mock, 'mw_assets_generate', { pid: 'p_test', ai_confirm: true })
      assertEqual(stub.calls[0].headers['x-manju-ai-confirmed'], '1', '已确认时发送授权头')
      assertEqual(stub.calls[0].body.ai_confirm, undefined, '授权标记不进业务 body')
    })
    await withStub({}, async (stub) => {
      await runTool(mock, 'mw_assets_generate', { pid: 'p_test' })
      assert(!('x-manju-ai-confirmed' in stub.calls[0].headers), '未确认时不发送授权头')
    })
    await withStub({}, async (stub) => {
      await runTool(mock, 'mw_api_request', {
        method: 'POST',
        path: '/api/projects/p_test/assets/generate',
        body: {},
        ai_confirm: true,
      })
      assertEqual(stub.calls[0].headers['x-manju-ai-confirmed'], '1', 'mw_api_request 也透传授权头')
    })
  })

  await test('output.render：对象→JSON 文本、字符串原样、空值不抛', () => {
    const render = mock.tools.get('mw_status').output.render
    const out = render({}, { ok: true, n: 1 })
    assert(Array.isArray(out) && out.length === 1 && out[0].type === 'text', 'render 返回 text block')
    assertEqual(JSON.parse(out[0].text), { ok: true, n: 1 }, 'render JSON 可解析')
    assertEqual(render({}, 'plain'), [{ type: 'text', text: 'plain' }], 'render 字符串')
    assert(Array.isArray(render({}, null)), 'render null 不抛')
    const circular = {}
    circular.self = circular
    assert(Array.isArray(render({}, circular)), 'render 循环引用不抛')
  })

  await test('技能注册：manju-workbench 已注册、frontmatter 被剥离、source=runtime、resourceBase 存在', () => {
    assertEqual(mock.skills.length, 1, '技能数')
    const skill = mock.skills[0]
    assertEqual(skill.name, 'manju-workbench', 'skill name')
    assert(typeof skill.description === 'string' && skill.description.length > 10, 'skill description')
    assert(typeof skill.content === 'string' && skill.content.startsWith('# 漫剧工坊'), 'skill content 去 frontmatter')
    assert(!skill.content.startsWith('---'), 'content 不应含 frontmatter')
    assertEqual(skill.source, 'runtime', 'skill source')
    assert(path.isAbsolute(skill.path) && existsSync(skill.path), 'skill path 存在')
    assertEqual(skill.resourceBase.kind, 'directory', 'resourceBase')
    assert(skill.content.includes('mw_status'), 'skill 内容含 mw_status')
  })

  await test('0 网络调用即完成注册（apply 不访问网络/不读 token）', () => {
    assertEqual(mock.warnings.length, 0, '无告警')
  })

  await test('dispose 后工具与技能被清理（ctx.effect disposer 生效）', () => {
    const local = createPlugin()
    assertEqual(local.tools.size, 60, '注册 60')
    local.dispose()
    assertEqual(local.tools.size, 0, 'dispose 后工具清空')
  })

  await test('配置：workbenchUrl 尾斜杠被剥离；非法 URL 回退默认 8780', async () => {
    await withStub({}, async (stub) => {
      const withSlash = createPlugin({ workbenchUrl: 'http://127.0.0.1:8780/' })
      await runTool(withSlash, 'mw_projects_list', {})
      assertEqual(stub.calls[0].url, 'http://127.0.0.1:8780/api/projects', '尾斜杠剥离')
      const bad = createPlugin({ workbenchUrl: 'not-a-url' })
      await runTool(bad, 'mw_projects_list', {})
      assertEqual(stub.calls[1].url, 'http://127.0.0.1:8780/api/projects', '非法 URL 回退')
    })
  })
}

async function testRoutingAndSummaries() {
  console.log('\n[C] mock fetch：60 工具路由/body 映射 + 摘要/full 模式')
  const mock = createPlugin()

  const cases = [
    { label: 'mw_status', tool: 'mw_status', args: {}, expect: [{ method: 'GET', path: '/api/status' }, { method: 'GET', path: '/api/queue' }] },
    { label: 'mw_doctor', tool: 'mw_doctor', args: {}, expect: [{ method: 'GET', path: '/api/doctor' }] },
    { label: 'mw_styles_list(full)', tool: 'mw_styles_list', args: { full: true }, expect: [{ method: 'GET', path: '/api/styles' }] },
    { label: 'mw_recipes_list(filters)', tool: 'mw_recipes_list', args: { kind: 'video', rating: 'adult', status: 'active' }, expect: [{ method: 'GET', path: '/api/recipes', query: { kind: 'video', rating: 'adult', status: 'active' } }] },
    { label: 'mw_templates_list(kind)', tool: 'mw_templates_list', args: { kind: 'project' }, expect: [{ method: 'GET', path: '/api/templates', query: { kind: 'project' } }] },
    { label: 'mw_models_list(filter+limit)', tool: 'mw_models_list', args: { kind: 'lora', family: 'h3', limit: 2 }, expect: [{ method: 'GET', path: '/api/models', query: { kind: 'lora', family: 'h3' } }] },
    { label: 'mw_projects_list', tool: 'mw_projects_list', args: {}, expect: [{ method: 'GET', path: '/api/projects' }] },
    { label: 'mw_project_get', tool: 'mw_project_get', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test' }] },
    {
      label: 'mw_project_create',
      tool: 'mw_project_create',
      args: { title: '新项目', template: 'T-PROJ-25DC-SUSPENSE', style: 'd25_c', episodes: 2, segments_per_episode: 1, adult_consent_confirm: true },
      expect: [{ method: 'POST', path: '/api/projects', body: { title: '新项目', template: 'T-PROJ-25DC-SUSPENSE', style: 'd25_c', episodes: 2, segments_per_episode: 1, adult_consent: { confirmed: true, version: '2026-12-22' } } }],
    },
    { label: 'mw_project_import(preview)', tool: 'mw_project_import', args: { source: 'D:/samples/old-project' }, expect: [{ method: 'POST', path: '/api/import/preview', body: { source: 'D:/samples/old-project' } }] },
    {
      label: 'mw_project_import(apply)',
      tool: 'mw_project_import',
      args: { source: 'D:/samples/old-project', apply: true, confirm_adult: true, project_id: 'imported--x', title: '旧项目' },
      expect: [{ method: 'POST', path: '/api/import/apply', body: { source: 'D:/samples/old-project', confirm_adult: true, project_id: 'imported--x', title: '旧项目' } }],
    },
    { label: 'mw_segments_list(ep)', tool: 'mw_segments_list', args: { pid: 'p_test', ep: 2 }, expect: [{ method: 'GET', path: '/api/projects/p_test/segments', query: { ep: '2' } }] },
    {
      label: 'mw_plan_preview',
      tool: 'mw_plan_preview',
      args: { pid: 'p_test', scope: { kind: 'segment', ep: 1, seg: 2 }, patch: { video_recipe: 'R-VID-REF2VA' }, apply_to: 'existing', base_revision: 3 },
      expect: [{ method: 'POST', path: '/api/projects/p_test/plan/preview', body: { scope: { kind: 'segment', ep: 1, seg: 2 }, patch: { video_recipe: 'R-VID-REF2VA' }, apply_to: 'existing', base_revision: 3 } }],
    },
    {
      label: 'mw_switch_apply',
      tool: 'mw_switch_apply',
      args: { pid: 'p_test', scope: { kind: 'project' }, patch: { style: 'd25_a' }, apply: 'rerun', apply_to: 'existing', confirm: true, ack_warnings: ['*'], adult_consent: true, base_revision: 2, expected_plan_hash: 'ph' },
      expect: [{ method: 'POST', path: '/api/projects/p_test/switch', body: { scope: { kind: 'project' }, patch: { style: 'd25_a' }, apply: 'rerun', apply_to: 'existing', confirm: true, ack_warnings: ['*'], adult_consent: { confirmed: true, version: '2026-12-22' }, base_revision: 2, expected_plan_hash: 'ph' } }],
    },
    { label: 'mw_validate', tool: 'mw_validate', args: { pid: 'p_test' }, expect: [{ method: 'POST', path: '/api/projects/p_test/validate', body: undefined }] },
    {
      label: 'mw_screenplay_parse(preview)',
      tool: 'mw_screenplay_parse',
      args: { pid: 'p_test', text: '第1场 测试\n林晚：台词', ep: 1, apply: false, auto_prompts: false },
      expect: [{ method: 'POST', path: '/api/projects/p_test/screenplay/parse', body: { apply: false, replace: false, confirm: false, auto_prompts: false, ep: 1, text: '第1场 测试\n林晚：台词' } }],
    },
    {
      label: 'mw_prompts_compile',
      tool: 'mw_prompts_compile',
      args: { pid: 'p_test', ep: 1, segs: [1, 2], force: true },
      expect: [{ method: 'POST', path: '/api/projects/p_test/prompts/compile', body: { ep: 1, segs: [1, 2], force: true, auto: false } }],
    },
    {
      label: 'mw_prompt_update',
      tool: 'mw_prompt_update',
      args: { sid: 's_1', prompt_text: '提示词' },
      expect: [{ method: 'PUT', path: '/api/segments/s_1/prompts', body: { prompt_text: '提示词', select: true } }],
    },
    { label: 'mw_assets_list', tool: 'mw_assets_list', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test/assets' }] },
    {
      label: 'mw_assets_generate',
      tool: 'mw_assets_generate',
      args: { pid: 'p_test', targets: ['a_1', 'a_2'], confirm: true },
      expect: [{ method: 'POST', path: '/api/projects/p_test/assets/generate', body: { targets: ['a_1', 'a_2'], confirm: true } }],
    },
    { label: 'mw_assets_generate(no-confirm)', tool: 'mw_assets_generate', args: { pid: 'p_test' }, expect: [{ method: 'POST', path: '/api/projects/p_test/assets/generate', body: {} }] },
    {
      label: 'mw_keyframes_generate',
      tool: 'mw_keyframes_generate',
      args: { pid: 'p_test', ep: 1, segs: [1, 2], confirm: true, force: true },
      expect: [{ method: 'POST', path: '/api/projects/p_test/keyframes/generate', body: { ep: 1, segs: [1, 2], confirm: true, force: true } }],
    },
    {
      label: 'mw_continue',
      tool: 'mw_continue',
      args: { pid: 'p_test', confirm: true, segments: ['seg001'] },
      expect: [{ method: 'POST', path: '/api/projects/p_test/continue', body: { segments: ['seg001'], confirm: true } }],
    },
    {
      label: 'mw_video_generate',
      tool: 'mw_video_generate',
      args: { pid: 'p_test', ep: 1, segs: [1], mode: 'i2va', confirm: true },
      expect: [{ method: 'POST', path: '/api/projects/p_test/video/generate', body: { ep: 1, segs: [1], mode: 'i2va', confirm: true } }],
    },
    { label: 'mw_jobs_list(pid)', tool: 'mw_jobs_list', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test/jobs', query: { limit: '20' } }] },
    {
      label: 'mw_jobs_list(project+filter)',
      tool: 'mw_jobs_list',
      args: { project: 'p_test', status: 'failed', stage: 'video', limit: 5 },
      expect: [{ method: 'GET', path: '/api/jobs', query: { project: 'p_test', status: 'failed', stage: 'video', limit: '5' } }],
    },
    { label: 'mw_job_get', tool: 'mw_job_get', args: { jid: 'j_1' }, expect: [{ method: 'GET', path: '/api/jobs/j_1' }] },
    { label: 'mw_job_cancel', tool: 'mw_job_cancel', args: { jid: 'j_1' }, expect: [{ method: 'POST', path: '/api/jobs/j_1/cancel', body: undefined }] },
    { label: 'mw_job_retry', tool: 'mw_job_retry', args: { jid: 'j_1' }, expect: [{ method: 'POST', path: '/api/jobs/j_1/retry', body: undefined }] },
    { label: 'mw_queue', tool: 'mw_queue', args: {}, expect: [{ method: 'GET', path: '/api/queue' }] },
    {
      label: 'mw_finish_run',
      tool: 'mw_finish_run',
      args: { pid: 'p_test', ep: 1, template: 'FT-STD-HARDSUB', confirm: true, subtitles: false, music: 'D:/audio/bgm.wav' },
      expect: [{ method: 'POST', path: '/api/projects/p_test/finish', body: { ep: 1, template: 'FT-STD-HARDSUB', confirm: true, subtitles: false, music: 'D:/audio/bgm.wav' } }],
    },
    { label: 'mw_finish_status', tool: 'mw_finish_status', args: { pid: 'p_test', ep: 1 }, expect: [{ method: 'GET', path: '/api/projects/p_test/finish', query: { ep: '1' } }] },
    { label: 'mw_deliver', tool: 'mw_deliver', args: { pid: 'p_test', ep: 2, delivery_id: 'd_1' }, expect: [{ method: 'POST', path: '/api/projects/p_test/deliver', body: { ep: 2, delivery_id: 'd_1' } }] },
    { label: 'mw_workflow_list', tool: 'mw_workflow_list', args: {}, expect: [{ method: 'GET', path: '/api/workflows' }] },
    { label: 'mw_workflow_get', tool: 'mw_workflow_get', args: { wid: 'wf_test' }, expect: [{ method: 'GET', path: '/api/workflows/wf_test' }] },
    { label: 'mw_workflow_get(sections)', tool: 'mw_workflow_get', args: { wid: 'wf_test', sections: ['graph', 'analysis'] }, expect: [{ method: 'GET', path: '/api/workflows/wf_test' }] },
    {
      label: 'mw_workflow_import',
      tool: 'mw_workflow_import',
      args: { json: { '1': { class_type: 'UNETLoader', inputs: {} } }, name: '导入的工作流', kind_hint: 'image' },
      expect: [{ method: 'POST', path: '/api/workflows/import', body: { json: { '1': { class_type: 'UNETLoader', inputs: {} } }, name: '导入的工作流', kind_hint: 'image' } }],
    },
    {
      label: 'mw_workflow_generate(recipe)',
      tool: 'mw_workflow_generate',
      args: {
        recipe_id: 'R-IMG-25D-V1',
        name: '生成的工作流',
        prompt: '一个女孩',
        negative: '模糊',
        seed: 42,
        steps: 20,
        cfg: 3.5,
        sampler: 'euler',
        scheduler: 'simple',
        size: '1024x1024',
        duration_sec: 5,
        fps: 24,
        mode: 'ref2va',
        refs: ['D:/ref.png'],
        first_frame: 'D:/first.png',
        loras: [{ name: 'a.safetensors', strength: 1 }],
        base: 'base.safetensors',
        vae: 'vae.safetensors',
      },
      expect: [{
        method: 'POST',
        path: '/api/workflows/generate',
        body: {
          recipe_id: 'R-IMG-25D-V1',
          name: '生成的工作流',
          prompt: '一个女孩',
          negative: '模糊',
          seed: 42,
          steps: 20,
          cfg: 3.5,
          sampler: 'euler',
          scheduler: 'simple',
          size: '1024x1024',
          duration_sec: 5,
          fps: 24,
          mode: 'ref2va',
          refs: ['D:/ref.png'],
          first_frame: 'D:/first.png',
          loras: [{ name: 'a.safetensors', strength: 1 }],
          base: 'base.safetensors',
          vae: 'vae.safetensors',
        },
      }],
    },
    {
      label: 'mw_workflow_generate(graph)',
      tool: 'mw_workflow_generate',
      args: { name: '直接导入', graph: { '1': { class_type: 'UNETLoader', inputs: {} } } },
      expect: [{ method: 'POST', path: '/api/workflows/generate', body: { name: '直接导入', graph: { '1': { class_type: 'UNETLoader', inputs: {} } } } }],
    },
    {
      label: 'mw_workflow_patch',
      tool: 'mw_workflow_patch',
      args: { wid: 'wf_test', name: '新名字', bindings: { prompt: '新提示词' } },
      expect: [{ method: 'PATCH', path: '/api/workflows/wf_test', body: { name: '新名字', bindings: { prompt: '新提示词' } } }],
    },
    {
      label: 'mw_workflow_weights_update',
      tool: 'mw_workflow_weights_update',
      args: { wid: 'wf_test', updates: [{ node_id: '1', field: 'unet_name', value: 'b.safetensors' }] },
      expect: [{ method: 'POST', path: '/api/workflows/wf_test/weights', body: { updates: [{ node_id: '1', field: 'unet_name', value: 'b.safetensors' }] } }],
    },
    {
      label: 'mw_workflow_lora_add',
      tool: 'mw_workflow_lora_add',
      args: { wid: 'wf_test', lora_name: 'a.safetensors', strength: 0.8, class_type: 'LoraLoaderModelOnly' },
      expect: [{ method: 'POST', path: '/api/workflows/wf_test/loras', body: { lora_name: 'a.safetensors', strength: 0.8, class_type: 'LoraLoaderModelOnly' } }],
    },
    {
      label: 'mw_workflow_lora_update',
      tool: 'mw_workflow_lora_update',
      args: { wid: 'wf_test', nid: '8', strength: 0.5, strength_clip: 0.4 },
      expect: [{ method: 'PATCH', path: '/api/workflows/wf_test/loras/8', body: { strength: 0.5, strength_clip: 0.4 } }],
    },
    { label: 'mw_workflow_lora_delete', tool: 'mw_workflow_lora_delete', args: { wid: 'wf_test', nid: '8' }, expect: [{ method: 'DELETE', path: '/api/workflows/wf_test/loras/8', body: undefined }] },
    {
      label: 'mw_workflow_run',
      tool: 'mw_workflow_run',
      args: { wid: 'wf_test', prompt: '运行提示词', negative_prompt: '坏', images: { image_1: 'D:/a.png' }, params: { seed: 1, steps: 2 }, project_id: 'p_test' },
      expect: [{ method: 'POST', path: '/api/workflows/wf_test/run', body: { prompt: '运行提示词', negative_prompt: '坏', images: { image_1: 'D:/a.png' }, params: { seed: 1, steps: 2 }, project_id: 'p_test' } }],
    },
    { label: 'mw_workflow_run_get', tool: 'mw_workflow_run_get', args: { rid: 'wfr_1' }, expect: [{ method: 'GET', path: '/api/workflows/runs/wfr_1' }] },
    { label: 'mw_workflow_run_cancel', tool: 'mw_workflow_run_cancel', args: { rid: 'wfr_1' }, expect: [{ method: 'POST', path: '/api/workflows/runs/wfr_1/cancel', body: undefined }] },
    { label: 'mw_workflow_runs', tool: 'mw_workflow_runs', args: { wid: 'wf_test', limit: 5 }, expect: [{ method: 'GET', path: '/api/workflows/wf_test/runs', query: { limit: '5' } }] },
    { label: 'mw_canvas_get', tool: 'mw_canvas_get', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test/canvas' }] },
    {
      label: 'mw_canvas_save',
      tool: 'mw_canvas_save',
      args: { pid: 'p_test', doc: { schema_version: 1, nodes: [], edges: [] }, base_version: 1 },
      expect: [{ method: 'PUT', path: '/api/projects/p_test/canvas', body: { doc: { schema_version: 1, nodes: [], edges: [] }, base_version: 1 } }],
    },
    {
      label: 'mw_canvas_ops',
      tool: 'mw_canvas_ops',
      args: { pid: 'p_test', ops: [{ op: 'add_node', node: { type: 'text', title: '节点' } }], base_version: 1 },
      expect: [{ method: 'POST', path: '/api/projects/p_test/canvas/ops', body: { ops: [{ op: 'add_node', node: { type: 'text', title: '节点' } }], base_version: 1 } }],
    },
    { label: 'mw_edit_get(default ep)', tool: 'mw_edit_get', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test/edit', query: { ep: '1' } }] },
    { label: 'mw_edit_sources(ep)', tool: 'mw_edit_sources', args: { pid: 'p_test', ep: 2 }, expect: [{ method: 'GET', path: '/api/projects/p_test/edit/sources', query: { ep: '2' } }] },
    {
      label: 'mw_edit_save',
      tool: 'mw_edit_save',
      args: { pid: 'p_test', ep: 2, doc: { schema_version: 1, tracks: [] }, base_version: 1 },
      expect: [{ method: 'PUT', path: '/api/projects/p_test/edit', query: { ep: '2' }, body: { ep: 2, doc: { schema_version: 1, tracks: [] }, base_version: 1 } }],
    },
    {
      label: 'mw_edit_ops(default ep)',
      tool: 'mw_edit_ops',
      args: { pid: 'p_test', ops: [{ op: 'add_clip', clip_id: 'clip_1', start: 0 }], base_version: 1 },
      expect: [{ method: 'POST', path: '/api/projects/p_test/edit/ops', query: { ep: '1' }, body: { ep: 1, ops: [{ op: 'add_clip', clip_id: 'clip_1', start: 0 }], base_version: 1 } }],
    },
    {
      label: 'mw_edit_render(flags)',
      tool: 'mw_edit_render',
      args: { pid: 'p_test', ep: 1, subtitles: true, cards: false, rate_1_25: false },
      expect: [{ method: 'POST', path: '/api/projects/p_test/edit/render', query: { ep: '1' }, body: { ep: 1, subtitles: true, cards: false, rate_1_25: false } }],
    },
    { label: 'mw_edit_render(defaults)', tool: 'mw_edit_render', args: { pid: 'p_test' }, expect: [{ method: 'POST', path: '/api/projects/p_test/edit/render', query: { ep: '1' }, body: { ep: 1 } }] },
    { label: 'mw_subtitles_get(default ep)', tool: 'mw_subtitles_get', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test/subtitles', query: { ep: '1' } }] },
    {
      label: 'mw_subtitles_save',
      tool: 'mw_subtitles_save',
      args: { pid: 'p_test', ep: 2, doc: { schema_version: 1, cues: [] }, base_version: 3 },
      expect: [{ method: 'PUT', path: '/api/projects/p_test/subtitles', query: { ep: '2' }, body: { ep: 2, doc: { schema_version: 1, cues: [] }, base_version: 3 } }],
    },
    {
      label: 'mw_subtitles_ops',
      tool: 'mw_subtitles_ops',
      args: { pid: 'p_test', ops: [{ op: 'add_cue', start: 0, end: 1, text: '台词' }] },
      expect: [{ method: 'POST', path: '/api/projects/p_test/subtitles/ops', query: { ep: '1' }, body: { ep: 1, ops: [{ op: 'add_cue', start: 0, end: 1, text: '台词' }] } }],
    },
    { label: 'mw_subtitles_from_segments', tool: 'mw_subtitles_from_segments', args: { pid: 'p_test', ep: 1 }, expect: [{ method: 'POST', path: '/api/projects/p_test/subtitles/from-segments', query: { ep: '1' }, body: { ep: 1 } }] },
    { label: 'mw_subtitles_export', tool: 'mw_subtitles_export', args: { pid: 'p_test', ep: 2 }, expect: [{ method: 'GET', path: '/api/projects/p_test/subtitles/export', query: { ep: '2' } }] },
    { label: 'mw_cards_get(default ep)', tool: 'mw_cards_get', args: { pid: 'p_test' }, expect: [{ method: 'GET', path: '/api/projects/p_test/cards', query: { ep: '1' } }] },
    {
      label: 'mw_cards_save',
      tool: 'mw_cards_save',
      args: { pid: 'p_test', doc: { schema_version: 1, cards: [] }, base_version: 2 },
      expect: [{ method: 'PUT', path: '/api/projects/p_test/cards', query: { ep: '1' }, body: { ep: 1, doc: { schema_version: 1, cards: [] }, base_version: 2 } }],
    },
    {
      label: 'mw_cards_ops',
      tool: 'mw_cards_ops',
      args: { pid: 'p_test', ep: 2, ops: [{ op: 'add_card', text: '卡片', start: 0, end: 1 }], base_version: 1 },
      expect: [{ method: 'POST', path: '/api/projects/p_test/cards/ops', query: { ep: '2' }, body: { ep: 2, ops: [{ op: 'add_card', text: '卡片', start: 0, end: 1 }], base_version: 1 } }],
    },
    { label: 'mw_api_request(GET+query)', tool: 'mw_api_request', args: { method: 'GET', path: '/api/workflows?limit=5' }, expect: [{ method: 'GET', path: '/api/workflows', query: { limit: '5' } }] },
    { label: 'mw_api_request(POST+body)', tool: 'mw_api_request', args: { method: 'POST', path: '/api/projects', body: { title: '自定义 API' } }, expect: [{ method: 'POST', path: '/api/projects', body: { title: '自定义 API' } }] },
    { label: 'mw_api_request(DELETE)', tool: 'mw_api_request', args: { method: 'DELETE', path: '/api/workflows/wf_test/loras/8' }, expect: [{ method: 'DELETE', path: '/api/workflows/wf_test/loras/8', body: undefined }] },
  ]

  for (const testCase of cases) {
    await test(`route ${testCase.label}`, async () => {
      await withStub({}, async (stub) => {
        const result = await runTool(mock, testCase.tool, testCase.args)
        assert(result && result.ok === true, `结果 ok!=true: ${show(result)}`)
        assertEqual(stub.calls.length, testCase.expect.length, `${testCase.label} 请求次数`)
        for (let index = 0; index < testCase.expect.length; index += 1) {
          const want = testCase.expect[index]
          const got = stub.calls[index]
          assertEqual(got.method, want.method, `${testCase.label} #${index} method`)
          const gotUrl = new URL(got.url)
          assertEqual(gotUrl.pathname, want.path, `${testCase.label} #${index} path`)
          if (want.query) {
            assertEqual(Object.fromEntries(gotUrl.searchParams.entries()), want.query, `${testCase.label} #${index} query`)
          }
          if ('body' in want) assertEqual(got.body, want.body, `${testCase.label} #${index} body`)
        }
        assertEqual(stub.calls[0].headers['x-manju-actor'], 'agent', 'X-Manju-Actor 审计头')
        assert(!('x-manju-token' in stub.calls[0].headers), '不发送 X-Manju-Token')
        assert(!('authorization' in stub.calls[0].headers), '不发送 Authorization')
      })
    })
  }

  await test('mw_status：摘要（comfy/worker/external_busy/plugin）且不泄漏 token', async () => {
    await withStub({}, async () => {
      const result = await runTool(mock, 'mw_status', {})
      assertEqual(result.ok, true, 'ok')
      assertEqual(result.summary.comfy_online, false, 'comfy_online')
      assertEqual(result.summary.worker_alive, true, 'worker_alive')
      assertEqual(result.summary.external_busy, null, 'external_busy')
      assertEqual(result.summary.job_counts.queued, 2, 'job_counts')
      assertEqual(result.plugin.workbenchUrl, WORKBENCH_URL, 'plugin.workbenchUrl')
      assertEqual(result.plugin.auth, 'none', 'plugin.auth')
      assertEqual(result.queue.comfy.queue, null, 'queue.comfy.queue')
      assertEqual(result.workbench.comfy.detail, 'connection refused', 'comfy detail')
      assertEqual(result.self_check, undefined, '默认不做程序性探针')
    })
  })

  await test('mw_status：self_check 追加程序性探针，不发起对话', async () => {
    await withStub(
      {
        'POST /api/health/check': () => ({
          ok: true,
          data: {
            ok: true,
            mode: 'programmatic',
            ai_invoked: false,
            conversation_created: false,
            dsh: { probe: { ok: true, latency_ms: 12.5 } },
          },
        }),
      },
      async (stub) => {
        const result = await runTool(mock, 'mw_status', { self_check: true })
        assertEqual(result.ok, true, 'tool ok')
        assertEqual(result.self_check.ok, true, 'self_check.ok')
        assertEqual(result.self_check.mode, 'programmatic', 'self_check.mode')
        assertEqual(result.self_check.conversation_created, false, 'self_check 不创建会话')
        assertEqual(result.summary.self_check_ok, true, 'summary.self_check_ok')
        assert(
          stub.calls.some((call) => call.method === 'POST' && call.url.endsWith('/api/health/check')),
          '应调用 POST /api/health/check',
        )
      },
    )
  })

  await test('mw_doctor：healthy/failed_checks 映射', async () => {
    await withStub({}, async () => {
      const result = await runTool(mock, 'mw_doctor', {})
      assertEqual(result.ok, true, 'tool ok')
      assertEqual(result.healthy, true, 'healthy')
      assertEqual(result.failed_checks, ['comfyui'], 'failed_checks')
      assertEqual(result.checks.length, 3, 'checks')
    })
  })

  await test('mw_styles_list：brief 含 fourview_urls、隐藏 pitfalls；full 返回原始', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_styles_list', {})
      assertEqual(brief.items[0].id, 'd25_c', 'id')
      assertEqual(brief.items[0].fourview_urls.length, 1, 'fourview_urls')
      assertEqual(brief.items[0].pitfalls, undefined, 'brief 不含 pitfalls')
      assertEqual(brief.brief, true, 'brief flag')
      const full = await runTool(mock, 'mw_styles_list', { full: true })
      assertEqual(full.items[0].pitfalls.length, 1, 'full 含 pitfalls')
      assertEqual(full.brief, undefined, 'full 无 brief')
    })
  })

  await test('mw_recipes_list：brief 保留 summary/warnings、隐藏原始 notes；full 返回原始', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_recipes_list', { kind: 'video' })
      assertEqual(brief.items[0].summary, 'Ref2VA 20 步', 'summary')
      assertEqual(brief.items[0].warnings, ['不挂 turbo'], 'warnings')
      assertEqual(brief.items[0].notes, undefined, 'brief 不含 notes')
      const full = await runTool(mock, 'mw_recipes_list', { full: true })
      assertIncludes(full.items[0].notes, 'big raw field', 'full notes')
    })
  })

  await test('mw_templates_list：project 保留 definition；prompt 原始 template 只在 full 出现', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_templates_list', {})
      assertEqual(brief.items[0].definition.style, 'd25_c', 'project definition')
      assertEqual(brief.items[1].template, undefined, 'brief 不含 prompt template')
      const full = await runTool(mock, 'mw_templates_list', { full: true })
      assertIncludes(full.items[1].template, 'raw prompt template', 'full template')
    })
  })

  await test('mw_models_list：limit/offset 分页、brief 字段、truncated、full 模式', async () => {
    await withStub({}, async () => {
      const page1 = await runTool(mock, 'mw_models_list', { kind: 'lora', family: 'h3', limit: 2 })
      assertEqual(page1.items.length, 2, 'page1 length')
      assertEqual(page1.total, 3, 'total')
      assertEqual(page1.shown, 2, 'shown')
      assertEqual(page1.truncated, true, 'truncated')
      assertEqual(page1.items[0].notes, 'first', 'brief notes')
      const page2 = await runTool(mock, 'mw_models_list', { limit: 2, offset: 2 })
      assertEqual(page2.items.length, 1, 'page2 length')
      assertEqual(page2.items[0].id, 'm3', 'page2 item')
      assertEqual(page2.truncated, false, 'page2 not truncated')
      const full = await runTool(mock, 'mw_models_list', { limit: 1, full: true })
      assertEqual(full.brief, false, 'full brief=false')
    })
  })

  await test('mw_project_create：返回 project/summary/plan 摘要；full:true 返回完整 plan', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_project_create', { title: '新项目', style: 'd25_c' })
      assertEqual(brief.project.id, 'p_new', 'project.id')
      assertEqual(brief.summary.segment_count, 2, 'summary')
      assertEqual(brief.plan.plan_hash, 'ph-new', 'plan.plan_hash')
      assertEqual(brief.plan.image.engine, 'qwen_t2i', 'plan.image.engine')
      assertEqual(brief.plan.raw_heavy_field, undefined, '摘要不含 raw')
      assertEqual(brief.brief, true, 'brief')
      const full = await runTool(mock, 'mw_project_create', { title: '新项目', full: true })
      assertEqual(full.plan.raw_heavy_field, 'only when full:true', 'full 返回原始 plan')
    })
  })

  await test('mw_project_import：preview 保留 importable（含 ok:false 报告）；apply 成功', async () => {
    await withStub({ 'POST /api/import/preview': () => ({ ok: true, data: { ok: false, errors: ['旧项目缺少 project.json'], warnings: [] } }) }, async () => {
      const preview = await runTool(mock, 'mw_project_import', { source: 'D:/samples/bad' })
      assertEqual(preview.ok, true, 'tool ok')
      assertEqual(preview.mode, 'preview', 'mode')
      assertEqual(preview.importable, false, 'importable=false')
      assertEqual(preview.errors, ['旧项目缺少 project.json'], 'errors 保留')
    })
    await withStub({}, async () => {
      const applied = await runTool(mock, 'mw_project_import', { source: 'D:/samples/old-project', apply: true })
      assertEqual(applied.mode, 'apply', 'mode apply')
      assertEqual(applied.project_id, 'imported--proj', 'project_id')
      assertEqual(applied.counts.segments, 10, 'counts')
    })
  })

  await test('mw_plan_preview：摘要（impact/validation/effective_plan/plans brief）；full:true 返回原始', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_plan_preview', { pid: 'p_test', scope: { kind: 'project' }, patch: { style: 'd25_a' } })
      assertEqual(brief.ok, true, 'ok')
      assertEqual(brief.brief, true, 'brief')
      assertEqual(brief.effective_plan.style, 'd25_a', 'effective style')
      assertEqual(brief.effective_plan.engines.image, 'qwen_t2i', 'engines.image')
      assertEqual(brief.effective_plan.raw_heavy_field, undefined, '摘要不含 raw')
      assertEqual(brief.plans.length, 1, 'plans length')
      assertEqual(brief.plans[0].plan_hash, 'ph1', 'plan brief hash')
      assertEqual(brief.plans[0].plan, undefined, 'plans brief 不含完整 plan')
      assertEqual(brief.impact.requires_confirm, true, 'impact.requires_confirm')
      assertEqual(brief.impact.affected.length, 1, 'impact.affected')
      assertEqual(brief.validation.ok, true, 'validation.ok')
      assertEqual(brief.revision, 2, 'revision')
      const full = await runTool(mock, 'mw_plan_preview', { pid: 'p_test', scope: { kind: 'project' }, patch: {}, full: true })
      assertEqual(full.effective_plan.raw_heavy_field, 'only when full:true', 'full effective_plan')
      assertEqual(full.plans[0].plan.raw_marker, 'raw-plan-only-in-full', 'full plans')
    })
  })

  await test('mw_switch_apply：返回 plan/impact/run_id/job_ids 摘要；full:true 返回原始', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_switch_apply', { pid: 'p_test', scope: { kind: 'project' }, patch: { style: 'd25_a' }, apply: 'rerun', apply_to: 'existing', confirm: true })
      assertEqual(brief.revision, 3, 'revision')
      assertEqual(brief.applied, 'rerun', 'applied')
      assertEqual(brief.override_id, 'o_1', 'override_id')
      assertEqual(brief.run_id, 'r_1', 'run_id')
      assertEqual(brief.job_ids, ['j_1', 'j_2'], 'job_ids')
      assertEqual(brief.plans[0].raw_marker, undefined, 'brief plan 不含 raw')
      assertEqual(brief.plan.plan_hash, 'ph2', 'plan hash')
      const full = await runTool(mock, 'mw_switch_apply', { pid: 'p_test', scope: { kind: 'project' }, patch: { style: 'd25_a' }, apply: 'plan', apply_to: 'existing', full: true })
      assertEqual(full.plans[0].plan.raw_marker, 'x', 'full plans raw')
    })
  })

  await test('mw_screenplay_parse：preview 标记“仅预览”；apply:true 传递 replace/confirm', async () => {
    await withStub({}, async (stub) => {
      const preview = await runTool(mock, 'mw_screenplay_parse', { pid: 'p_test', text: '第1场\n林晚：台词' })
      assertEqual(preview.applied, false, 'applied=false')
      assertIncludes(preview.note, '仅预览', 'note')
      assertEqual(stub.calls[0].body.apply, false, 'body.apply=false')
      await runTool(mock, 'mw_screenplay_parse', { pid: 'p_test', text: '第1场\n林晚：台词', apply: true, replace: true, confirm: true })
      const body = stub.calls[1].body
      assertEqual(body.apply, true, 'apply')
      assertEqual(body.replace, true, 'replace')
      assertEqual(body.confirm, true, 'confirm')
      assertEqual(body.auto_prompts, true, 'auto_prompts 默认 true')
    })
  })

  await test('mw_jobs_list：默认精简（不含 params/result）、full:true 返回原始', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_jobs_list', { pid: 'p_test' })
      assertEqual(brief.brief, true, 'brief')
      assertEqual(brief.items[0].id, 'j_1', 'id')
      assertEqual(brief.items[0].status, 'running', 'status')
      assertEqual(brief.items[0].params, undefined, 'brief 不含 params')
      assertEqual(brief.items[0].result, undefined, 'brief 不含 result')
      const full = await runTool(mock, 'mw_jobs_list', { pid: 'p_test', full: true })
      assertEqual(full.items[0].params.huge, 'should be hidden in brief', 'full params')
      const failed = await runTool(mock, 'mw_jobs_list', { project: 'p_test', status: 'failed', stage: 'video' })
      assertEqual(failed.items[0].error_code, 'E_OOM', '失败错误码保留')
      assertEqual(failed.items[0].params, undefined, '失败 brief 不含 params')
    })
  })

  await test('mw_queue：摘要（worker/external_busy），去掉 comfy.queue.raw', async () => {
    await withStub(
      {
        'GET /api/queue': () => ({
          ok: true,
          data: {
            worker: { id: 'w', alive: true, current_job_id: 'j_1', paused: false },
            counts: { running: 1 },
            comfy: { url: 'http://127.0.0.1:8188', online: true, queue: { running: ['p1'], pending: [], running_count: 1, pending_count: 0, busy: true, raw: { huge: 'drop me' } } },
          },
        }),
      },
      async () => {
        const result = await runTool(mock, 'mw_queue', {})
        assertEqual(result.summary.worker_alive, true, 'worker_alive')
        assertEqual(result.summary.comfy_busy, true, 'comfy_busy')
        assertEqual(result.summary.external_running, 1, 'external_running')
        assertEqual(result.comfy.queue.raw, undefined, '去掉 raw')
        assertEqual(result.worker.current_job_id, 'j_1', 'current_job_id')
      },
    )
  })

  await test('mw_finish_run/finish_status/deliver：契约字段原样透传', async () => {
    await withStub({}, async () => {
      const run = await runTool(mock, 'mw_finish_run', { pid: 'p_test', ep: 1 })
      assertEqual(run.delivery_id, 'd_1', 'delivery_id')
      assertEqual(run.status, 'succeeded', 'status')
      assertEqual(run.subtitles.burned, true, 'subtitles.burned')
      assertEqual(run.files[0].tier, '1x', 'files')
      const status = await runTool(mock, 'mw_finish_status', { pid: 'p_test' })
      assertEqual(status.available, true, 'available')
      assertEqual(status.latest.delivery_id, 'd_1', 'latest')
      const deliver = await runTool(mock, 'mw_deliver', { pid: 'p_test', ep: 1 })
      assertEqual(deliver.manifest_rel_path, '05_finish/deliver-manifest.json', 'manifest_rel_path')
      assertEqual(deliver.delivery_id, 'd_1', 'delivery_id')
    })
  })

  await test('mw_validate：valid/errors/warns/needs_adult_consent', async () => {
    await withStub({ 'POST /api/projects/p_test/validate': () => ({ ok: true, data: { project_id: 'p_test', ok: false, errors: [{ code: 'C01', message: 'Pika x TURBO' }], warns: [{ code: 'W01', message: 'w' }], needs_adult_consent: true } }) }, async () => {
      const result = await runTool(mock, 'mw_validate', { pid: 'p_test' })
      assertEqual(result.ok, true, 'tool ok')
      assertEqual(result.valid, false, 'valid=false')
      assertEqual(result.errors[0].code, 'C01', 'errors')
      assertEqual(result.warns[0].code, 'W01', 'warns')
      assertEqual(result.needs_adult_consent, true, 'needs_adult_consent')
    })
  })

  await test('mw_workflow_get：默认省略 graph、保留 analysis/bindings；sections 可只取指定章节', async () => {
    await withStub({}, async () => {
      const brief = await runTool(mock, 'mw_workflow_get', { wid: 'wf_test' })
      assertEqual(brief.ok, true, 'ok')
      assertEqual(brief.id, 'wf_test', 'id')
      assertEqual(brief.graph, undefined, '默认不含 graph')
      assertEqual(brief.analysis.kind, 'image', 'analysis 保留')
      assertEqual(brief.bindings[0].key, 'prompt', 'bindings 保留')
      assertEqual(brief.brief, true, 'brief flag')
      const graphOnly = await runTool(mock, 'mw_workflow_get', { wid: 'wf_test', sections: ['graph'] })
      assert(graphOnly.graph && graphOnly.graph['1'], 'sections:["graph"] 返回 graph')
      assertEqual(graphOnly.analysis, undefined, '只取 graph 时不含 analysis')
      assertEqual(graphOnly.name, '测试工作流', 'summary 字段保留')
    })
  })

  await test('mw_workflow_import/patch/weights/lora_*：返回 workflow 省略 graph，lora_add 保留 node_id', async () => {
    await withStub({}, async () => {
      const imported = await runTool(mock, 'mw_workflow_import', { json: { '1': { class_type: 'UNETLoader', inputs: {} } }, name: '导入' })
      assertEqual(imported.workflow.name, '导入', 'import 名称')
      assertEqual(imported.workflow.graph, undefined, 'import 省略 graph')
      assert(imported.workflow.analysis, 'import 保留 analysis')
      const patched = await runTool(mock, 'mw_workflow_patch', { wid: 'wf_test', name: '新名字' })
      assertEqual(patched.workflow.name, '新名字', 'patch 名称')
      assertEqual(patched.workflow.graph, undefined, 'patch 省略 graph')
      const weights = await runTool(mock, 'mw_workflow_weights_update', { wid: 'wf_test', updates: [{ node_id: '1', field: 'unet_name', value: 'b.safetensors' }] })
      assertEqual(weights.workflow.graph, undefined, 'weights 省略 graph')
      const added = await runTool(mock, 'mw_workflow_lora_add', { wid: 'wf_test', lora_name: 'a.safetensors' })
      assertEqual(added.node_id, '9', 'add 返回 node_id')
      assertEqual(added.workflow.graph, undefined, 'add 省略 graph')
      const updated = await runTool(mock, 'mw_workflow_lora_update', { wid: 'wf_test', nid: '8', strength: 0.5 })
      assertEqual(updated.workflow.graph, undefined, 'update 省略 graph')
      const removed = await runTool(mock, 'mw_workflow_lora_delete', { wid: 'wf_test', nid: '8' })
      assertEqual(removed.workflow.graph, undefined, 'delete 省略 graph')
    })
  })

  await test('mw_workflow_run：提交即返回 run_id/status；run_get 输出与 runs 历史', async () => {
    await withStub({}, async () => {
      const started = await runTool(mock, 'mw_workflow_run', { wid: 'wf_test', prompt: '运行' })
      assertEqual(started.run_id, 'wfr_1', 'run_id')
      assertEqual(started.status, 'queued', 'status queued')
      assert(typeof started.poll === 'string' && started.poll.includes('mw_workflow_run_get'), 'poll 提示')
      const run = await runTool(mock, 'mw_workflow_run_get', { rid: 'wfr_1' })
      assertEqual(run.status, 'succeeded', 'run status')
      assertEqual(run.outputs[0].url, '/api/workflows/media/workflows/wf_test/wfr_1/out.png', 'output url')
      const cancelled = await runTool(mock, 'mw_workflow_run_cancel', { rid: 'wfr_1' })
      assertEqual(cancelled.cancel_requested, true, 'cancel_requested')
      const history = await runTool(mock, 'mw_workflow_runs', { wid: 'wf_test' })
      assertEqual(history.items[0].run_id, 'wfr_1', 'runs item')
      assertEqual(history.limit, 30, '默认 limit 30')
    })
  })

  await test('mw_workflow_generate：返回 workflow（省略 graph）与 source', async () => {
    await withStub({}, async () => {
      const generated = await runTool(mock, 'mw_workflow_generate', { recipe_id: 'R-IMG-25D-V1', prompt: '一个女孩' })
      assertEqual(generated.workflow.id, 'wf_gen', 'workflow id')
      assertEqual(generated.workflow.graph, undefined, '省略 graph')
      assertEqual(generated.source.recipe_id, 'R-IMG-25D-V1', 'source 保留')
    })
  })

  await test('mw_api_request：返回 {ok,method,path,data} 并透传 envelope data', async () => {
    await withStub(
      {
        'GET /api/status': () => ({ ok: true, data: { app_version: '9.9.9', marker: 'raw-api' } }),
      },
      async () => {
        const result = await runTool(mock, 'mw_api_request', { method: 'GET', path: '/api/status' })
        assertEqual(result.ok, true, 'ok')
        assertEqual(result.method, 'GET', 'method')
        assertEqual(result.path, '/api/status', 'path')
        assertEqual(result.data.app_version, '9.9.9', 'data 透传')
        assertEqual(result.data.marker, 'raw-api', 'data marker')
      },
    )
  })

  await test('创作工作台：canvas/edit/subtitles/cards 字段透传、版本号与 base_version', async () => {
    await withStub({}, async (stub) => {
      const canvas = await runTool(mock, 'mw_canvas_get', { pid: 'p_test' })
      assertEqual(canvas.doc.schema_version, 1, 'canvas doc')
      assertEqual(canvas.version, 1, 'canvas version')
      const saved = await runTool(mock, 'mw_canvas_save', { pid: 'p_test', doc: { schema_version: 1, nodes: [], edges: [] } })
      assertEqual(saved.version, 2, 'canvas save version')
      assertEqual(stub.calls[1].body.base_version, undefined, '未传 base_version 不发送')
      const ops = await runTool(mock, 'mw_canvas_ops', { pid: 'p_test', ops: [{ op: 'set_viewport', zoom: 1.5 }] })
      assertEqual(ops.created_ids[0], 'n_1', 'created_ids')
      const sources = await runTool(mock, 'mw_edit_sources', { pid: 'p_test' })
      assertEqual(sources.items[0].id, 'clip_1', 'sources id')
      assertEqual(sources.items[0].url, '/api/media/p_test/04_clips/seg001_v1.mp4', 'sources url')
      const rendered = await runTool(mock, 'mw_edit_render', { pid: 'p_test', ep: 1, subtitles: true })
      assertEqual(rendered.files[0].tier, '1x', 'render tier')
      assertEqual(rendered.subtitles.burned, true, 'render subtitles burned')
      assertEqual(rendered.cards.count, 1, 'render cards count')
      assertEqual(rendered.warnings.length, 0, 'render warnings')
      const subtitles = await runTool(mock, 'mw_subtitles_get', { pid: 'p_test' })
      assertEqual(subtitles.doc.cues[0].id, 'cue_1', 'subtitle cue')
      const generated = await runTool(mock, 'mw_subtitles_from_segments', { pid: 'p_test' })
      assertEqual(generated.doc.schema_version, 1, 'from-segments doc')
      const exported = await runTool(mock, 'mw_subtitles_export', { pid: 'p_test' })
      assertIncludes(exported.srt, '00:00:00,500', 'srt 内容')
      assertEqual(exported.count, 1, 'srt count')
      const cards = await runTool(mock, 'mw_cards_get', { pid: 'p_test' })
      assertEqual(cards.doc.cards[0].text, '林晚\n24岁 · 插画师', 'card text')
      const cardsOps = await runTool(mock, 'mw_cards_ops', { pid: 'p_test', ops: [{ op: 'delete_card', id: 'card_1' }] })
      assertEqual(cardsOps.version, 3, 'cards ops version')
    })
  })
}

async function testErrorsAndValidation() {
  console.log('\n[D] 错误映射 / 参数校验 / 确认守卫 / 取消')
  const mock = createPlugin()

  await test('409 E_CONFIRM_REQUIRED 原样映射（含 fix/details，不吞）', async () => {
    const envelope = { ok: false, error: { code: 'E_CONFIRM_REQUIRED', message: '本次将生成 4 个资产（>3），需要确认', fix: '带 confirm:true 重新提交', details: { count: 4, targets: ['a1', 'a2', 'a3', 'a4'] } } }
    await withStub({ '*': { status: 409, json: envelope } }, async () => {
      const result = await runTool(mock, 'mw_assets_generate', { pid: 'p_test' })
      assertEqual(result, { ok: false, code: 'E_CONFIRM_REQUIRED', message: envelope.error.message, fix: envelope.error.fix, details: envelope.error.details }, '错误对象')
      assertEqual(Object.keys(result).sort(), ['code', 'details', 'fix', 'message', 'ok'], '键集合')
    })
    // adult/mixed 18+：保留后端原始 fix，同时追加本工具实际参数名（mw_project_create → adult_consent_confirm:true）
    const adultEnvelope = { ok: false, error: { code: 'E_CONFIRM_REQUIRED', message: 'adult/mixed 内容需要确认 18+', fix: '传入 adult_consent:{confirmed:true}（确认 18+ 后写入记录）', details: { reason: 'adult_consent' } } }
    await withStub({ '*': { status: 409, json: adultEnvelope } }, async () => {
      const result = await runTool(mock, 'mw_project_create', { title: '分级项目', template: 'T-PROJ-REAL-A-DRAMA' })
      assertEqual(result.ok, false, 'adult ok=false')
      assertEqual(result.code, 'E_CONFIRM_REQUIRED', 'adult code')
      assertIncludes(result.fix, 'adult_consent:{confirmed:true}', '保留后端原始 fix')
      assertIncludes(result.fix, 'adult_consent_confirm:true', '追加本工具参数名提示')
      assertEqual(result.details.reason, 'adult_consent', 'details 保留')
    })
  })

  await test('422 E_VALIDATION 原样映射（details.errors C 规则）', async () => {
    const envelope = { ok: false, error: { code: 'E_VALIDATION', message: '提示词 lint 未通过', details: { errors: [{ code: 'C01', message: 'Pika x TURBO', fix: '去 Pika' }], warns: [] } } }
    await withStub({ '*': { status: 422, json: envelope } }, async () => {
      const result = await runTool(mock, 'mw_prompts_compile', { pid: 'p_test' })
      assertEqual(result, { ok: false, code: 'E_VALIDATION', message: '提示词 lint 未通过', details: envelope.error.details }, '422 映射')
      assertEqual(result.fix, undefined, '无 fix 不添加')
    })
  })

  await test('404 E_NOT_FOUND 原样映射（无 fix 时键集合仅 ok/code/message）', async () => {
    await withStub({ '*': { status: 404, json: { ok: false, error: { code: 'E_NOT_FOUND', message: '项目 不存在：p_x' } } } }, async () => {
      const result = await runTool(mock, 'mw_project_get', { pid: 'p_x' })
      assertEqual(result, { ok: false, code: 'E_NOT_FOUND', message: '项目 不存在：p_x' }, '404 映射')
      assertEqual(Object.keys(result).sort(), ['code', 'message', 'ok'], '键集合')
    })
  })

  await test('403/409 E_ACK_REQUIRED 保留 details.warnings', async () => {
    const envelope = { ok: false, error: { code: 'E_ACK_REQUIRED', message: '存在需要确认的警告（ack_warnings）', fix: '带 ack_warnings:["*"] 或具体 code', details: { warnings: [{ code: 'W01', message: 'w', ackable: true }] } } }
    await withStub({ '*': { status: 409, json: envelope } }, async () => {
      const result = await runTool(mock, 'mw_switch_apply', { pid: 'p_test', scope: { kind: 'project' }, patch: { style: 'd25_a' }, apply: 'rerun', apply_to: 'existing', confirm: true })
      assertEqual(result.code, 'E_ACK_REQUIRED', 'code')
      assertEqual(result.details.warnings[0].code, 'W01', 'warnings')
      assertEqual(result.fix, envelope.error.fix, 'fix')
    })
  })

  await test('工作流/通用 API 后端错误原样透传（422 E_VALIDATION、404 E_NOT_FOUND）', async () => {
    const validation = { ok: false, error: { code: 'E_VALIDATION', message: '工作流导入失败：画布格式', fix: '改用 API 格式', details: { errors: [{ code: 'E_VALIDATION', message: 'nodes/links' }] } } }
    await withStub({ 'POST /api/workflows/import': { status: 422, json: validation } }, async (stub) => {
      const result = await runTool(mock, 'mw_workflow_import', { json: { nodes: [], links: [] } })
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_VALIDATION', 'code')
      assertEqual(result.message, validation.error.message, 'message')
      assertEqual(result.fix, validation.error.fix, 'fix 透传')
      assertEqual(result.details.errors[0].message, 'nodes/links', 'details 透传')
      assertEqual(stub.calls.length, 1, '确实请求了后端')
    })
    const notFound = { ok: false, error: { code: 'E_NOT_FOUND', message: '工作流 不存在：wf_x' } }
    await withStub({ 'GET /api/workflows/wf_x': { status: 404, json: notFound } }, async () => {
      const result = await runTool(mock, 'mw_api_request', { method: 'GET', path: '/api/workflows/wf_x' })
      assertEqual(result, { ok: false, code: 'E_NOT_FOUND', message: notFound.error.message }, '404 映射')
    })
  })

  await test('503 E_COMFY_OFFLINE 原样映射', async () => {
    const envelope = { ok: false, error: { code: 'E_COMFY_OFFLINE', message: 'ComfyUI 不可达：http://127.0.0.1:8188', fix: '确认 8188 已启动' } }
    await withStub({ '*': { status: 503, json: envelope } }, async () => {
      const result = await runTool(mock, 'mw_video_generate', { pid: 'p_test' })
      assertEqual(result, { ok: false, code: 'E_COMFY_OFFLINE', message: envelope.error.message, fix: envelope.error.fix }, '503 映射')
    })
  })

  await test('旧进程 401 非统一 envelope → E_UNAUTHORIZED + 重启提示（不重试、不带 token）', async () => {
    await withStub({ '*': { status: 401, json: { detail: 'Unauthorized' } } }, async () => {
      const result = await runTool(mock, 'mw_status', {})
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_UNAUTHORIZED', 'code')
      assertIncludes(result.fix, '不读取也不发送 token', 'fix 说明不发送 token')
    })
  })

  await test('500 非 JSON → E_HTTP_500（附文本片段与 fix）', async () => {
    await withStub({ '*': { status: 500, raw: 'Internal Server Error' } }, async () => {
      const result = await runTool(mock, 'mw_doctor', {})
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_HTTP_500', 'code')
      assertIncludes(result.message, 'Internal Server Error', 'message 含片段')
      assert(typeof result.fix === 'string' && result.fix.length > 0, 'fix')
    })
  })

  await test('200 非 JSON → E_BAD_RESPONSE（不假成功）', async () => {
    await withStub({ '*': { status: 200, raw: '<html>not the workbench</html>' } }, async () => {
      const result = await runTool(mock, 'mw_projects_list', {})
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_BAD_RESPONSE', 'code')
      assertIncludes(result.message, '非 JSON', 'message')
    })
  })

  await test('网络失败 → E_WORKBENCH_UNREACHABLE（含启动指引）', async () => {
    const err = new TypeError('fetch failed')
    err.cause = { code: 'ECONNREFUSED' }
    await withStub({ '*': { __throw: err } }, async () => {
      const result = await runTool(mock, 'mw_status', {})
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_WORKBENCH_UNREACHABLE', 'code')
      assertIncludes(result.message, 'ECONNREFUSED', 'message 含原因')
      assertIncludes(result.fix, 'http://127.0.0.1:8780/api/health', 'fix 含健康检查')
    })
  })

  await test('超时 → E_TIMEOUT（固定 30s/600s 预算映射，不挂死）', async () => {
    await withStub({ '*': { __throw: new DOMException('The operation was aborted due to timeout', 'TimeoutError') } }, async () => {
      const result = await runTool(mock, 'mw_finish_run', { pid: 'p_test' })
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_TIMEOUT', 'code')
      assertIncludes(result.message, '600s', '成片超时提示 600s')
    })
  })

  await test('创作工作台后端错误原样透传（409 E_CONFLICT / 422 E_VALIDATION / 404 E_NOT_FOUND）', async () => {
    const conflict = { ok: false, error: { code: 'E_CONFLICT', message: 'base_version 过期', fix: '重新读取后再保存', details: { current_version: 5 } } }
    await withStub({ 'PUT /api/projects/p_test/canvas': { status: 409, json: conflict } }, async () => {
      const result = await runTool(mock, 'mw_canvas_save', { pid: 'p_test', doc: { nodes: [] }, base_version: 1 })
      assertEqual(result.ok, false, 'conflict ok=false')
      assertEqual(result.code, 'E_CONFLICT', 'conflict code')
      assertEqual(result.fix, conflict.error.fix, 'conflict fix')
      assertEqual(result.details.current_version, 5, 'conflict details')
    })
    const validation = { ok: false, error: { code: 'E_VALIDATION', message: '片段重叠', fix: '调整 start', details: { errors: [{ code: 'E_VALIDATION', message: '同轨不允许重叠' }] } } }
    await withStub({ 'POST /api/projects/p_test/edit/ops': { status: 422, json: validation } }, async () => {
      const result = await runTool(mock, 'mw_edit_ops', { pid: 'p_test', ops: [{ op: 'move_clip', track_id: 'v1', clip_id: 'c_1', start: 0 }] })
      assertEqual(result.code, 'E_VALIDATION', 'ops code')
      assertEqual(result.details.errors[0].message, '同轨不允许重叠', 'ops details')
    })
    const notFound = { ok: false, error: { code: 'E_NOT_FOUND', message: '项目 不存在：p_x' } }
    await withStub({ 'GET /api/projects/p_x/cards': { status: 404, json: notFound } }, async () => {
      const result = await runTool(mock, 'mw_cards_get', { pid: 'p_x' })
      assertEqual(result, { ok: false, code: 'E_NOT_FOUND', message: notFound.error.message }, 'cards 404')
    })
  })

  await test('mw_edit_render 超时 → E_TIMEOUT（600s 预算文案，不实际等待）', async () => {
    await withStub({ 'POST /api/projects/p_test/edit/render': { __throw: new DOMException('The operation was aborted due to timeout', 'TimeoutError') } }, async () => {
      const result = await runTool(mock, 'mw_edit_render', { pid: 'p_test' })
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_TIMEOUT', 'code')
      assertIncludes(result.message, '600s', '剪辑渲染超时提示 600s')
    })
  })

  await test('调用方取消（exec.signal）→ 转发信号并返回 E_ABORTED', async () => {
    const controller = new AbortController()
    let seenSignal
    await withStub(
      {
        'GET /api/projects/p_test': async (req) => {
          seenSignal = req.signal
          await new Promise((_resolve, reject) => {
            req.signal.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')), { once: true })
          })
          return { ok: true, data: {} }
        },
      },
      async () => {
        const promise = runTool(mock, 'mw_project_get', { pid: 'p_test' }, { signal: controller.signal })
        setTimeout(() => controller.abort(), 25)
        const result = await promise
        assert(seenSignal instanceof AbortSignal, 'fetch 收到 AbortSignal')
        assert(seenSignal.aborted, 'signal 已中止')
        assertEqual(result.ok, false, 'ok=false')
        assertEqual(result.code, 'E_ABORTED', 'code')
      },
    )
  })

  await test('参数校验：缺必填/未知键/类型/枚举/范围（不发起请求）', async () => {
    const invalidCases = [
      { tool: 'mw_project_get', args: {}, code: 'E_INVALID_ARGS', label: '缺 pid' },
      { tool: 'mw_project_get', args: { pid: 'p_test', foo: 1 }, code: 'E_INVALID_ARGS', label: '未知键' },
      { tool: 'mw_project_get', args: { pid: 123 }, code: 'E_INVALID_ARGS', label: 'pid 类型' },
      { tool: 'mw_project_get', args: { pid: '   ' }, code: 'E_INVALID_ARGS', label: 'pid 空串' },
      { tool: 'mw_segments_list', args: { pid: 'p_test', ep: 'abc' }, code: 'E_INVALID_ARGS', label: 'ep 非整数' },
      { tool: 'mw_segments_list', args: { pid: 'p_test', ep: 0 }, code: 'E_INVALID_ARGS', label: 'ep 范围' },
      { tool: 'mw_recipes_list', args: { kind: 'bogus' }, code: 'E_INVALID_ARGS', label: 'recipe kind 枚举' },
      { tool: 'mw_plan_preview', args: { pid: 'p_test', scope: { kind: 'bogus' }, patch: {} }, code: 'E_INVALID_ARGS', label: 'scope kind' },
      { tool: 'mw_plan_preview', args: { pid: 'p_test', scope: { kind: 'project' }, patch: [] }, code: 'E_INVALID_ARGS', label: 'patch 类型' },
      { tool: 'mw_switch_apply', args: { pid: 'p_test', scope: { kind: 'project' }, patch: {}, apply: 'plan', apply_to: 'existing' }, code: 'E_INVALID_ARGS', label: '空 patch' },
      { tool: 'mw_switch_apply', args: { pid: 'p_test', scope: { kind: 'project' }, patch: { style: 'd25_a' }, apply: 'bogus', apply_to: 'existing' }, code: 'E_INVALID_ARGS', label: 'apply 枚举' },
      { tool: 'mw_continue', args: { pid: 'p_test' }, code: 'E_INVALID_ARGS', label: 'continue 缺 confirm' },
      { tool: 'mw_continue', args: { pid: 'p_test', confirm: 'yes' }, code: 'E_INVALID_ARGS', label: 'continue confirm 类型' },
      { tool: 'mw_screenplay_parse', args: { pid: 'p_test', text: '   ' }, code: 'E_INVALID_ARGS', label: '空 text' },
      { tool: 'mw_prompt_update', args: { sid: 's_1', prompt_text: '  ' }, code: 'E_INVALID_ARGS', label: '空 prompt_text' },
      { tool: 'mw_prompt_update', args: { sid: 's_1' }, code: 'E_INVALID_ARGS', label: '缺 prompt_text' },
      { tool: 'mw_models_list', args: { limit: 0 }, code: 'E_INVALID_ARGS', label: 'limit 范围' },
      { tool: 'mw_job_get', args: { jid: ' ' }, code: 'E_INVALID_ARGS', label: 'jid 空' },
      { tool: 'mw_project_import', args: { source: 'D:/samples/x', apply: true, project_id: '../evil' }, code: 'E_INVALID_ARGS', label: 'project_id 穿越' },
      { tool: 'mw_assets_generate', args: { pid: 'p_test', targets: [1] }, code: 'E_INVALID_ARGS', label: 'targets 类型' },
      { tool: 'mw_status', args: { extra: true }, code: 'E_INVALID_ARGS', label: '无参工具传未知键' },
      { tool: 'mw_video_generate', args: { pid: 'p_test', mode: 'bogus' }, code: 'E_INVALID_ARGS', label: 'video mode 枚举' },
      { tool: 'mw_templates_list', args: { kind: 'bogus' }, code: 'E_INVALID_ARGS', label: 'template kind 枚举' },
      { tool: 'mw_workflow_get', args: { wid: 'wf_test', sections: ['bogus'] }, code: 'E_INVALID_ARGS', label: 'workflow sections 未知章节' },
      { tool: 'mw_workflow_get', args: { wid: 'wf_test', sections: [] }, code: 'E_INVALID_ARGS', label: 'workflow sections 空数组' },
      { tool: 'mw_workflow_get', args: { wid: '../evil' }, code: 'E_INVALID_ARGS', label: 'workflow wid 穿越' },
      { tool: 'mw_workflow_generate', args: {}, code: 'E_INVALID_ARGS', label: 'workflow generate 既无 recipe 也无 json/graph' },
      { tool: 'mw_workflow_generate', args: { recipe_id: 'R-1', json: {} }, code: 'E_INVALID_ARGS', label: 'workflow generate recipe 与 json 互斥' },
      { tool: 'mw_workflow_generate', args: { json: {}, graph: {} }, code: 'E_INVALID_ARGS', label: 'workflow generate json 与 graph 互斥' },
      { tool: 'mw_workflow_generate', args: { json: {}, prompt: 'x' }, code: 'E_INVALID_ARGS', label: 'workflow generate 直接导入混用 recipe 参数' },
      { tool: 'mw_workflow_generate', args: { recipe_id: 'R-1', refs: 'a.png' }, code: 'E_INVALID_ARGS', label: 'workflow generate refs 类型' },
      { tool: 'mw_workflow_generate', args: { recipe_id: 'R-1', size: 1280 }, code: 'E_INVALID_ARGS', label: 'workflow generate size 类型' },
      { tool: 'mw_workflow_patch', args: { wid: 'wf_test' }, code: 'E_INVALID_ARGS', label: 'workflow patch 无 name/bindings' },
      { tool: 'mw_workflow_patch', args: { wid: 'wf_test', bindings: 'x' }, code: 'E_INVALID_ARGS', label: 'workflow patch bindings 类型' },
      { tool: 'mw_workflow_weights_update', args: { wid: 'wf_test', updates: [] }, code: 'E_INVALID_ARGS', label: 'workflow weights 空 updates' },
      { tool: 'mw_workflow_weights_update', args: { wid: 'wf_test', updates: [{ node_id: '1', field: 'bogus', value: 'x' }] }, code: 'E_INVALID_ARGS', label: 'workflow weights 不支持字段' },
      { tool: 'mw_workflow_lora_update', args: { wid: 'wf_test', nid: '8' }, code: 'E_INVALID_ARGS', label: 'workflow lora update 无修改字段' },
      { tool: 'mw_workflow_lora_add', args: { wid: 'wf_test', lora_name: 'a', class_type: 'Bogus' }, code: 'E_INVALID_ARGS', label: 'workflow lora class_type 枚举' },
      { tool: 'mw_workflow_run', args: { wid: 'wf_test', images: [] }, code: 'E_INVALID_ARGS', label: 'workflow run images 类型' },
      { tool: 'mw_workflow_run', args: { wid: 'wf_test', images: { image_1: 123 } }, code: 'E_INVALID_ARGS', label: 'workflow run 图片路径类型' },
      { tool: 'mw_workflow_run', args: { wid: 'wf_test', project_id: '../evil' }, code: 'E_INVALID_ARGS', label: 'workflow run project_id 穿越' },
      { tool: 'mw_workflow_runs', args: { wid: 'wf_test', limit: 0 }, code: 'E_INVALID_ARGS', label: 'workflow runs limit 范围' },
      { tool: 'mw_api_request', args: { method: 'BOGUS', path: '/api/status' }, code: 'E_INVALID_ARGS', label: 'api_request method 枚举' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/status' }, code: 'E_INVALID_ARGS', label: 'api_request 缺少 /api/ 前缀' },
      { tool: 'mw_api_request', args: { method: 'GET', path: 'http://evil.example/api/x' }, code: 'E_INVALID_ARGS', label: 'api_request 绝对外域 URL' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '//evil.example/api/x' }, code: 'E_INVALID_ARGS', label: 'api_request 协议相对外域' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/api/../secret' }, code: 'E_INVALID_ARGS', label: 'api_request .. 穿越' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/api/%2e%2e/secret' }, code: 'E_INVALID_ARGS', label: 'api_request 编码穿越' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/api/x#frag' }, code: 'E_INVALID_ARGS', label: 'api_request 含 #' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/api//evil' }, code: 'E_INVALID_ARGS', label: 'api_request 双斜杠' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/api/status', body: [] }, code: 'E_INVALID_ARGS', label: 'api_request body 类型' },
      { tool: 'mw_api_request', args: { method: 'GET', path: '/api/status', timeout_ms: 100 }, code: 'E_INVALID_ARGS', label: 'api_request timeout 范围' },
      { tool: 'mw_canvas_save', args: { pid: 'p_test', doc: [] }, code: 'E_INVALID_ARGS', label: 'canvas save doc 类型' },
      { tool: 'mw_canvas_save', args: { pid: 'p_test', doc: {}, base_version: 'abc' }, code: 'E_INVALID_ARGS', label: 'canvas save base_version 类型' },
      { tool: 'mw_canvas_ops', args: { pid: 'p_test', ops: 'x' }, code: 'E_INVALID_ARGS', label: 'canvas ops 非数组' },
      { tool: 'mw_canvas_ops', args: { pid: 'p_test', ops: [] }, code: 'E_INVALID_ARGS', label: 'canvas ops 空数组' },
      { tool: 'mw_canvas_ops', args: { pid: 'p_test', ops: ['x'] }, code: 'E_INVALID_ARGS', label: 'canvas ops 项非对象' },
      { tool: 'mw_edit_get', args: { pid: 'p_test', ep: 0 }, code: 'E_INVALID_ARGS', label: 'edit ep 范围' },
      { tool: 'mw_edit_save', args: { pid: 'p_test' }, code: 'E_INVALID_ARGS', label: 'edit save 缺 doc' },
      { tool: 'mw_edit_render', args: { pid: 'p_test', subtitles: 'yes' }, code: 'E_INVALID_ARGS', label: 'edit render subtitles 类型' },
      { tool: 'mw_edit_render', args: { pid: 'p_test', ep: 'x' }, code: 'E_INVALID_ARGS', label: 'edit render ep 类型' },
      { tool: 'mw_subtitles_from_segments', args: { pid: 'p_test', ep: 'x' }, code: 'E_INVALID_ARGS', label: 'subtitles from-segments ep 类型' },
      { tool: 'mw_cards_save', args: { pid: 'p_test' }, code: 'E_INVALID_ARGS', label: 'cards save 缺 doc' },
      { tool: 'mw_cards_ops', args: { pid: 'p_test', ops: {} }, code: 'E_INVALID_ARGS', label: 'cards ops 非数组' },
    ]
    await withStub({}, async (stub) => {
      for (const item of invalidCases) {
        const result = await runTool(mock, item.tool, item.args)
        assertEqual(result.ok, false, `${item.label}: ok=false`)
        assertEqual(result.code, item.code, `${item.label}: code`)
        assert(typeof result.message === 'string' && result.message.length > 0, `${item.label}: message`)
        assertEqual(stub.calls.length, 0, `${item.label}: 不应发起网络请求`)
      }
    })
  })

  await test('确认守卫：mw_continue confirm:false → E_CONFIRM_REQUIRED 且不请求网络', async () => {
    await withStub({}, async (stub) => {
      const result = await runTool(mock, 'mw_continue', { pid: 'p_test', confirm: false })
      assertEqual(result.ok, false, 'ok=false')
      assertEqual(result.code, 'E_CONFIRM_REQUIRED', 'code')
      assertIncludes(result.fix, 'confirm:true', 'fix 提示 confirm:true')
      assertEqual(stub.calls.length, 0, '不请求网络')
    })
  })

  await test('无效参数错误统一为 E_INVALID_ARGS + fix（不抛裸错）', async () => {
    const result = await runTool(mock, 'mw_segments_list', { pid: 'p_test', ep: 1.5 })
    assertEqual(result.ok, false, 'ok=false')
    assertEqual(result.code, 'E_INVALID_ARGS', 'code')
    assert(typeof result.fix === 'string' && result.fix.length > 0, 'fix')
  })

  await test('工具 execute 返回 lossless JSON（无 undefined / 可冻结）', async () => {
    await withStub({}, async () => {
      const result = await runTool(mock, 'mw_status', {})
      assertEqual(JSON.parse(JSON.stringify(result)), result, 'JSON 往返一致')
    })
  })
}

/* ------------------------------------------------------- DSH bridge models */

async function testModelBridge() {
  console.log('\n[F] DSH 桥：模型目录 / 模型切换')

  await test('hello：llm.listProviders+listModels → models 与 default_model（跟随 DSH 默认）', async () => {
    const { sc } = createMockSessionController()
    const llm = {
      listProviders: async () => [
        { id: 'acme', name: 'Acme Cloud' },
        { id: 'local', name: '本地模型' },
        { id: 'empty', name: '空目录' },
      ],
      listModels: async (provider) => {
        if (provider === 'acme') {
          return [
            { provider: 'acme', id: 'demo-1', name: 'Demo 1', description: '示例云端' },
            { provider: 'acme', id: 'demo-1', name: '重复项' },
            { provider: 'acme', id: 'demo-2' },
          ]
        }
        if (provider === 'local') return [{ provider: 'local', id: 'qwen3', name: 'Qwen3' }]
        throw new Error('provider 目录不可用')
      },
    }
    const agentDefaultModel = {
      currentSelection: () => ({ provider: 'acme', model: 'demo-1', reasoningEffort: 'max' }),
    }
    await withStub({}, async (stub) => {
      const mock = createPlugin({}, { webServer: true, services: { llm, sessionController: sc, agentDefaultModel } })
      await waitFor(() => stub.calls.some((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/integrations/dsh/hello'))
      const hello = stub.calls.find((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/integrations/dsh/hello')
      assertEqual(hello.body.models, [
        { provider: 'acme', model: 'demo-1', name: 'Demo 1', description: '示例云端', provider_name: 'Acme Cloud' },
        { provider: 'acme', model: 'demo-2', name: 'demo-2', provider_name: 'Acme Cloud' },
        { provider: 'local', model: 'qwen3', name: 'Qwen3', provider_name: '本地模型' },
      ], 'hello.models 目录（去重、跳过失败 provider）')
      assertEqual(hello.body.default_model, { provider: 'acme', model: 'demo-1', reasoningEffort: 'max' }, 'hello.default_model 跟随 DSH 默认')
      assertEqual(hello.body.dsh_default_model, { provider: 'acme', model: 'demo-1', reasoningEffort: 'max' }, 'hello.dsh_default_model')
      mock.dispose()
    })
  })

  await test('llm 不可用：hello.models=[]；无默认模型时 default_model=null；显式 cfg.assistantModel 优先', async () => {
    const { sc } = createMockSessionController()
    await withStub({}, async (stub) => {
      const mock = createPlugin({}, { webServer: true, services: { sessionController: sc } })
      await waitFor(() => stub.calls.some((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/integrations/dsh/hello'))
      const hello = stub.calls.find((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/integrations/dsh/hello')
      assertEqual(hello.body.models, [], 'llm 不可用时 models=[]')
      assertEqual(hello.body.default_model, null, '无 cfg 且无 DSH 默认时 default_model=null')
      mock.dispose()
    })
    await withStub({}, async (stub) => {
      const agentDefaultModel = { currentSelection: () => ({ provider: 'acme', model: 'demo-1' }) }
      const configured = { provider: 'local', model: 'qwen3', reasoningEffort: 'high' }
      const mock = createPlugin({ assistantModel: configured }, { webServer: true, services: { sessionController: sc, agentDefaultModel } })
      await waitFor(() => stub.calls.some((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/integrations/dsh/hello'))
      const hello = stub.calls.find((call) => call.method === 'POST' && new URL(call.url).pathname === '/api/integrations/dsh/hello')
      assertEqual(hello.body.default_model, configured, 'cfg.assistantModel 优先于 DSH 默认')
      assertEqual(hello.body.dsh_default_model, { provider: 'acme', model: 'demo-1' }, 'dsh_default_model 仍上报 DSH 当前默认')
      mock.dispose()
    })
  })

  await test('webServer chat：model 覆盖默认模型；不带 model 且未配置默认模型时不 selectModel', async () => {
    const { sc, calls } = createMockSessionController()
    const mock = createPlugin({}, { webServer: true, services: { sessionController: sc } })
    const route = mock.routes[0]
    assert(route && typeof route.resource === 'function', 'webServer 路由已注册')
    const post = (body) =>
      route.resource(
        new Request('http://127.0.0.1:50747/manju-workbench/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )

    const first = await post({ message: '你好', wait_ms: 0, model: { provider: 'local', model: 'qwen3', reasoningEffort: 'high' } })
    assertEqual(first.status, 200, 'chat 1 status')
    const firstPayload = await first.json()
    assertEqual(firstPayload.model, { provider: 'local', model: 'qwen3', reasoningEffort: 'high' }, 'payload.model 覆盖')
    assertEqual(calls.selectModel.at(-1), { sessionId: 'sess-mock-1', provider: 'local', model: 'qwen3', reasoningEffort: 'high' }, 'selectModel 收到请求模型')

    const selectedBefore = calls.selectModel.length
    const second = await post({ message: '再来一次', wait_ms: 0 })
    assertEqual(second.status, 200, 'chat 2 status')
    const secondPayload = await second.json()
    assertEqual(calls.selectModel.length, selectedBefore, '不带 model 且未配置默认模型时不再 selectModel')
    assertEqual(secondPayload.model, undefined, 'payload.model 缺省（跟随 DSH 默认）')
    mock.dispose()
  })

  await test('webServer chat：显式 cfg.assistantModel 作为默认模型', async () => {
    const { sc, calls } = createMockSessionController()
    const configured = { provider: 'local', model: 'qwen3', reasoningEffort: 'high' }
    const mock = createPlugin({ assistantModel: configured }, { webServer: true, services: { sessionController: sc } })
    const route = mock.routes[0]
    const response = await route.resource(
      new Request('http://127.0.0.1:50747/manju-workbench/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '默认模型', wait_ms: 0 }),
      }),
    )
    assertEqual(response.status, 200, 'chat status')
    const payload = await response.json()
    assertEqual(payload.model, configured, 'payload.model 使用 cfg.assistantModel')
    assertEqual(calls.selectModel.at(-1), { sessionId: 'sess-mock-1', ...configured }, 'selectModel 收到 cfg.assistantModel')
    mock.dispose()
  })

  await test('inbox chat：request.model 覆盖默认模型；未配置默认模型时不额外 selectModel', async () => {
    const { sc, calls } = createMockSessionController()
    let served = false
    const requests = [
      { id: 'req-model', type: 'chat', session_id: null, message: '带模型', model: { provider: 'local', model: 'qwen3' } },
      { id: 'req-default', type: 'chat', session_id: null, message: '不带模型' },
    ]
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (served) return { ok: true, data: { requests: [] } }
          served = true
          return { ok: true, data: { requests } }
        },
        'POST /api/assistant/inbox/result': () => ({ ok: true, data: { accepted: true } }),
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        await waitFor(() => calls.prompt.length >= 2, 4000)
        assertEqual(calls.selectModel.length, 1, '只有带 model 的请求触发 selectModel')
        assert(
          calls.selectModel.some((call) => call.provider === 'local' && call.model === 'qwen3'),
          'inbox 请求模型覆盖生效',
        )
        assertEqual(calls.prompt.length, 2, '两个请求都提交给 DSH')
        mock.dispose()
      },
    )
  })

  await test('inbox health：程序性探针直接回执，不调用 AI、不创建 DSH 会话', async () => {
    const { sc, calls } = createMockSessionController()
    let served = false
    const results = []
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (served) return { ok: true, data: { requests: [] } }
          served = true
          return { ok: true, data: { requests: [{ id: 'req-health', type: 'health' }] } }
        },
        'POST /api/assistant/inbox/result': (req) => {
          results.push(req.body)
          return { ok: true, data: { accepted: true } }
        },
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        await waitFor(() => results.length >= 1, 4000)
        const result = results[0]
        assertEqual(result.request_id, 'req-health', 'request_id')
        assertEqual(result.type, 'health', 'type')
        assertEqual(result.result.ok, true, 'result.ok')
        assertEqual(result.result.service, 'dsh-manju-workbench', 'service')
        assertEqual(result.result.session_controller, true, 'session_controller 可用')
        assertEqual(calls.create.length, 0, '不创建 DSH 会话')
        assertEqual(calls.prompt.length, 0, '不提交 AI prompt')
        assertEqual(calls.selectModel.length, 0, '不切换模型')
        assertEqual(calls.wait.length, 0, '不等待 AI 回合')
        mock.dispose()
      },
    )
  })

  await test('DSH 长任务超过 5 分钟仍继续等待、cursor 前进并回传最终答复', async () => {
    const { sc, calls } = createMockSessionController()
    const realNow = Date.now
    let waitCalls = 0
    const results = []
    let served = false
    sc.wait = async (args) => {
      calls.wait.push(args)
      waitCalls += 1
      if (waitCalls === 1) {
        // 模拟旧版 5 分钟硬超时：第一次等待后时钟已前进 6 分钟。
        Date.now = () => realNow() + 6 * 60 * 1000
        return {
          reason: 'timeout',
          state: { cursor: 4, running: true },
          output: {
            records: [
              { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '阶段进展' }] } } } },
            ],
          },
        }
      }
      Date.now = realNow
      return {
        reason: 'idle',
        state: { cursor: 5, running: false },
        output: {
          records: [
            { event: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: '最终完成' }] } } } },
          ],
        },
      }
    }
    const waitUntil = async (predicate, timeoutMs = 6000) => {
      const deadline = realNow() + timeoutMs
      while (realNow() < deadline) {
        if (await predicate()) return true
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      return false
    }
    try {
      await withStub(
        {
          'GET /api/assistant/inbox': () => {
            if (served) return { ok: true, data: { requests: [] } }
            served = true
            return {
              ok: true,
              data: { requests: [{ id: 'req-long', type: 'chat', session_id: null, message: '长任务' }] },
            }
          },
          'POST /api/assistant/inbox/result': (req) => {
            results.push(req.body)
            return { ok: true, data: { accepted: true } }
          },
        },
        async () => {
          const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
          const twoWaits = await waitUntil(() => calls.wait.length >= 2)
          assert(twoWaits, '6 分钟后仍应发起第二次 DSH wait')
          assertEqual(calls.wait[1].afterSeq, 4, '第二次 wait 使用第一次返回的 cursor 继续')
          const gotFinal = await waitUntil(() => results.some((r) => r && r.final === true))
          assert(gotFinal, '应发出 final 结果')
          const final = results.filter((r) => r && r.final === true).at(-1)
          assertEqual(final.reply, '最终完成', '最终答复完整回传')
          assertEqual(final.status, 'idle', '最终状态为 idle')
          mock.dispose()
        },
      )
    } finally {
      Date.now = realNow
    }
  })

  await test('实时过程：follow 的思考/工具流与工具结果回传 process，最终答复后仍保留', async () => {
    const { sc, calls } = createMockSessionController()
    const followCalls = []
    const results = []
    const progress = []
    let waitCount = 0
    let served = false
    sc.follow = async function* (request, signal) {
      followCalls.push(request)
      yield { type: 'snapshot', cursor: 0, records: [], assistantStream: { revision: 1 } }
      yield { type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-1', turn: 1, step: 1 } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 1, index: 0, time: 1, chunk: { type: 'block-start', index: 0, blockType: 'reasoning' } } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 2, index: 1, time: 2, chunk: { type: 'reasoning-delta', index: 0, text: '先检查项目' } } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 3, index: 2, time: 3, chunk: { type: 'block-end', index: 0, block: { type: 'reasoning', text: '先检查项目' } } } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 4, index: 3, time: 4, chunk: { type: 'block-start', index: 1, blockType: 'tool-call' } } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 5, index: 4, time: 5, chunk: { type: 'tool-call-delta', index: 1, id: 'call_1', name: 'mw_status', argumentsDelta: '{}' } } }
      yield { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'att-1', revision: 6, index: 5, time: 6, chunk: { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_1', name: 'mw_status', arguments: '{}' } } } }
      yield { type: 'event', event: { type: 'assistant/message', seq: 2, data: { turn: 1, step: 1, message: { role: 'assistant', content: [
        { type: 'reasoning', text: '先检查项目' },
        { type: 'text', text: '阶段文本' },
        { type: 'tool-call', id: 'call_1', name: 'mw_status', arguments: '{}' },
      ] } } } }
      yield { type: 'event', event: { type: 'tool/call', seq: 3, data: { turn: 1, step: 1, callId: 'call_1', name: 'mw_status', arguments: '{}' } } }
      yield { type: 'event', event: { type: 'tool/result', seq: 4, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_1', content: [{ type: 'text', text: '{"ok":true}' }], isError: false } } } }
      await new Promise((resolve) => {
        if (signal && signal.aborted) return resolve()
        const timer = setTimeout(resolve, 1200)
        if (signal) signal.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
      })
    }
    sc.wait = async (args) => {
      calls.wait.push(args)
      waitCount += 1
      if (waitCount === 1) {
        return { reason: 'timeout', state: { cursor: 1, running: true }, output: { records: [] } }
      }
      await new Promise((resolve) => setTimeout(resolve, 900))
      return {
        reason: 'idle',
        state: { cursor: 5, running: false },
        output: { records: [
          { event: { type: 'assistant/message', seq: 5, data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '最终答复' }] } } } },
        ] },
      }
    }
    try {
      await withStub(
        {
          'GET /api/assistant/inbox': () => {
            if (served) return { ok: true, data: { requests: [] } }
            served = true
            return {
              ok: true,
              data: { requests: [{ id: 'req-proc', type: 'chat', conversation_id: 'conv-proc', session_id: null, message: '检查', after_seq: 0 }] },
            }
          },
          'POST /api/assistant/inbox/result': (req) => {
            results.push(req.body)
            return { ok: true, data: { accepted: true } }
          },
          'POST /api/assistant/inbox/progress': (req) => {
            progress.push(req.body)
            return { ok: true, data: { accepted: true } }
          },
        },
        async () => {
          const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
          try {
            await waitFor(() => progress.some((p) =>
              Array.isArray(p.process) && p.process.some((x) => x.kind === 'reasoning' && String(x.text || '').includes('先检查项目')),
            ), 4000)
            await waitFor(() => results.some((r) => r && r.final === true), 6000)
            assert(followCalls.length >= 1, '应使用 sessionController.follow 获取实时过程')
            const final = results.filter((r) => r && r.final === true).at(-1)
            assertEqual(final.reply, '最终答复', '最终答复来自最新 assistant/message（不是最旧一条）')
            assert(Array.isArray(final.process), 'final 结果应保留 process')
            assert(final.process.some((x) => x.kind === 'reasoning' && String(x.text || '').includes('先检查项目')), 'final 应保留思考')
            const tool = final.process.find((x) => x.kind === 'tool' && String(x.call_id || '') === 'call_1')
            assert(tool, 'final 应包含工具项')
            assert(String(tool.result || '').includes('ok'), '工具结果应合并进 final 过程')
            assertEqual(tool.status, 'done', '工具完成后状态为 done')
          } finally {
            mock.dispose()
          }
        },
      )
    } finally {
      /* no timers to restore */
    }
  })

  await test('无 follow 回退：wait 的 assistant/message + events 的 tool/result 也能显示思考与工具过程', async () => {
    const { sc } = createMockSessionController()
    const results = []
    const progress = []
    let waitCount = 0
    let served = false
    sc.wait = async (args) => {
      const n = (waitCount += 1)
      if (n === 1) {
        return {
          reason: 'timeout',
          state: { cursor: 1, running: true },
          output: { records: [
            { event: { type: 'assistant/message', seq: 1, data: { turn: 1, step: 1, message: { role: 'assistant', content: [
              { type: 'reasoning', text: '先思考再查工具' },
              { type: 'text', text: '阶段文本' },
              { type: 'tool-call', id: 'call_fb', name: 'mw_status', arguments: '{}' },
            ] } } } },
          ] },
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 300))
      return {
        reason: 'idle',
        state: { cursor: 3, running: false },
        output: { records: [
          { event: { type: 'assistant/message', seq: 3, data: { turn: 1, step: 2, message: { role: 'assistant', content: [{ type: 'text', text: '回退完成' }] } } } },
        ] },
      }
    }
    sc.events = async () => ({
      records: [
        { event: { type: 'tool/result', seq: 2, data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'call_fb', content: [{ type: 'text', text: '{"fb":true}' }], isError: false } } } },
      ],
    })
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (served) return { ok: true, data: { requests: [] } }
          served = true
          return {
            ok: true,
            data: { requests: [{ id: 'req-fb', type: 'chat', conversation_id: 'conv-fb', session_id: null, message: '回退检查', after_seq: 0 }] },
          }
        },
        'POST /api/assistant/inbox/result': (req) => {
          results.push(req.body)
          return { ok: true, data: { accepted: true } }
        },
        'POST /api/assistant/inbox/progress': (req) => {
          progress.push(req.body)
          return { ok: true, data: { accepted: true } }
        },
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        try {
          await waitFor(() => results.some((r) => r && r.final === true), 5000)
          const final = results.filter((r) => r && r.final === true).at(-1)
          assertEqual(final.reply, '回退完成', '最终答复正确')
          assert(Array.isArray(final.process), 'final 应带 process')
          assert(final.process.some((x) => x.kind === 'reasoning' && String(x.text || '').includes('先思考')), '应包含 wait 记录中的思考')
          const tool = final.process.find((x) => x.kind === 'tool' && String(x.call_id || '') === 'call_fb')
          assert(tool && String(tool.result || '').includes('fb'), 'events 回退应补齐工具结果')
          assert(progress.some((p) => Array.isArray(p.process) && p.process.some((x) => x.kind === 'reasoning')), '运行中应发出过程进度')
        } finally {
          mock.dispose()
        }
      },
    )
  })

  await test('selectModel 失败不阻塞助手：仍提交 prompt 并返回 model_warning', async () => {
    const { sc, calls } = createMockSessionController()
    sc.selectModel = async () => {
      throw new Error('model unavailable')
    }
    const mock = createPlugin({}, { webServer: true, services: { sessionController: sc } })
    const route = mock.routes[0]
    const response = await route.resource(
      new Request('http://127.0.0.1:50747/manju-workbench/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: '仍然回答', wait_ms: 0, model: { provider: 'local', model: 'missing' } }),
      }),
    )
    assertEqual(response.status, 200, 'chat 不因模型切换失败而失败')
    const payload = await response.json()
    assert(payload.ok === true, 'ok=true')
    assertIncludes(payload.model_warning, '切换模型失败', 'payload.model_warning')
    assertEqual(calls.prompt.length, 1, 'prompt 仍提交')
    mock.dispose()
  })

  await test('health：capabilities 动态 tools:60 并声明 canvas/edit/subtitles/cards', async () => {
    await withStub({}, async () => {
      const mock = createPlugin({}, { webServer: true })
      const route = mock.routes[0]
      const response = await route.resource(new Request('http://127.0.0.1:50747/manju-workbench/api/health'))
      assertEqual(response.status, 200, 'health status')
      const payload = await response.json()
      assertEqual(payload.ok, true, 'health ok')
      assert(payload.capabilities.includes('tools:60'), `capabilities 含 tools:60：${show(payload.capabilities)}`)
      for (const capability of ['canvas', 'edit', 'subtitles', 'cards']) {
        assert(payload.capabilities.includes(capability), `capabilities 含 ${capability}`)
      }
      mock.dispose()
    })
  })

  await test('chat 系统提示包含创作工作台页面与工具', async () => {
    const { sc, calls } = createMockSessionController()
    await withStub({}, async () => {
      const mock = createPlugin({}, { webServer: true, services: { sessionController: sc } })
      const route = mock.routes[0]
      const response = await route.resource(
        new Request('http://127.0.0.1:50747/manju-workbench/api/chat', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ message: '帮我加个节点', wait_ms: 0 }),
        }),
      )
      assertEqual(response.status, 200, 'chat status')
      const promptText = calls.prompt[0].content[0].text
      for (const needle of ['无限画布', '视频剪辑台', '字幕台', '悬浮卡片', 'mw_canvas_', 'mw_edit_render', 'mw_subtitles_', 'mw_cards_', 'base_version', 'E_AI_CONFIRM_REQUIRED', '确认授权', 'ai_confirm:true', '[用户消息]']) {
        assertIncludes(promptText, needle, `系统提示含 ${needle}`)
      }
      mock.dispose()
    })
  })

  await test('chat 系统提示自动注入 ComfyUI 诊断', async () => {
    const { sc, calls } = createMockSessionController()
    await withStub(
      {
        'GET /api/comfyui/logs': {
          ok: true,
          data: {
            online: true,
            latest_execution: { status: 'error', at: '2026-12-23T22:41:56+08:00', prompt_id: 'p1' },
            last_error: {
              source: 'comfyui-history',
              at: '2026-12-23T22:41:56+08:00',
              node_type: 'UNETLoader',
              model_hint: 'unet_name=bad.safetensors',
              exception_type: 'safetensors.SafetensorError',
              exception_message: 'invalid offset for tensor`model.diffusion_model.adaln_t_table`',
            },
            error_count: 2,
            monitor: { running: true, attached: true },
          },
        },
      },
      async (stub) => {
        const mock = createPlugin({}, { webServer: true, services: { sessionController: sc } })
        const route = mock.routes[0]
        const response = await route.resource(
          new Request('http://127.0.0.1:50747/manju-workbench/api/chat', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ message: 'ComfyUI 报什么错了', wait_ms: 0 }),
          }),
        )
        assertEqual(response.status, 200, 'chat status')
        const promptText = calls.prompt[0].content[0].text
        assertIncludes(promptText, 'ComfyUI 诊断（自动注入）', '注入诊断行')
        assertIncludes(promptText, 'UNETLoader', '注入节点')
        assertIncludes(promptText, 'bad.safetensors', '注入模型')
        assertIncludes(promptText, 'SafetensorError', '注入异常类型')
        assertIncludes(promptText, 'invalid offset', '注入异常信息')
        assertIncludes(promptText, '/api/comfyui/logs', '系统提示含日志接口')
        assertIncludes(promptText, '最近一次执行=error', '注入最近一次执行状态')
        const logCall = stub.calls.find((call) => call.url.includes('/api/comfyui/logs'))
        assert(logCall, 'chat 前读取 /api/comfyui/logs')
        assertIncludes(logCall.url, 'history=50', '拉取 50 条历史以统计错误数')
        mock.dispose()
      },
    )
  })
}

/* ---------------------------------------------------------------- real 8780 */

async function probe8780() {
  try {
    const response = await fetch(`${WORKBENCH_URL}/api/health`, { signal: AbortSignal.timeout(2500) })
    if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` }
    const body = await response.json()
    return { ok: body && body.ok === true, detail: body, statusNoAuth: null }
  } catch (error) {
    return { ok: false, detail: error && error.message ? error.message : String(error) }
  }
}

async function testReal() {
  console.log('\n[E] 真实 8780（只读冒烟）')
  const health = await probe8780()
  if (!health.ok) {
    console.log(`  skip 8780 不可达或 /api/health 异常（${show(health)}）；跳过真实冒烟（--real 不视为失败）`)
    return { skipped: true, reason: '8780 unreachable' }
  }

  const mock = createPlugin({ workbenchUrl: WORKBENCH_URL, workspacePath: WORKBENCH_DIR })
  const obs = (name, data) => {
    realObservations.push({ name, ...data })
    console.log(`  info ${name}: ${show(data).slice(0, 240)}`)
  }

  let projectId = null

  await test('real mw_status：免 token 200，summary 有 comfy/worker/插件配置', async () => {
    const result = await runTool(mock, 'mw_status', {})
    assertEqual(result.ok, true, 'ok')
    assert(result.workbench && typeof result.workbench.app_version === 'string', 'workbench.app_version')
    assert(typeof result.summary.comfy_online === 'boolean', 'comfy_online boolean')
    assert(typeof result.summary.worker_alive === 'boolean', 'worker_alive boolean')
    assertEqual(result.plugin.auth, 'none', 'auth=none')
    assertEqual(result.plugin.workbenchUrl, WORKBENCH_URL, 'plugin.workbenchUrl')
    obs('mw_status', {
      app_version: result.workbench.app_version,
      comfy_online: result.summary.comfy_online,
      worker_alive: result.summary.worker_alive,
      queue_paused: result.summary.queue_paused,
      job_counts: result.summary.job_counts,
      external_busy: result.summary.external_busy,
    })
  })

  await test('real mw_doctor', async () => {
    const result = await runTool(mock, 'mw_doctor', {})
    assertEqual(result.ok, true, 'ok')
    assert(Array.isArray(result.checks) && result.checks.length > 0, 'checks')
    obs('mw_doctor', { healthy: result.healthy, failed_checks: result.failed_checks, checks: result.checks.map((c) => `${c.name}=${c.ok}`) })
  })

  await test('real mw_styles_list：返回画风与 fourview_urls（公开 starter 可为空）', async () => {
    const result = await runTool(mock, 'mw_styles_list', {})
    assertEqual(result.ok, true, 'ok')
    assert(result.items.length >= 1, `styles ${result.items.length}`)
    assert(result.items.every((s) => Array.isArray(s.fourview_urls)), '每档 fourview_urls 是数组')
    obs('mw_styles_list', { total: result.total, ids: result.items.map((s) => s.id), with_fourview: result.items.filter((s) => s.fourview_urls.length > 0).length })
  })

  await test('real mw_recipes_list（kind=video 过滤）', async () => {
    const result = await runTool(mock, 'mw_recipes_list', { kind: 'video' })
    assertEqual(result.ok, true, 'ok')
    assert(result.items.length > 0, 'video recipes')
    assert(result.items.every((r) => r.kind === 'video'), 'kind=video')
    obs('mw_recipes_list', { kind: 'video', total: result.total })
  })

  await test('real mw_templates_list（kind=project）', async () => {
    const result = await runTool(mock, 'mw_templates_list', { kind: 'project' })
    assertEqual(result.ok, true, 'ok')
    assert(result.items.length >= 1, 'project templates')
    assert(result.items.every((t) => t.kind === 'project' && t.definition && typeof t.definition === 'object'), 'project definition')
    obs('mw_templates_list', { kind: 'project', ids: result.items.map((t) => t.id) })
  })

  await test('real mw_models_list（kind=diffusion_model & family=h3 & limit=3）', async () => {
    const result = await runTool(mock, 'mw_models_list', { kind: 'diffusion_model', family: 'h3', limit: 3 })
    assertEqual(result.ok, true, 'ok')
    assert(result.items.length <= 3, 'limit 生效')
    assert(result.items.every((m) => m.kind === 'diffusion_model' && m.family === 'h3'), '过滤生效')
    if (result.total > 0) assert(result.items.length > 0, 'total>0 时应有 items')
    obs('mw_models_list', { total: result.total, shown: result.shown, ids: result.items.map((m) => m.id) })
  })

  await test('real mw_projects_list + mw_project_get + mw_segments_list', async () => {
    const list = await runTool(mock, 'mw_projects_list', {})
    assertEqual(list.ok, true, 'projects ok')
    assert(Array.isArray(list.items), 'items')
    if (list.items.length > 0) {
      projectId = list.items[0].id
      const project = await runTool(mock, 'mw_project_get', { pid: projectId })
      assertEqual(project.ok, true, 'project_get ok')
      assertEqual(project.project.id, projectId, 'project.id')
      const segments = await runTool(mock, 'mw_segments_list', { pid: projectId })
      assertEqual(segments.ok, true, 'segments ok')
      assert(Array.isArray(segments.items), 'segments items')
      obs('existing_project', { pid: projectId, title: project.project.title, style: project.project.defaults?.style, episodes: project.episodes?.length, segments: segments.total, revision: project.project.revision })
    } else {
      obs('existing_project', { note: '无现有项目（仍继续只读检查）' })
    }
  })

  await test('real mw_validate（现有项目）', async () => {
    if (!projectId) return
    const result = await runTool(mock, 'mw_validate', { pid: projectId })
    assertEqual(result.ok, true, 'ok')
    assert(typeof result.valid === 'boolean', 'valid boolean')
    obs('mw_validate(existing)', { pid: projectId, valid: result.valid, errors: result.errors.length, warns: result.warns.length, needs_adult_consent: result.needs_adult_consent })
  })

  await test('real mw_plan_preview（只读，不写入）', async () => {
    if (!projectId) return
    const project = await runTool(mock, 'mw_project_get', { pid: projectId })
    const currentStyle = project.project.defaults?.style
    if (!currentStyle) {
      obs('mw_plan_preview', { skipped: '现有项目未设置 style，跳过换画风预览' })
      return
    }
    const result = await runTool(mock, 'mw_plan_preview', { pid: projectId, scope: { kind: 'project' }, patch: { style: currentStyle }, apply_to: 'existing' })
    assertEqual(result.ok, true, 'ok')
    assertEqual(result.brief, true, 'brief')
    assert(result.validation && typeof result.validation.ok === 'boolean', 'validation')
    assert(result.impact && typeof result.impact === 'object', 'impact')
    assertEqual(result.effective_plan.style, currentStyle, 'effective style')
    obs('mw_plan_preview', { pid: projectId, patch: { style: currentStyle }, validation_ok: result.validation.ok, requires_confirm: result.impact.requires_confirm, affected: result.impact.affected?.length, revision: result.revision })
  })

  await test('real mw_queue + mw_jobs_list', async () => {
    const queue = await runTool(mock, 'mw_queue', {})
    assertEqual(queue.ok, true, 'queue ok')
    assert(typeof queue.summary.worker_alive === 'boolean', 'worker_alive')
    const jobs = await runTool(mock, 'mw_jobs_list', { pid: projectId || undefined, limit: 5 })
    assertEqual(jobs.ok, true, 'jobs ok')
    assert(Array.isArray(jobs.items), 'jobs items')
    obs('mw_queue/mw_jobs_list', { worker_alive: queue.summary.worker_alive, counts: queue.summary.job_counts, external_busy: queue.summary.comfy_busy, jobs_total: jobs.total, jobs_shown: jobs.items.length })
  })

  await test('real mw_workflow_list / mw_workflow_get / mw_workflow_runs（只读，不导入/不改/不运行）', async () => {
    const list = await runTool(mock, 'mw_workflow_list', {})
    if (!list.ok && (list.code === 'E_NOT_FOUND' || list.code === 'E_HTTP_404')) {
      obs('mw_workflow_list', { note: '当前 8780 进程尚未加载 /api/workflows（或旧版本）', code: list.code, message: list.message })
      return
    }
    assertEqual(list.ok, true, 'workflow list ok')
    assert(Array.isArray(list.items), 'workflow items')
    if (list.items.length === 0) {
      obs('mw_workflow_list', { total: 0, note: '工作流库为空（只读检查完成）' })
      return
    }
    const wid = list.items[0].id
    const detail = await runTool(mock, 'mw_workflow_get', { wid })
    assertEqual(detail.ok, true, 'workflow get ok')
    assertEqual(detail.id, wid, 'workflow id')
    assertEqual(detail.graph, undefined, '默认省略 graph')
    assert(detail.analysis && typeof detail.analysis === 'object', 'analysis')
    const graph = await runTool(mock, 'mw_workflow_get', { wid, sections: ['graph'] })
    assertEqual(graph.ok, true, 'workflow get(graph) ok')
    assert(graph.graph && typeof graph.graph === 'object', 'graph 返回对象')
    const runs = await runTool(mock, 'mw_workflow_runs', { wid, limit: 5 })
    assertEqual(runs.ok, true, 'workflow runs ok')
    assert(Array.isArray(runs.items), 'workflow runs items')
    obs('mw_workflow', {
      total: list.total,
      wid,
      name: detail.name,
      kind: detail.kind,
      node_count: detail.node_count,
      loras: Array.isArray(detail.analysis.loras) ? detail.analysis.loras.length : null,
      bindings: Array.isArray(detail.bindings) ? detail.bindings.length : null,
      runs: runs.items.length,
    })
  })

  await test('real 创作工作台只读：canvas/edit/subtitles/cards get、edit sources、subtitles export（不写/不渲染）', async () => {
    if (!projectId) return
    const probes = [
      ['mw_canvas_get', { pid: projectId }, (r) => r.doc && typeof r.doc === 'object'],
      ['mw_edit_get', { pid: projectId, ep: 1 }, (r) => r.doc && typeof r.doc === 'object'],
      ['mw_edit_sources', { pid: projectId, ep: 1 }, (r) => Array.isArray(r.items)],
      ['mw_subtitles_get', { pid: projectId, ep: 1 }, (r) => r.doc && typeof r.doc === 'object'],
      ['mw_subtitles_export', { pid: projectId, ep: 1 }, (r) => typeof r.srt === 'string' && Array.isArray(r.cues)],
      ['mw_cards_get', { pid: projectId, ep: 1 }, (r) => r.doc && typeof r.doc === 'object'],
    ]
    const observed = []
    for (const [toolName, args, check] of probes) {
      const result = await runTool(mock, toolName, args)
      if (!result.ok) {
        if (['E_NOT_FOUND', 'E_HTTP_404', 'E_HTTP_405'].includes(result.code)) {
          observed.push(`${toolName}=未落地(${result.code})`)
          continue
        }
        throw new Error(`${toolName} 失败：${show(result)}`)
      }
      assert(check(result), `${toolName} 返回字段`)
      observed.push(toolName)
    }
    obs('creative_workbench_readonly', { pid: projectId, tools: observed })
  })

  await test('real mw_finish_status（只读；成片接口可用则返回 available）', async () => {
    if (!projectId) return
    const result = await runTool(mock, 'mw_finish_status', { pid: projectId })
    if (result.ok) {
      assert(typeof result.available === 'boolean', 'available boolean')
      obs('mw_finish_status', { pid: projectId, available: result.available, deliveries: result.deliveries?.length })
    } else {
      obs('mw_finish_status', { pid: projectId, note: '成片接口未加载', code: result.code, message: result.message })
      assert(['E_NOT_FOUND', 'E_HTTP_404'].includes(result.code), '成片接口不可用时应为 E_NOT_FOUND / E_HTTP_404')
    }
  })

  await test('real mw_finish_run：无视频段项目 → 422 E_VALIDATION（不触发 ffmpeg；缺段 errors 原样透传）', async () => {
    if (!projectId) return
    const segments = await runTool(mock, 'mw_segments_list', { pid: projectId })
    const allHaveClips = segments.items.length > 0 && segments.items.every((seg) => seg.selected && seg.selected.clip_id)
    if (allHaveClips) {
      obs('mw_finish_run(missing-clips)', { skipped: '现有项目所有段都已有 clip，跳过以免真的出片', pid: projectId })
      return
    }
    const result = await runTool(mock, 'mw_finish_run', { pid: projectId, ep: 1 })
    assertEqual(result.ok, false, 'ok=false')
    assertEqual(result.code, 'E_VALIDATION', 'code=E_VALIDATION')
    assertIncludes(result.message, '视频段', 'message 含“视频段”')
    assert(typeof result.fix === 'string' && result.fix.includes('生成视频'), 'fix 提示先生成视频')
    assert(Array.isArray(result.details.errors) && result.details.errors.length >= 1, 'details.errors 缺段明细')
    assert(result.details.errors[0].seg && result.details.errors[0].segment_id, 'errors 含 seg/segment_id')
    obs('mw_finish_run(missing-clips)', { pid: projectId, code: result.code, message: result.message, fix: result.fix, errors: result.details.errors.map((e) => `${e.seg}:${e.reason}`) })
  })

  await test('real mw_deliver：无成片项目 → 404 E_NOT_FOUND（不写交付清单）', async () => {
    if (!projectId) return
    const status = await runTool(mock, 'mw_finish_status', { pid: projectId, ep: 1 })
    if (status.ok && status.available === true) {
      obs('mw_deliver(no-finish)', { skipped: '现有项目已有成片，跳过以免写交付', pid: projectId })
      return
    }
    const result = await runTool(mock, 'mw_deliver', { pid: projectId, ep: 1 })
    assertEqual(result.ok, false, 'ok=false')
    assertEqual(result.code, 'E_NOT_FOUND', 'code=E_NOT_FOUND')
    assertIncludes(result.message, '成片', 'message 含“成片 不存在”')
    obs('mw_deliver(no-finish)', { pid: projectId, code: result.code, message: result.message })
  })

  console.log('  info 公开测试为只读冒烟：不创建项目、不调用生成/成片/渲染/工作流运行等写入接口')
  return { skipped: false }
}

/* --------------------------------------------------- DSH bridge: recovery */

async function testAssistantRecoveryBridge() {
  console.log('\n[G] DSH 桥：中断后继续对话（取消不污染后续回合）')

  await test('取消后同一 session 继续对话：新回合正常提交并回传 final', async () => {
    const { sc, calls } = createMockSessionController()
    let promptCount = 0
    sc.prompt = async (args) => {
      calls.prompt.push(args)
      promptCount += 1
      return { ok: true }
    }
    sc.wait = async (args) => {
      calls.wait.push(args)
      if (promptCount <= 1) {
        return { reason: 'timeout', state: { cursor: 1, running: true }, output: { records: [] } }
      }
      return {
        reason: 'idle',
        state: { cursor: 2, running: false },
        output: {
          records: [
            {
              event: {
                type: 'assistant/message',
                seq: 2,
                data: { message: { role: 'assistant', content: [{ type: 'text', text: '第二轮完成' }] } },
              },
            },
          ],
        },
      }
    }
    sc.cancel = async (args) => {
      calls.cancel.push(args)
      return { ok: true }
    }
    const results = []
    let phase = 0
    let cancelPosted = false
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (phase === 0) {
            phase = 1
            return {
              ok: true,
              data: {
                requests: [
                  { id: 'req-a', type: 'chat', conversation_id: 'conv-r', session_id: null, message: '第一轮' },
                ],
              },
            }
          }
          if (phase === 1 && calls.prompt.length >= 1) {
            phase = 2
            return {
              ok: true,
              data: {
                requests: [
                  {
                    id: 'req-c', type: 'cancel', conversation_id: 'conv-r', session_id: 'sess-mock-1',
                    cancelled_request_ids: ['req-a'], target_request_id: 'req-a',
                  },
                ],
              },
            }
          }
          if (phase === 2 && cancelPosted) {
            phase = 3
            return {
              ok: true,
              data: {
                requests: [
                  { id: 'req-b', type: 'chat', conversation_id: 'conv-r', session_id: 'sess-mock-1', message: '继续对话' },
                ],
              },
            }
          }
          return { ok: true, data: { requests: [] } }
        },
        'POST /api/assistant/inbox/result': (req) => {
          results.push(req.body)
          if (req.body && req.body.request_id === 'req-c' && req.body.cancelled) cancelPosted = true
          return { ok: true, data: { accepted: true } }
        },
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        try {
          await waitFor(() => results.some((r) => r && r.request_id === 'req-b' && r.final === true), 9000)
          assertEqual(calls.prompt.length, 2, '取消后新回合应重新提交 prompt')
          assertEqual(calls.cancel.length, 1, 'sc.cancel 只调用一次')
          const finalB = results.find((r) => r && r.request_id === 'req-b' && r.final === true)
          assertEqual(finalB.reply, '第二轮完成', '新回合 final 回传')
          assertEqual(finalB.status, 'idle', '新回合 final 状态 idle')
          assertEqual(finalB.session_id, 'sess-mock-1', '复用同一 session')
          assert(
            !results.some((r) => r && r.request_id === 'req-a' && r.final === true),
            '被取消的旧回合不应再发 final',
          )
          assert(
            results.some((r) => r && r.request_id === 'req-c' && r.cancelled === true),
            '取消请求应有回执',
          )
        } finally {
          mock.dispose()
        }
      },
    )
  })
}

/* --------------------------------------------------- DSH bridge: questions */

async function testAssistantQuestionBridge() {
  console.log('\n[I] DSH 桥：工坊内回答 ask_user_question')

  await test('工作台会话的阻塞提问被接住并保持回合存活，回答后继续到 final', async () => {
    const { sc, calls } = createMockSessionController()
    let questionDispatched = false
    let questionSettled = false
    let answerRequest = null
    let answerServed = false
    let chatServed = false
    const results = []
    const fallback = { count: 0 }
    sc.wait = async (args) => {
      calls.wait.push(args)
      if (!questionDispatched) {
        return { reason: 'timeout', state: { cursor: 1, running: true, pendingInput: [] }, output: { records: [] } }
      }
      if (!questionSettled) {
        return {
          reason: 'input-required',
          state: { cursor: 1, running: true, pendingInput: ['question'] },
          output: {
            records: [
              {
                event: {
                  type: 'assistant/message',
                  seq: 1,
                  data: { message: { role: 'assistant', content: [{ type: 'text', text: '需要你确认后才能继续' }] } },
                },
              },
            ],
          },
        }
      }
      return {
        reason: 'idle',
        state: { cursor: 2, running: false, pendingInput: [] },
        output: {
          records: [
            {
              event: {
                type: 'assistant/message',
                seq: 2,
                data: { message: { role: 'assistant', content: [{ type: 'text', text: '已收到回答，完成' }] } },
              },
            },
          ],
        },
      }
    }
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (!chatServed) {
            chatServed = true
            return {
              ok: true,
              data: {
                requests: [
                  { id: 'req-question', type: 'chat', conversation_id: 'conv-q', session_id: null, message: '做一个测试' },
                ],
              },
            }
          }
          if (answerRequest && !answerServed) {
            answerServed = true
            return { ok: true, data: { requests: [answerRequest] } }
          }
          return { ok: true, data: { requests: [] } }
        },
        'POST /api/assistant/inbox/result': (req) => {
          results.push(req.body)
          return { ok: true, data: { accepted: true } }
        },
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        const controller = new AbortController()
        try {
          await waitFor(() => calls.wait.length >= 1, 4000)
          const questionPromise = mock.waterfall(
            'user-questions/request',
            {
              agent: { id: 'agent-q', session: { id: 'sess-mock-1' } },
              questions: [
                {
                  id: 'q-confirm',
                  header: '确认',
                  question: '继续吗？',
                  options: [
                    { label: '继续', description: '开始执行' },
                    { label: '停止 (Recommended)', description: '先不执行' },
                  ],
                  multiSelect: false,
                },
              ],
              signal: controller.signal,
            },
            async () => {
              fallback.count += 1
              throw new Error('managed question should not fall back to DSH Web')
            },
          )
          questionDispatched = true
          await waitFor(
            () => results.some(
              (r) => r && r.request_id === 'req-question'
                && Array.isArray(r.pending_questions) && r.pending_questions.length === 1,
            ),
            4000,
          )
          const pending = results.find(
            (r) => r && r.request_id === 'req-question'
              && Array.isArray(r.pending_questions) && r.pending_questions.length === 1,
          )
          assertEqual(pending.status, 'input-required', '等待回答时回传 input-required')
          assert(Array.isArray(pending.pending_input) && pending.pending_input.includes('question'), 'pending_input 标记 question')
          const batch = pending.pending_questions[0]
          assertEqual(batch.questions[0].question, '继续吗？', '问题正文传递')
          assertEqual(batch.questions[0].options[1].label, '停止 (Recommended)', '选项原样传递')
          assertEqual(fallback.count, 0, '工坊会话不调用 DSH Web 回退')

          answerRequest = {
            id: 'req-answer',
            type: 'question_answer',
            conversation_id: 'conv-q',
            session_id: 'sess-mock-1',
            question_id: batch.id,
            answers: [{ id: 'q-confirm', selected: ['停止 (Recommended)'] }],
          }
          const answer = await questionPromise
          questionSettled = true
          assertEqual(answer.answers[0].id, 'q-confirm', '返回答案 id')
          assertEqual(answer.answers[0].selected[0], '停止 (Recommended)', '返回所选选项')

          await waitFor(
            () => results.some(
              (r) => r && r.request_id === 'req-answer'
                && r.type === 'question_answer' && r.result && r.result.ok === true,
            ),
            4000,
          )
          await waitFor(
            () => results.some((r) => r && r.request_id === 'req-question' && r.final === true),
            5000,
          )
          const final = results.find((r) => r && r.request_id === 'req-question' && r.final === true)
          assertEqual(final.status, 'idle', '回答后回合正常结束')
          assertEqual(final.reply, '已收到回答，完成', '回答后最终回复回传')
          assertEqual(final.pending_questions.length, 0, 'final 不再携带待回答问题')
        } finally {
          controller.abort()
          mock.dispose()
        }
      },
    )
  })
}

/* --------------------------------------------------- DSH bridge: history */

async function testAssistantHistoryBridge() {
  console.log('\n[H] DSH 桥：读取 DSH 侧会话历史与会话列表')

  await test('inbox dsh_history：还原 turn/用户/最终回复并剥离工坊前缀', async () => {
    const { sc, calls } = createMockSessionController()
    const records = [
      { event: { type: 'turn/start', seq: 1, time: 1798371840000, data: { turn: 1 } } },
      {
        event: {
          type: 'user/message', seq: 2, time: 1798371841000,
          data: {
            source: { kind: 'user' },
            content: [{
              type: 'text',
              text: '[漫剧工坊 AI 助手]\n你是漫剧工坊（Manju Workbench）的万能 AI 助手。\n规则：优先调用 mw_* 工具。\nAI 授权规则：先确认。\n排查 ComfyUI / 模型加载 / 显存 / 节点报错：先看诊断。\nComfyUI 诊断（自动注入）：最近一次执行=success。\n当前上下文：{"page":"assistant"}\n[用户消息]\n工坊问题一',
            }],
          },
        },
      },
      {
        event: {
          type: 'user/message', seq: 3, time: 1798371841100,
          data: { source: { kind: 'time-context' }, content: [{ type: 'text', text: '<system-reminder>时间</system-reminder>' }] },
        },
      },
      {
        event: {
          type: 'assistant/message', seq: 4, time: 1798371842000,
          data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '中间文本' }] } },
        },
      },
      {
        event: {
          type: 'assistant/message', seq: 5, time: 1798371843000,
          data: {
            turn: 1, step: 2,
            message: { role: 'assistant', content: [{ type: 'reasoning', text: '思考' }, { type: 'text', text: '最终回复一' }] },
          },
        },
      },
      { event: { type: 'turn/end', seq: 6, time: 1798371844000, data: { turn: 1, reason: { kind: 'completed' } } } },
      { event: { type: 'turn/start', seq: 7, time: 1798371850000, data: { turn: 2 } } },
      {
        event: {
          type: 'user/message', seq: 8, time: 1798371851000,
          data: {
            source: { kind: 'user' },
            content: [{
              type: 'text',
              text: '[漫剧工坊 AI 助手]\n你是漫剧工坊（Manju Workbench）的万能 AI 助手。\n规则：优先调用 mw_* 工具。\nAI 授权规则：先确认。\n排查 ComfyUI / 模型加载 / 显存 / 节点报错：先看诊断。\nComfyUI 诊断（自动注入）：最近一次执行=success。\n当前上下文：{"page":"assistant"}\n旧格式问题',
            }],
          },
        },
      },
      {
        event: {
          type: 'assistant/message', seq: 9, time: 1798371852000,
          data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '旧格式回复' }] } },
        },
      },
      { event: { type: 'turn/end', seq: 10, time: 1798371853000, data: { turn: 2, reason: { kind: 'completed' } } } },
      { event: { type: 'turn/start', seq: 11, time: 1798371860000, data: { turn: 3 } } },
      {
        event: {
          type: 'user/message', seq: 12, time: 1798371861000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'DSH 侧直接问题' }] },
        },
      },
      {
        event: {
          type: 'assistant/message', seq: 13, time: 1798371862000,
          data: { turn: 3, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'DSH 侧直接回复' }] } },
        },
      },
      { event: { type: 'turn/end', seq: 14, time: 1798371863000, data: { turn: 3, reason: { kind: 'completed' } } } },
    ]
    sc.events = async (args) => {
      calls.events.push(args)
      return { records, hasMore: false, cursor: 14 }
    }
    sc.state = async () => ({ cursor: 14, active: false, running: false, pendingInput: [], queue: [] })
    sc.projections = async () => ({ kind: 'sequenced', asOfSeq: 14, values: { title: 'DSH 历史测试' } })
    const results = []
    let served = false
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (served) return { ok: true, data: { requests: [] } }
          served = true
          return {
            ok: true,
            data: {
              requests: [{
                id: 'req-hist', type: 'dsh_history', session_id: 'sess-hist',
                conversation_id: 'conv-hist', max_messages: 1000,
              }],
            },
          }
        },
        'POST /api/assistant/inbox/result': (req) => {
          results.push(req.body)
          return { ok: true, data: { accepted: true } }
        },
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        try {
          await waitFor(() => results.some((r) => r && r.request_id === 'req-hist'), 5000)
          const posted = results.find((r) => r && r.request_id === 'req-hist')
          assertEqual(posted.type, 'dsh_history', 'result.type')
          assertEqual(posted.result.ok, true, 'result.ok')
          const h = posted.result
          assertEqual(h.session_id, 'sess-hist', 'session_id')
          assertEqual(h.title, 'DSH 历史测试', 'title 来自 projections')
          assertEqual(h.running, false, 'running')
          assertEqual(h.turns.length, 3, 'turns 数')
          const t1 = h.turns[0]
          assertEqual(t1.users.length, 1, 'time-context 系统消息被过滤')
          assertEqual(t1.users[0].text, '工坊问题一', '新格式 prompt 剥离前缀')
          assertEqual(t1.users[0].wrapped, true, 'wrapped')
          assertEqual(t1.assistant.text, '最终回复一', '取最后一条 assistant 文本')
          assertEqual(t1.open, false, 'turn1 closed')
          const t2 = h.turns[1]
          assertEqual(t2.users[0].text, '旧格式问题', '旧格式 prompt 回退剥离')
          assertEqual(t2.assistant.text, '旧格式回复', 'turn2 回复')
          const t3 = h.turns[2]
          assertEqual(t3.users[0].text, 'DSH 侧直接问题', 'DSH 侧消息保留')
          assertEqual(t3.users[0].wrapped, false, 'DSH 侧消息非工坊前缀')
          assertEqual(t3.assistant.text, 'DSH 侧直接回复', 'turn3 回复')
          assertEqual(calls.events[0].address.sessionId, 'sess-hist', 'events 读取 session')
        } finally {
          mock.dispose()
        }
      },
    )
  })

  await test('inbox dsh_sessions：列出 DSH 会话并提取标题/运行状态', async () => {
    const { sc } = createMockSessionController()
    sc.list = async () => ({
      items: [
        {
          sessionId: 'sess-old', updatedAt: 1798371840000, running: false, blank: false, cwd: 'D:/workbench',
          projections: { kind: 'cached', asOfSeq: 3, values: { title: '旧会话标题' } },
        },
        {
          sessionId: 'sess-new', updatedAt: 1798371850000, running: true, blank: false,
          projections: { kind: 'cached', asOfSeq: 9, values: { titleSnapshot: { title: '新会话标题' } } },
        },
        { sessionId: 'sess-blank', updatedAt: 0, running: false, blank: true },
      ],
    })
    const results = []
    let served = false
    await withStub(
      {
        'GET /api/assistant/inbox': () => {
          if (served) return { ok: true, data: { requests: [] } }
          served = true
          return { ok: true, data: { requests: [{ id: 'req-sessions', type: 'dsh_sessions' }] } }
        },
        'POST /api/assistant/inbox/result': (req) => {
          results.push(req.body)
          return { ok: true, data: { accepted: true } }
        },
      },
      async () => {
        const mock = createPlugin({}, { sessionController: true, services: { sessionController: sc } })
        try {
          await waitFor(() => results.some((r) => r && r.request_id === 'req-sessions'), 5000)
          const posted = results.find((r) => r && r.request_id === 'req-sessions')
          assertEqual(posted.type, 'dsh_sessions', 'result.type')
          const s = posted.result.sessions
          assertEqual(s.length, 3, '会话数')
          assertEqual(s[0].session_id, 'sess-new', '按 updatedAt 降序')
          assertEqual(s[0].title, '新会话标题', 'titleSnapshot 标题')
          assertEqual(s[0].running, true, 'running')
          assertEqual(s[1].title, '旧会话标题', 'projections.title')
          assertEqual(s[2].blank, true, 'blank')
        } finally {
          mock.dispose()
        }
      },
    )
  })
}

/* -------------------------------------------------------------------- main */

const startedAt = new Date().toISOString()
console.log('dsh-manju-workbench test')
console.log(`  node=${process.version}  cwd=${process.cwd()}`)
console.log(`  plugin=${PKG_DIR}`)
console.log(`  real=${REAL}  workbench=${WORKBENCH_URL}`)

await testManifest()
await testMockPlugin()
await testRoutingAndSummaries()
await testErrorsAndValidation()
await testModelBridge()
await testAssistantRecoveryBridge()
await testAssistantQuestionBridge()
await testAssistantHistoryBridge()

let realInfo = null
if (REAL) {
  realInfo = await testReal()
} else {
  console.log('\n[E] 真实 8780：未启用（加 --real 运行）')
}

const summary = {
  timestamp: startedAt,
  node: process.version,
  workbench_url: WORKBENCH_URL,
  real: REAL,
  real_skipped: Boolean(realInfo && realInfo.skipped),
  mock: {
    passed: results.filter((r) => r.ok && !String(r.name).startsWith('real ')).length,
    failed: results.filter((r) => !r.ok && !String(r.name).startsWith('real ')).length,
  },
  total: { passed, failed, count: results.length },
  failures: results.filter((r) => !r.ok),
  real_observations: realObservations,
}

console.log(`\n结果：passed=${passed} failed=${failed} total=${results.length}`)
if (realInfo && realInfo.skipped) console.log('真实 8780：已跳过（不可达；--real 不视为失败）')
if (realObservations.length > 0) console.log(`真实 8780 观测条数：${realObservations.length}`)

if (REPORT_PATH) {
  writeFileSync(REPORT_PATH, `${JSON.stringify({ ...summary, results }, null, 2)}\n`, 'utf8')
  console.log(`报告已写入：${REPORT_PATH}`)
}

if (failed > 0) {
  console.log('\n失败项：')
  for (const failure of results.filter((r) => !r.ok)) console.log(`- ${failure.name}: ${failure.error}`)
  process.exit(1)
}
process.exit(0)
