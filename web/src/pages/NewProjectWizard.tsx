import { useEffect, useMemo, useRef, useState } from 'react'
import { ApiError, errorText, isApiError, mediaUrl } from '../api/client'
import {
  DEMO_RECIPES,
  DEMO_STYLES,
  DEMO_TEMPLATES,
} from '../api/demoData'
import { createProject, listRecipes, listStyles, listTemplates, type CreateProjectPayload } from '../api/endpoints'
import type { EffectivePlan, PlanDraft, Recipe, Style, Template } from '../api/types'
import { useApp } from '../state/AppContext'
import { navigate, useRoute } from '../lib/router'
import {
  ACCELERATOR_OPTIONS,
  applyAllFixes,
  applyFixToDraft,
  applyImageRecipe,
  applyStyle,
  applyTemplate,
  applyVideoRecipe,
  adultSelected,
  estimateVideoSeconds,
  findRecipe,
  formatSlotValue,
  imageRecipes,
  isAdultStyle,
  localValidate,
  planToDraft,
  videoRecipes,
} from '../lib/planEngine'
import {
  ASPECT_OPTIONS,
  cls,
  DURATION_OPTIONS,
  FPS_OPTIONS,
  isProjectTemplate,
  loraName,
  motionLabel,
  PROFILE_LABELS,
  RATING_LABELS,
  recipeLabel,
  styleLabel,
  templateDef,
  templateName,
  TOOLCHAIN_LABELS,
} from '../lib/format'
import { useShellScope } from '../components/AppShell'
import {
  ComboCard,
  DemoBanner,
  FourViewLightbox,
  PlanStrip,
  StepIndicator,
  TemplateCard,
  type FourViewItem,
  type StepDef,
} from '../components/common'
import { ValidationList } from '../components/ValidationList'
import {
  Badge,
  Button,
  Checkbox,
  EmptyState,
  ErrorCard,
  Field,
  InlineNote,
  NumberInput,
  Select,
  Skeleton,
  TextInput,
  type SelectOption,
} from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'

type StepKey = 'basic' | 'style' | 'combo' | 'confirm'

const STEPS: StepDef[] = [
  { key: 'basic', title: '基本信息', desc: '类型 / 标题 / 集数 / 画幅 / 时长 / fps' },
  { key: 'style', title: '画风', desc: '卡片 + 四视图大图' },
  { key: 'combo', title: '组合', desc: '图 / 视频 recipe、motion、工具链' },
  { key: 'confirm', title: '确认', desc: '生效计划预览；默认只建项目' },
]

const PROJECT_TYPES = ['漫剧 · 悬疑', '漫剧 · 剧情', '漫剧 · 动作', '漫剧 · 甜宠', '漫剧 · 治愈', '漫剧 · 奇幻', '短剧 · 写实', '其他']

const TYPE_BY_TEMPLATE: Record<string, string> = {
  'T-PROJ-25DC-SUSPENSE': '漫剧 · 悬疑',
  'T-PROJ-REAL-A-DRAMA': '漫剧 · 剧情',
  'T-PROJ-ACTION-H3': '漫剧 · 动作',
  'T-PROJ-25DE-STYLE': '漫剧 · 治愈',
}

function baseDraft(recipes: Recipe[], styles: Style[]): PlanDraft {
  const base: EffectivePlan = {
    project: 'new',
    profile: 'red',
    content_rating: 'sfw',
    style: 'd25_c',
    motion: 'dialogue',
    aspect: '9:16',
    fps: 24,
    segment_seconds: 8,
    mode: 'ref2va',
    toolchain: 'comfy',
    quality_profile: 'production',
    prompt_template: 'PT-H3-REF2VA-BASE',
    image_recipe: 'R-IMG-25D-V1',
    video_recipe: 'R-VID-REF2VA',
  }
  void styles
  return planToDraft(base, recipes)
}

function draftFromTemplate(recipes: Recipe[], styles: Style[], tpl: Template | undefined): PlanDraft {
  let d = baseDraft(recipes, styles)
  if (tpl) {
    const res = applyTemplate(d, templateDef(tpl) as never, new Set(), { styles, recipes })
    d = res.draft
  }
  return d
}

const MOTION_HINTS: Record<string, string> = {
  dialogue: '对话：4–15s；默认 8s；中文正文 + 四件套',
  action: '动作：默认 ≤10s；高动态允许 ≤15.08s；≤2 个动作 LoRA',
  intimate: '亲密：10–15s；18+ 分级需 18+ 确认；注意内容闸门',
  high_dynamic: '高动态：≤15.08s（362 帧 @24fps）；慢动作白名单',
  hero: '英雄：≤10s；可配 RefMod（仅 production、≥0.7MP）',
  custom: '自定义：2–15s；规则按 family 手动把关',
}

