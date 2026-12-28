import { useEffect, useMemo, useState } from 'react'
import type { EffectivePlan, LoraSpec, PlanDraft, Recipe, SlotKey, Style } from '../api/types'
import type { PlanCtx } from '../lib/planEngine'
import {
  ACCELERATOR_OPTIONS,
  ALL_SLOT_KEYS,
  DURATION_OPTIONS,
  FPS_OPTIONS,
  MOTION_OPTIONS,
  PROFILE_OPTIONS,
  QUALITY_OPTIONS,
  RATING_OPTIONS,
  SLOT_DEFS,
  SLOT_GROUPS,
  TOOLCHAIN_OPTIONS,
  VIDEO_LORA_BAD_FAMILIES,
  VIDEO_SIZE_PRESETS,
  baseChoices,
  diffSlots,
  findModel,
  findRecipe,
  findStyle,
  formatSlotValue,
  imageRecipes,
  isAdultLoraName,
  isAdultStyle,
  loraChoices,
  modelAvailable,
  modelFamilyOf,
  modelStatus,
  videoRecipes,
  type SlotDef,
} from '../lib/planEngine'
import { cls, loraName, loraStrength, recipeLabel, shortLoraName, styleLabel } from '../lib/format'
import { Badge, Button, IconButton, NumberInput, Segmented, Select } from './ui/ui'
import { Icon } from './ui/Icon'

export interface SlotEditorProps {
  draft: PlanDraft
  basePlan: EffectivePlan
  locks: Set<SlotKey>
  ctx: PlanCtx
  onDraftChange: (next: PlanDraft) => void
  onToggleLock: (key: SlotKey) => void
  onApplyRecipe: (recipe: Recipe, kind: 'video' | 'image') => void
  onApplyStyle: (style: Style) => void
  onRevertSlot: (key: SlotKey) => void
  onReset: () => void
  onUndo: () => void
  canUndo: boolean
  onOnlyBase: () => void
  onUnlockAll: () => void
}

function sourceOf(key: SlotKey, basePlan: EffectivePlan, changed: boolean): { label: string; tone: 'accent' | 'neutral' | 'violet' | 'info' } {
  if (changed) return { label: '草稿', tone: 'accent' }
  const src = basePlan.sources?.[key] as { source?: string } | undefined
  const raw = String(src?.source ?? '')
  if (raw) {
    if (raw.startsWith('override:segment')) return { label: '段覆盖', tone: 'violet' }
    if (raw.startsWith('override:from_segment')) return { label: '起段覆盖', tone: 'violet' }
    if (raw.startsWith('override:episode')) return { label: '集覆盖', tone: 'violet' }
    if (raw.startsWith('override:project')) return { label: '项目覆盖', tone: 'violet' }
    if (raw.startsWith('style:')) return { label: '画风推荐', tone: 'info' }
    if (raw.startsWith('profile:')) return { label: 'profile', tone: 'neutral' }
    if (raw.startsWith('recipe:')) return { label: '配方', tone: 'neutral' }
    if (raw === 'explicit') return { label: '显式', tone: 'accent' }
    if (raw === 'project.defaults') return { label: '项目默认', tone: 'neutral' }
    if (raw === 'system') return { label: '系统', tone: 'neutral' }
  }
  if (key.startsWith('video_')) {
    const vsrc = basePlan.sources?.video as { recipe_source?: string; overrides?: string[] } | undefined
    const ov = vsrc?.overrides ?? []
    if (ov.some((o) => o.includes('segment'))) return { label: '段覆盖', tone: 'violet' }
    if (ov.some((o) => o.includes('from_segment'))) return { label: '起段覆盖', tone: 'violet' }
    if (ov.some((o) => o.includes('episode'))) return { label: '集覆盖', tone: 'violet' }
    if (ov.length) return { label: '显式覆盖', tone: 'violet' }
    return { label: '配方', tone: 'neutral' }
  }
  return { label: '项目默认', tone: 'neutral' }
}

