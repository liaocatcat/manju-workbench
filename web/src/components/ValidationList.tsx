import type { ValidationItem } from '../api/types'
import { cls } from '../lib/format'
import { Badge, Button, Checkbox, Spinner } from './ui/ui'
import { Icon } from './ui/Icon'

export interface ValidationListProps {
  items: ValidationItem[]
  acks: Set<string>
  onAck: (code: string, acked: boolean) => void
  onFix: (item: ValidationItem) => void
  onFixAll: () => void
  onMigration: () => void
  loading?: boolean
  previewError?: string | null
  onRetryPreview?: () => void
  compact?: boolean
}

const ACK_CODES = new Set(['C05', 'C11', 'C16', 'C17', 'C22'])

export function ValidationList({
  items,
  acks,
  onAck,
  onFix,
  onFixAll,
  onMigration,
  loading,
  previewError,
  onRetryPreview,
  compact,
}: ValidationListProps): JSX.Element {
  const errors = items.filter((i) => i.level === 'error')
  const warns = items.filter((i) => i.level === 'warn')
  const infos = items.filter((i) => i.level === 'info')
  const fixable = errors.filter((i) => i.fixAction)
  const pendingAcks = warns.filter((i) => i.ackable && !acks.has(i.code))
  const ackRequired = warns.filter((i) => i.ackable)
  const hasC01 = items.some((i) => i.code === 'C01')
  const pass = errors.length === 0 && pendingAcks.length === 0

  return (
    <section className={cls('validation', compact && 'validation--compact')} aria-label="校验">
      <div className="validation__head">
        <div className="validation__title">
          <h3>校验</h3>
          {loading ? (
            <span className="validation__loading">
              <Spinner size={12} /> 校验中…
            </span>
          ) : null}
        </div>
        <div className="validation__summary">
          {items.length === 0 ? (
            <span className="val-sum val-sum--pass">
              <Icon name="checkCircle" size={14} /> 校验通过
            </span>
          ) : (
            <>
              {errors.length > 0 ? (
                <Badge tone="danger" size="sm">
                  错误 {errors.length}
                </Badge>
              ) : null}
              {warns.length > 0 ? (
                <Badge tone="warn" size="sm">
                  警告 {warns.length}
                </Badge>
              ) : null}
              {infos.length > 0 ? (
                <Badge tone="info" size="sm">
                  提示 {infos.length}
                </Badge>
              ) : null}
              {pass ? (
                <span className="val-sum val-sum--pass">
                  <Icon name="checkCircle" size={13} /> 可应用
                </span>
              ) : null}
            </>
          )}
        </div>
      </div>

      {previewError ? (
        <div className="validation__offline">
          <Icon name="alertTriangle" size={14} />
          <div>
            <div>服务端预览不可用：{previewError}</div>
            <div className="muted">以下为本地规则估算；应用时以服务端校验为准。</div>
          </div>
          {onRetryPreview ? (
            <Button size="sm" variant="ghost" icon="refresh" onClick={onRetryPreview}>
              重试预览
            </Button>
          ) : null}
        </div>
      ) : null}

      {items.length > 0 ? (
        <ul className="validation__list">
          {items.map((it, idx) => {
            const acked = acks.has(it.code)
            return (
              <li key={`${it.code}-${idx}`} className={cls('val-item', `val-item--${it.level}`, acked && 'is-acked')}>
                <span className="val-item__icon">
                  <Icon
                    name={it.level === 'error' ? 'xCircle' : it.level === 'warn' ? 'alertTriangle' : 'info'}
                    size={15}
                  />
                </span>
                <div className="val-item__body">
                  <div className="val-item__top">
                    <span className="val-item__code">{it.code}</span>
                    <span className="val-item__msg">{it.message}</span>
                    {it.origin === 'server' ? <span className="val-item__origin" title="来自服务端校验">服务端</span> : null}
                  </div>
                  {it.fix ? (
                    <div className="val-item__fix">
                      <Icon name="wand" size={12} />
                      <span>{it.fix}</span>
                    </div>
                  ) : null}
                  {it.ackable ? (
                    <div className="val-item__ack">
                      <Checkbox
                        checked={acked}
                        onChange={(v) => onAck(it.code, v)}
                        label={acked ? '已确认（我了解此风险）' : '我了解此风险（应用前需勾选）'}
                      />
                    </div>
                  ) : null}
                </div>
                <div className="val-item__actions">
                  {it.fixAction && (it.level === 'error' || it.ackable) ? (
                    <Button size="sm" variant={it.level === 'error' ? 'secondary' : 'ghost'} icon="wand" onClick={() => onFix(it)} title={it.fix}>
                      修复
                    </Button>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ul>
      ) : (
        <div className="validation__pass">
          <span className="validation__pass-icon">
            <Icon name="shield" size={20} />
          </span>
          <div>
            <div className="validation__pass-title">校验通过 · 可以应用</div>
            <div className="validation__pass-desc">C01–C25 可执行子集（本地/服务端）；提示词与内容文本级 gate 在提示词页校验。</div>
          </div>
        </div>
      )}

      {ackRequired.length > 0 ? (
        <div className="validation__acknote">
          <Icon name="alertTriangle" size={13} />
          <span>
            可确认警告（{ackRequired.map((w) => w.code).join('、')}）需逐项勾选「我了解」或在应用弹窗中统一确认；硬拦错误不可 force。
          </span>
        </div>
      ) : null}

      <div className="validation__foot">
        <div className="validation__foot-left">
          <Button
            size="sm"
            variant="secondary"
            icon="wand"
            onClick={onFixAll}
            disabled={fixable.length === 0}
            title={fixable.length ? `机械修复 ${fixable.length} 项（草稿内可撤销）` : '没有可机械修复的错误'}
          >
            一键修复{fixable.length ? `（${fixable.length}）` : ''}
          </Button>
          <Button size="sm" variant="ghost" icon="gitBranch" onClick={onMigration} title="识别 Pika×TURBO 等违规并给出合法组合（迁移向导）">
            迁移向导{hasC01 ? ' · 建议' : ''}
          </Button>
        </div>
        <div className="validation__foot-right muted">
          仅自动做机械修复；不改底模/画风/内容/分辨率（给候选）
        </div>
      </div>
    </section>
  )
}

export function isAckCode(code: string): boolean {
  return ACK_CODES.has(code)
}