export function NewProjectWizard(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const templateParam = route.query.get('template')

  const [loading, setLoading] = useState(true)
  const [dataDemo, setDataDemo] = useState(false)
  const [dataError, setDataError] = useState<string | null>(null)
  const [styles, setStyles] = useState<Style[]>(DEMO_STYLES)
  const [recipes, setRecipes] = useState<Recipe[]>(DEMO_RECIPES)
  const [templates, setTemplates] = useState<Template[]>(DEMO_TEMPLATES)

  const [step, setStep] = useState<StepKey>('basic')
  const [reached, setReached] = useState<Set<StepKey>>(new Set())
  const [title, setTitle] = useState('')
  const [type, setType] = useState('漫剧 · 悬疑')
  const [episodes, setEpisodes] = useState(1)
  const [templateId, setTemplateId] = useState<string | null>(null)
  const [draft, setDraft] = useState<PlanDraft>(() => baseDraft(DEMO_RECIPES, DEMO_STYLES))
  const [acks, setAcks] = useState<Set<string>>(new Set())
  const [adultConfirm, setAdultConfirm] = useState(false)
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null)
  const [submitError, setSubmitError] = useState<ApiError | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [showErrors, setShowErrors] = useState(false)
  const titleRef = useRef<HTMLInputElement>(null)

  useShellScope(null)

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      setLoading(true)
      setDataError(null)
      try {
        const [stRes, rcRes, tpRes] = await Promise.allSettled([listStyles(), listRecipes(), listTemplates()])
        if (cancelled) return
        const st = stRes.status === 'fulfilled' && stRes.value.length ? stRes.value : DEMO_STYLES
        const rc = rcRes.status === 'fulfilled' && rcRes.value.length ? rcRes.value : DEMO_RECIPES
        const tpAll = tpRes.status === 'fulfilled' && tpRes.value.length ? tpRes.value : DEMO_TEMPLATES
        const tp = tpAll.filter(isProjectTemplate)
        const templatesFinal = tp.length ? tp : DEMO_TEMPLATES
        const failed = [stRes, rcRes, tpRes].some((r) => r.status === 'rejected')
        setStyles(st)
        setRecipes(rc)
        setTemplates(templatesFinal)
        setDataDemo(failed)
        if (failed) {
          const firstErr = [stRes, rcRes, tpRes].find((r) => r.status === 'rejected') as PromiseRejectedResult | undefined
          setDataError(firstErr ? errorText(firstErr.reason) : 'registry 接口不可用')
        }
        const tpl = templateParam ? templatesFinal.find((t) => t.id === templateParam) : undefined
        if (tpl) {
          setTemplateId(tpl.id)
          setDraft(draftFromTemplate(rc, st, tpl))
          const def = templateDef(tpl)
          setType(TYPE_BY_TEMPLATE[tpl.id] ?? '漫剧 · 悬疑')
          setEpisodes(Number(def.episodes ?? tpl.episodes ?? 1))
          app.toast(`已从模板预填：「${templateName(tpl)}」`, { tone: 'info', detail: '仍可在向导中逐项调整；画风/组合/分级均可修改' })
        } else {
          setDraft(baseDraft(rc, st))
        }
      } catch (e) {
        if (cancelled) return
        setDataDemo(true)
        setDataError(errorText(e))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    void load()
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [templateParam])

  const ctx = useMemo(() => ({ styles, recipes }), [styles, recipes])
  const validation = useMemo(() => localValidate(draft, { ...ctx, hasAdultConsent: false }), [draft, ctx])
  const errors = validation.filter((v) => v.level === 'error')
  const warns = validation.filter((v) => v.level === 'warn')
  const adult = adultSelected(draft, ctx)
  const selectedStyle = styles.find((s) => s.id === draft.style) ?? null
  const selectedVideo = findRecipe(recipes, draft.video_recipe)
  const selectedImage = findRecipe(recipes, draft.image_recipe)
  const etaVideo = estimateVideoSeconds(draft, recipes)
  const etaTotal = (etaVideo + 45 + 35) * Math.max(1, episodes)

  const fourViewItems: FourViewItem[] = useMemo(
    () =>
      styles.map((s) => ({
        id: s.id,
        name: s.name,
        image: mediaUrl(s.fourview_urls?.[0]),
        engine: s.engine,
        lang: s.lang,
        pitfalls: s.pitfalls,
        fourviewStatus: s.fourview_status,
        tags: s.tags,
      })),
    [styles],
  )
  const selectedStyleImage = mediaUrl(selectedStyle?.fourview_urls?.[0])

  const completed = useMemo(() => {
    const set = new Set<string>()
    if (reached.has('basic')) set.add('basic')
    if (reached.has('style')) set.add('style')
    if (reached.has('combo')) set.add('combo')
    return set
  }, [reached])

  /* ------------------------------------------------------------ 交互 */
  const setField = <K extends keyof PlanDraft>(key: K, value: PlanDraft[K]) => {
    setDraft((prev) => ({ ...prev, [key]: value }))
    setSubmitError(null)
  }

  const selectStyle = (style: Style) => {
    const res = applyStyle(draft, style, new Set(), ctx)
    setDraft(res.draft)
    setAcks(new Set())
    setSubmitError(null)
  }

  const selectImageRecipe = (r: Recipe) => {
    const res = applyImageRecipe(draft, r, new Set())
    setDraft(res.draft)
    setAcks(new Set())
    setSubmitError(null)
  }

  const selectVideoRecipe = (r: Recipe) => {
    const res = applyVideoRecipe(draft, r, new Set(), ctx)
    setDraft(res.draft)
    setAcks(new Set())
    setSubmitError(null)
  }

  const selectTemplate = (tpl: Template) => {
    const res = applyTemplate(draft, templateDef(tpl) as never, new Set(), ctx)
    setTemplateId(tpl.id)
    setDraft(res.draft)
    const def = templateDef(tpl)
    setType(TYPE_BY_TEMPLATE[tpl.id] ?? type)
    setEpisodes(Number(def.episodes ?? tpl.episodes ?? episodes))
    setAcks(new Set())
    setSubmitError(null)
    app.toast(`已套用模板「${templateName(tpl)}」`, { tone: 'info', detail: '标题保留；其余字段可继续修改' })
  }

  const fixItem = (item: (typeof validation)[number]) => {
    const res = applyFixToDraft(draft, item, ctx)
    if (res.applied) {
      setDraft(res.draft)
      app.toast(res.note ?? `已修复 ${item.code}`, { tone: 'info' })
    }
  }

  const fixAll = () => {
    const res = applyAllFixes(draft, validation, ctx)
    if (res.applied) {
      setDraft(res.draft)
      app.toast(`已一键修复 ${res.applied} 项`, { tone: 'success', detail: res.notes.join('；') })
    } else {
      app.toast('没有可机械修复的错误', { tone: 'info' })
    }
  }

  const ack = (code: string, acked: boolean) => {
    setAcks((prev) => {
      const next = new Set(prev)
      if (acked) next.add(code)
      else next.delete(code)
      return next
    })
  }

  const stepIndex = STEPS.findIndex((s) => s.key === step)
  const canNextBasic = title.trim().length > 0
  const canNextStyle = Boolean(draft.style)
  const canSubmit = title.trim().length > 0 && errors.length === 0 && (!adult || adultConfirm) && !submitting

  const next = () => {
    if (step === 'basic') {
      if (!canNextBasic) {
        setShowErrors(true)
        titleRef.current?.focus()
        app.toast('请先填写项目标题', { tone: 'warn' })
        return
      }
      setReached((prev) => new Set(prev).add('basic'))
      setStep('style')
    } else if (step === 'style') {
      if (!canNextStyle) {
        app.toast('请选择一个画风', { tone: 'warn' })
        return
      }
      setReached((prev) => new Set(prev).add('style'))
      setStep('combo')
    } else if (step === 'combo') {
      setReached((prev) => new Set(prev).add('combo'))
      setStep('confirm')
      if (errors.length > 0) app.toast(`有 ${errors.length} 项错误，可在确认页查看并修复`, { tone: 'warn' })
    }
  }

  const back = () => {
    if (stepIndex > 0) setStep(STEPS[stepIndex - 1].key as StepKey)
  }

  const goStep = (key: string) => {
    const target = STEPS.findIndex((s) => s.key === key)
    if (target <= 0 || canNextBasic) {
      setReached((prev) => {
        const nextSet = new Set(prev)
        STEPS.slice(0, target).forEach((s) => nextSet.add(s.key as StepKey))
        return nextSet
      })
      setStep(key as StepKey)
    } else {
      setShowErrors(true)
      titleRef.current?.focus()
      app.toast('先填写项目标题', { tone: 'warn' })
    }
  }

  const submit = async () => {
    setShowErrors(true)
    if (!canSubmit) {
      if (!title.trim()) app.toast('请填写项目标题', { tone: 'warn' })
      else if (errors.length) app.toast(`仍有 ${errors.length} 项错误需修复`, { tone: 'danger', detail: errors.map((e) => e.code).join('、') })
      else if (adult && !adultConfirm) app.toast('18+ 项目需勾选 18+ 确认', { tone: 'warn' })
      return
    }
    const payload: CreateProjectPayload = {
      title: title.trim(),
      type,
      ...(templateId ? { template: templateId } : {}),
      profile: draft.profile,
      content_rating: draft.content_rating,
      episodes,
      aspect: draft.aspect,
      fps: draft.fps,
      segment_seconds: draft.segment_seconds,
      style: draft.style,
      motion: draft.motion,
      image_recipe: draft.image_recipe,
      video_recipe: draft.video_recipe,
      toolchain: draft.toolchain,
      defaults: {
        prompt_template: draft.prompt_template,
        quality_profile: draft.quality_profile,
        video: {
          base: draft.video_base,
          accelerator_kind: draft.video_accelerator,
          loras: draft.video_loras,
          steps: draft.video_steps,
          cfg: draft.video_cfg,
          sampler: draft.video_sampler,
          scheduler: draft.video_scheduler,
          shift: [draft.video_shift_video, draft.video_shift_audio],
          size: draft.video_size,
          refmod: draft.video_refmod === 'on' ? true : draft.video_refmod === 'auto' ? 'auto' : false,
        },
      },
      create_mode: 'project_only',
      ...(adult ? { adult_consent: { confirmed: true as const, version: 'v2' } } : {}),
    }
    setSubmitting(true)
    setSubmitError(null)
    try {
      const res = await createProject(payload)
      const pid = res.project?.id
      app.toast('项目已创建', {
        tone: 'success',
        detail: `「${title.trim()}」· ${styleLabel(styles, draft.style)} · ${recipeLabel(recipes, draft.video_recipe)} · 默认只建项目`,
        scope: pid ? `project ${pid}` : undefined,
      })
      void app.refreshProjects()
      if (pid) navigate(`/p/${pid}`)
      else navigate('/')
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setSubmitError(err)
      app.toast('创建项目失败（未创建）', {
        tone: 'danger',
        detail: `${err.code}：${err.message}${err.fix ? ` · ${err.fix}` : ''}`,
      })
    } finally {
      setSubmitting(false)
    }
  }

  /* ------------------------------------------------------------ 渲染 */
  if (loading) {
    return (
      <div className="page wizard-page">
        <div className="page-head">
          <div>
            <Skeleton width={120} height={12} />
            <div style={{ height: 8 }} />
            <Skeleton width={260} height={30} />
          </div>
        </div>
        <Skeleton height={64} radius={12} />
        <div style={{ height: 16 }} />
        <Skeleton height={420} radius={12} />
      </div>
    )
  }

  const wide = step === 'style' || step === 'confirm'
  const profileOptions: SelectOption[] = [
    { value: 'red', label: 'SFW 默认档' },
    { value: 'huang', label: '18+ 分级档' },
    { value: 'custom', label: '自定义' },
  ]
  const ratingOptions: SelectOption[] = [
    { value: 'sfw', label: 'SFW（公开向）' },
    { value: 'adult', label: '18+（需确认）' },
    { value: 'mixed', label: '混合（按段）' },
  ]
  const motionOptions: SelectOption[] = Object.keys(MOTION_HINTS).map((m) => ({ value: m, label: motionLabel(m) }))
  const toolchainOptions: SelectOption[] = [
    { value: 'comfy', label: 'ComfyUI 8188（本机，推荐）' },
  ]

  const styleCard = (s: Style) => {
    const active = s.id === draft.style
    const missing = s.fourview_status === 'missing'
    const adultStyle = isAdultStyle(s)
    return (
      <button
        key={s.id}
        type="button"
        className={cls('style-card', active && 'is-active', adultStyle && 'style-card--adult')}
        onClick={() => selectStyle(s)}
        aria-pressed={active}
        title={`${s.name} · ${s.engine ?? ''} ${s.lang ?? ''}`}
      >
        <span className="style-card__imgwrap">
          {s.fourview_urls?.[0] ? (
            <img src={mediaUrl(s.fourview_urls[0])} alt={`${s.name} 参考四视图`} loading="lazy" className="style-card__img" />
          ) : (
            <span className="fourview-placeholder">
              <Icon name={missing ? 'lock' : 'image'} size={22} />
              <span className="fourview-placeholder__title">{missing ? '无预置参考四视图' : '未提供四视图'}</span>
              <span className="fourview-placeholder__desc">{adultStyle ? '该画风按文字提示词生成' : '按文字提示词生成'}</span>
            </span>
          )}
          <span className="style-card__badges">
            {active ? (
              <Badge tone="accent" size="sm">
                <Icon name="check" size={11} /> 已选
              </Badge>
            ) : null}
            {adultStyle ? <Badge tone="danger" size="sm">18+</Badge> : null}
            {missing ? <Badge tone="neutral" size="sm">文字风格</Badge> : null}
          </span>
          <span className="style-card__zoom" aria-hidden="true">
            <Icon name="maximize" size={13} />
          </span>
        </span>
        <span className="style-card__body">
          <span className="style-card__name">{s.name}</span>
          <span className="style-card__meta">
            <span>{s.engine ?? '—'}</span>
            <span className="sep">·</span>
            <span>{s.lang ?? '—'}</span>
          </span>
          <span className="style-card__tags">
            {(s.tags ?? []).slice(0, 4).map((t) => (
              <Badge key={t} tone="neutral" size="sm">
                {t}
              </Badge>
            ))}
          </span>
        </span>
      </button>
    )
  }

  return (
    <div className="page wizard-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="plus" size={13} /> 新建项目
            {dataDemo ? <Badge tone="violet" size="sm">演示数据</Badge> : null}
          </div>
          <h1 className="page-title">新建漫剧项目</h1>
          <div className="page-sub">4 步向导 · 先选画风（四视图）与组合（图/视频 recipe）→ 确认生效计划 → 默认只建项目，不自动生成示例视频</div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="arrowLeft" onClick={() => navigate('/')}>
            返回项目列表
          </Button>
        </div>
      </div>

      {dataDemo ? (
        <DemoBanner
          title="画风 / 组合来自演示数据"
          description="后端 registry 接口（/api/styles、/api/recipes、/api/templates）不可用；向导可完整体验，但创建项目需后端在线（失败会明确提示，不会假成功）。"
          error={dataError ? { message: dataError } : null}
          onSettings={() => navigate('/settings')}
        />
      ) : null}

      <StepIndicator steps={STEPS} current={step} done={completed} onStepClick={goStep} />

      <div className={cls('wizard', wide && 'wizard--wide')}>
        <div className="wizard__main">
          {/* ------------------------------------------------ Step 1 基本信息 */}
          {step === 'basic' ? (
            <div className="wizard__step">
              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">1</span> 基本信息
                  </h2>
                  <span className="wizard-card__hint">段数由分镜决定，不在此处填；原文/剧本可稍后在「剧本与分镜」补充</span>
                </div>
                <div className="wizard-grid">
                  <Field
                    label="项目标题"
                    required
                    error={showErrors && !title.trim() ? '请填写项目标题' : undefined}
                    hint="显示在顶栏、项目列表与导出清单；可稍后修改"
                    className="wizard-grid__full"
                  >
                    <TextInput
                      ref={titleRef}
                      value={title}
                      onChange={(e) => {
                        setTitle(e.target.value)
                        setSubmitError(null)
                      }}
                      placeholder="例如：暮色档案"
                      maxLength={60}
                      data-autofocus="true"
                    />
                  </Field>
                  <Field label="项目类型" hint="题材标签，用于列表筛选与模板推荐">
                    <Select options={PROJECT_TYPES.map((t) => ({ value: t, label: t }))} value={type} onChange={setType} />
                  </Field>
                  <Field label="集数" hint="1–20 集；后续可在项目内追加">
                    <div className="episodes-input">
                      <NumberInput value={episodes} min={1} max={20} step={1} suffix="集" onChange={(n) => setEpisodes(Math.max(1, Math.min(20, Math.round(n))))} aria-label="集数" />
                      <div className="episodes-quick">
                        {[1, 4, 8, 12].map((n) => (
                          <button key={n} type="button" className={cls('quick-chip', episodes === n && 'is-active')} onClick={() => setEpisodes(n)}>
                            {n} 集
                          </button>
                        ))}
                      </div>
                    </div>
                  </Field>
                  <Field label="画幅" hint="影响关键帧/视频尺寸与构图；9:16 竖屏为短剧/漫剧默认">
                    <Select options={ASPECT_OPTIONS} value={draft.aspect} onChange={(v) => setField('aspect', v)} />
                  </Field>
                  <Field label="单段时长" hint="对话 4–15s；动作 ≤10s；亲密 10–15s；帧数 = ceil(秒×fps) ≤362">
                    <Select options={DURATION_OPTIONS} value={String(draft.segment_seconds)} onChange={(v) => setField('segment_seconds', Number(v))} />
                  </Field>
                  <Field label="帧率 fps" hint="ComfyUI 请求帧 = ceil(时长×fps)；默认 24">
                    <Select options={FPS_OPTIONS} value={String(draft.fps)} onChange={(v) => setField('fps', Number(v))} />
                  </Field>
                </div>
              </section>

              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">1b</span> 内容档与分级
                  </h2>
                  <span className="wizard-card__hint">profile = 默认 + 闸门预设；content_rating 是唯一内容闸门（C13）</span>
                </div>
                <div className="wizard-grid">
                  <Field label="内容档 profile" hint="SFW 默认档 = 默认 SFW 配置；18+ 分级档 = 仅切换分级/闸门（公开示例未附 18+ 配方）">
                    <Select
                      options={profileOptions}
                      value={draft.profile}
                      onChange={(v) => {
                        const nextRating = v === 'huang' ? 'adult' : v === 'red' ? 'sfw' : draft.content_rating
                        setDraft((prev) => ({ ...prev, profile: v, content_rating: nextRating }))
                        setSubmitError(null)
                      }}
                    />
                  </Field>
                  <Field label="内容分级 content_rating" hint="sfw / adult / mixed；red+adult 合法但显式；18+ 项目创建/切换/生成/交付均需 18+ 确认">
                    <Select options={ratingOptions} value={draft.content_rating} onChange={(v) => setField('content_rating', v)} />
                  </Field>
                </div>
                {adult ? (
                  <InlineNote tone="warn" className="wizard-adult-note">
                    <strong>18+ 分级（content_rating=adult）</strong>：当前选择会创建 18+ 分级项目；确认页需勾选 18+ 声明，后续切换/生成/交付仍需逐次确认。
                    {draft.content_rating === 'sfw' ? ' 当前分级仍为 SFW，与 18+ 画风/组合冲突（C13），请在下方修复或改分级。' : ''}
                  </InlineNote>
                ) : (
                  <InlineNote tone="info">非 18+ 项目默认 SFW：禁止 18+ 提示词 / 资产 / LoRA / 参考；切换 18+ 需显式改分级并 18+ 确认。</InlineNote>
                )}
              </section>

              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">1c</span> 从模板开始（可选）
                  </h2>
                  <span className="wizard-card__hint">4 个内置项目模板（只读）；套用后仍可逐项调整</span>
                </div>
                <div className="wizard-templates">
                  {templates.map((t) => (
                    <TemplateCard key={t.id} tpl={t} ctx={ctx} active={templateId === t.id} onClick={() => selectTemplate(t)} />
                  ))}
                </div>
                {templateId ? (
                  <div className="wizard-template-note">
                    <Icon name="book" size={13} /> 已套用模板 <code>{templateId}</code>（标题与集数已按模板预填；再次点击其他模板会覆盖画风/组合/运动，但保留标题）
                  </div>
                ) : null}
              </section>
            </div>
          ) : null}

          {/* ------------------------------------------------ Step 2 画风 */}
          {step === 'style' ? (
            <div className="wizard__step">
              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">2</span> 选择画风
                  </h2>
                  <span className="wizard-card__hint">
                    画风参考四视图 vs 角色四视图（MF-02）：此处为画风参考图；未预置参考图的画风按提示词生成
                  </span>
                </div>
                <div className="style-gallery">
                  {styles.map((s) => styleCard(s))}
                </div>
              </section>

              {selectedStyle ? (
                <section className="card style-detail">
                  <div className="style-detail__media">
                    {selectedStyle.fourview_urls?.[0] ? (
                      <button type="button" className="style-detail__imgbtn" onClick={() => setLightboxIdx(styles.findIndex((s) => s.id === selectedStyle.id))} title="点击查看大图（←→ 切画风，Esc 关闭）">
                        <img src={selectedStyleImage} alt={`${selectedStyle.name} 参考四视图`} className="style-detail__img" />
                        <span className="style-detail__zoom">
                          <Icon name="maximize" size={14} /> 查看大图 / 对比
                        </span>
                      </button>
                    ) : (
                      <div className="fourview-placeholder fourview-placeholder--large">
                        <Icon name="lock" size={34} />
                        <div className="fourview-placeholder__title">未预置参考四视图</div>
                        <div className="fourview-placeholder__desc">该画风按文字提示词生成；画风卡与提示词可直接配置。</div>
                      </div>
                    )}
                  </div>
                  <div className="style-detail__info">
                    <div className="style-detail__eyebrow">
                      已选画风 <Badge tone="accent" size="sm">{selectedStyle.id}</Badge>
                      {isAdultStyle(selectedStyle) ? <Badge tone="danger" size="sm">18+</Badge> : null}
                      {selectedStyle.fourview_status === 'missing' ? <Badge tone="neutral" size="sm">文字风格</Badge> : null}
                    </div>
                    <h3 className="style-detail__name">{selectedStyle.name}</h3>
                    <div className="style-detail__meta">
                      <span>
                        <Icon name="cpu" size={13} /> {selectedStyle.engine ?? '—'}
                      </span>
                      <span>
                        <Icon name="fileText" size={13} /> {selectedStyle.lang ?? '—'}
                      </span>
                      <span>
                        <Icon name="image" size={13} /> 四视图 {String((selectedStyle.sizes?.fourview as number[] | undefined)?.[0] ?? '—')}×{String((selectedStyle.sizes?.fourview as number[] | undefined)?.[1] ?? '—')}
                      </span>
                    </div>
                    <div className="style-detail__prefs">
                      <div>
                        <span className="muted">默认图像 recipe</span>
                        <div>
                          {(selectedStyle.image_preferred ?? []).map((id) => (
                            <Badge key={id} tone="info" size="sm" mono>
                              {id}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <div>
                        <span className="muted">默认视频 recipe</span>
                        <div>
                          {(selectedStyle.video_preferred ?? []).map((id) => (
                            <Badge key={id} tone="neutral" size="sm" mono>
                              {id}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    </div>
                    {selectedStyle.pitfalls?.length ? (
                      <div className="style-detail__pitfalls">
                        <div className="style-detail__subtitle">
                          <Icon name="alertTriangle" size={13} /> 注意 / 坑位
                        </div>
                        <ul>
                          {selectedStyle.pitfalls.map((p, i) => (
                            <li key={i}>{p}</li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <div className="style-detail__tags">
                      {(selectedStyle.tags ?? []).map((t) => (
                        <Badge key={t} tone="neutral" size="sm">
                          {t}
                        </Badge>
                      ))}
                    </div>
                    <div className="style-detail__actions">
                      <Button variant="secondary" icon="maximize" onClick={() => setLightboxIdx(styles.findIndex((s) => s.id === selectedStyle.id))}>
                        四视图大图（←→ 切画风）
                      </Button>
                      <Button variant="primary" icon="check" onClick={() => setStep('combo')}>
                        用这个画风，下一步选组合
                      </Button>
                    </div>
                  </div>
                </section>
              ) : (
                <EmptyState compact icon="image" title="请选择一个画风" description="画风决定提示词语言/引擎、默认图像与视频 recipe、四视图参考。" />
              )}
            </div>
          ) : null}

          {/* ------------------------------------------------ Step 3 组合 */}
          {step === 'combo' ? (
            <div className="wizard__step">
              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">3</span> 运动与工具链
                  </h2>
                  <span className="wizard-card__hint">运动类型决定默认段长/帧数/动作 LoRA/规则组；工具链使用本机 ComfyUI 8188</span>
                </div>
                <div className="wizard-grid">
                  <Field label="运动类型 motion" hint={MOTION_HINTS[draft.motion] ?? ''}>
                    <Select options={motionOptions} value={draft.motion} onChange={(v) => setField('motion', v)} />
                  </Field>
                  <Field label="工具链 toolchain" hint="本机 ComfyUI 8188">
                    <Select options={toolchainOptions} value={draft.toolchain} onChange={(v) => setField('toolchain', v)} />
                  </Field>
                </div>
              </section>

              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">3b</span> 图像组合
                  </h2>
                  <span className="wizard-card__hint">
                    画风「{styleLabel(styles, draft.style)}」推荐 <code>{selectedStyle?.image_preferred?.[0] ?? '—'}</code>；可改选但会触发 C11 提醒
                  </span>
                </div>
                <div className="combo-pick-grid">
                  {imageRecipes(recipes).map((r) => (
                    <ComboCard
                      key={r.id}
                      title={r.ui?.label ?? r.name}
                      subtitle={r.ui?.summary ?? r.name}
                      recipeId={r.id}
                      badges={r.ui?.badges ?? []}
                      active={r.id === draft.image_recipe}
                      tone={r.content_rating === 'adult' ? 'adult' : 'default'}
                      icon="image"
                      onClick={() => selectImageRecipe(r)}
                      meta={
                        <span className="combo-card__metarow">
                          {r.image?.steps ?? '—'} 步 · cfg {r.image?.cfg ?? '—'} · {r.image?.lang ?? '—'}
                        </span>
                      }
                    />
                  ))}
                </div>
              </section>

              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">3c</span> 视频组合
                  </h2>
                  <span className="wizard-card__hint">
                    画风推荐 <code>{selectedStyle?.video_preferred?.[0] ?? '—'}</code>；Pika 与 TURBO/Merge 互斥（C01）；缺件组合不可出片
                  </span>
                </div>
                <div className="combo-pick-grid">
                  {videoRecipes(recipes).map((r) => (
                    <ComboCard
                      key={r.id}
                      title={r.ui?.label ?? r.name}
                      subtitle={r.ui?.summary ?? r.name}
                      recipeId={r.id}
                      badges={r.ui?.badges ?? []}
                      active={r.id === draft.video_recipe}
                      tone={r.status === 'missing' ? 'missing' : r.content_rating === 'adult' ? 'adult' : 'default'}
                      icon="video"
                      onClick={() => selectVideoRecipe(r)}
                      meta={
                        <span className="combo-card__metarow">
                          {r.video?.steps ?? '—'} 步 · {r.video?.sampler ?? '—'} · {Array.isArray(r.video?.size) ? `${r.video?.size[0]}×${r.video?.size[1]}` : '—'} · {r.estimated_seconds ? `~${Math.round(r.estimated_seconds / 60)} 分钟` : ''}
                        </span>
                      }
                    />
                  ))}
                </div>
              </section>

              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">3d</span> 实时校验与预估
                  </h2>
                  <span className="wizard-card__hint">本地规则 C01–C25 可执行子集；创建后服务端校验为准</span>
                </div>
                <ValidationList
                  items={validation}
                  acks={acks}
                  onAck={ack}
                  onFix={fixItem}
                  onFixAll={fixAll}
                  onMigration={() => {
                    setStep('confirm')
                    app.toast('迁移向导在 Combo Studio 中可用', { tone: 'info', detail: '当前草稿有 C01 冲突时，可先一键修复（移除 Pika）或改选非加速组合' })
                  }}
                />
                <div className="wizard-estimate">
                  <div className="wizard-estimate__item">
                    <span className="muted">单段视频（按当前组合估算）</span>
                    <strong>{Math.round(etaVideo / 60)} 分钟</strong>
                  </div>
                  <div className="wizard-estimate__item">
                    <span className="muted">单段全流程（图+关键帧+视频）</span>
                    <strong>约 {Math.max(1, Math.round((etaVideo + 80) / 60))} 分钟</strong>
                  </div>
                  <div className="wizard-estimate__item">
                    <span className="muted">{episodes} 集串行（估算，未含成片）</span>
                    <strong>{Math.round(etaTotal / 60)} 分钟+</strong>
                  </div>
                  <div className="wizard-estimate__note">
                    <Icon name="info" size={12} /> 耗时按当前组合与单卡串行估算；创建项目本身不占 GPU、不自动生成。
                  </div>
                </div>
              </section>
            </div>
          ) : null}

          {/* ------------------------------------------------ Step 4 确认 */}
          {step === 'confirm' ? (
            <div className="wizard__step">
              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">4</span> 确认创建
                  </h2>
                  <span className="wizard-card__hint">预览为本地 effective plan 估算；创建后以服务端 plan 为准</span>
                </div>
                <div className="confirm-grid">
                  <div className="confirm-block">
                    <h3>基本信息</h3>
                    <dl className="kv">
                      <div>
                        <dt>标题</dt>
                        <dd>
                          <span className="kv__main">{title.trim() || '（未填写）'}</span>
                          <span className="kv__sub">{type}</span>
                        </dd>
                      </div>
                      <div>
                        <dt>集数 / 画幅</dt>
                        <dd>
                          <span className="kv__main">
                            {episodes} 集 · {draft.aspect}
                          </span>
                          <span className="kv__sub">
                            {draft.segment_seconds}s/段 · {draft.fps}fps
                          </span>
                        </dd>
                      </div>
                      <div>
                        <dt>内容档 / 分级</dt>
                        <dd>
                          <span className="kv__main">
                            {PROFILE_LABELS[draft.profile] ?? draft.profile} · {RATING_LABELS[draft.content_rating] ?? draft.content_rating}
                          </span>
                          {adult ? <span className="kv__sub kv__sub--danger">18+ 分级：创建前需 18+ 确认</span> : <span className="kv__sub">SFW 内容闸门</span>}
                        </dd>
                      </div>
                      <div>
                        <dt>模板</dt>
                        <dd>
                          <span className="kv__main">{templateId ? templateId : '未使用模板（自定义）'}</span>
                          {templateId ? <span className="kv__sub">可继续调整</span> : null}
                        </dd>
                      </div>
                    </dl>
                  </div>

                  <div className="confirm-block">
                    <h3>画风与四视图</h3>
                    <div className="confirm-style">
                      {selectedStyle?.fourview_urls?.[0] ? (
                        <img src={mediaUrl(selectedStyle.fourview_urls[0])} alt="" className="confirm-style__thumb" />
                      ) : (
                        <span className="confirm-style__thumb confirm-style__thumb--empty">
                          <Icon name="lock" size={18} />
                        </span>
                      )}
                      <div>
                        <div className="confirm-style__name">
                          {selectedStyle?.name ?? draft.style}
                          {isAdultStyle(selectedStyle) ? <Badge tone="danger" size="sm">18+</Badge> : null}
                        </div>
                        <div className="confirm-style__meta">
                          {selectedStyle?.engine ?? '—'} · {selectedStyle?.lang ?? '—'}
                          {selectedStyle?.fourview_status === 'missing' ? ' · 文字风格' : ' · 四视图就绪'}
                        </div>
                        <div className="confirm-style__tags">
                          {(selectedStyle?.tags ?? []).slice(0, 4).map((t) => (
                            <Badge key={t} tone="neutral" size="sm">
                              {t}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="confirm-block confirm-block--full">
                    <h3>
                      生效组合预览
                      <span className="confirm-block__hint">图 / 视 recipe + motion + 工具链 + 视频参数（草稿）</span>
                    </h3>
                    <PlanStrip draft={draft} ctx={ctx} />
                    <div className="confirm-plan-detail">
                      <div>
                        <span className="muted">图像 recipe</span>
                        <div>
                          <strong>{recipeLabel(recipes, draft.image_recipe)}</strong> <code>{draft.image_recipe}</code>
                          <span className="muted"> · {selectedImage?.image?.steps ?? '—'} 步 · {selectedImage?.image?.engine ?? '—'}</span>
                        </div>
                      </div>
                      <div>
                        <span className="muted">视频 recipe</span>
                        <div>
                          <strong>{recipeLabel(recipes, draft.video_recipe)}</strong> <code>{draft.video_recipe}</code>
                          {selectedVideo?.status !== 'mvp' ? <Badge tone="warn" size="sm">{selectedVideo?.status === 'missing' ? '缺件' : '候选/参考'}</Badge> : null}
                        </div>
                      </div>
                      <div>
                        <span className="muted">视频参数</span>
                        <div className="confirm-params">
                          <span>底模 <code>{draft.video_base}</code></span>
                          <span>加速 <code>{ACCELERATOR_OPTIONS.find((o) => o.value === draft.video_accelerator)?.label ?? draft.video_accelerator}</code></span>
                          <span>步数 <code>{draft.video_steps}</code></span>
                          <span>采样 <code>{draft.video_sampler}</code> / <code>{draft.video_scheduler}</code></span>
                          <span>shift <code>{draft.video_shift_video}/{draft.video_shift_audio}</code></span>
                          <span>尺寸 <code>{draft.video_size[0]}×{draft.video_size[1]}</code></span>
                          <span>LoRA <code>{draft.video_loras.length ? draft.video_loras.map((l) => loraName(l)).join('、') : '无'}</code></span>
                          <span>RefMod <code>{formatSlotValue('video_refmod', draft.video_refmod, ctx)}</code></span>
                        </div>
                      </div>
                      <div>
                        <span className="muted">运动 / 工具链 / 质量档</span>
                        <div>
                          {motionLabel(draft.motion)} · {TOOLCHAIN_LABELS[draft.toolchain] ?? draft.toolchain} · 质量档 {draft.quality_profile} · 提示词模板 <code>{draft.prompt_template}</code>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="confirm-block">
                    <h3>创建方式</h3>
                    <div className="create-mode">
                      <label className={cls('create-mode__opt', 'is-active')}>
                        <input type="radio" name="create-mode" checked readOnly />
                        <span>
                          <span className="create-mode__title">
                            仅创建项目（默认推荐）
                            <Badge tone="success" size="sm">默认</Badge>
                          </span>
                          <span className="create-mode__desc">写入项目 + 默认组合；不占 GPU、不自动出图/视频；创建后进入总览。</span>
                        </span>
                      </label>
                      <div className="muted" style={{ marginTop: 8 }}>
                        创建后可在项目内按需生成画风测试图、资产、关键帧与视频。
                      </div>
                    </div>
                  </div>

                  <div className="confirm-block">
                    <h3>
                      预估
                      <span className="confirm-block__hint">创建本身不占 GPU</span>
                    </h3>
                    <div className="confirm-eta">
                      <div>
                        <span className="muted">单段视频</span>
                        <strong>{Math.round(etaVideo / 60)} 分钟</strong>
                      </div>
                      <div>
                        <span className="muted">单段全流程</span>
                        <strong>约 {Math.max(1, Math.round((etaVideo + 80) / 60))} 分钟</strong>
                      </div>
                      <div>
                        <span className="muted">{episodes} 集串行（未含成片）</span>
                        <strong>{Math.round(etaTotal / 60)} 分钟+</strong>
                      </div>
                    </div>
                    <div className="confirm-eta__note">
                      <Icon name="info" size={12} /> 串行单卡按当前组合估算；创建后「继续生产」会按待办顺序执行。
                    </div>
                  </div>
                </div>
              </section>

              <section className="card wizard-card">
                <div className="wizard-card__head">
                  <h2>
                    <span className="wizard-card__num">4b</span> 校验
                  </h2>
                  <span className="wizard-card__hint">
                    {errors.length > 0 ? `有 ${errors.length} 项硬拦错误，修复后才能创建` : warns.length > 0 ? `${warns.length} 项可确认警告（不影响创建，可在 Combo Studio 应用时确认）` : '校验通过'}
                  </span>
                </div>
                <ValidationList
                  items={validation}
                  acks={acks}
                  onAck={ack}
                  onFix={fixItem}
                  onFixAll={fixAll}
                  onMigration={() => app.toast('迁移向导在 Combo Studio 中可用', { tone: 'info', detail: '如出现 C01，可一键修复或改选非加速视频组合' })}
                />
                {adult ? (
                  <div className="confirm-adult">
                    <div className="confirm-adult__head">
                      <Icon name="shield" size={16} /> 18+ 内容强制确认
                    </div>
                    <Checkbox
                      checked={adultConfirm}
                      onChange={setAdultConfirm}
                      label="我已年满 18 周岁，并确认本项目为 18+ 内容（content_rating=adult）；后续切换 / 生成 / 交付仍需逐次 18+ 确认"
                      hint="无同意记录不创建（服务端 E_CONFIRM_REQUIRED）；确认信息写入 adult_consent 与事件。"
                    />
                  </div>
                ) : null}
              </section>

              {submitError ? (
                <ErrorCard
                  title="创建项目失败（未创建，未写入任何数据）"
                  error={{ code: submitError.code, message: submitError.message, fix: submitError.fix, details: submitError.details }}
                  onRetry={() => void submit()}
                  retryLabel="重试创建"
                  actions={
                    <>
                      <Button size="sm" variant="ghost" icon="settings" onClick={() => navigate('/settings')}>
                        检查连接
                      </Button>
                      <Button size="sm" variant="ghost" icon="sparkles" onClick={() => navigate('/p/p_dusk_archive')}>
                        进入演示项目看界面
                      </Button>
                    </>
                  }
                />
              ) : null}
            </div>
          ) : null}
        </div>

        {/* 右侧实时摘要（步骤 1/3） */}
        {!wide ? (
          <aside className="wizard__side" aria-label="当前选择摘要">
            <div className="side-card wizard-side-card">
              <div className="side-card__head">
                <h3>当前选择</h3>
                <Badge tone="neutral" size="sm">实时</Badge>
              </div>
              <div className="wizard-side-style">
                {selectedStyle?.fourview_urls?.[0] ? (
                  <img src={mediaUrl(selectedStyle.fourview_urls[0])} alt="" className="wizard-side-style__img" />
                ) : (
                  <span className="wizard-side-style__img wizard-side-style__img--empty">
                    <Icon name="image" size={18} />
                  </span>
                )}
                <div>
                  <div className="wizard-side-style__name">{title.trim() || '（未命名项目）'}</div>
                  <div className="wizard-side-style__meta">
                    {selectedStyle?.name ?? draft.style} · {episodes} 集 · {draft.aspect}
                  </div>
                </div>
              </div>
              <PlanStrip draft={draft} ctx={ctx} compact />
              <div className="wizard-side-validation">
                {errors.length > 0 ? (
                  <Badge tone="danger" size="sm">
                    <Icon name="xCircle" size={11} /> 错误 {errors.length}
                  </Badge>
                ) : (
                  <Badge tone="success" size="sm">
                    <Icon name="checkCircle" size={11} /> 校验通过
                  </Badge>
                )}
                {warns.length > 0 ? (
                  <Badge tone="warn" size="sm">
                    警告 {warns.length}
                  </Badge>
                ) : null}
                {adult ? <Badge tone="danger" size="sm">18+ 需确认</Badge> : null}
              </div>
              {errors.length > 0 ? (
                <ul className="wizard-side-errors">
                  {errors.slice(0, 4).map((e, i) => (
                    <li key={i}>
                      <span className="val-code">{e.code}</span> {e.message}
                    </li>
                  ))}
                </ul>
              ) : null}
              <div className="wizard-side-eta">
                <Icon name="clock" size={12} /> 单段视频约 {Math.round(etaVideo / 60)} 分钟 · {episodes} 集串行约 {Math.round(etaTotal / 60)} 分钟+（估算）
              </div>
              <div className="wizard-side-tips">
                <div>
                  <Icon name="shield" size={12} /> 默认只建项目；不自动生成示例视频
                </div>
                <div>
                  <Icon name="sliders" size={12} /> 创建后可随时在 Combo Studio 调整（旧版保留）
                </div>
                <div>
                  <Icon name="lock" size={12} /> 18+ 项目四道确认；硬拦错误不可 force
                </div>
              </div>
            </div>
          </aside>
        ) : null}
      </div>

      {/* 底部导航 */}
      <div className="wizard__foot">
        <div className="wizard__foot-info">
          {step === 'basic' ? (
            <span>
              <Icon name="info" size={13} /> 第 1 步 / 共 4 步 · 填标题后可继续；其余可用默认值
            </span>
          ) : step === 'style' ? (
            <span>
              <Icon name="info" size={13} /> 第 2 步 / 共 4 步 · 点卡片选画风；「四视图大图」支持 ←→ 切画风 / Esc 关闭
            </span>
          ) : step === 'combo' ? (
            <span className={errors.length ? 'text-danger' : undefined}>
              <Icon name={errors.length ? 'alertTriangle' : 'info'} size={13} /> 第 3 步 / 共 4 步 · {errors.length ? `有 ${errors.length} 项错误，可继续到确认页查看/修复` : '组合可选；校验通过后可下一步'}
            </span>
          ) : (
            <span className={errors.length ? 'text-danger' : adult && !adultConfirm ? 'text-warn' : undefined}>
              <Icon name={errors.length ? 'xCircle' : adult && !adultConfirm ? 'shield' : 'checkCircle'} size={13} />
              {errors.length > 0
                ? `有 ${errors.length} 项硬拦错误，修复后才能创建`
                : adult && !adultConfirm
                  ? '18+ 项目需勾选 18+ 确认后才能创建'
                  : '校验通过 · 默认只建项目 · 创建后进入项目总览'}
            </span>
          )}
        </div>
        <div className="wizard__foot-btns">
          {stepIndex > 0 ? (
            <Button variant="ghost" icon="arrowLeft" onClick={back} disabled={submitting}>
              上一步
            </Button>
          ) : null}
          {step !== 'confirm' ? (
            <Button variant="primary" iconRight="arrowRight" onClick={next} disabled={step === 'basic' ? !canNextBasic : step === 'style' ? !canNextStyle : false}>
              下一步：{STEPS[stepIndex + 1]?.title ?? '确认'}
            </Button>
          ) : (
            <Button
              variant="primary"
              icon="sparkles"
              onClick={() => void submit()}
              disabled={!canSubmit}
              loading={submitting}
              title={!canSubmit ? (errors.length ? '请先修复错误' : adult && !adultConfirm ? '请勾选 18+ 确认' : '请填写标题') : '创建项目（默认只建项目）'}
            >
              {submitting ? '创建中…' : '创建项目（仅建项目）'}
            </Button>
          )}
        </div>
      </div>

      <FourViewLightbox
        open={lightboxIdx !== null}
        items={fourViewItems}
        index={lightboxIdx ?? 0}
        onIndexChange={(i) => setLightboxIdx(i)}
        onClose={() => setLightboxIdx(null)}
        onChoose={(id) => {
          const s = styles.find((x) => x.id === id)
          if (s) selectStyle(s)
        }}
        chosenId={draft.style}
      />
    </div>
  )
}
