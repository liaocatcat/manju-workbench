import { useEffect, useMemo, useState } from 'react'
import type { EffectivePlan, ImpactView, PlanDraft, Recipe, Scope, SegmentView, SlotKey, ValidationItem } from '../api/types'
import type { PlanCtx } from '../lib/planEngine'
import { adultSelected, diffSlots, findRecipe, migrationOptions, scopeLabel, type MigrationOption } from '../lib/planEngine'
import { fmtEta, loraLabel, recipeLabel } from '../lib/format'
import { Badge, Button, Checkbox, ErrorCard, InlineNote, Modal, TextInput, Field } from './ui/ui'
import { Icon } from './ui/Icon'
import { DemoBanner, ImpactList } from './common'

/* ------------------------------------------------------ ApplySwitchDialog */

export interface ApplyDialogChecks {
  ackWarnings: string[]
  adultConsent: boolean
  riskAck: boolean
}

export interface ApplySwitchDialogProps {
  open: boolean
  action: 'rerun' | 'plan'
  draft: PlanDraft
  basePlan: EffectivePlan
  scope: Scope
  segments: SegmentView[]
  ctx: PlanCtx
  impact: ImpactView
  validation: ValidationItem[]
  acks: Set<string>
  demo: boolean
  projectTitle?: string
  switching: boolean
  error: { code?: string; message: string; fix?: string; details?: unknown } | null
  onClose: () => void
  onConfirm: (apply: 'rerun' | 'plan', checks: ApplyDialogChecks) => void
  onRefresh?: () => void
}

