/**
 * AI 助手模型切换（设置页 / 悬浮面板 / 完整助手页共用）。
 *
 * - `useAssistantModels` 负责加载 `/api/assistant/models`、PUT/DELETE 选择与错误处理；
 * - `AssistantModelSelect` 只负责把目录渲染成 Select（「跟随 DSH 默认」+ 各模型）；
 * - 选择在「下一条消息 / 新对话」生效，不打断当前会话。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  clearAssistantModel,
  getAssistantModels,
  setAssistantModel,
  type AssistantModelOption,
  type AssistantModelRef,
  type AssistantModelsResponse,
  type AssistantModelUpdateResponse,
} from '../api/assistant'
import { errorText } from '../api/client'
import { cls } from '../lib/format'
import { Select, type SelectOption } from './ui/ui'

export const DEFAULT_MODEL_VALUE = '__dsh_default__'
export const DEFAULT_EFFORT_VALUE = '__model_default__'

type ToastFn = (
  title: string,
  opts?: { tone?: 'info' | 'success' | 'warn' | 'danger'; detail?: string; scope?: string },
) => number

/** provider + model 的唯一键（JSON 编码，避免与分隔符 / 特殊字符冲突）。 */
export function modelKey(m: Pick<AssistantModelRef, 'provider' | 'model'>): string {
  return JSON.stringify([m.provider, m.model])
}

/** `provider/model` 展示形式。 */
export function modelRefLabel(m: Pick<AssistantModelRef, 'provider' | 'model'> | null | undefined): string {
  if (!m) return ''
  return `${m.provider}/${m.model}`
}

/**
 * 选项标签：`provider_name · name (model)`；provider_name 缺省时用 provider，
 * name 与 model 相同 / 为空时不重复展示。
 */
export function modelOptionLabel(m: AssistantModelOption): string {
  const providerLabel = (m.provider_name ?? '').trim() || m.provider
  const name = (m.name ?? '').trim()
  const modelPart = name && name !== m.model ? `${name} (${m.model})` : m.model
  if (providerLabel === modelPart || providerLabel === m.model) return modelPart
  return `${providerLabel} · ${modelPart}`
}

/** 组装下拉选项：首项固定为「跟随 DSH 默认」。 */
export function buildAssistantModelOptions(catalog: AssistantModelsResponse | null): SelectOption[] {  const def = catalog?.default_model ?? null
  const options: SelectOption[] = [
    {
      value: DEFAULT_MODEL_VALUE,
      label: def ? `跟随 DSH 默认（${def.provider}/${def.model}）` : '跟随 DSH 默认',
    },
  ]
  const seen = new Set<string>([DEFAULT_MODEL_VALUE])
  for (const m of catalog?.models ?? []) {
    const key = modelKey(m)
    if (seen.has(key)) continue
    seen.add(key)
    options.push({ value: key, label: modelOptionLabel(m) })
  }
  // 当前选择不在目录里（或目录为空）时仍要能显示，避免 select 回落到默认造成误解。
  const selected = catalog?.selected_model
  if (selected && !seen.has(modelKey(selected))) {
    options.push({ value: modelKey(selected), label: `${modelRefLabel(selected)}（当前选择）` })
  }
  return options
}

/** 当前选中模型在目录中的完整条目（含 reasoning 元数据）。 */
export function selectedAssistantModelOption(catalog: AssistantModelsResponse | null): AssistantModelOption | null {
  const selected = catalog?.selected_model
  if (!selected) return null
  return (catalog?.models ?? []).find((m) => modelKey(m) === modelKey(selected)) ?? null
}

