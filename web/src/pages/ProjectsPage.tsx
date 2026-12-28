import { useEffect, useMemo, useState } from 'react'
import { apiRequest, errorText, mediaUrl } from '../api/client'
import { batchSummary, runBatch } from '../api/batch'
import { DEMO_STYLES, DEMO_TEMPLATES, isDemoProjectId } from '../api/demoData'
import { listTemplates } from '../api/endpoints'
import type { ImportReport, ProjectSummary, Template } from '../api/types'
import { useApp } from '../state/AppContext'
import { navigate } from '../lib/router'
import { useAdultThumbBlur } from '../lib/prefs'
import { useBatchSelection } from '../lib/useBatchSelection'
import {
  cls,
  episodeCount,
  fmtRelative,
  isProjectTemplate,
  projectProgress,
  PROFILE_LABELS,
  RATING_LABELS,
  styleLabel,
  templateDef,
  templateName,
} from '../lib/format'
import { useShellScope } from '../components/AppShell'
import { BatchBar } from '../components/BatchBar'
import { DemoBanner } from '../components/common'
import { ImportProjectDialog } from '../components/ImportProjectDialog'
import { Badge, Button, Checkbox, EmptyState, ErrorCard, ProgressBar, Skeleton, Tabs, TextInput } from '../components/ui/ui'
import { Icon } from '../components/ui/Icon'

type ProjFilter = 'all' | 'active' | 'draft' | 'done'

/** 归档单个项目（POST /api/projects/{pid}/archive；只改状态为 archived，不删除数据）。 */
async function archiveProject(pid: string): Promise<unknown> {
  return apiRequest(`/projects/${encodeURIComponent(pid)}/archive`, { method: 'POST', timeoutMs: 15000 })
}

function statusLabel(status?: string): { label: string; tone: 'info' | 'neutral' | 'success' | 'warn' } {
  switch (status) {
    case 'active':
      return { label: '进行中', tone: 'info' }
    case 'done':
      return { label: '已完成', tone: 'success' }
    case 'archived':
      return { label: '已归档', tone: 'neutral' }
    case 'draft':
    default:
      return { label: '草稿', tone: 'neutral' }
  }
}

function styleImage(styleId?: string, coverUrl?: string | null): string | undefined {
  const fromCover = mediaUrl(coverUrl)
  if (fromCover) return fromCover
  const st = DEMO_STYLES.find((s) => s.id === styleId)
  return st?.fourview_urls?.[0]
}