export function ApplySwitchDialog({
  open,
  action,
  draft,
  basePlan,
  scope,
  segments,
  ctx,
  impact,
  validation,
  acks,
  demo,
  projectTitle,
  switching,
  error,
  onClose,
  onConfirm,
  onRefresh,
}: ApplySwitchDialogProps): JSX.Element | null {
  const [ackAll, setAckAll] = useState(false)
  const [adultCheck, setAdultCheck] = useState(false)
  const [riskCheck, setRiskCheck] = useState(false)

  const diffs = useMemo(() => diffSlots(draft, basePlan, ctx), [draft, basePlan, ctx])
  const warnings = validation.filter((v) => v.level === 'warn' && v.ackable)
  const pendingWarnings = warnings.filter((w) => !acks.has(w.code))
  const adult = adultSelected(draft, ctx)
  const highRisk = impact.requiresConfirm
  const affected = impact.affected.length
  const scopeText = scopeLabel(scope, segments)
  const dirty = diffs.length > 0
  const errors = validation.filter((v) => v.level === 'error')
  const canApply = dirty && errors.length === 0 && (!adult || adultCheck) && (!highRisk || riskCheck) && (pendingWarnings.length === 0 || ackAll) && !switching

  useEffect(() => {
    if (!open) return
    setAckAll(pendingWarnings.length === 0)
    setAdultCheck(false)
    setRiskCheck(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, action])

  if (!open) return null

  const rerunLabel = `应用并重跑 ${affected} 段视频`
  const planLabel = `只改计划（标记 ${affected} 段待重跑）`
  const primary = action === 'rerun' ? rerunLabel : planLabel
  const secondary = action === 'rerun' ? planLabel : rerunLabel

  const checks: ApplyDialogChecks = {
    ackWarnings: warnings.map((w) => w.code),
    adultConsent: adultCheck,
    riskAck: riskCheck,
  }

  return (
    <Modal
      open={open}
      onClose={switching ? () => undefined : onClose}
      dismissible={!switching}
      size="lg"
      title={action === 'rerun' ? `应用组合并重跑 ${affected} 段视频？` : `只改计划：标记 ${affected} 段待重跑？`}
      subtitle={`${projectTitle ?? '项目'} · ${scopeText} · 旧版保留 · 范围外段不动`}
      icon={action === 'rerun' ? 'play' : 'save'}
      footer={
        <div className="modal-actions modal-actions--split">
          <div className="modal-actions__hint">
            {errors.length > 0 ? (
              <span className="text-danger">
                <Icon name="xCircle" size={13} /> 仍有 {errors.length} 项硬拦错误，修复后才能应用
              </span>
            ) : !dirty ? (
              <span className="muted">草稿未改动</span>
            ) : (
              <span className="muted">
                <Icon name="shield" size={12} /> 确认后写入 plan + override/event；旧版保留
              </span>
            )}
          </div>
          <div className="modal-actions__btns">
            <Button variant="ghost" onClick={onClose} disabled={switching}>
              取消
            </Button>
            <Button
              variant="secondary"
              icon={action === 'rerun' ? 'save' : 'play'}
              onClick={() => onConfirm(action === 'rerun' ? 'plan' : 'rerun', checks)}
              disabled={!canApply}
              title={!canApply ? '请先完成下方勾选/修复错误' : undefined}
            >
              {secondary}
            </Button>
            <Button
              variant="primary"
              icon={action === 'rerun' ? 'play' : 'save'}
              onClick={() => onConfirm(action, checks)}
              disabled={!canApply}
              loading={switching}
              data-autofocus={action === 'plan' ? 'true' : undefined}
            >
              {primary}
            </Button>
          </div>
        </div>
      }
    >
      <div className="apply-dialog">
        {demo ? (
          <DemoBanner
            compact
            title="演示模式 · 本次操作仅在浏览器本地模拟"
            description="不会调用 /switch、不会写入后端或落盘；用于展示草稿 → 确认 → 应用/待重跑 → 影响 的完整交互。"
          />
        ) : null}

        {error ? (
          <ErrorCard
            compact
            title="应用失败（未写入任何变更）"
            error={error}
            onRetry={onRefresh}
            retryLabel="刷新项目后重试"
            actions={onRefresh ? <Button size="sm" variant="ghost" icon="refresh" onClick={onRefresh}>刷新项目</Button> : undefined}
          />
        ) : null}

        <section className="apply-dialog__section">
          <h4 className="apply-dialog__h">
            <Icon name="sliders" size={14} /> 改动 diff（前 → 后）
            <Badge tone="accent" size="sm">{diffs.length} 项</Badge>
          </h4>
          {diffs.length === 0 ? (
            <div className="muted">草稿与当前生效计划一致，无改动。</div>
          ) : (
            <div className="diff-table">
              {diffs.map((d) => (
                <div key={d.key} className="diff-row">
                  <span className="diff-row__label">{d.label}</span>
                  <span className="diff-row__before" title={d.before}>{d.before}</span>
                  <Icon name="arrowRight" size={13} className="diff-row__arrow" />
                  <span className="diff-row__after" title={d.after}>{d.after}</span>
                  <Badge tone="neutral" size="sm">草稿</Badge>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="apply-dialog__section">
          <h4 className="apply-dialog__h">
            <Icon name="alertTriangle" size={14} /> 影响 / 成本 / 保留
          </h4>
          <ImpactList impact={impact} action={action} scopeText={scopeText} compact showStats />
        </section>

        {pendingWarnings.length > 0 ? (
          <section className="apply-dialog__section apply-dialog__checks">
            <Checkbox
              checked={ackAll}
              onChange={setAckAll}
              label={
                <span>
                  我已知悉以下可确认警告：{pendingWarnings.map((w) => w.code).join('、')}
                </span>
              }
              hint="警告项（C05/C11/C16/C17/C22）需确认后随 ack_warnings 落库；硬拦错误不可 force。"
            />
            <ul className="apply-dialog__warnlist">
              {pendingWarnings.map((w, i) => (
                <li key={i}>
                  <Badge tone="warn" size="sm">{w.code}</Badge> {w.message}
                </li>
              ))}
            </ul>
          </section>
        ) : warnings.length > 0 ? (
          <InlineNote tone="success">可确认警告已全部确认（{warnings.map((w) => w.code).join('、')}）。</InlineNote>
        ) : null}

        {highRisk ? (
          <section className="apply-dialog__section apply-dialog__checks">
            <Checkbox
              checked={riskCheck}
              onChange={setRiskCheck}
              label={
                <span>
                  我了解本次影响范围与风险（影响 {affected} 段 · 旧版保留 · 不删除任何版本）
                </span>
              }
              hint={impact.confirmReasons.length ? `触发确认的原因：${impact.confirmReasons.join('；')}` : undefined}
            />
          </section>
        ) : null}

        {adult ? (
          <section className="apply-dialog__section apply-dialog__checks apply-dialog__adult">
            <div className="apply-dialog__adult-head">
              <Icon name="shield" size={15} /> 18+ 内容（强制确认）
            </div>
            <Checkbox
              checked={adultCheck}
              onChange={setAdultCheck}
              label="我已年满 18 周岁，并确认本次切换 / 生成属于 18+ 内容（content_rating=adult），将写入 adult_consent 与事件"
            />
            <div className="muted">18+ 项目/段创建、切换、生成、交付四道强制；无同意记录不执行（E_CONFIRM_REQUIRED）。</div>
          </section>
        ) : null}

        <div className="apply-dialog__footnote">
          <Icon name="info" size={12} />
          <span>
            确认阈值：≤{3} 段且非全局/评级/画风变更可直接做；≥4 段、项目/整集作用域、画风/评级/profile 变更、18+ 内容需显式确认。
            {impact.estimatedSeconds > 0 ? ` 预计串行耗时 ${fmtEta(impact.estimatedSeconds)}（估算）。` : ''}
          </span>
        </div>
      </div>
    </Modal>
  )
}

/* -------------------------------------------------------- SaveComboDialog */

export interface SaveComboDialogProps {
  open: boolean
  defaultName: string
  lockCount: number
  changeCount: number
  onClose: () => void
  onSave: (name: string, includeLocks: boolean, saveAndApply: boolean) => void
}

export function SaveComboDialog({ open, defaultName, lockCount, changeCount, onClose, onSave }: SaveComboDialogProps): JSX.Element | null {
  const [name, setName] = useState(defaultName)
  const [includeLocks, setIncludeLocks] = useState(true)
  const [saveAndApply, setSaveAndApply] = useState(false)
  useEffect(() => {
    if (open) {
      setName(defaultName)
      setIncludeLocks(true)
      setSaveAndApply(false)
    }
  }, [open, defaultName])
  if (!open) return null
  const trimmed = name.trim()
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="sm"
      title="另存为我的组合"
      subtitle="保存当前槽位草稿 + 锁定 + overrides；默认不应用"
      icon="save"
      footer={
        <div className="modal-actions">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="primary" icon="save" disabled={!trimmed} onClick={() => onSave(trimmed, includeLocks, saveAndApply)}>
            保存{trimmed ? `「${trimmed}」` : ''}
          </Button>
        </div>
      }
    >
      <div className="save-dialog">
        <Field label="组合名称" hint="保存时优先写入后端组合库；后端不可用时回退到本地「我的组合」。内置 recipe 只读，不覆盖。">
          <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="例如：2.5D C 悬疑 · 副本" data-autofocus="true" />
        </Field>
        <div className="save-dialog__meta">
          <Badge tone="accent" size="sm">草稿改 {changeCount} 项</Badge>
          <Badge tone="violet" size="sm"><Icon name="lock" size={11} /> 锁定 {lockCount} 个</Badge>
        </div>
        <Checkbox checked={includeLocks} onChange={setIncludeLocks} label="保存槽位锁定（随「我的组合」保存，不继承到段）" />
        <Checkbox checked={saveAndApply} onChange={setSaveAndApply} label="保存并打开应用确认（不自动应用）" />
        <InlineNote tone="info">另存不应用、不占 GPU；导出文件含 schema_version / 依赖模型 / overrides / 许可来源。</InlineNote>
      </div>
    </Modal>
  )
}

/* ------------------------------------------------------- MigrationDialog */

export interface MigrationDialogProps {
  open: boolean
  draft: PlanDraft
  ctx: PlanCtx
  locks: Set<SlotKey>
  onClose: () => void
  onChoose: (recipe: Recipe) => void
}

export function MigrationDialog({ open, draft, ctx, locks, onClose, onChoose }: MigrationDialogProps): JSX.Element | null {
  const options = useMemo<MigrationOption[]>(() => (open ? migrationOptions(draft, ctx) : []), [open, draft, ctx])
  if (!open) return null
  const currentVideo = findRecipe(ctx.recipes, draft.video_recipe)
  const videoLocked = locks.has('video_recipe')
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="lg"
      title="迁移向导 · Pika × 加速冲突"
      subtitle="识别旧覆盖/违规组合（如 TURBO + Pika、Merge + Pika），给出合法候选；不自动改底模"
      icon="gitBranch"
      footer={
        <div className="modal-actions modal-actions--split">
          <div className="modal-actions__hint">
            <Icon name="info" size={12} /> 采用候选后回到草稿，仍需确认应用；旧版保留。
          </div>
          <div className="modal-actions__btns">
            <Button variant="ghost" onClick={onClose}>取消</Button>
          </div>
        </div>
      }
    >
      <div className="migration">
        <div className="migration__current">
          <div className="migration__current-title">
            <Icon name="alertTriangle" size={15} /> 当前草稿
          </div>
          <div className="migration__current-body">
            <div>
              <span className="muted">视频组合</span>{' '}
              <strong>{recipeLabel(ctx.recipes, draft.video_recipe)}</strong>{' '}
              <code>{draft.video_recipe}</code>
            </div>
            <div>
              <span className="muted">底模</span> <code>{draft.video_base}</code> · <span className="muted">加速</span>{' '}
              <Badge tone="warn" size="sm">{draft.video_accelerator}</Badge> · <span className="muted">步数</span> {draft.video_steps}
            </div>
            <div>
              <span className="muted">LoRA</span>{' '}
              {draft.video_loras.length ? draft.video_loras.map((l) => <code key={l.name} className="migration__lora">{loraLabel(l)}</code>) : '无'}
            </div>
            <div className="migration__why">
              <Icon name="info" size={13} /> C01：Pika 与加速基座/LoRA 互斥（Pika LoRA 不能与 TURBO / Merge / 8step 等加速基座或 LoRA 同挂）。
            </div>
          </div>
        </div>

        <div className="migration__options">
          {options.map(({ recipe, why }) => {
            const v = (recipe.video ?? {}) as Record<string, unknown>
            const loras = Array.isArray(v.loras) ? v.loras : []
            return (
              <div key={recipe.id} className="migration__opt">
                <div className="migration__opt-head">
                  <div>
                    <div className="migration__opt-title">{recipeLabel(ctx.recipes, recipe.id)}</div>
                    <div className="migration__opt-id">{recipe.id}</div>
                  </div>
                  <div className="migration__opt-badges">
                    {(recipe.ui?.badges ?? []).map((b) => (
                      <Badge key={b} tone={b === '18+' ? 'danger' : b === 'Pika' ? 'info' : b === 'TURBO' ? 'warn' : 'neutral'} size="sm">
                        {b}
                      </Badge>
                    ))}
                  </div>
                </div>
                <div className="migration__opt-why">{why}</div>
                <div className="migration__opt-diff">
                  <span className="muted">底模</span> <code>{String(v.base ?? '—')}</code>
                  <span className="sep">·</span>
                  <span className="muted">步数/采样</span> <code>{String(v.steps ?? '—')} / {String(v.sampler ?? '—')}</code>
                  <span className="sep">·</span>
                  <span className="muted">LoRA</span>{' '}
                  {loras.length ? (
                    loras.map((l) => <code key={String((l as { name?: string }).name)} className="migration__lora">{loraLabel(l as never)}</code>)
                  ) : (
                    <span>无</span>
                  )}
                </div>
                <div className="migration__opt-foot">
                  <span className="migration__opt-sum">{recipe.ui?.summary ?? recipe.name}</span>
                  <Button
                    size="sm"
                    variant="primary"
                    icon="check"
                    onClick={() => onChoose(recipe)}
                    disabled={videoLocked}
                    title={videoLocked ? '视频 recipe 已锁定：请先解锁槽位' : `采用 ${recipe.id} 并回到草稿`}
                  >
                    采用此候选
                  </Button>
                </div>
              </div>
            )
          })}
        </div>
        {videoLocked ? (
          <InlineNote tone="warn">
            「视频 recipe」槽位当前已锁定，迁移向导无法替换。请先在槽位面板解锁，或解锁全部后重试。
          </InlineNote>
        ) : (
          <InlineNote tone="info">
            不自动改底模：以上候选由你选择；采用后草稿会高亮 diff，可继续微调或重置；当前 {currentVideo ? `「${currentVideo.id}」` : '旧组合'} 不会删除，旧版视频保留。
          </InlineNote>
        )}
      </div>
    </Modal>
  )
}

/* --------------------------------------------------- ImportPreviewDialog */

export interface ImportComboPayload {
  schema_version?: string
  kind?: string
  name?: string
  definition?: Partial<PlanDraft> & { locks?: string[]; video_recipe?: string }
  dependencies?: Record<string, unknown>
  overrides?: Record<string, unknown>
  provenance?: Record<string, unknown>
  raw: unknown
}

export interface ImportPreviewDialogProps {
  open: boolean
  payload: ImportComboPayload | null
  ctx: PlanCtx
  onClose: () => void
  onImport: (name: string, payload: ImportComboPayload) => void
}

export function ImportPreviewDialog({ open, payload, ctx, onClose, onImport }: ImportPreviewDialogProps): JSX.Element | null {
  if (!open || !payload) return null
  const def = payload.definition ?? {}
  const videoRecipe = String(def.video_recipe ?? '')
  const imageRecipe = String(def.image_recipe ?? '')
  const style = String(def.style ?? '')
  const unknownRecipes = [videoRecipe, imageRecipe].filter((id) => id && !findRecipe(ctx.recipes, id))
  const unknownStyle = style && !ctx.styles.some((s) => s.id === style)
  const schemaOk = payload.kind === 'manjucombo' || payload.schema_version != null
  return (
    <Modal
      open={open}
      onClose={onClose}
      size="md"
      title="导入组合 · 预览"
      subtitle="先预览 schema / 缺件 / 冲突，再导入为「我的组合」；不自动应用"
      icon="upload"
      footer={
        <div className="modal-actions">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="primary" icon="download" disabled={!schemaOk || unknownRecipes.length > 0} onClick={() => onImport(payload.name ?? '导入的组合', payload)}>
            导入为我的组合
          </Button>
        </div>
      }
    >
      <div className="import-preview">
        <div className="import-preview__row">
          <span className="muted">名称</span>
          <strong>{payload.name ?? '（未命名）'}</strong>
          <Badge tone={schemaOk ? 'success' : 'danger'} size="sm">{schemaOk ? 'schema OK' : 'schema 无法识别'}</Badge>
        </div>
        <div className="import-preview__grid">
          <div><span className="muted">画风</span><div>{style || '—'}{unknownStyle ? <Badge tone="warn" size="sm">未知画风</Badge> : null}</div></div>
          <div><span className="muted">图像 recipe</span><div>{imageRecipe || '—'}</div></div>
          <div><span className="muted">视频 recipe</span><div>{videoRecipe || '—'}</div></div>
          <div><span className="muted">锁定槽位</span><div>{(def.locks ?? []).length} 个</div></div>
        </div>
        {unknownRecipes.length > 0 ? (
          <InlineNote tone="danger">
            缺件/未知 recipe：{unknownRecipes.join('、')}。可导入为「缺件」组合，但禁止直接应用；请先安装或换用可用 recipe。
          </InlineNote>
        ) : null}
        <InlineNote tone="info">
          导入不会自动应用、不会覆盖已有组合；导出文件不含 token / 绝对秘密路径。导入的组合先保存到本地「我的组合」，可再用「另存为」写入后端组合库。
        </InlineNote>
      </div>
    </Modal>
  )
}
