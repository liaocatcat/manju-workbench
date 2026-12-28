import { Component, useEffect, type ErrorInfo, type ReactNode } from 'react'
import { AppProvider, useApp } from './state/AppContext'
import { AppShell } from './components/AppShell'
import { ToastViewport } from './components/ui/ui'
import { useRoute } from './lib/router'
import { ProjectsPage } from './pages/ProjectsPage'
import { NewProjectWizard } from './pages/NewProjectWizard'
import { OverviewPage } from './pages/OverviewPage'
import { ComboStudioPage } from './pages/ComboStudioPage'
import { SettingsPage } from './pages/SettingsPage'
import { ScreenplayPage } from './pages/ScreenplayPage'
import { AssetsPage } from './pages/AssetsPage'
import { VideoPage } from './pages/VideoPage'
import { FinishPage } from './pages/FinishPage'
import { CanvasPage } from './pages/CanvasPage'
import { EditPage } from './pages/EditPage'
import { SubtitlePage } from './pages/SubtitlePage'
import { AssistantPage } from './pages/AssistantPage'
import { FloatingAssistant } from './components/FloatingAssistant'
import { ImageLightbox } from './components/ImageLightbox'
import { WorkflowsPage } from './pages/WorkflowsPage'
import { KnowledgePage } from './pages/KnowledgePage'
import { Button } from './components/ui/ui'
import { Icon } from './components/ui/Icon'

class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // 不展示堆栈给用户；仅控制台留痕
    console.error('[manju-web] render error', error, info.componentStack)
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="crash-screen">
          <div className="crash-card">
            <span className="crash-card__icon">
              <Icon name="alertTriangle" size={26} />
            </span>
            <h1>界面渲染出错</h1>
            <p>已阻止白屏；数据未受影响。可以重新加载页面，或返回项目列表。</p>
            <pre>{this.state.error.message}</pre>
            <div className="crash-card__actions">
              <Button variant="primary" icon="refresh" onClick={() => window.location.reload()}>
                重新加载
              </Button>
              <Button
                variant="secondary"
                icon="folder"
                onClick={() => {
                  window.location.hash = '#/'
                  window.location.reload()
                }}
              >
                返回项目列表
              </Button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function NotFound({ path }: { path: string }): JSX.Element {
  return (
    <div className="page">
      <div className="card notfound">
        <span className="notfound__icon">
          <Icon name="search" size={28} />
        </span>
        <h1>页面不存在</h1>
        <p>
          找不到路由 <code>#{path}</code>。可能是链接过期或版本更新。
        </p>
        <div className="notfound__actions">
          <Button variant="primary" icon="folder" onClick={() => (window.location.hash = '#/')}>
            项目列表
          </Button>
          <Button variant="secondary" icon="settings" onClick={() => (window.location.hash = '#/settings')}>
            设置
          </Button>
        </div>
      </div>
    </div>
  )
}

function RoutedApp(): JSX.Element {
  const route = useRoute()
  const app = useApp()
  const [a, b, c] = route.segments

  useEffect(() => {
    window.scrollTo({ top: 0, behavior: 'auto' })
  }, [route.path])

  let page: JSX.Element
  if (route.segments.length === 0) page = <ProjectsPage />
  else if (a === 'new') page = <NewProjectWizard />
  else if (a === 'settings') page = <SettingsPage />
  else if (a === 'assistant') page = <AssistantPage />
  else if (a === 'knowledge') page = <KnowledgePage />
  else if (a === 'workflows') page = <WorkflowsPage />
  else if (a === 'p' && b) {
    if (!c) page = <OverviewPage />
    else if (c === 'combo') page = <ComboStudioPage />
    else if (c === 'workflows') page = <WorkflowsPage />
    else if (c === 'screenplay') page = <ScreenplayPage />
    else if (c === 'assets') page = <AssetsPage />
    else if (c === 'video') page = <VideoPage />
    else if (c === 'finish') page = <FinishPage />
    else if (c === 'canvas') page = <CanvasPage />
    else if (c === 'edit') page = <EditPage />
    else if (c === 'subtitles') page = <SubtitlePage />
    else page = <NotFound path={route.path} />
  } else page = <NotFound path={route.path} />

  return (
    <>
      <a className="skip-link" href="#main-content">
        跳到主内容
      </a>
      <AppShell route={route}>{page}</AppShell>
      {/*
        全平台悬浮助手：除完整助手页外，所有路由都挂载。
        完整页 /assistant 自身已经是助手，不再挂载悬浮面板，避免两处同时轮询同一会话。
      */}
      {route.segments[0] !== 'assistant' ? <FloatingAssistant route={route} /> : null}
      <ToastViewport toasts={app.toasts} onDismiss={app.dismissToast} />
      <ImageLightbox />
    </>
  )
}

export default function App(): JSX.Element {
  return (
    <ErrorBoundary>
      <AppProvider>
        <RoutedApp />
      </AppProvider>
    </ErrorBoundary>
  )
}