function ProjectCard({
  p,
  onOpen,
  onCombo,
  selected,
  onToggleSelect,
}: {
  p: ProjectSummary
  onOpen: () => void
  onCombo: () => void
  selected: boolean
  onToggleSelect: (checked: boolean) => void
}): JSX.Element {
  const progress = projectProgress(p)
  const st = statusLabel(p.status)
  const img = styleImage(p.style, p.cover_url)
  const demo = isDemoProjectId(p.id)
  const adult = p.content_rating === 'adult' || String(p.style ?? '').startsWith('adult')
  const blurAdult = useAdultThumbBlur()
  return (
    <article
      className={cls('project-card', demo && 'project-card--demo', selected && 'is-selected')}
      style={selected ? { borderColor: 'var(--accent-border)', boxShadow: 'var(--shadow-glow)' } : undefined}
    >
      <button type="button" className="project-card__cover" onClick={onOpen} aria-label={`打开项目 ${p.title}`}>
        {img && !adult ? (
          <img src={img} alt="" loading="lazy" className="project-card__img" />
        ) : img && adult ? (
          <img src={img} alt="" loading="lazy" className={cls('project-card__img', blurAdult && 'project-card__img--blur')} />
        ) : (
          <span className="project-card__cover-fallback">
            <Icon name="film" size={30} />
          </span>
        )}
        <span className="project-card__cover-shade" />
        <span className="project-card__badges">
          <Badge tone={st.tone} dot>
            {st.label}
          </Badge>
          {adult ? <Badge tone="danger">18+</Badge> : null}
          {demo ? <Badge tone="violet">演示</Badge> : null}
        </span>
        <span className="project-card__cover-meta">
          <span className="project-card__style">{styleLabel(DEMO_STYLES, p.style)}</span>
          <span className="project-card__ep">
            {episodeCount(p) || '—'} 集 · {p.segment_count ?? 0} 段
          </span>
        </span>
        {adult ? (
          <span className="project-card__adult">
            <Icon name="lock" size={14} /> 18+ 内容 · {blurAdult ? '缩略图已模糊' : '缩略图已显示'}
          </span>
        ) : null}
      </button>

      <div className="project-card__body">
        <div className="project-card__title-row" style={{ alignItems: 'center' }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Checkbox
              checked={selected}
              onChange={onToggleSelect}
              ariaLabel={`选择项目 ${p.title}`}
              className="project-card__select"
            />
            <h3 className="project-card__title">
              <button type="button" onClick={onOpen} className="link-btn link-btn--plain">
                {p.title}
              </button>
            </h3>
          </span>
          {p.type ? <span className="project-card__type">{p.type}</span> : null}
        </div>

        <div className="project-card__progress">
          <div className="project-card__progress-head">
            <span>
              进度 <strong>{progress.done}/{progress.total}</strong> 段
            </span>
            <span className="project-card__pct">{progress.percent}%</span>
          </div>
          <ProgressBar value={progress.percent} height={5} tone={p.status === 'done' ? 'success' : 'accent'} label={`${p.title} 进度`} />
        </div>

        <div className="project-card__chips">
          <Badge tone="neutral" size="sm">
            {PROFILE_LABELS[p.profile ?? ''] ?? p.profile ?? '—'} · {RATING_LABELS[p.content_rating ?? ''] ?? p.content_rating ?? '—'}
          </Badge>
          {(p.stale_count ?? 0) > 0 ? <Badge tone="stale" size="sm">待重跑 {p.stale_count}</Badge> : null}
          {(p.failed_count ?? 0) > 0 ? <Badge tone="danger" size="sm">失败 {p.failed_count}</Badge> : null}
          {progress.total > 0 && progress.done === progress.total && (p.stale_count ?? 0) === 0 ? (
            <Badge tone="success" size="sm">
              <Icon name="check" size={11} /> 全部完成
            </Badge>
          ) : null}
        </div>

        <div className="project-card__foot">
          <span className="project-card__updated">
            <Icon name="clock" size={12} /> {fmtRelative(p.updated_at)}
          </span>
          <div className="project-card__actions">
            <Button size="sm" variant="ghost" icon="sliders" onClick={onCombo} title="打开 Combo Studio">
              组合
            </Button>
            <Button size="sm" variant="secondary" icon="arrowRight" onClick={onOpen}>
              打开
            </Button>
          </div>
        </div>
      </div>
    </article>
  )
}

export function ProjectsPage(): JSX.Element {
  const app = useApp()
  const { projects, projectsLoading, projectsError, projectsDemo, refreshProjects, refreshStatus, refreshQueue } = app
  const retryAll = (): void => {
    void refreshStatus()
    void refreshProjects()
    void refreshQueue()
  }
  const [filter, setFilter] = useState<ProjFilter>('all')
  const [query, setQuery] = useState('')
  const [templates, setTemplates] = useState<Template[]>(DEMO_TEMPLATES)
  const [templatesDemo, setTemplatesDemo] = useState(true)
  const [importOpen, setImportOpen] = useState(false)

  useShellScope(null)

  useEffect(() => {
    let cancelled = false
    listTemplates()
      .then((items) => {
        if (cancelled) return
        const projectTpls = items.filter(isProjectTemplate)
        if (projectTpls.length) {
          setTemplates(projectTpls)
          setTemplatesDemo(false)
        }
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [])

  const counts = useMemo(
    () => ({
      all: projects.length,
      active: projects.filter((p) => p.status === 'active').length,
      draft: projects.filter((p) => !p.status || p.status === 'draft').length,
      done: projects.filter((p) => p.status === 'done').length,
    }),
    [projects],
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return projects
      .filter((p) => {
        if (filter === 'active') return p.status === 'active'
        if (filter === 'draft') return !p.status || p.status === 'draft'
        if (filter === 'done') return p.status === 'done'
        return true
      })
      .filter((p) => !q || p.title.toLowerCase().includes(q) || String(p.type ?? '').toLowerCase().includes(q) || String(p.style ?? '').toLowerCase().includes(q))
      .sort((a, b) => Date.parse(b.updated_at ?? '') - Date.parse(a.updated_at ?? ''))
  }, [projects, filter, query])

  const demoAny = projectsDemo || projects.some((p) => isDemoProjectId(p.id))

  /* ------------------------------------------------------ 批量选择与一键操作 */
  const filteredIds = useMemo(() => filtered.map((p) => p.id), [filtered])
  const projSel = useBatchSelection(filteredIds)
  const selectedProjects = useMemo(() => filtered.filter((p) => projSel.selected.has(p.id)), [filtered, projSel.selected])
  const [batchBusy, setBatchBusy] = useState<string | null>(null)

  const doBatchOpen = (): void => {
    const first = selectedProjects[0]
    if (!first) return
    if (selectedProjects.length > 1) {
      app.toast(`打开第 1 个：${first.title}`, {
        tone: 'info',
        detail: `已选 ${selectedProjects.length} 个；其余 ${selectedProjects.length - 1} 个可逐个点开（浏览器会拦截一次打开多个标签页）`,
      })
    }
    navigate(`/p/${first.id}`)
  }

  const doBatchArchive = async (): Promise<void> => {
    if (batchBusy) return
    const targets = selectedProjects.filter((p) => !isDemoProjectId(p.id))
    const skippedDemo = selectedProjects.length - targets.length
    if (!targets.length) {
      app.toast('选中的都是演示项目，无法归档', {
        tone: 'warn',
        detail: '演示数据不落盘；连接后端后可对真实项目批量归档',
      })
      return
    }
    if (
      !window.confirm(
        `将归档选中的 ${targets.length} 个项目：\n${targets
          .slice(0, 8)
          .map((p) => `· ${p.title}`)
          .join('\n')}${targets.length > 8 ? `\n· … 共 ${targets.length} 个` : ''}\n\n归档只把状态改为 archived，不删除项目文件/数据；${
          skippedDemo ? `另有 ${skippedDemo} 个演示项目会跳过；` : ''
        }确认归档？`,
      )
    )
      return
    setBatchBusy('archive')
    try {
      const r = await runBatch(targets, (p) => archiveProject(p.id), { keyOf: (p) => p.title })
      const sum = batchSummary('批量归档', r)
      app.toast(sum.text, {
        tone: sum.tone,
        detail: sum.detail ?? (skippedDemo ? `已跳过 ${skippedDemo} 个演示项目` : '项目状态已改为 archived（数据未删除）'),
      })
      projSel.clear()
      await Promise.all([refreshProjects(), refreshStatus(), refreshQueue()])
    } catch (e) {
      app.toast('批量归档失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setBatchBusy(null)
    }
  }

  const doBatchRefresh = async (): Promise<void> => {
    if (batchBusy) return
    setBatchBusy('refresh')
    try {
      await Promise.all([refreshProjects(), refreshStatus(), refreshQueue()])
      app.toast('已刷新项目列表', { tone: 'success', detail: '仍存在的选中项会保留' })
    } catch (e) {
      app.toast('刷新失败', { tone: 'danger', detail: errorText(e) })
    } finally {
      setBatchBusy(null)
    }
  }

  return (
    <div className="page projects-page">
      <div className="page-head">
        <div>
          <div className="eyebrow">
            <Icon name="folder" size={13} /> 项目
            {demoAny ? <Badge tone="violet" size="sm">演示数据</Badge> : null}
          </div>
          <h1 className="page-title">项目列表</h1>
          <div className="page-sub">
            本机项目 · 单一真源 <code>projects/</code> · 单用户全权 · 默认只建项目，不自动生成示例视频
          </div>
        </div>
        <div className="page-head__actions">
          <Button size="sm" variant="ghost" icon="refresh" onClick={() => void refreshProjects()} disabled={projectsLoading}>
            刷新
          </Button>
          <Button size="sm" variant="secondary" icon="upload" onClick={() => setImportOpen(true)} title="从旧项目目录导入（tests/fixtures/projects 或任意含 project.json 的目录）">
            导入旧项目
          </Button>
          <Button variant="primary" icon="plus" onClick={() => navigate('/new')}>
            新建项目
          </Button>
        </div>
      </div>

      {projectsDemo && projectsError ? (
        <DemoBanner
          title="未连接到后端 · 当前显示演示项目"
          description="后端（127.0.0.1:8780）未启动或请求失败；演示数据可浏览页面与 Combo Studio，写操作不会落盘。启动后端后点「重试连接」。"
          error={{ code: projectsError.code, message: projectsError.message, fix: projectsError.fix }}
          onRetry={retryAll}
          onSettings={() => navigate('/settings')}
        />
      ) : null}

      {/* 快速开始：从模板新建 */}
      <section className="quickstart" aria-label="从模板新建">
        <div className="quickstart__head">
          <div className="quickstart__title">
            <Icon name="sparkles" size={15} /> 快速开始 · 从模板新建
            {templatesDemo ? <Badge tone="violet" size="sm">演示模板</Badge> : null}
          </div>
          <span className="quickstart__hint">MVP 4 个内置项目模板（只读）；向导内仍可逐项调整画风 / 组合 / 18+</span>
        </div>
        <div className="quickstart__grid">
          {templates.map((t) => {
            const def = templateDef(t) as Record<string, unknown>
            const adult = def.content_rating === 'adult' || t.content_rating === 'adult'
            const style = String(def.style ?? t.style ?? '')
            const st = DEMO_STYLES.find((s) => s.id === style)
            return (
              <button
                key={t.id}
                type="button"
                className={cls('template-mini', adult && 'template-mini--adult')}
                onClick={() => navigate(`/new?template=${encodeURIComponent(t.id)}`)}
                title={`从模板「${templateName(t)}」新建项目`}
              >
                <span className="template-mini__thumb">
                  {st?.fourview_urls?.[0] && !adult ? <img src={st.fourview_urls[0]} alt="" loading="lazy" /> : <Icon name={adult ? 'lock' : 'book'} size={20} />}
                </span>
                <span className="template-mini__body">
                  <span className="template-mini__title">
                    {templateName(t)}
                    {adult ? <Badge tone="danger" size="sm">18+</Badge> : null}
                  </span>
                  <span className="template-mini__desc">
                    {styleLabel(DEMO_STYLES, style)} · {String(def.image_recipe ?? '').replace(/^R-IMG-/, '')} + {String(def.video_recipe ?? '').replace(/^R-VID-/, '')}
                  </span>
                  <span className="template-mini__meta">
                    {String(def.episodes ?? t.episodes ?? 8)} 集 · {String(def.aspect ?? '9:16')} · {String(def.segment_seconds ?? 8)}s · {PROFILE_LABELS[String(def.profile ?? t.profile ?? 'red')] ?? ''}
                  </span>
                </span>
                <Icon name="arrowRight" size={14} className="template-mini__arrow" />
              </button>
            )
          })}
        </div>
      </section>

      {/* 项目列表 */}
      <section className="projects-section" aria-label="项目">
        <div className="projects-toolbar">
          <Tabs
            variant="underline"
            ariaLabel="项目筛选"
            value={filter}
            onChange={(v) => setFilter(v as ProjFilter)}
            items={[
              { key: 'all', label: '全部', count: counts.all },
              { key: 'active', label: '进行中', count: counts.active },
              { key: 'draft', label: '草稿', count: counts.draft },
              { key: 'done', label: '已完成', count: counts.done },
            ]}
          />
          <div className="projects-toolbar__right">
            <Checkbox
              checked={projSel.allSelected}
              indeterminate={projSel.someSelected && !projSel.allSelected}
              disabled={!filtered.length}
              onChange={(checked) => {
                if (checked) projSel.selectAll()
                else projSel.clear()
              }}
              label={`全选当前（${filtered.length}）`}
              ariaLabel="全选当前筛选项目"
            />
            <span className="search-box">
              <Icon name="search" size={14} />
              <TextInput
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索标题 / 类型 / 画风…"
                aria-label="搜索项目"
                className="search-box__input"
              />
            </span>
          </div>
        </div>

        {projectsLoading ? (
          <div className="projects-grid">
            <SkeletonCard />
            <SkeletonCard />
            <SkeletonCard />
          </div>
        ) : projectsError && !projectsDemo ? (
          <ErrorCard
            title="项目列表加载失败"
            error={{ code: projectsError.code, message: projectsError.message, fix: projectsError.fix }}
            onRetry={retryAll}
          />
        ) : projects.length === 0 ? (
          <div className="card">
            <EmptyState
              icon="film"
              title="还没有项目"
              description="新建第一个漫剧项目：选画风（四视图）→ 选组合（图/视频 recipe、motion、工具链）→ 确认。默认只建项目，不自动生成示例视频。"
              action={
                <Button variant="primary" icon="plus" onClick={() => navigate('/new')}>
                  新建第一个项目
                </Button>
              }
              secondary={
                <Button variant="secondary" icon="book" onClick={() => navigate('/new?template=T-PROJ-25DC-SUSPENSE')}>
                  从模板新建
                </Button>
              }
            />
          </div>
        ) : filtered.length === 0 ? (
          <div className="card">
            <EmptyState
              compact
              icon="search"
              title="没有匹配的项目"
              description="调整筛选或清空搜索关键词。"
              action={
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setFilter('all')
                    setQuery('')
                  }}
                >
                  清空筛选
                </Button>
              }
            />
          </div>
        ) : (
          <div className="projects-grid">
            {filtered.map((p) => (
              <ProjectCard
                key={p.id}
                p={p}
                selected={projSel.selected.has(p.id)}
                onToggleSelect={(checked) => projSel.toggle(p.id, checked)}
                onOpen={() => navigate(`/p/${p.id}`)}
                onCombo={() => navigate(`/p/${p.id}/combo`)}
              />
            ))}
            <button type="button" className="project-card project-card--new" onClick={() => navigate('/new')}>
              <span className="project-card--new__icon">
                <Icon name="plus" size={26} />
              </span>
              <span className="project-card--new__title">新建项目</span>
              <span className="project-card--new__desc">4 步向导：基本信息 → 画风四视图 → 组合 → 确认</span>
            </button>
          </div>
        )}

        <BatchBar
          count={selectedProjects.length}
          total={filteredIds.length}
          label="个项目"
          names={`${selectedProjects
            .slice(0, 4)
            .map((p) => p.title)
            .join('、')}${selectedProjects.length > 4 ? '…' : ''}`}
          actions={[
            {
              key: 'open',
              label: '打开第一个',
              icon: 'external',
              onClick: doBatchOpen,
              disabled: batchBusy !== null,
              title: '打开选中列表中的第一个项目（按当前排序）',
            },
            {
              key: 'archive',
              label: `批量归档（${selectedProjects.length}）`,
              icon: 'folder',
              onClick: doBatchArchive,
              loading: batchBusy === 'archive',
              disabled: batchBusy !== null,
              title: '把选中的真实项目状态改为 archived（不删除数据；演示项目跳过）',
            },
            {
              key: 'refresh',
              label: '刷新列表',
              icon: 'refresh',
              onClick: doBatchRefresh,
              loading: batchBusy === 'refresh',
              disabled: batchBusy !== null,
            },
          ]}
          onClear={projSel.clear}
          onSelectAll={projSel.selectAll}
          allSelected={projSel.allSelected}
          someSelected={projSel.someSelected}
          hint="批量归档只改项目状态为 archived，不删除项目文件/数据；演示项目会自动跳过；平台没有删除项目接口，因此不提供批量删除。"
        />
      </section>

      <div className="projects-foot">
        <span>
          <Icon name="shield" size={12} /> 仅本机 127.0.0.1 · 本地免鉴权（单用户）· 不暴露局域网
        </span>
        <span>
          <Icon name="info" size={12} /> 无后端时自动降级为演示数据并标注；写操作不会伪造成功
        </span>
      </div>

      <ImportProjectDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImported={(report: ImportReport) => {
          setImportOpen(false)
          void refreshProjects()
          const pid = report.project_id
          if (pid) navigate(`/p/${pid}`)
        }}
      />
    </div>
  )
}

function SkeletonCard(): JSX.Element {
  return (
    <div className="project-card project-card--skeleton" aria-hidden="true">
      <Skeleton height={150} radius={0} />
      <div className="project-card__body">
        <Skeleton width="60%" height={18} />
        <Skeleton width="100%" height={12} />
        <Skeleton width="80%" height={12} />
        <div className="project-card__foot">
          <Skeleton width={80} height={12} />
          <Skeleton width={110} height={28} radius={8} />
        </div>
      </div>
    </div>
  )
}
