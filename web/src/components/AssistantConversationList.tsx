/**
 * AI 助手会话历史列表：供悬浮面板与完整助手页共用。
 *
 * 只负责展示与交互；列表数据由父组件从 /api/assistant/conversations 获取。
 */
import { useState } from 'react'
import type { AssistantConversationSummary } from '../api/assistant'
import { cls, fmtRelative } from '../lib/format'
import { Badge, Button, Spinner } from './ui/ui'
import { Icon } from './ui/Icon'

export interface AssistantConversationListProps {
  items: AssistantConversationSummary[]
  activeId?: string | null
  loading?: boolean
  error?: string | null
  busy?: boolean
  onSelect: (id: string) => void
  onDelete: (id: string) => void
  onRetry?: () => void
}

export function AssistantConversationList({
  items,
  activeId,
  loading,
  error,
  busy,
  onSelect,
  onDelete,
  onRetry,
}: AssistantConversationListProps): JSX.Element {
  const [confirmId, setConfirmId] = useState<string | null>(null)

  if (loading && items.length === 0) {
    return (
      <div className="assistant-history-state">
        <Spinner size={16} /> 正在读取会话历史…
      </div>
    )
  }
  if (error && items.length === 0) {
    return (
      <div className="assistant-history-state assistant-history-state--error">
        <Icon name="alertTriangle" size={16} />
        <span>{error}</span>
        {onRetry ? (
          <Button size="sm" variant="ghost" icon="refresh" onClick={onRetry}>
            重试
          </Button>
        ) : null}
      </div>
    )
  }
  if (items.length === 0) {
    return (
      <div className="assistant-history-state">
        <Icon name="history" size={16} /> 还没有历史会话，发一条消息后会自动出现在这里。
      </div>
    )
  }

  return (
    <div className="assistant-history-list" role="list" aria-label="会话历史">
      {items.map((item) => {
        const active = item.id === activeId || item.active === true
        const preview = (item.last_message || '').replace(/\s+/g, ' ').trim()
        return (
          <div key={item.id} role="listitem" className={cls('assistant-history-item', active && 'is-active')}>
            <button
              type="button"
              className="assistant-history-main"
              onClick={() => onSelect(item.id)}
              disabled={busy}
              aria-current={active ? 'true' : undefined}
              title={item.title || '新对话'}
            >
              <span className="assistant-history-top">
                <span className="assistant-history-title">{item.title || '新对话'}</span>
                {active ? <Badge tone="accent" size="sm">当前</Badge> : null}
                {item.running ? (
                  <Badge tone={item.pending_input?.length ? 'warn' : 'success'} size="sm">
                    {item.pending_input?.length ? '等待审批' : '运行中'}
                  </Badge>
                ) : null}
              </span>
              <span className="assistant-history-preview">{preview || '暂无消息'}</span>
              <span className="assistant-history-meta">
                <span>{item.message_count} 条消息</span>
                <span>·</span>
                <span>{fmtRelative(item.updated_at)}</span>
                {item.last_role === 'user' ? <span>· 最后一条来自你</span> : null}
              </span>
            </button>
            <button
              type="button"
              className="assistant-history-delete"
              onClick={() => setConfirmId((current) => (current === item.id ? null : item.id))}
              disabled={busy}
              title="删除这个会话"
              aria-label={`删除会话：${item.title || '新对话'}`}
            >
              <Icon name="trash" size={14} />
            </button>
            {confirmId === item.id ? (
              <div className="assistant-history-confirm" role="alert">
                <span>删除这个会话？不可恢复。</span>
                <span className="assistant-history-confirm__actions">
                  <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)} disabled={busy}>
                    取消
                  </Button>
                  <Button
                    size="sm"
                    variant="danger"
                    icon="trash"
                    loading={busy}
                    onClick={() => {
                      setConfirmId(null)
                      onDelete(item.id)
                    }}
                  >
                    删除
                  </Button>
                </span>
              </div>
            ) : null}
          </div>
        )
      })}
    </div>
  )
}
