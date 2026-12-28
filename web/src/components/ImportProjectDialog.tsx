import { useEffect, useState } from 'react'
import { ApiError, errorText, isApiError } from '../api/client'
import { importApply, importPreview } from '../api/endpoints'
import type { ImportPreview, ImportReport } from '../api/types'
import { useApp } from '../state/AppContext'
import { Badge, Button, Checkbox, ErrorCard, Field, InlineNote, Modal, TextInput } from './ui/ui'
import { Icon } from './ui/Icon'

const FIXTURES = [
  { key: 'jinguo_ep01', label: 'jinguo_ep01', desc: '旧样本 · 剧本 + 114 段提示词 + 关键帧引用', path: 'tests/fixtures/projects/jinguo_ep01', adult: false },
  { key: 'demo_normal', label: 'demo_normal', desc: '旧样本 · 10 段正常向', path: 'tests/fixtures/projects/demo_normal', adult: false },
]

export interface ImportProjectDialogProps {
  open: boolean
  onClose: () => void
  onImported: (report: ImportReport) => void
}

export function ImportProjectDialog({ open, onClose, onImported }: ImportProjectDialogProps): JSX.Element | null {
  const app = useApp()
  const [source, setSource] = useState('')
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [previewError, setPreviewError] = useState<ApiError | null>(null)
  const [applyBusy, setApplyBusy] = useState(false)
  const [applyError, setApplyError] = useState<ApiError | null>(null)
  const [adultCheck, setAdultCheck] = useState(false)
  const [report, setReport] = useState<ImportReport | null>(null)

  useEffect(() => {
    if (open) {
      setSource('')
      setPreview(null)
      setPreviewError(null)
      setApplyError(null)
      setAdultCheck(false)
      setReport(null)
      setApplyBusy(false)
      setPreviewBusy(false)
    }
  }, [open])

  if (!open) return null

  const adultRequired = Boolean(preview?.mapping?.content_rating === 'adult' || preview?.legacy?.line === 'huang' || preview?.legacy?.line === 'adult')
  const canPreview = source.trim().length > 0 && !previewBusy
  const canApply = Boolean(preview?.ok) && !applyBusy && (!adultRequired || adultCheck)

  const doPreview = async (src?: string) => {
    const value = (src ?? source).trim()
    if (!value) return
    setSource(value)
    setPreviewBusy(true)
    setPreviewError(null)
    setApplyError(null)
    setReport(null)
    setAdultCheck(false)
    try {
      const res = await importPreview(value)
      setPreview(res)
      if (res.ok === false) {
        setPreviewError(
          new ApiError('E_IMPORT_PREVIEW', (res.errors && res.errors[0]) || '该目录无法导入（缺少 project.json？）', {
            fix: '选择包含 project.json 的旧项目目录；示例位于仓库 tests/fixtures/projects/',
            details: res,
          }),
        )
      }
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setPreview(null)
      setPreviewError(
        err.status === 404
          ? new ApiError('E_NOT_FOUND', `目录不存在：${value}`, {
              status: 404,
              fix: '相对路径以启动目录（仓库根目录）为准；也可直接填绝对路径，例如 tests/fixtures/projects/demo_normal',
            })
          : err,
      )
    } finally {
      setPreviewBusy(false)
    }
  }

  const doApply = async () => {
    if (!preview?.ok) return
    setApplyBusy(true)
    setApplyError(null)
    try {
      const res = await importApply(source.trim(), { confirmAdult: adultCheck })
      setReport(res)
      app.toast('旧项目已导入（源目录未修改）', {
        tone: 'success',
        detail: `新项目 ${res.project_id ?? '—'} · 段 ${res.counts?.segments ?? '—'} · 关键帧 ${res.counts?.keyframes ?? '—'} · 资产 ${res.counts?.assets ?? '—'} · 不自动重跑`,
        scope: 'legacy 值保留为 legacy 元数据',
      })
      void app.refreshProjects()
      onImported(res)
    } catch (e) {
      const err = isApiError(e) ? e : new ApiError('E_UNKNOWN', errorText(e))
      setApplyError(err)
      if (err.code === 'E_CONFIRM_REQUIRED') {
        setAdultCheck(false)
      }
    } finally {
      setApplyBusy(false)
    }
  }

  const missing = preview?.missing as { in_fixture?: string[]; in_legacy?: string[] } | undefined
  const missingCount = (missing?.in_fixture?.length ?? 0) + (missing?.in_legacy?.length ?? 0)

  return (
    <Modal
      open={open}
      onClose={applyBusy ? () => undefined : onClose}
      dismissible={!applyBusy}
      size="lg"
      title="导入旧项目"
      subtitle="复制旧项目目录到 projects/（源目录不改动）→ 建 DB 行 → 保留 legacy 元数据；不自动重跑、不覆盖已有项目"
      icon="upload"
      footer={
        <div className="modal-actions modal-actions--split">
          <div className="modal-actions__hint">
            {adultRequired && !adultCheck ? (
              <span className="text-warn">
                <Icon name="shield" size={13} /> 18+ 旧样本：需勾选 18+ 确认后才能导入
              </span>
            ) : preview?.ok ? (
              <span className="muted">
                <Icon name="info" size={12} /> 导入后跳转项目总览；旧值保留为 legacy，不自动重跑
              </span>
            ) : (
              <span className="muted">
                <Icon name="info" size={12} /> 先「预览映射」再导入
              </span>
            )}
          </div>
          <div className="modal-actions__btns">
            <Button variant="ghost" onClick={onClose} disabled={applyBusy}>
              取消
            </Button>
            <Button variant="secondary" icon="eye" onClick={() => void doPreview()} disabled={!canPreview} loading={previewBusy}>
              预览映射
            </Button>
            <Button variant="primary" icon="download" onClick={() => void doApply()} disabled={!canApply} loading={applyBusy}>
              导入项目{preview?.project_id ? `（${preview.project_id}）` : ''}
            </Button>
          </div>
        </div>
      }
    >
      <div className="import-dialog">
        <Field
          label="旧项目目录（本机路径）"
          hint="相对路径以启动目录（仓库根目录）为准；也可填绝对路径。目录需包含 project.json（及 00_screenplay.json / 03_h3_prompts.json / 01_assets 等）"
        >
          <div className="import-dialog__row">
            <TextInput
              value={source}
              onChange={(e) => {
                setSource(e.target.value)
                setPreview(null)
                setPreviewError(null)
                setApplyError(null)
              }}
              placeholder="例如：tests/fixtures/projects/demo_normal"
              spellCheck={false}
              data-autofocus="true"
              onKeyDown={(e) => {
                if (e.key === 'Enter') void doPreview()
              }}
            />
            <Button variant="secondary" icon="search" onClick={() => void doPreview()} disabled={!canPreview} loading={previewBusy}>
              预览
            </Button>
          </div>
        </Field>

        <div className="import-dialog__presets">
          <div className="import-dialog__presets-title">
            <Icon name="folder" size={13} /> 预置旧样本（tests/fixtures/projects）
          </div>
          <div className="import-dialog__preset-grid">
            {FIXTURES.map((f) => (
              <button
                key={f.key}
                type="button"
                className="import-preset"
                onClick={() => void doPreview(f.path)}
                title={`预览并导入 ${f.path}`}
              >
                <span className="import-preset__top">
                  <span className="import-preset__name mono">{f.label}</span>
                  {f.adult ? <Badge tone="danger" size="sm">18+</Badge> : <Badge tone="neutral" size="sm">SFW</Badge>}
                </span>
                <span className="import-preset__desc">{f.desc}</span>
                <span className="import-preset__path mono">{f.path}</span>
              </button>
            ))}
          </div>
        </div>

        {previewError ? (
          <ErrorCard compact title="预览失败" error={previewError} onRetry={() => void doPreview()} retryLabel="重新预览" />
        ) : null}

        {preview?.ok ? (
          <div className="import-preview-card">
            <div className="import-preview-card__head">
              <div>
                <div className="import-preview-card__title">
                  映射预览 · <span className="mono">{preview.project_id}</span>
                </div>
                <div className="import-preview-card__sub">{preview.source}</div>
              </div>
              <div className="import-preview-card__badges">
                {preview.mapping?.style_conflict ? <Badge tone="warn" size="sm">画风冲突待确认</Badge> : null}
                {adultRequired ? <Badge tone="danger" size="sm">18+ 需确认</Badge> : null}
                <Badge tone={preview.warnings?.length ? 'warn' : 'success'} size="sm">
                  警告 {preview.warnings?.length ?? 0}
                </Badge>
              </div>
            </div>
            <div className="import-preview-grid">
              <div>
                <span className="muted">画风</span>
                <div>
                  <strong>{String(preview.mapping?.style ?? '—')}</strong>
                  {preview.legacy?.style ? <span className="muted">（旧：{String(preview.legacy.style)}）</span> : null}
                </div>
              </div>
              <div>
                <span className="muted">profile / 分级</span>
                <div>
                  {String(preview.mapping?.profile ?? '—')} · {String(preview.mapping?.content_rating ?? '—')}
                </div>
              </div>
              <div>
                <span className="muted">段 / 镜</span>
                <div>
                  <strong>{preview.mapping?.segments ?? 0}</strong> 段 · {preview.mapping?.shots ?? 0} 镜
                </div>
              </div>
              <div>
                <span className="muted">关键帧引用 / 链接</span>
                <div>
                  {preview.mapping?.keyframe_refs ?? 0} 引用 · {preview.mapping?.keyframe_links ?? 0} 链接
                </div>
              </div>
              <div>
                <span className="muted">资产（manifest / 声明）</span>
                <div>
                  {preview.mapping?.assets ?? 0} / {preview.mapping?.assets_declared ?? 0}
                </div>
              </div>
              <div>
                <span className="muted">缺件 / 冲突</span>
                <div>
                  <strong className={missingCount ? 'text-warn' : undefined}>{missingCount}</strong> 缺件 · {preview.conflicts?.length ?? 0} 冲突
                </div>
              </div>
            </div>

            {preview.warnings?.length ? (
              <div className="import-warnbox">
                <div className="import-warnbox__title">
                  <Icon name="alertTriangle" size={13} /> 警告（{preview.warnings.length}）
                </div>
                <ul>
                  {preview.warnings.slice(0, 6).map((w, i) => (
                    <li key={i}>{w}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {missingCount > 0 ? (
              <div className="import-warnbox import-warnbox--info">
                <div className="import-warnbox__title">
                  <Icon name="info" size={13} /> 缺件（不阻断导入；导入后标 legacy_missing，不冒充可用）
                </div>
                <ul>
                  {(missing?.in_fixture ?? []).slice(0, 4).map((m, i) => (
                    <li key={`f-${i}`}>fixture 缺失：{m}</li>
                  ))}
                  {(missing?.in_legacy ?? []).slice(0, 4).map((m, i) => (
                    <li key={`l-${i}`}>legacy 引用但未打包：{m}</li>
                  ))}
                </ul>
              </div>
            ) : null}
            {preview.conflicts?.length ? (
              <div className="import-warnbox import-warnbox--warn">
                <div className="import-warnbox__title">
                  <Icon name="alertTriangle" size={13} /> 冲突（{preview.conflicts.length}）
                </div>
                <ul>
                  {preview.conflicts.slice(0, 4).map((c, i) => (
                    <li key={i}>{typeof c === 'string' ? c : JSON.stringify(c)}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {adultRequired ? (
              <div className="import-adult">
                <div className="import-adult__head">
                  <Icon name="shield" size={15} /> 18+ 旧项目（强制确认）
                </div>
                <Checkbox
                  checked={adultCheck}
                  onChange={setAdultCheck}
                  label="我已年满 18 周岁，确认导入 18+ 旧项目（legacy 内容保留；后续切换/生成/交付仍需 18+ 确认）"
                />
              </div>
            ) : null}

            <InlineNote tone="info">
              导入 = 复制到 <code>projects/&lt;project_id&gt;/</code> + 建 DB 行；源目录不改；旧值保留为 legacy，不自动重跑、不覆盖交付；导入后进入项目总览，可到剧本/资产/视频页继续。
            </InlineNote>
          </div>
        ) : null}

        {applyError ? (
          <ErrorCard
            compact
            title="导入失败（未创建项目）"
            error={{ code: applyError.code, message: applyError.message, fix: applyError.fix, details: applyError.details }}
            onRetry={() => void doApply()}
            retryLabel="重试导入"
          />
        ) : null}

        {report ? (
          <div className="import-report">
            <div className="import-report__title">
              <Icon name="checkCircle" size={15} /> 已导入：<span className="mono">{report.project_id}</span>
            </div>
            <div className="import-report__grid">
              {Object.entries(report.counts ?? {}).map(([k, v]) => (
                <span key={k} className="import-report__stat">
                  <span className="muted">{k}</span> <strong>{String(v)}</strong>
                </span>
              ))}
            </div>
          </div>
        ) : null}
      </div>
    </Modal>
  )
}
