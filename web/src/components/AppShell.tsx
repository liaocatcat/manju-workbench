import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import { Icon, type IconName } from './ui/Icon'
import { Badge, Button, IconButton, Menu, Modal, ProgressBar, Spinner, StatusBadge } from './ui/ui'
import { useApp } from '../state/AppContext'
import { navigate, buildHash, type RouteInfo } from '../lib/router'
import { cls, episodeCount, fmtDateTime, fmtPercent, motionLabel, projectProgress, PROFILE_LABELS, RATING_LABELS, recipeShort, styleLabel } from '../lib/format'
import type { Job, ProjectSummary } from '../api/types'
import { DEMO_PROJECTS, DEMO_STYLES, isDemoProjectId } from '../api/demoData'
import { cancelJob, cancelProjectJobs, listProjectJobs, pauseQueue, resumeQueue, retryJob } from '../api/endpoints'
import { retryAllJobsBatch } from '../api/batch'
import { readRaw, STORAGE_KEYS, writeRaw } from '../lib/storage'

export interface TopScope {
  profile?: string
  content_rating?: string
  style?: string
  motion?: string
  video_recipe?: string
  image_recipe?: string
  scopeLabel?: string
  dirty?: number
  demo?: boolean
}

interface ShellCtx {
  setScope: (scope: TopScope | null) => void
}

const ShellContext = createContext<ShellCtx>({ setScope: () => undefined })