/** 组装「思考深度」选项；没有该模型的可选范围时返回空数组。 */
export function buildAssistantReasoningOptions(catalog: AssistantModelsResponse | null): SelectOption[] {
  const selected = catalog?.selected_model
  const reasoning = selectedAssistantModelOption(catalog)?.reasoning
  if (!selected || !reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return []
  const def = reasoning.defaultEffort
  const options: SelectOption[] = [
    { value: DEFAULT_EFFORT_VALUE, label: def ? `模型默认（${def}）` : '模型默认' },
  ]
  const seen = new Set<string>([DEFAULT_EFFORT_VALUE])
  for (const effort of reasoning.efforts) {
    const id = typeof effort?.id === 'string' ? effort.id.trim() : ''
    if (!id || seen.has(id)) continue
    seen.add(id)
    options.push({
      value: id,
      label: (effort.name && effort.name.trim()) || id,
      hint: effort.description?.trim() || undefined,
    })
  }
  return options
}

function mergeCatalog(
  prev: AssistantModelsResponse | null,
  res: AssistantModelUpdateResponse,
): AssistantModelsResponse | null {
  if (!prev) {
    if (!res.models || !res.dsh) return prev
    return {
      models: res.models,
      default_model: res.default_model ?? null,
      selected_model: res.selected_model ?? null,
      dsh: res.dsh,
    }
  }
  return {
    ...prev,
    models: Array.isArray(res.models) ? res.models : prev.models,
    default_model: res.default_model !== undefined ? res.default_model : prev.default_model,
    selected_model: res.selected_model ?? null,
    dsh: res.dsh ?? prev.dsh,
  }
}

export interface UseAssistantModelsResult {
  catalog: AssistantModelsResponse | null
  loading: boolean
  saving: boolean
  error: string | null
  /** 重新拉取模型目录；manual=true 时给出成功 / 失败 toast。 */
  refresh: (manual?: boolean) => Promise<void>
  /** value 为 DEFAULT_MODEL_VALUE 或 modelKey(option)；失败时保留原选择并展示错误。 */
  select: (value: string) => Promise<void>
  /** 切换当前模型的思考深度；value 为 DEFAULT_EFFORT_VALUE 或 reasoning.efforts[].id。 */
  selectEffort: (value: string) => Promise<void>
}

export function useAssistantModels(options: { enabled?: boolean; toast: ToastFn }): UseAssistantModelsResult {
  const { enabled = true, toast } = options
  const [catalog, setCatalog] = useState<AssistantModelsResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const catalogRef = useRef<AssistantModelsResponse | null>(null)
  const savingRef = useRef(false)
  const mountedRef = useRef(true)
  /** 目录 / 选择操作的先后顺序：旧响应不得覆盖新选择。 */
  const opSeqRef = useRef(0)
  /** 仅用于 loading 状态，避免选择操作让在途刷新永远停在 loading。 */
  const loadSeqRef = useRef(0)

  const commitCatalog = useCallback((next: AssistantModelsResponse | null) => {
    catalogRef.current = next
    setCatalog(next)
  }, [])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  const refresh = useCallback(
    async (manual = false) => {
      // 切换保存中不打断（避免旧目录快照覆盖刚选中的模型）。
      if (savingRef.current) return
      const loadSeq = ++loadSeqRef.current
      const seq = ++opSeqRef.current
      setLoading(true)
      setError(null)
      try {
        const res = await getAssistantModels()
        if (!mountedRef.current || seq !== opSeqRef.current) return
        const normalized: AssistantModelsResponse = {
          ...res,
          models: Array.isArray(res.models) ? res.models : [],
          default_model: res.default_model ?? null,
          selected_model: res.selected_model ?? null,
          dsh: res.dsh ?? { connected: true },
        }
        commitCatalog(normalized)
        if (manual) toast('模型目录已刷新', { tone: 'success', detail: `共 ${normalized.models.length} 个模型` })
      } catch (e) {
        if (!mountedRef.current || seq !== opSeqRef.current) return
        const msg = errorText(e)
        setError(msg)
        if (manual) toast('刷新模型目录失败', { tone: 'danger', detail: msg })
      } finally {
        if (mountedRef.current && loadSeq === loadSeqRef.current) setLoading(false)
      }
    },
    [commitCatalog, toast],
  )

  useEffect(() => {
    if (!enabled) return
    void refresh(false)
  }, [enabled, refresh])

  const select = useCallback(
    async (value: string) => {
      if (savingRef.current) return
      const cat = catalogRef.current
      if (!cat) return
      const selectingDefault = value === DEFAULT_MODEL_VALUE
      if (selectingDefault && !cat.selected_model) return
      const target =
        cat.models.find((m) => modelKey(m) === value) ??
        (cat.selected_model && modelKey(cat.selected_model) === value ? cat.selected_model : null)
      if (!selectingDefault && !target) return

      const seq = ++opSeqRef.current
      savingRef.current = true
      setSaving(true)
      setError(null)
      try {
        let res: AssistantModelUpdateResponse
        if (selectingDefault) {
          res = await clearAssistantModel()
        } else if (target) {
          const payload: AssistantModelRef = { provider: target.provider, model: target.model }
          const effort =
            target.reasoningEffort ??
            (cat.selected_model && modelKey(cat.selected_model) === value ? cat.selected_model.reasoningEffort : undefined)
          if (effort) payload.reasoningEffort = effort
          res = await setAssistantModel(payload)
        } else {
          return
        }
        if (!mountedRef.current || seq !== opSeqRef.current) return
        commitCatalog(mergeCatalog(cat, res))
        const chosen = res.selected_model ?? (selectingDefault ? null : target ?? null)
        toast('模型已切换，下一条消息生效', {
          tone: 'success',
          detail: chosen
            ? `${modelRefLabel(chosen)}${chosen.reasoningEffort ? ` · 思考：${chosen.reasoningEffort}` : ''}`
            : cat.default_model
              ? `跟随 DSH 默认（${modelRefLabel(cat.default_model)}${cat.default_model.reasoningEffort ? ` · 思考：${cat.default_model.reasoningEffort}` : ''}）`
              : '跟随 DSH 默认',
        })
      } catch (e) {
        if (!mountedRef.current || seq !== opSeqRef.current) return
        const msg = errorText(e)
        setError(msg)
        toast('模型切换失败', { tone: 'danger', detail: msg })
      } finally {
        savingRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    },
    [commitCatalog, toast],
  )

  const selectEffort = useCallback(
    async (value: string) => {
      if (savingRef.current) return
      const cat = catalogRef.current
      const selected = cat?.selected_model
      if (!cat || !selected) return
      const target = selectedAssistantModelOption(cat)
      const reasoning = target?.reasoning
      if (!reasoning || !Array.isArray(reasoning.efforts) || reasoning.efforts.length === 0) return
      const next = value === DEFAULT_EFFORT_VALUE ? undefined : value.trim()
      if (next && !reasoning.efforts.some((e) => e.id === next)) return
      if ((selected.reasoningEffort ?? '') === (next ?? '')) return
      const seq = ++opSeqRef.current
      savingRef.current = true
      setSaving(true)
      setError(null)
      try {
        const payload: AssistantModelRef = { provider: selected.provider, model: selected.model }
        if (next) payload.reasoningEffort = next
        const res = await setAssistantModel(payload)
        if (!mountedRef.current || seq !== opSeqRef.current) return
        commitCatalog(mergeCatalog(cat, res))
        const chosen = res.selected_model ?? payload
        toast('思考深度已切换', {
          tone: 'success',
          detail: chosen.reasoningEffort
            ? `${modelRefLabel(chosen)} · 思考：${chosen.reasoningEffort}`
            : `${modelRefLabel(chosen)} · 模型默认`,
        })
      } catch (e) {
        if (!mountedRef.current || seq !== opSeqRef.current) return
        const msg = errorText(e)
        setError(msg)
        toast('思考深度切换失败', { tone: 'danger', detail: msg })
      } finally {
        savingRef.current = false
        if (mountedRef.current) setSaving(false)
      }
    },
    [commitCatalog, toast],
  )

  return { catalog, loading, saving, error, refresh, select, selectEffort }
}

export interface AssistantModelSelectProps {
  catalog: AssistantModelsResponse | null
  loading: boolean
  saving: boolean
  disabled?: boolean
  size?: 'sm' | 'md'
  wrapperClassName?: string
  ariaLabel?: string
  onChange: (value: string) => void
  /** 可选：DSH 模型支持思考深度时渲染第二个下拉。 */
  onEffortChange?: (value: string) => void
}

export function AssistantModelSelect({
  catalog,
  loading,
  saving,
  disabled,
  size = 'sm',
  wrapperClassName,
  ariaLabel = 'AI 助手模型（下一条消息生效）',
  onChange,
  onEffortChange,
}: AssistantModelSelectProps): JSX.Element {
  const selected = catalog?.selected_model ?? null
  const reasoningOptions = buildAssistantReasoningOptions(catalog)
  const currentEffort = selected?.reasoningEffort ?? ''
  const effortOptions = [...reasoningOptions]
  if (currentEffort && !effortOptions.some((o) => o.value === currentEffort)) {
    effortOptions.push({ value: currentEffort, label: `${currentEffort}（当前）` })
  }
  const showReasoning = Boolean(selected && effortOptions.length > 0 && onEffortChange)
  return (
    <>
      <Select
        options={buildAssistantModelOptions(catalog)}
        value={selected ? modelKey(selected) : DEFAULT_MODEL_VALUE}
        onChange={onChange}
        size={size}
        wrapperClassName={cls('assistant-model-select', wrapperClassName)}
        aria-label={ariaLabel}
        disabled={Boolean(disabled) || saving || loading}
        title={
          saving
            ? '保存中…'
            : selected
              ? `当前选择：${modelRefLabel(selected)}${selected.reasoningEffort ? ` · 思考：${selected.reasoningEffort}` : ''}（下一条消息 / 新对话生效）`
              : '跟随 DSH 默认模型（下一条消息 / 新对话生效）'
        }
      />
      {showReasoning ? (
        <span className="assistant-reasoning-control">
          <span className="assistant-reasoning-label" title="思考深度（reasoning effort）">思考深度</span>
          <Select
            options={effortOptions}
            value={currentEffort || DEFAULT_EFFORT_VALUE}
            onChange={onEffortChange!}
            size={size}
            wrapperClassName="assistant-reasoning-select"
            aria-label="思考深度（下一条消息生效）"
            disabled={Boolean(disabled) || saving || loading}
            title={
              saving
                ? '保存中…'
                : currentEffort
                  ? `当前思考深度：${currentEffort}（下一条消息 / 新对话生效）`
                  : '跟随模型默认思考深度（下一条消息 / 新对话生效）'
            }
          />
        </span>
      ) : null}
    </>
  )
}
