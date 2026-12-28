import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './styles/tokens.css'
import './styles/base.css'
import './styles/layout.css'
import './styles/components.css'
import './styles/pages.css'
import './styles/pages-m3.css'
import './styles/knowledge.css'

const container = document.getElementById('root')
if (!container) {
  document.body.innerHTML = '<div style="padding:32px;font-family:sans-serif">缺少 #root 容器，无法启动漫剧工坊前端。</div>'
} else {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>,
  )
}