/** 页面用它把当前作用域摘要写到顶栏（项目默认 / 当前段 / 草稿改动数）。 */
export function useShellScope(scope: TopScope | null): void {
  const { setScope } = useContext(ShellContext)
  const key = JSON.stringify(scope)
  useEffect(() => {
    setScope(scope)
    return () => setScope(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, setScope])
}

export interface AppShellProps {
  route: RouteInfo
  children: ReactNode
}

interface NavItem {
  key: string
  label: string
  icon: IconName
  path: (pid: string) => string
  match: (route: RouteInfo, pid: string | null) => boolean
  projectScoped?: boolean
  tag?: string
  todo?: boolean
}

const NAV_WORK: NavItem[] = [
  {
    key: 'canvas',
    label: '无限画布',
    icon: 'grid',
    path: (pid) => `/p/${pid}/canvas`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'canvas',
    projectScoped: true,
  },
  {
    key: 'edit',
    label: '视频剪辑台',
    icon: 'scissors',
    path: (pid) => `/p/${pid}/edit`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'edit',
    projectScoped: true,
  },
  {
    key: 'subtitles',
    label: '字幕与卡片',
    icon: 'fileText',
    path: (pid) => `/p/${pid}/subtitles`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'subtitles',
    projectScoped: true,
  },
  {
    key: 'overview',
    label: '总览',
    icon: 'home',
    path: (pid) => `/p/${pid}`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments.length === 2,
    projectScoped: true,
    todo: true,
  },
  {
    key: 'screenplay',
    label: '剧本分镜',
    icon: 'book',
    path: (pid) => `/p/${pid}/screenplay`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'screenplay',
    projectScoped: true,
  },
  {
    key: 'combo',
    label: 'Combo Studio',
    icon: 'layers',
    path: (pid) => `/p/${pid}/combo`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'combo',
    projectScoped: true,
  },
  {
    key: 'project-workflows',
    label: '项目工作流',
    icon: 'gitBranch',
    path: (pid) => `/p/${pid}/workflows`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'workflows',
    projectScoped: true,
  },
  {
    key: 'assets',
    label: '资产与关键帧',
    icon: 'image',
    path: (pid) => `/p/${pid}/assets`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'assets',
    projectScoped: true,
  },
  {
    key: 'video',
    label: '视频与时间线',
    icon: 'video',
    path: (pid) => `/p/${pid}/video`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'video',
    projectScoped: true,
  },
  {
    key: 'finish',
    label: '成片与运行',
    icon: 'clapper',
    path: (pid) => `/p/${pid}/finish`,
    match: (r, pid) => !!pid && r.segments[0] === 'p' && r.segments[1] === pid && r.segments[2] === 'finish',
    projectScoped: true,
  },
]

const NAV_SYS: NavItem[] = [
  {
    key: 'projects',
    label: '项目列表',
    icon: 'folder',
    path: () => '/',
    match: (r) => r.segments.length === 0,
  },
  {
    key: 'workflows',
    label: '工作流',
    icon: 'layers',
    path: () => '/workflows',
    match: (r) => r.segments[0] === 'workflows',
  },
  {
    key: 'assistant',
    label: 'AI 助手',
    icon: 'sparkles',
    path: () => '/assistant',
    match: (r) => r.segments[0] === 'assistant',
  },
  {
    key: 'knowledge',
    label: '技能与经验',
    icon: 'book',
    path: () => '/knowledge',
    match: (r) => r.segments[0] === 'knowledge',
  },
  {
    key: 'settings',
    label: '设置 / 智能体',
    icon: 'settings',
    path: () => '/settings',
    match: (r) => r.segments[0] === 'settings',
  },
]

export function AppShell({ route, children }: AppShellProps): JSX.Element {
  const app = useApp()
  const [scope, setScope] = useState<TopScope | null>(null)
  const shellCtx = useMemo<ShellCtx>(() => ({ setScope }), [])

  const routePid = route.segments[0] === 'p' ? route.segments[1] : null
  // 记住最近打开的项目：用户刷新/回到设置页后，侧栏工作台入口仍能直接回到上次项目，
  // 不会因为当前路由不在 /p/:pid 就整块变灰。
  useEffect(() => {
    if (routePid) writeRaw(STORAGE_KEYS.lastProject, routePid)
  }, [routePid])
  const currentProject: ProjectSummary | null = useMemo(() => {
    if (!routePid) return null
    return (
      app.projects.find((p) => p.id === routePid) ??
      DEMO_PROJECTS.find((p) => p.id === routePid) ??
      null
    )
  }, [routePid, app.projects])

  const demoActive = !!currentProject && DEMO_PROJECTS.some((p) => p.id === currentProject.id)

  return (
    <ShellContext.Provider value={shellCtx}>
      <div className="shell">
        <TopBar
          route={route}
          project={currentProject}
          scope={scope}
          demoActive={demoActive}
        />
        <div className="shell__body">
          <SideNav route={route} project={currentProject} />
          <main className="shell__main" id="main-content">
            {children}
          </main>
        </div>
        <TaskBar project={currentProject} />
      </div>
    </ShellContext.Provider>
  )
}

/* ------------------------------------------------------------------ TopBar */

interface TopBarProps {
  route: RouteInfo
  project: ProjectSummary | null
  scope: TopScope | null
  demoActive: boolean
}

function TopBar({ route, project, scope, demoActive }: TopBarProps): JSX.Element {
  const app = useApp()
  const { status, statusError, backendOnline, themePref, setTheme, projects, queue } = app

  const episodes = project ? episodeCount(project) : 0
  const epParam = Number(route.query.get('ep') || '1') || 1
  const comfyOnline = queue?.comfy?.online ?? status?.comfy?.online
  const comfyBusy = Boolean(queue?.comfy?.queue?.busy)
  const ownJobId = queue?.worker?.current_job_id ?? null
  // Prefer the backend's ownership classification: a prompt belonging to our
  // own active job is NOT external occupancy.  Fall back to the old heuristic
  // only when talking to an older backend that lacks the new fields.
  const comfyOwnBusy = queue?.comfy?.own_busy ?? (comfyBusy && Boolean(ownJobId))
  const comfyExternalBusy = queue?.comfy?.external_busy ?? (comfyBusy && !comfyOwnBusy)

  const changeEpisode = (ep: number) => {
    if (!project) return
    const base = route.path || `/p/${project.id}`
    navigate(buildHash(base, { ep: ep === 1 ? undefined : ep }))
  }

  const switchProject = (pid: string) => {
    if (pid === '__all__') navigate('/')
    else navigate(`/p/${pid}`)
  }

  const themeIcon: IconName = themePref === 'auto' ? 'monitor' : themePref === 'dark' ? 'moon' : 'sun'
  const nextTheme = () => {
    if (themePref === 'auto') setTheme('light')
    else if (themePref === 'light') setTheme('dark')
    else setTheme('auto')
  }

  const projectItems = [
    ...projects.map((p) => ({
      key: p.id,
      label: (
        <span className="proj-menu__item">
          <span className={`dot dot--${p.status === 'done' ? 'success' : p.status === 'active' ? 'info' : 'neutral'}`} />
          <span className="proj-menu__title">{p.title}</span>
          {p.content_rating === 'adult' ? <Badge tone="danger" size="sm">18+</Badge> : null}
          {p.id === project?.id ? <Icon name="check" size={13} /> : null}
        </span>
      ),
      onSelect: () => switchProject(p.id),
    })),
    { key: '__all__', label: '全部项目', icon: 'folder' as IconName, onSelect: () => switchProject('__all__') },
  ]

  const scopeChips: { key: string; text: string; title?: string }[] = []
  if (scope) {
    if (scope.profile || scope.content_rating) {
      scopeChips.push({
        key: 'pr',
        text: `${PROFILE_LABELS[scope.profile ?? ''] ?? scope.profile ?? '—'}·${RATING_LABELS[scope.content_rating ?? ''] ?? scope.content_rating ?? '—'}`,
        title: 'profile · content_rating（内容闸门只看 content_rating）',
      })
    }
    if (scope.style) {
      const styles = [...DEMO_STYLES]
      scopeChips.push({ key: 'style', text: styleLabel(styles, scope.style), title: `画风 ${scope.style}` })
    }
    if (scope.motion) scopeChips.push({ key: 'motion', text: motionLabel(scope.motion), title: '运动类型' })
    if (scope.video_recipe) scopeChips.push({ key: 'video', text: recipeShort(scope.video_recipe), title: `视频组合 ${scope.video_recipe}` })
  }

  return (
    <header className="topbar">
      <div className="topbar__left">
        <button type="button" className="brand" onClick={() => navigate('/')} title="漫剧工坊 · 项目列表">
          <span className="brand__mark" aria-hidden="true">
            <svg viewBox="0 0 40 40" width="30" height="30">
              <rect x="2" y="2" width="36" height="36" rx="10" fill="none" stroke="currentColor" strokeWidth="2.4" />
              <path d="M16 12.5v15L28 20l-12-7.5Z" fill="currentColor" />
              <rect x="7.5" y="11" width="3" height="3" rx=".8" fill="currentColor" />
              <rect x="7.5" y="18.5" width="3" height="3" rx=".8" fill="currentColor" />
              <rect x="7.5" y="26" width="3" height="3" rx=".8" fill="currentColor" />
            </svg>
          </span>
          <span className="brand__text">
            <span className="brand__name">漫剧工坊</span>
            <span className="brand__sub">MANJU WORKBENCH</span>
          </span>
        </button>

        <span className="topbar__sep" aria-hidden="true" />

        {project ? (
          <div className="topbar__project">
            <Menu
              trigger={
                <button type="button" className="proj-switch" title="切换项目">
                  <span className="proj-switch__title">{project.title}</span>
                  {demoActive ? <Badge tone="violet" size="sm">演示</Badge> : null}
                  {project.content_rating === 'adult' ? <Badge tone="danger" size="sm">18+</Badge> : null}
                  <Icon name="chevronDown" size={14} />
                </button>
              }
              items={projectItems}
              align="left"
            />
            {episodes > 1 ? (
              <span className="ep-switch">
                <select
                  aria-label="当前集"
                  value={Math.min(epParam, episodes)}
                  onChange={(e) => changeEpisode(Number(e.target.value))}
                  className="ep-switch__select"
                >
                  {Array.from({ length: episodes }, (_, i) => (
                    <option key={i + 1} value={i + 1}>
                      第 {i + 1} 集
                    </option>
                  ))}
                </select>
                <Icon name="chevronDown" size={12} />
              </span>
            ) : episodes > 0 ? (
              <span className="ep-pill">第 1 集</span>
            ) : null}
          </div>
        ) : (
          <span className="topbar__crumb">{route.segments[0] === 'settings' ? '设置 / 智能体' : route.segments[0] === 'new' ? '新建项目' : '项目'}</span>
        )}

        {project && scope ? (
          <>
            <span className="topbar__sep topbar__sep--soft" aria-hidden="true" />
            <button
              type="button"
              className="scope-summary"
              onClick={() => navigate(`/p/${project.id}/combo`)}
              title="打开 Combo Studio 调整组合 / 作用域"
            >
              <span className="scope-summary__label">
                <Icon name="sliders" size={12} />
                {scope.scopeLabel ?? '项目默认'}
              </span>
              {scopeChips.map((c) => (
                <span key={c.key} className="scope-chip" title={c.title}>
                  {c.text}
                </span>
              ))}
              {scope.dirty ? <Badge tone="accent" size="sm">草稿改 {scope.dirty} 项</Badge> : null}
              <Icon name="chevronRight" size={12} className="scope-summary__arrow" />
            </button>
          </>
        ) : null}
      </div>

      <div className="topbar__right">
        <div className="lights" role="group" aria-label="服务状态">
          <StatusLight
            label="后端"
            state={backendOnline ? (statusError ? 'warn' : 'on') : 'off'}
            title={
              backendOnline
                ? statusError
                  ? `后端在线，但 /api/status 失败：${statusError.code}（${statusError.message}）`
                  : '后端在线（127.0.0.1:8780）· 本地免鉴权'
                : '后端未连接（127.0.0.1:8780）'
            }
            onClick={() => navigate('/settings')}
          />
          <StatusLight
            label="ComfyUI"
            state={
              comfyOnline
                ? comfyExternalBusy
                  ? 'warn'
                  : 'on'
                : !backendOnline || statusError
                  ? 'unknown'
                  : 'off'
            }
            title={
              comfyOnline
                ? comfyBusy
                  ? comfyOwnBusy
                    ? `ComfyUI 运行中（本工坊任务 ${ownJobId}）· 运行 ${queue?.comfy?.queue?.running_count ?? 0} / 排队 ${queue?.comfy?.queue?.pending_count ?? 0}`
                    : `ComfyUI 在线，但队列有外部任务（运行 ${queue?.comfy?.queue?.running_count ?? 0} / 排队 ${queue?.comfy?.queue?.pending_count ?? 0}）；Worker 会等待，不抢占`
                  : `ComfyUI 在线 · ${status?.comfy?.url ?? queue?.comfy?.url ?? '127.0.0.1:8188'}`
                : !backendOnline
                  ? '未知（后端离线）'
                  : 'ComfyUI 离线（127.0.0.1:8188）· 任务会排队等待，启动 8188 后自动执行'
            }
            onClick={() => navigate('/settings')}
          />
          <StatusLight
            label="DSH"
            state={status?.dsh?.connected ? 'on' : !backendOnline || statusError ? 'unknown' : 'off'}
            title={status?.dsh?.connected ? `DSH 已连接 · ${status.dsh.url ?? ''}` : !backendOnline ? '未知（后端离线）' : 'DSH 未连接'}
            onClick={() => navigate('/settings')}
          />
        </div>
        <span className="topbar__sep topbar__sep--soft" aria-hidden="true" />
        <IconButton
          icon={themeIcon}
          label={`主题：${themePref === 'auto' ? '跟随系统' : themePref === 'dark' ? '深色' : '浅色'}（点击切换）`}
          onClick={nextTheme}
        />
        <Button variant="primary" icon="plus" onClick={() => navigate('/new')} className="topbar__new">
          新建
        </Button>
      </div>
    </header>
  )
}

type LightState = 'on' | 'off' | 'warn' | 'unknown'

function StatusLight({ label, state, title, onClick }: { label: string; state: LightState; title: string; onClick?: () => void }): JSX.Element {
  return (
    <button type="button" className={cls('light', `light--${state}`)} title={title} onClick={onClick} aria-label={`${label}：${title}`}>
      <span className="light__dot" aria-hidden="true" />
      <span className="light__label">{label}</span>
    </button>
  )
}

/* ----------------------------------------------------------------- SideNav */

function SideNav({ route, project }: { route: RouteInfo; project: ProjectSummary | null }): JSX.Element {
  const app = useApp()
  const pid = project?.id ?? null
  const lastRaw = readRaw(STORAGE_KEYS.lastProject) ?? ''
  const lastPid = lastRaw && (app.projects.some((p) => p.id === lastRaw) || DEMO_PROJECTS.some((p) => p.id === lastRaw))
    ? lastRaw
    : ''
  const progress = project ? projectProgress(project) : null
  const todoCount = project ? (project.stale_count ?? 0) + (project.failed_count ?? 0) : 0
  const demoActive = !!project && DEMO_PROJECTS.some((p) => p.id === project.id)

  const renderItem = (item: NavItem): JSX.Element => {
    const active = item.match(route, pid)
    const targetPid = pid ?? lastPid
    const to = item.projectScoped ? (targetPid ? item.path(targetPid) : '/') : item.path('')
    return (
      <button
        key={item.key}
        type="button"
        className={cls('nav__item', active && 'is-active')}
        onClick={() => navigate(to)}
        title={item.projectScoped && !targetPid ? '先打开或新建一个项目（点击回项目列表）' : item.label}
        aria-current={active ? 'page' : undefined}
      >
        <span className="nav__icon">
          <Icon name={item.icon} size={17} />
        </span>
        <span className="nav__label">{item.label}</span>
        {item.todo && todoCount > 0 ? <span className="nav__badge nav__badge--warn">{todoCount}</span> : null}
        {item.tag ? <span className="nav__tag">{item.tag}</span> : null}
      </button>
    )
  }

  return (
    <nav className="sidenav" aria-label="主导航">
      <div className="sidenav__section">
        <div className="sidenav__heading">工作台</div>
        {NAV_WORK.map(renderItem)}
      </div>
      <div className="sidenav__section">
        <div className="sidenav__heading">系统</div>
        {NAV_SYS.map(renderItem)}
      </div>

      <div className="sidenav__spacer" />

      {project ? (
        <div className={cls('side-project', demoActive && 'side-project--demo')}>
          <div className="side-project__top">
            <span className="side-project__title">{project.title}</span>
            {project.content_rating === 'adult' ? <Badge tone="danger" size="sm">18+</Badge> : null}
          </div>
          <div className="side-project__meta">
            <span>{styleLabel(DEMO_STYLES, project.style)}</span>
            <span>·</span>
            <span>{project.type ?? '漫剧'}</span>
          </div>
          <div className="side-project__progress">
            <ProgressBar value={progress?.percent ?? 0} height={4} tone={project.status === 'done' ? 'success' : 'accent'} label="项目进度" />
            <span className="side-project__pct">{fmtPercent(progress?.percent)}</span>
          </div>
          <div className="side-project__foot">
            <span>
              {progress?.done ?? 0}/{progress?.total ?? 0} 段
            </span>
            {demoActive ? <span className="side-project__demo">演示数据</span> : <span>{project.episodes ? `${episodeCount(project)} 集` : ''}</span>}
          </div>
        </div>
      ) : (
        <div className="side-project side-project--empty">
          <div className="side-project__title">尚未打开项目</div>
          <div className="side-project__meta">新建或从列表打开一个项目，开始组合与生产。</div>
          {lastPid ? (
            <Button size="sm" variant="primary" icon="home" onClick={() => navigate(`/p/${encodeURIComponent(lastPid)}`)} block>
              继续上次项目
            </Button>
          ) : null}
          <Button size="sm" variant="secondary" icon="plus" onClick={() => navigate('/new')} block>
            新建项目
          </Button>
        </div>
      )}

      <div className="sidenav__foot">
        <span className="sidenav__ver">
          <Icon name="film" size={12} /> v{app.status?.app_version ?? '0.1.0'}
        </span>
        {app.status?.rules_version ? <span className="sidenav__ver">规则 {app.status.rules_version}</span> : null}
      </div>
    </nav>
  )
}

/* ----------------------------------------------------------------- TaskBar */

const JOB_STAGE_LABEL: Record<string, string> = {
  assets: '资产出图',
  keyframes: '关键帧',
  video: '视频生成',
  finish: '成片',
  prompts: '提示词',
  continue: '继续生产',
}

export function jobTitle(job: Job): string {
  const p = (job.params ?? {}) as Record<string, unknown>
  const seg = String(p.segment_code ?? p.seg ?? p.asset_name ?? '')
  const stage = JOB_STAGE_LABEL[String(job.stage ?? '')] ?? String(job.stage ?? '任务')
  const target = seg || (job.target_type === 'segment' ? '段' : String(job.target_id ?? '').slice(0, 10))
  return `${stage}${target ? ` · ${target}` : ''}`
}

export function jobStatusLabel(job: Job): string {
  if (job.progress?.blocked_by_external) return '等待 ComfyUI 空闲'
  if (['queued', 'submitting', 'running'].includes(job.status) && job.cancel_requested_at) return '取消中…'
  if (job.status === 'queued') return '排队中'
  if (job.status === 'submitting') return '提交中'
  if (job.status === 'running') return job.progress?.polls ? `运行中 · 轮询 ${job.progress.polls}` : '运行中'
  if (job.status === 'succeeded') return '完成'
  if (job.status === 'failed') return job.error_code ? `失败 ${job.error_code}` : '失败'
  if (job.status === 'cancelled') return '已取消'
  if (job.status === 'interrupted') return job.error_code ? `已中断 ${job.error_code}` : '已中断'
  return job.status
}

function TaskBar({ project }: { project: ProjectSummary | null }): JSX.Element {
  const app = useApp()
  const { queue, queueDemo, queueLoading, refreshQueue, toast } = app
  const [expanded, setExpanded] = useState(false)
  const [jobs, setJobs] = useState<Job[]>([])
  const [busy, setBusy] = useState(false)
  const [stopOpen, setStopOpen] = useState(false)

  const worker = queue?.worker
  const counts = queue?.counts ?? {}
  const comfyQ = queue?.comfy?.queue
  const paused = Boolean(worker?.paused)
  const comfyBusy = Boolean(comfyQ?.busy)
  const comfyOwnBusy = queue?.comfy?.own_busy ?? (comfyBusy && Boolean(worker?.current_job_id))
  const comfyExternalBusy = queue?.comfy?.external_busy ?? (comfyBusy && !comfyOwnBusy)
  const runningCount = Number(counts.running ?? 0) + Number(counts.submitting ?? 0)
  const queuedCount = Number(counts.queued ?? 0)

  const loadJobs = async () => {
    if (!project || isDemoProjectId(project.id)) {
      setJobs([])
      return
    }
    try {
      const items = await listProjectJobs(project.id, { limit: 20 })
      setJobs(items)
    } catch {
      /* ignore */
    }
  }

  useEffect(() => {
    void loadJobs()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, expanded])

  // 有运行/排队任务或面板展开时每 3.5s 刷新
  useEffect(() => {
    if (!project) return
    const active = runningCount > 0 || queuedCount > 0 || Boolean(worker?.current_job_id)
    if (!expanded && !active) return
    const t = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void loadJobs()
      void refreshQueue()
    }, 3500)
    return () => window.clearInterval(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project?.id, expanded, runningCount, queuedCount, worker?.current_job_id])

  const currentJob = jobs.find((j) => j.id === worker?.current_job_id) ?? jobs.find((j) => j.status === 'running') ?? null
  const activeJobs = jobs.filter((j) => ['queued', 'submitting', 'running'].includes(j.status))
  const panelJobs = expanded ? jobs.slice(0, 12) : activeJobs

  const goRuns = () => {
    if (project) navigate(`/p/${project.id}/finish`)
    else navigate('/settings')
  }

  const onCancel = async (job: Job) => {
    setBusy(true)
    try {
      await cancelJob(job.id)
      toast(`已请求取消 ${jobTitle(job)}`, { tone: 'info', detail: '运行中的任务会中断 ComfyUI 并等待确认；已生成文件保留' })
      await loadJobs()
      await refreshQueue()
    } catch (e) {
      toast('取消失败', { tone: 'danger', detail: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const onRetry = async (job: Job) => {
    setBusy(true)
    try {
      await retryJob(job.id)
      toast(`已重试 ${jobTitle(job)}`, { tone: 'success', detail: '已重新入队（旧版保留）' })
      await loadJobs()
      await refreshQueue()
    } catch (e) {
      toast('重试失败', { tone: 'danger', detail: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const onRetryAll = async () => {
    if (!project) return
    setBusy(true)
    try {
      const res = await retryAllJobsBatch({ projectId: project.id, limit: 200 })
      toast(res.retried > 0 ? `已批量重试 ${res.retried} 个失败任务` : '本项目没有可重试的失败/取消任务', {
        tone: res.retried > 0 ? 'success' : 'info',
        detail: res.errors?.length ? `${res.errors.length} 个失败：${res.errors.slice(0, 2).map((e) => e.error).join('；')}` : '已重新入队（旧版保留）',
      })
      await loadJobs()
      await refreshQueue()
    } catch (e) {
      toast('批量重试失败', { tone: 'danger', detail: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const onTogglePause = async () => {
    setBusy(true)
    try {
      if (paused) await resumeQueue()
      else await pauseQueue()
      toast(paused ? '队列已恢复' : '队列已暂停', { tone: 'info', detail: '暂停只影响后续任务领取；当前运行任务继续' })
      await refreshQueue()
    } catch (e) {
      toast('操作失败', { tone: 'danger', detail: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const onStopProject = async () => {
    if (!project) return
    setBusy(true)
    try {
      const res = await cancelProjectJobs(project.id, true)
      const n = Number(res?.cancelled ?? 0)
      const requested = Number(res?.requested ?? 0)
      toast(n > 0 ? `已请求停止本项目 ${n} 个任务` : '本项目当前没有排队/运行任务', {
        tone: n > 0 ? 'success' : 'info',
        detail:
          n > 0
            ? requested > 0
              ? `${requested} 个运行中任务正在中断 ComfyUI 并等待确认；已生成文件保留`
              : '排队任务已取消；已生成文件保留'
            : '无需操作',
      })
      setStopOpen(false)
      await loadJobs()
      await refreshQueue()
    } catch (e) {
      toast('停止本项目任务失败', { tone: 'danger', detail: e instanceof Error ? e.message : String(e) })
    } finally {
      setBusy(false)
    }
  }

  const statusText = (() => {
    if (queueDemo) return '队列不可用（后端离线）'
    if (!queue) return queueLoading ? '读取队列…' : '队列不可用'
    if (paused) return '队列已暂停'
    if (currentJob) return jobTitle(currentJob)
    if (runningCount > 0) return `运行中 ${runningCount}`
    if (queuedCount > 0) return `排队 ${queuedCount}`
    return '暂无运行任务'
  })()

  return (
    <>
      <footer className={cls('taskbar', expanded && 'is-expanded')}>
      {expanded ? (
        <div className="taskbar__panel">
          <div className="taskbar__panel-head">
            <span className="taskbar__panel-title">
              <Icon name="list" size={14} /> 任务队列
              {queueDemo ? <Badge tone="violet" size="sm">演示</Badge> : null}
              {worker ? (
                <Badge tone={worker.alive ? 'success' : 'danger'} size="sm">
                  Worker {worker.alive ? '运行中' : '未运行'}
                </Badge>
              ) : null}
              {paused ? <Badge tone="warn" size="sm">已暂停</Badge> : null}
              {comfyExternalBusy ? <Badge tone="warn" size="sm">ComfyUI 外部占用</Badge> : null}
              {comfyOwnBusy ? <Badge tone="success" size="sm">ComfyUI 运行中</Badge> : null}
            </span>
            <div className="taskbar__panel-actions">
              {project && !isDemoProjectId(project.id) ? (
                <>
                  <Button size="sm" variant="ghost" icon="xCircle" onClick={() => setStopOpen(true)} disabled={busy || activeJobs.length === 0} title="取消本项目全部排队/运行任务">
                    取消全部
                  </Button>
                  <Button size="sm" variant="ghost" icon="rotate" onClick={() => void onRetryAll()} disabled={busy || jobs.length === 0} title="重试本项目全部失败/取消/中断任务">
                    重试失败
                  </Button>
                </>
              ) : null}
              <Button size="sm" variant="ghost" icon={paused ? 'play' : 'pause'} onClick={() => void onTogglePause()} disabled={busy || !queue}>
                {paused ? '恢复队列' : '暂停队列'}
              </Button>
              <button
                type="button"
                className="icon-btn icon-btn--ghost icon-btn--sm"
                onClick={() => {
                  void loadJobs()
                  void refreshQueue()
                }}
                aria-label="刷新队列"
                title="刷新队列"
              >
                {queueLoading ? <Spinner size={13} /> : <Icon name="refresh" size={14} />}
              </button>
            </div>
          </div>
          {panelJobs.length === 0 ? (
            <div className="taskbar__panel-empty">
              {queueDemo ? '后端离线：队列不可用' : '暂无运行/排队任务（单卡串行；ComfyUI 外部任务运行时 Worker 会等待）'}
            </div>
          ) : (
            <ul className="taskbar__jobs">
              {panelJobs.map((j) => (
                <li key={j.id} className="taskbar__job">
                  <span className="taskbar__job-icon">
                    <Icon
                      name={j.stage === 'video' ? 'video' : j.stage === 'assets' ? 'image' : j.stage === 'keyframes' ? 'image' : j.stage === 'finish' ? 'clapper' : 'zap'}
                      size={14}
                    />
                  </span>
                  <span className="taskbar__job-title">{jobTitle(j)}</span>
                  <StatusBadge status={j.status} size="sm" label={jobStatusLabel(j)} />
                  {j.status === 'failed' && j.error_message ? <span className="taskbar__job-err">{j.error_message}</span> : null}
                  <span className="taskbar__job-eta">{fmtDateTime(j.created_at)}</span>
                  {['queued', 'submitting', 'running'].includes(j.status) ? (
                    <Button size="sm" variant="ghost" icon="x" onClick={() => void onCancel(j)} disabled={busy || Boolean(j.cancel_requested_at)}>
                      {j.cancel_requested_at ? '取消中…' : '取消'}
                    </Button>
                  ) : null}
                  {['failed', 'cancelled', 'interrupted'].includes(j.status) ? (
                    <Button size="sm" variant="ghost" icon="rotate" onClick={() => void onRetry(j)} disabled={busy}>
                      重试
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
          <div className="taskbar__panel-foot">
            <span className="muted">
              {comfyOwnBusy
                ? `本工坊任务正在使用 ComfyUI（运行 ${comfyQ?.running_count ?? 0} / 排队 ${comfyQ?.pending_count ?? 0}）：单卡串行，Worker 正常执行`
                : comfyExternalBusy
                  ? `ComfyUI 有外部任务（运行 ${comfyQ?.running_count ?? 0} / 排队 ${comfyQ?.pending_count ?? 0}）：Worker 会等待，不抢占`
                  : '单卡串行 · 失败有错误码/修复建议 · 旧版保留'}
            </span>
            <Button size="sm" variant="ghost" iconRight="arrowRight" onClick={goRuns}>
              打开运行中心
            </Button>
          </div>
        </div>
      ) : null}

      <div className="taskbar__bar">
        <button type="button" className="taskbar__summary" onClick={() => setExpanded((v) => !v)} aria-expanded={expanded}>
          <span className={cls('taskbar__pulse', (currentJob || runningCount > 0) && 'is-running')} aria-hidden="true" />
          <span className="taskbar__label">任务队列</span>
          {queueDemo ? <Badge tone="violet" size="sm">演示</Badge> : null}
          {paused ? <Badge tone="warn" size="sm">已暂停</Badge> : null}
          {currentJob ? (
            <span className="taskbar__current">
              <span className="taskbar__current-title">{jobTitle(currentJob)}</span>
              <StatusBadge status={currentJob.status} size="sm" label={jobStatusLabel(currentJob)} />
            </span>
          ) : (
            <span className="taskbar__idle">{statusText}</span>
          )}
          {queuedCount > 0 && !currentJob ? <span className="taskbar__queued">排队 {queuedCount}</span> : null}
          {comfyOwnBusy ? (
            <span className="taskbar__queued taskbar__busy" title="本工坊任务正在使用 ComfyUI（单卡串行）">
              <Icon name="cpu" size={11} /> ComfyUI 运行中
            </span>
          ) : comfyExternalBusy ? (
            <span className="taskbar__queued taskbar__busy" title="ComfyUI 有外部任务；Worker 会等待空闲后再领取队列任务">
              <Icon name="cpu" size={11} /> ComfyUI 占用（外部）
            </span>
          ) : null}
          <Icon name="chevronDown" size={13} className="taskbar__chevron" />
        </button>
        <div className="taskbar__right">
          <span className="taskbar__hint">
            <Icon name="shield" size={12} /> 单卡串行 · 不并发挤爆显存
          </span>
          {project && !isDemoProjectId(project.id) ? (
            <button
              type="button"
              className="taskbar__link taskbar__link--danger"
              onClick={() => setStopOpen(true)}
              disabled={busy}
              title="一键停止本项目所有排队/运行任务（不会影响其他项目）"
            >
              <Icon name="xCircle" size={13} /> 停止本项目
            </button>
          ) : null}
          <button type="button" className="taskbar__link" onClick={() => void refreshQueue()} title="刷新队列">
            <Icon name="refresh" size={13} />
          </button>
          <button type="button" className="taskbar__link" onClick={goRuns}>
            运行中心 <Icon name="arrowRight" size={12} />
          </button>
        </div>
      </div>
      </footer>
      <Modal
        open={stopOpen}
        onClose={() => {
          if (!busy) setStopOpen(false)
        }}
        title="停止本项目全部任务"
        icon="alertTriangle"
        tone="danger"
        size="sm"
        dismissible={!busy}
        footer={
          <>
            <Button variant="secondary" onClick={() => setStopOpen(false)} disabled={busy}>
              取消
            </Button>
            <Button variant="danger" icon="xCircle" loading={busy} onClick={() => void onStopProject()}>
              确认停止
            </Button>
          </>
        }
      >
        <p>
          将停止「{project?.title ?? '当前项目'}」的<b>全部</b>排队/运行任务。只影响本项目，不影响其他项目；
          已成功生成的文件与产物保留。
        </p>
        <p className="muted">
          页面当前列出 {activeJobs.length} 个活动任务。运行中的任务会向 ComfyUI 发送定向中断并等待确认（视频模型加载/采样可能需要数秒到数十秒）；确认前显示「取消中…」，已生成文件保留。
        </p>
      </Modal>
    </>
  )
}