/** 权重输入：本地文本态，失焦/回车才提交，避免受控 number 输入在输入小数时被截断。 */
function LoraWeightInput({
  value,
  disabled,
  label,
  onCommit,
}: {
  value: number
  disabled?: boolean
  label: string
  onCommit: (weight: number) => void
}): JSX.Element {
  const [text, setText] = useState(String(value))
  useEffect(() => {
    setText(String(value))
  }, [value])
  const commit = () => {
    const n = Number(text)
    if (!Number.isFinite(n)) {
      setText(String(value))
      return
    }
    const clamped = Math.max(0, Math.min(2, Math.round(n * 100) / 100))
    setText(String(clamped))
    if (clamped !== value) onCommit(clamped)
  }
  return (
    <input
      type="number"
      className="lora-chip__w-input"
      value={text}
      min={0}
      max={2}
      step={0.05}
      disabled={disabled}
      aria-label={label}
      title="LoRA 权重（0–2；失焦或回车生效）"
      onChange={(e) => setText(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          e.currentTarget.blur()
        }
      }}
    />
  )
}

export function SlotEditor({
  draft,
  basePlan,
  locks,
  ctx,
  onDraftChange,
  onToggleLock,
  onApplyRecipe,
  onApplyStyle,
  onRevertSlot,
  onReset,
  onUndo,
  canUndo,
  onOnlyBase,
  onUnlockAll,
}: SlotEditorProps): JSX.Element {
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [addLora, setAddLora] = useState('')
  const [basePanelOpen, setBasePanelOpen] = useState(false)
  const [baseQuery, setBaseQuery] = useState('')
  const [loraPanelOpen, setLoraPanelOpen] = useState(false)
  const [loraQuery, setLoraQuery] = useState('')
  const diffs = diffSlots(draft, basePlan, ctx)
  const diffMap = new Map(diffs.map((d) => [d.key, d]))
  const advancedDiffs = diffs.filter((d) => SLOT_DEFS.find((s) => s.key === d.key)?.advanced).length
  const lockedCount = locks.size
  const choices = useMemo(() => loraChoices(ctx), [ctx])
  const baseOpts = useMemo(() => baseChoices(ctx, draft.video_base), [ctx, draft.video_base])
  const hasCatalog = Boolean(ctx.models && ctx.models.length)
  const baseMeta = findModel(ctx.models, draft.video_base)

  const set = <K extends SlotKey>(key: K, value: PlanDraft[K]) => {
    if (locks.has(key)) return
    onDraftChange({ ...draft, [key]: value })
  }

  const baseNotice = useMemo<{ tone: 'warn' | 'danger'; text: string } | null>(() => {
    if (!hasCatalog) return null
    if (!draft.video_base) return { tone: 'danger', text: '未选择视频底模（C08 拦截）' }
    if (!baseMeta) return { tone: 'danger', text: `底模未在模型清单登记：${draft.video_base}（C08 拦截）` }
    if (!modelAvailable(baseMeta)) {
      return { tone: 'danger', text: `底模缺件/不可用：${draft.video_base}（${modelStatus(baseMeta) || 'missing'}，C08 拦截）` }
    }
    const fam = modelFamilyOf(baseMeta)
    if (fam !== 'h3') return { tone: 'danger', text: `非 H3 视频底模：family=${fam || 'unknown'}（C09 拦截）` }
    const st = modelStatus(baseMeta)
    if (['candidate', 'reference', 'experimental', 'risky'].includes(st)) {
      return { tone: 'warn', text: `模型状态：${st}（可用；候选/参考会触发 C16 确认，risky/experimental 建议先小样）` }
    }
    return null
  }, [hasCatalog, baseMeta, draft.video_base])

  const loraNotices = useMemo<{ tone: 'warn' | 'danger'; text: string }[]>(() => {
    if (!hasCatalog) return []
    const out: { tone: 'warn' | 'danger'; text: string }[] = []
    const seen = new Set<string>()
    const push = (tone: 'warn' | 'danger', text: string) => {
      if (seen.has(text)) return
      seen.add(text)
      out.push({ tone, text })
    }
    const names = draft.video_loras.map((l) => loraName(l))
    const baseLow = draft.video_base.toLowerCase()
    const hasTurboBase = /merge|fasth3|dasiwa|8turbo|8step|turbo/.test(baseLow)
    const hasTurboLora = names.some((n) => /turbo|8step|fast/i.test(n) && !/pika/i.test(n))
    for (const name of names) {
      const meta = findModel(ctx.models, name)
      const opt = choices.find((c) => c.name === name)
      if (!meta) {
        push('danger', `LoRA 未在模型清单登记：${name}（C08 拦截）`)
      } else if (!modelAvailable(meta)) {
        push('danger', `LoRA 缺件/不可用：${name}（${modelStatus(meta) || 'missing'}，C08 拦截）`)
      } else {
        const fam = modelFamilyOf(meta)
        if (VIDEO_LORA_BAD_FAMILIES.includes(fam)) {
          push('danger', `非 H3 视频 LoRA：${name}（family=${fam}，C09 拦截）`)
        }
      }
      if ((opt?.adult || isAdultLoraName(name)) && draft.content_rating === 'sfw') {
        push('danger', `18+ LoRA 在 SFW 分级下会被 C13 拦截：${name}`)
      }
      if (/pika/i.test(name) && (hasTurboBase || hasTurboLora)) {
        push('danger', 'Pika 与加速底模/加速 LoRA 互斥（C01 拦截）')
      }
    }
    if (draft.video_accelerator === 'pika' && (hasTurboBase || hasTurboLora) && !names.some((n) => /pika/i.test(n))) {
      push('danger', '加速类型=Pika 与加速底模/加速 LoRA 互斥（C01 拦截）')
    }
    return out
  }, [hasCatalog, ctx.models, choices, draft.video_base, draft.video_loras, draft.content_rating, draft.video_accelerator])

  const baseFiltered = useMemo(() => {
    const q = baseQuery.trim().toLowerCase()
    if (!q) return baseOpts
    return baseOpts.filter((b) =>
      [b.label, b.value, b.hint, b.family ?? '', b.status ?? '', b.group].some((s) => s.toLowerCase().includes(q)),
    )
  }, [baseOpts, baseQuery])
  const loraFiltered = useMemo(() => {
    const q = loraQuery.trim().toLowerCase()
    if (!q) return choices
    return choices.filter((l) =>
      [l.name, l.label, l.group, l.family ?? '', l.status ?? ''].some((s) => s.toLowerCase().includes(q)),
    )
  }, [choices, loraQuery])

  const removeLora = (name: string) => {
    if (locks.has('video_loras')) return
    set(
      'video_loras',
      draft.video_loras.filter((l) => loraName(l) !== name),
    )
  }

  const updateLoraWeight = (name: string, weight: number) => {
    if (locks.has('video_loras')) return
    const w = Number.isFinite(weight) ? Math.max(0, Math.min(2, weight)) : 1.0
    set(
      'video_loras',
      draft.video_loras.map((l) => (loraName(l) === name ? { ...l, strength: w } : l)),
    )
  }

  const addLoraByName = (name: string) => {
    if (!name || locks.has('video_loras')) return
    if (draft.video_loras.some((l) => loraName(l) === name)) return
    const opt = choices.find((l) => l.name === name)
    const spec: LoraSpec = { name, strength: opt?.weight ?? 1.0 }
    set('video_loras', [...draft.video_loras, spec])
    setAddLora('')
    setLoraPanelOpen(false)
    setLoraQuery('')
  }

  const renderControl = (def: SlotDef): JSX.Element => {
    const key = def.key
    const locked = locks.has(key)
    const disabled = locked
    switch (key) {
      case 'style': {
        const options = [
          ...ctx.styles.filter((s) => !isAdultStyle(s)).map((s) => ({ value: s.id, label: `${s.name}（${s.id}）`, group: '常规画风' })),
          ...ctx.styles.filter((s) => isAdultStyle(s)).map((s) => ({ value: s.id, label: `${s.name}（${s.id}）· 18+`, group: '18+ 画风' })),
        ]
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={options}
            value={draft.style}
            disabled={disabled}
            onChange={(v) => {
              const st = findStyle(ctx.styles, v)
              if (st) onApplyStyle(st)
            }}
          />
        )
      }
      case 'image_recipe': {
        const options = imageRecipes(ctx.recipes).map((r) => ({
          value: r.id,
          label: `${r.ui?.label ?? r.name} · ${r.id}${r.status === 'missing' ? '（缺件）' : ''}`,
          group: r.content_rating === 'adult' ? '18+ 分级' : '常规',
        }))
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={options}
            value={draft.image_recipe}
            disabled={disabled}
            onChange={(v) => {
              const r = findRecipe(ctx.recipes, v)
              if (r) onApplyRecipe(r, 'image')
            }}
          />
        )
      }
      case 'video_recipe': {
        const options = videoRecipes(ctx.recipes).map((r) => ({
          value: r.id,
          label: `${r.ui?.label ?? r.name} · ${r.id}${r.status === 'missing' ? '（缺件）' : r.status === 'candidate' ? '（候选）' : r.status === 'reference' ? '（参考）' : ''}`,
          group: r.content_rating === 'adult' ? '18+ 分级' : '常规',
        }))
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={options}
            value={draft.video_recipe}
            disabled={disabled}
            onChange={(v) => {
              const r = findRecipe(ctx.recipes, v)
              if (r) onApplyRecipe(r, 'video')
            }}
          />
        )
      }
      case 'video_base': {
        const options = baseOpts.map((b) => ({
          value: b.value,
          label: `${b.label} · ${b.hint}${b.available === false ? ' · 缺件' : ''}`,
          group: b.group,
        }))
        return (
          <div className="model-field">
            <Select
              size="sm"
              aria-label={def.label}
              options={options}
              value={draft.video_base}
              disabled={disabled}
              onChange={(v) => set('video_base', v)}
            />
            <div className="model-field__tools">
              <button
                type="button"
                className="mini-link"
                onClick={() => setBasePanelOpen((v) => !v)}
                aria-expanded={basePanelOpen}
                disabled={disabled}
              >
                <Icon name="search" size={11} /> 搜索自定义底模（{baseOpts.length}）
              </button>
              {baseMeta ? (
                <Badge tone={baseNotice?.tone === 'danger' ? 'danger' : baseNotice?.tone === 'warn' ? 'warn' : 'neutral'} size="sm">
                  {modelFamilyOf(baseMeta) || 'model'}
                  {modelStatus(baseMeta) ? ` · ${modelStatus(baseMeta)}` : ''}
                </Badge>
              ) : null}
            </div>
            {basePanelOpen ? (
              <div className="model-panel">
                <div className="model-panel__search">
                  <Icon name="search" size={12} />
                  <input
                    className="model-panel__input"
                    value={baseQuery}
                    onChange={(e) => setBaseQuery(e.target.value)}
                    placeholder="搜索底模：文件名 / 家族 / 状态 / 加速…"
                    aria-label="搜索自定义底模"
                  />
                  {baseQuery ? (
                    <button type="button" className="model-panel__clear" onClick={() => setBaseQuery('')} aria-label="清除搜索">
                      <Icon name="x" size={11} />
                    </button>
                  ) : null}
                </div>
                <div className="model-panel__list" role="listbox" aria-label="自定义底模列表">
                  {baseFiltered.length === 0 ? <span className="model-panel__empty">没有匹配的底模</span> : null}
                  {baseFiltered.map((b) => (
                    <button
                      key={b.value}
                      type="button"
                      role="option"
                      aria-selected={b.value === draft.video_base}
                      className={cls('model-option', b.value === draft.video_base && 'is-active', b.available === false && 'is-missing')}
                      onClick={() => {
                        set('video_base', b.value)
                        setBasePanelOpen(false)
                        setBaseQuery('')
                      }}
                    >
                      <span className="model-option__name">{b.label}</span>
                      <span className="model-option__meta">
                        {b.available === false ? '缺件' : b.family || '—'}
                        {b.status ? ` · ${b.status}` : ''}
                        {b.source === 'recipe' ? ' · 配方' : ''}
                      </span>
                    </button>
                  ))}
                </div>
                <div className="model-panel__foot">
                  <Icon name="info" size={11} /> 来自 /api/models 模型清单；缺件/非 H3 视频底模会被 C08/C09 拦截。
                </div>
              </div>
            ) : null}
            {baseNotice ? (
              <div className={cls('model-notice', `model-notice--${baseNotice.tone}`)}>
                <Icon name="alertTriangle" size={11} /> {baseNotice.text}
              </div>
            ) : null}
          </div>
        )
      }
      case 'video_accelerator':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={def.options ?? ACCELERATOR_OPTIONS}
            value={draft.video_accelerator}
            disabled={disabled}
            onChange={(v) => set('video_accelerator', v)}
          />
        )
      case 'video_loras': {
        const selectedNames = draft.video_loras.map((l) => loraName(l))
        const available = choices.filter((l) => !selectedNames.includes(l.name))
        return (
          <div className="lora-editor">
            <div className="lora-editor__chips">
              {draft.video_loras.length === 0 ? (
                <span className="lora-editor__empty">未挂 LoRA（可从下方添加任意在盘 LoRA，或搜索全部）</span>
              ) : null}
              {draft.video_loras.map((l) => {
                const name = loraName(l)
                const opt = choices.find((c) => c.name === name)
                const adult = opt?.adult || isAdultLoraName(name)
                const missing = opt?.missing
                const weight = loraStrength(l) ?? 1.0
                return (
                  <span
                    key={name}
                    className={cls('lora-chip', adult && 'lora-chip--adult', missing && 'lora-chip--missing')}
                    title={`${opt?.label ?? name}${opt?.family ? ` · family=${opt.family}` : ''}`}
                  >
                    <span className="lora-chip__name">{shortLoraName(name)}</span>
                    <span className="lora-chip__w">
                      @
                      <LoraWeightInput
                        value={weight}
                        disabled={disabled}
                        label={`${name} 权重`}
                        onCommit={(w) => updateLoraWeight(name, w)}
                      />
                    </span>
                    <button
                      type="button"
                      className="lora-chip__x"
                      onClick={() => removeLora(name)}
                      disabled={disabled}
                      aria-label={`移除 LoRA ${name}`}
                      title="移除"
                    >
                      <Icon name="x" size={11} />
                    </button>
                  </span>
                )
              })}
            </div>
            <div className="lora-editor__addrow">
              <Select
                size="sm"
                aria-label="添加 LoRA"
                placeholder="+ 添加 LoRA…"
                value={addLora}
                disabled={disabled || available.length === 0}
                options={available.map((l) => ({
                  value: l.name,
                  label: `${l.label}${l.adult ? ' · 18+' : ''}${l.missing ? ' · 缺件' : ''}${l.pika ? ' · Pika' : ''}${l.turbo ? ' · 加速' : ''}${l.action ? ' · 动作' : ''}${l.family && l.family !== 'h3' ? ` · ${l.family}` : ''}`,
                  group: l.group,
                }))}
                onChange={(v) => {
                  setAddLora(v)
                  addLoraByName(v)
                }}
                wrapperClassName="lora-editor__add"
              />
              <button
                type="button"
                className="mini-link"
                onClick={() => setLoraPanelOpen((v) => !v)}
                aria-expanded={loraPanelOpen}
                disabled={disabled}
              >
                <Icon name="search" size={11} /> 搜索全部 LoRA（{choices.length}）
              </button>
            </div>
            {loraPanelOpen ? (
              <div className="model-panel">
                <div className="model-panel__search">
                  <Icon name="search" size={12} />
                  <input
                    className="model-panel__input"
                    value={loraQuery}
                    onChange={(e) => setLoraQuery(e.target.value)}
                    placeholder="搜索 LoRA：名称 / 分组 / 家族 / 状态…"
                    aria-label="搜索全部 LoRA"
                  />
                  {loraQuery ? (
                    <button type="button" className="model-panel__clear" onClick={() => setLoraQuery('')} aria-label="清除搜索">
                      <Icon name="x" size={11} />
                    </button>
                  ) : null}
                </div>
                <div className="model-panel__list" role="listbox" aria-label="全部 LoRA 列表">
                  {loraFiltered.length === 0 ? <span className="model-panel__empty">没有匹配的 LoRA</span> : null}
                  {loraFiltered.map((l) => {
                    const selected = selectedNames.includes(l.name)
                    return (
                      <button
                        key={l.name}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={cls('model-option', selected && 'is-active', l.missing && 'is-missing')}
                        disabled={selected || disabled}
                        onClick={() => addLoraByName(l.name)}
                      >
                        <span className="model-option__name">{l.label}</span>
                        <span className="model-option__meta">
                          {l.group}
                          {l.family ? ` · ${l.family}` : ''}
                          {l.missing ? ' · 缺件' : ''}
                          {selected ? ' · 已添加' : ''}
                        </span>
                      </button>
                    )
                  })}
                </div>
                <div className="model-panel__foot">
                  <Icon name="info" size={11} /> 来自 /api/models 的在盘/缺件 LoRA；点选即添加，权重可在 chip 上改（0–2）。
                </div>
              </div>
            ) : null}
            {loraNotices.map((n) => (
              <div key={n.text} className={cls('model-notice', `model-notice--${n.tone}`)}>
                <Icon name="alertTriangle" size={11} /> {n.text}
              </div>
            ))}
          </div>
        )
      }
      case 'video_steps':
        return (
          <NumberInput
            aria-label={def.label}
            value={draft.video_steps}
            min={1}
            max={80}
            step={1}
            suffix="步"
            disabled={disabled}
            onChange={(n) => set('video_steps', Math.round(n))}
          />
        )
      case 'video_cfg':
        return (
          <NumberInput
            aria-label={def.label}
            value={draft.video_cfg}
            min={0}
            max={12}
            step={0.1}
            disabled={disabled}
            onChange={(n) => set('video_cfg', n)}
          />
        )
      case 'video_sampler':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={def.options ?? []}
            value={draft.video_sampler}
            disabled={disabled}
            onChange={(v) => set('video_sampler', v)}
          />
        )
      case 'video_scheduler':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={def.options ?? []}
            value={draft.video_scheduler}
            disabled={disabled}
            onChange={(v) => set('video_scheduler', v)}
          />
        )
      case 'video_shift_video':
        return (
          <NumberInput
            aria-label={def.label}
            value={draft.video_shift_video}
            min={0}
            max={30}
            step={1}
            disabled={disabled}
            onChange={(n) => set('video_shift_video', n)}
          />
        )
      case 'video_shift_audio':
        return (
          <NumberInput
            aria-label={def.label}
            value={draft.video_shift_audio}
            min={0}
            max={30}
            step={1}
            disabled={disabled}
            onChange={(n) => set('video_shift_audio', n)}
          />
        )
      case 'video_size': {
        const cur = `${draft.video_size[0]}x${draft.video_size[1]}`
        const options = [
          ...VIDEO_SIZE_PRESETS.map((p) => ({ value: p.value, label: p.label })),
          ...(VIDEO_SIZE_PRESETS.some((p) => p.value === cur) ? [] : [{ value: cur, label: `${draft.video_size[0]}×${draft.video_size[1]}（当前）` }]),
        ]
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={options}
            value={cur}
            disabled={disabled}
            onChange={(v) => {
              const preset = VIDEO_SIZE_PRESETS.find((p) => p.value === v)
              if (preset) set('video_size', [...preset.size] as [number, number])
              else {
                const [w, h] = v.split('x').map(Number)
                if (w && h) set('video_size', [w, h])
              }
            }}
          />
        )
      }
      case 'segment_seconds': {
        const known = DURATION_OPTIONS.some((o) => Number(o.value) === draft.segment_seconds)
        const options = [
          ...DURATION_OPTIONS,
          ...(known ? [] : [{ value: String(draft.segment_seconds), label: `${draft.segment_seconds} 秒（当前）` }]),
        ]
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={options}
            value={String(draft.segment_seconds)}
            disabled={disabled}
            onChange={(v) => set('segment_seconds', Number(v))}
          />
        )
      }
      case 'fps': {
        const known = FPS_OPTIONS.some((o) => Number(o.value) === draft.fps)
        const options = [...FPS_OPTIONS, ...(known ? [] : [{ value: String(draft.fps), label: `${draft.fps} fps（当前）` }])]
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={options}
            value={String(draft.fps)}
            disabled={disabled}
            onChange={(v) => set('fps', Number(v))}
          />
        )
      }
      case 'video_refmod':
        return (
          <Segmented
            size="sm"
            ariaLabel="RefMod"
            options={[
              { value: 'off', label: '关闭' },
              { value: 'auto', label: '自动', title: '有 RefMod 卡且 production 时才开' },
              { value: 'on', label: '开启', title: '强制开启（仅 production、≥0.7MP）' },
            ]}
            value={draft.video_refmod}
            onChange={(v) => set('video_refmod', v as PlanDraft['video_refmod'])}
          />
        )
      case 'motion':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={MOTION_OPTIONS}
            value={draft.motion}
            disabled={disabled}
            onChange={(v) => set('motion', v)}
          />
        )
      case 'content_rating':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={RATING_OPTIONS}
            value={draft.content_rating}
            disabled={disabled}
            onChange={(v) => set('content_rating', v)}
          />
        )
      case 'profile':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={PROFILE_OPTIONS}
            value={draft.profile}
            disabled={disabled}
            onChange={(v) => set('profile', v)}
          />
        )
      case 'toolchain':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={TOOLCHAIN_OPTIONS}
            value={draft.toolchain}
            disabled={disabled}
            onChange={(v) => set('toolchain', v)}
          />
        )
      case 'quality_profile':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={QUALITY_OPTIONS}
            value={draft.quality_profile}
            disabled={disabled}
            onChange={(v) => set('quality_profile', v)}
          />
        )
      case 'prompt_template':
        return (
          <Select
            size="sm"
            aria-label={def.label}
            options={def.options ?? []}
            value={draft.prompt_template}
            disabled={disabled}
            onChange={(v) => set('prompt_template', v)}
          />
        )
      default:
        return <span className="muted">—</span>
    }
  }

  const renderRow = (def: SlotDef): JSX.Element => {
    const locked = locks.has(def.key)
    const diff = diffMap.get(def.key)
    const src = sourceOf(def.key, basePlan, !!diff)
    return (
      <div key={def.key} className={cls('slot-row', diff && 'is-changed', locked && 'is-locked')} data-slot={def.key}>
        <div className="slot-row__label">
          <span className="slot-row__name">{def.label}</span>
          {def.hint ? (
            <span className="slot-row__hint" title={def.hint}>
              <Icon name="info" size={12} />
            </span>
          ) : null}
          {diff ? (
            <span className="slot-row__diff" title={`原：${diff.before}`}>
              原 {diff.before}
            </span>
          ) : null}
        </div>
        <div className="slot-row__control">{renderControl(def)}</div>
        <div className="slot-row__side">
          <Badge tone={src.tone} size="sm" className="slot-row__source">
            {src.label}
          </Badge>
          {diff && !locked ? (
            <IconButton
              size="sm"
              icon="undo"
              label={`还原 ${def.label}`}
              onClick={() => onRevertSlot(def.key)}
              className="slot-row__revert"
            />
          ) : null}
          <button
            type="button"
            className={cls('lock-btn', locked && 'is-locked')}
            onClick={() => onToggleLock(def.key)}
            aria-pressed={locked}
            title={locked ? `解锁 ${def.label}（允许被选卡/换 recipe 覆盖）` : `锁定 ${def.label}（保留当前值，不被选卡/换 recipe 覆盖）`}
            aria-label={locked ? `解锁 ${def.label}` : `锁定 ${def.label}`}
          >
            <Icon name={locked ? 'lock' : 'unlock'} size={14} />
          </button>
        </div>
      </div>
    )
  }

  const renderGroup = (group: 'image' | 'video' | 'global'): JSX.Element => {
    const meta = SLOT_GROUPS.find((g) => g.key === group)!
    const defs = SLOT_DEFS.filter((d) => d.group === group && !d.advanced)
    const advDefs = SLOT_DEFS.filter((d) => d.group === group && d.advanced)
    return (
      <section key={group} className="slot-group">
        <div className="slot-group__head">
          <span className="slot-group__title">
            <Icon name={meta.icon as never} size={14} /> {meta.label}
          </span>
          <span className="slot-group__count">{defs.length + advDefs.length} 槽</span>
        </div>
        <div className="slot-group__rows">{defs.map(renderRow)}</div>
        {advDefs.length ? (
          <div className="slot-group__advanced">
            <button type="button" className="slot-group__toggle" onClick={() => setShowAdvanced((v) => !v)} aria-expanded={showAdvanced}>
              <Icon name={showAdvanced ? 'chevronDown' : 'chevronRight'} size={13} />
              高级参数（{advDefs.length}）
              {advancedDiffs > 0 ? <Badge tone="accent" size="sm">改 {advancedDiffs}</Badge> : null}
            </button>
            {showAdvanced ? <div className="slot-group__rows slot-group__rows--adv">{advDefs.map(renderRow)}</div> : null}
          </div>
        ) : null}
      </section>
    )
  }

  return (
    <section className="slot-editor" aria-label="槽位编辑">
      <div className="slot-editor__head">
        <div className="slot-editor__title">
          <h3>槽位（草稿）</h3>
          <span className="slot-editor__sub">
            {diffs.length > 0 ? <Badge tone="accent" size="sm">草稿改 {diffs.length} 项</Badge> : <Badge tone="neutral" size="sm">未改动</Badge>}
            {lockedCount > 0 ? (
              <Badge tone="violet" size="sm">
                <Icon name="lock" size={11} /> 已锁 {lockedCount}
              </Badge>
            ) : null}
          </span>
        </div>
        <div className="slot-editor__tools">
          <Button size="sm" variant="ghost" icon="lock" onClick={onOnlyBase} title="锁定除「底模」外的全部槽位，之后选卡只换底模">
            只换底模
          </Button>
          <Button size="sm" variant="ghost" icon="unlock" onClick={onUnlockAll} disabled={lockedCount === 0} title="解锁全部槽位">
            全部解锁
          </Button>
          <Button size="sm" variant="ghost" icon="undo" onClick={onUndo} disabled={!canUndo} title="撤销上一步草稿修改（Ctrl+Z）">
            撤销
          </Button>
          <Button size="sm" variant="ghost" icon="rotate" onClick={onReset} disabled={diffs.length === 0} title="放弃草稿改动，恢复为当前生效计划">
            重置
          </Button>
        </div>
      </div>

      <div className="slot-editor__legend">
        <span>
          <Icon name="lock" size={12} /> 锁定 = 保留当前值，不被选卡/换 recipe 覆盖；应用时落显式 override
        </span>
        <span>
          <Icon name="info" size={12} /> 共 {ALL_SLOT_KEYS.length} 个槽位；高亮 = 草稿已改（可单槽还原）
        </span>
      </div>

      <div className="slot-editor__body">
        {renderGroup('image')}
        {renderGroup('video')}
        {renderGroup('global')}
      </div>
    </section>
  )
}

export function slotValuePreview(key: SlotKey, draft: PlanDraft, ctx: PlanCtx): string {
  return formatSlotValue(key, draft[key], ctx)
}

export { recipeLabel, styleLabel }
