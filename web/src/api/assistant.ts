/**
 * AI 助手 API 封装（对齐后端 `/api/assistant/*` 契约）。
 *
 * 统一 envelope 由 `apiRequest` 解包，这里只声明 data 形状与调用函数；
 * 所有错误以 `ApiError`（code / message / fix / status / network）抛出，由页面优雅展示。
 */
import { apiRequest } from './client'

export type AssistantRole = 'user' | 'assistant' | 'system'
export type AssistantMessageStatus = 'running' | 'error' | 'done'
export type AssistantRunStatus = 'idle' | 'running' | 'input-required' | 'error'

export type AssistantProcessKind = 'reasoning' | 'text' | 'tool'
export type AssistantProcessStatus = 'streaming' | 'running' | 'done' | 'error'

/** 助手运行中的一步：思考内容 / 中间文本 / 工具调用与结果。 */
export interface AssistantProcessItem {
  id: string
  kind: AssistantProcessKind
  /** reasoning / text 的正文 */
  text?: string
  /** tool: 工具名 */
  name?: string
  /** tool: 原始参数 JSON 字符串（已截断） */
  arguments?: string
  /** tool: DSH callId */
  call_id?: string
  /** tool: 结果摘要（已截断） */
  result?: string
  is_error?: boolean
  status?: AssistantProcessStatus
  turn?: number
  step?: number
  ts?: string
}

export interface AssistantMessage {
  id: string
  role: AssistantRole
  content: string
  ts: string
  status?: AssistantMessageStatus
  error?: string
  /** 实时思考与执行过程；完成后保留，供回看（旧消息可能没有）。 */
  process?: AssistantProcessItem[]
  process_ts?: number
  /** 本条用户消息引用的技能/经验摘要（后端写入，用于气泡内 chips；旧消息没有）。 */
  knowledge_refs?: AssistantKnowledgeRef[]
}

export interface AssistantQuestionOption {
  label: string
  description?: string
}

export interface AssistantQuestionIntent {
  kind: 'plan-review' | 'approval' | string
  approve?: string
  reject?: string
  remember?: { approve?: string; reject?: string }
  subject?: { name?: string; icon?: string }
  [key: string]: unknown
}

export interface AssistantQuestionItem {
  id: string
  question: string
  header?: string
  detail?: string
  options?: AssistantQuestionOption[]
  multiSelect?: boolean
  intent?: AssistantQuestionIntent
}

export interface AssistantQuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export type AssistantQuestionStatus = 'pending' | 'continued' | 'answered' | 'expired' | 'cancelled'

export interface AssistantPendingQuestion {
  id: string
  session_id?: string | null
  call_id?: string | null
  timed?: boolean
  questions: AssistantQuestionItem[]
  status: AssistantQuestionStatus
  answers?: AssistantQuestionAnswerItem[]
  created_at?: string | null
  answered_at?: string | null
  error?: string
}

/** 回答一批 ask_user_question（由插件转交给工坊内正在等待的 DSH 回合）。 */
export interface AssistantQuestionAnswerRequest {
  conversation_id?: string
  question_id: string
  answers: AssistantQuestionAnswerItem[]
}

/** 引用的技能/经验摘要（消息气泡 / 上下文栏展示用）。 */
export interface AssistantKnowledgeRef {
  id: string
  title: string
  kind?: string
  source?: string
}

/** 注入到助手上下文的引用正文（后端 `knowledge_refs` 返回，可能已截断）。 */
export interface AssistantKnowledgeContextRef extends AssistantKnowledgeRef {
  kind_label?: string
  category?: string
  path?: string | null
  content: string
  truncated?: boolean
}

export interface AssistantDshInfo {
  /** DSH 桥接 / API 地址；未配置时为 null */
  url: string | null
  /** DSH 是否可达 */
  connected: boolean
  /** AI 助手会话/通道是否就绪 */
  assistant: boolean
  /** DSH Web GUI origin（如 http://127.0.0.1:50747）；优先用它打开 DSH */
  origin?: string | null
  /** 离线/未就绪原因（给用户看的可读信息） */
  error?: string | null
  [key: string]: unknown
}

export interface AssistantStatus {
  dsh: AssistantDshInfo
  conversation_id?: string | null
  conversation_title?: string | null
  conversations_count?: number
  session_id: string | null
  messages_count: number
  running: boolean
  /** 可选（新后端提供）：权威回合状态与待处理项 */
  status?: AssistantRunStatus
  pending_input?: string[]
  /** 当前回合等待用户在工坊内回答的问题批次 */
  pending_questions?: AssistantPendingQuestion[]
  error?: string | null
  updated_at?: string
  [key: string]: unknown
}

/** 程序性 DSH ↔ 工坊自检结果（不调用 AI、不创建会话/对话历史）。 */
export interface HealthCheckData {
  ok: boolean
  mode: 'programmatic' | string
  ai_invoked: boolean
  conversation_created: boolean
  checked_at: string
  workbench: {
    ok: boolean
    service?: string
    version?: string
    url?: string
  }
  dsh: AssistantDshInfo & {
    probe?: {
      ok: boolean
      latency_ms?: number
      request_id?: string
      error?: string | null
      plugin?: Record<string, unknown>
    }
  }
  [key: string]: unknown
}

export interface AssistantMessagesResponse {
  conversation_id?: string | null
  conversation_title?: string | null
  session_id: string | null
  messages: AssistantMessage[]
  running: boolean
  dsh: AssistantDshInfo
  /** 可选（新后端提供）：权威回合状态、待处理项与最近错误 */
  status?: AssistantRunStatus
  pending_input?: string[]
  pending_questions?: AssistantPendingQuestion[]
  error?: string | null
  [key: string]: unknown
}

export interface AssistantConversationSummary {
  id: string
  title: string
  running: boolean
  message_count: number
  active?: boolean
  created_at?: string | null
  updated_at?: string | null
  last_message?: string
  last_role?: string
  pending_input?: string[]
}

export interface AssistantConversationsResponse {
  items: AssistantConversationSummary[]
  active_id?: string | null
  total: number
  [key: string]: unknown
}

export interface AssistantChatContext {
  project_id?: string
  project_title?: string
  page?: string
  /** 悬浮助手在视频页时带入的当前段（后端据此补充该段的 video_continuity 状态）。 */
  video_ep?: number
  video_segment_idx?: number
  video_segment_id?: string
  video_segment_code?: string
  /** 后端注入：当前项目已开启「接上一段尾帧」的段摘要。 */
  video_continuity?: {
    enabled?: boolean
    segments?: Array<Record<string, unknown>>
    current_segment?: Record<string, unknown> | null
    summary?: string
    hint?: string
  }
  /** 画布「问 AI」带入的上下文摘要；完整节点由助手用 mw_canvas_get 读取。 */
  canvas?: {
    node_count: number
    edge_count: number
    selected_node_ids: string[]
    nodes: Array<{ id?: string; type?: string; title?: string; ref_id?: string | null }>
    hint?: string
  }
  /** 引用的技能/经验正文（后端按 knowledge_ids 注入；前端只需传 knowledge_ids）。 */
  knowledge?: AssistantKnowledgeContextRef[]
  /** 引用说明（后端注入，提示助手优先按引用资料执行）。 */
  knowledge_hint?: string
}

export interface AssistantChatRequest {
  message: string
  context?: AssistantChatContext
  conversation_id?: string
  /** 引用的技能/经验 id（最多 8 个；后端解析正文并注入 context.knowledge） */
  knowledge_ids?: string[]
  /** 0 = 立即返回当前状态（不等待 DSH 回复）；缺省由后端决定（60000，上限 120000） */
  wait_ms?: number
}

export interface AssistantPollRequest {
  session_id?: string
  conversation_id?: string
  /** 0 = 立即返回当前状态；页面每 2s 轮询一次 */
  wait_ms?: number
}

export interface AssistantTurnResponse {
  conversation_id?: string | null
  conversation_title?: string | null
  conversations?: AssistantConversationSummary[]
  active_id?: string | null
  deleted?: string
  session_id: string | null
  messages: AssistantMessage[]
  status: AssistantRunStatus
  reply?: string
  error?: string
  /** input-required 时的待处理项（如 ['approval']） */
  pending_input?: string[]
  /** 当前等待用户在工坊内回答的问题批次 */
  pending_questions?: AssistantPendingQuestion[]
  /** 容错：部分实现可能随响应附带 running / dsh */
  running?: boolean
  dsh?: AssistantDshInfo
  [key: string]: unknown
}

export interface AssistantCancelResponse {
  cancelled: boolean
  /** 后端 cancel 同时返回最新会话快照（部分实现可能省略） */
  session_id?: string | null
  messages?: AssistantMessage[]
  running?: boolean
  status?: AssistantRunStatus
  reply?: string
  error?: string | null
  pending_input?: string[]
  dsh?: AssistantDshInfo
  [key: string]: unknown
}

export interface AssistantResetResponse {
  session_id: null
  messages: AssistantMessage[]
}

/** DSH 侧会话摘要（用于「DSH 历史」导入/同步）。 */
export interface AssistantDshSession {
  session_id: string
  title: string
  updated_at?: string | null
  updated_at_ms?: number
  running?: boolean
  blank?: boolean
  cwd?: string
  origin?: string | null
  /** 是否已关联到某个工坊 AI 会话 */
  linked?: boolean
  linked_conversation_id?: string | null
  linked_conversation_title?: string | null
  is_current_session?: boolean
}

export interface AssistantDshSessionsResponse {
  sessions: AssistantDshSession[]
  total: number
  current_session_id?: string | null
  current_conversation_id?: string | null
}

export interface AssistantSyncStats {
  turns?: number
  dsh_messages?: number
  previous_messages?: number
  imported?: number
  dropped?: number
  empty?: boolean
  running?: boolean
  pending_input?: string[]
  has_more?: boolean
  records_count?: number
  session_id?: string
  title?: string
  skipped?: string
  reused?: boolean
  [key: string]: unknown
}

export interface AssistantSyncResponse extends AssistantTurnResponse {
  sync?: AssistantSyncStats
  reused?: boolean
  conversations?: AssistantConversationSummary[]
  active_id?: string | null
}

/** DSH Web GUI 默认地址（未配置 origin/url 时的兜底）。 */
export const DEFAULT_DSH_URL = 'http://127.0.0.1:50747'

/**
 * 计算「在 DSH 中打开」的外链：优先 `origin`（Web GUI），其次 `url`，最后默认 50747。
 */
export function assistantDshUrl(dsh?: AssistantDshInfo | null): string {
  const origin = typeof dsh?.origin === 'string' ? dsh.origin.trim() : ''
  if (origin) return origin
  const url = typeof dsh?.url === 'string' ? dsh.url.trim() : ''
  if (url) return url
  return DEFAULT_DSH_URL
}

/** 连接 / 会话状态（页面加载与「刷新连接」时调用）。 */
export async function getAssistantStatus(): Promise<AssistantStatus> {
  return apiRequest<AssistantStatus>('/api/assistant/status', { timeoutMs: 15000 })
}

/**
 * 当前会话全量消息 + running + dsh 状态。
 *
 * 默认带 `sync_dsh=1`：后端会尝试从 DSH 会话拉取完整历史（含用户在 DSH 桌面端
 * 直接发送的消息与回复）并合并到工坊会话；DSH 离线或当前回合运行中时自动跳过，
 * 不影响普通读取。
 */
export async function getAssistantMessages(syncDsh = true): Promise<AssistantMessagesResponse> {
  return apiRequest<AssistantMessagesResponse>('/api/assistant/messages', {
    query: syncDsh ? { sync_dsh: '1' } : undefined,
    timeoutMs: 20000,
  })
}

/** 列出 DSH 侧可见会话（含标题、运行状态、是否已关联工坊会话）。 */
export async function listAssistantDshSessions(): Promise<AssistantDshSessionsResponse> {
  return apiRequest<AssistantDshSessionsResponse>('/api/assistant/dsh/sessions', { timeoutMs: 20000 })
}

/** 把当前会话关联的 DSH 会话历史同步进工坊会话（重建消息，含 DSH 侧消息）。 */
export async function syncAssistantDsh(payload: {
  conversation_id?: string
  session_id?: string
  max_messages?: number
} = {}): Promise<AssistantSyncResponse> {
  return apiRequest<AssistantSyncResponse>('/api/assistant/sync', {
    method: 'POST',
    body: payload,
    timeoutMs: 30000,
  })
}

/** 打开/导入一个 DSH 会话：已关联则复用并同步，否则新建工坊会话并导入历史。 */
export async function importAssistantDshConversation(
  session_id: string,
  max_messages?: number,
): Promise<AssistantSyncResponse> {
  return apiRequest<AssistantSyncResponse>('/api/assistant/conversations/import-dsh', {
    method: 'POST',
    body: { session_id, ...(max_messages ? { max_messages } : {}) },
    timeoutMs: 30000,
  })
}

/**
 * 程序性连接自检：工坊 + 心跳 + 收件箱双向探针。
 * 只做程序性检查，不调用 AI、不创建会话或对话历史。
 */
export async function checkHealth(): Promise<HealthCheckData> {
  return apiRequest<HealthCheckData>('/api/health/check', {
    method: 'POST',
    body: {},
    timeoutMs: 12000,
  })
}

/** 当前助手的历史会话列表（不含完整消息）。 */
export async function getAssistantConversations(): Promise<AssistantConversationsResponse> {
  return apiRequest<AssistantConversationsResponse>('/api/assistant/conversations', { timeoutMs: 15000 })
}

/** 新建一个会话并设为当前；旧会话保留。 */
export async function createAssistantConversation(title?: string): Promise<AssistantTurnResponse> {
  return apiRequest<AssistantTurnResponse>('/api/assistant/conversations', {
    method: 'POST',
    body: title ? { title } : {},
    timeoutMs: 15000,
  })
}

/** 切换到指定会话并返回它的消息；默认顺带同步该会话的 DSH 历史。 */
export async function selectAssistantConversation(
  conversation_id: string,
  syncDsh = true,
): Promise<AssistantTurnResponse> {
  return apiRequest<AssistantTurnResponse>(`/api/assistant/conversations/${encodeURIComponent(conversation_id)}/select`, {
    method: 'POST',
    body: {},
    query: syncDsh ? { sync_dsh: '1' } : undefined,
    timeoutMs: 20000,
  })
}

/** 删除一个会话；若删的是当前会话，会返回新的当前会话。 */
export async function deleteAssistantConversation(conversation_id: string): Promise<AssistantTurnResponse> {
  return apiRequest<AssistantTurnResponse>(`/api/assistant/conversations/${encodeURIComponent(conversation_id)}`, {
    method: 'DELETE',
    timeoutMs: 15000,
  })
}

/**
 * 发送一条消息。
 * 页面使用 `wait_ms: 0` 立即拿到当前状态（通常为 running + 占位消息），随后按 2s 轮询 /poll。
 */
export async function sendAssistantChat(payload: AssistantChatRequest): Promise<AssistantTurnResponse> {
  return apiRequest<AssistantTurnResponse>('/api/assistant/chat', {
    method: 'POST',
    body: payload,
    timeoutMs: 60000,
  })
}

/** 轮询会话状态与全量消息；`wait_ms: 0` 立即返回。页面遇到瞬时超时会自动重试。 */
export async function pollAssistant(payload: AssistantPollRequest = {}): Promise<AssistantTurnResponse> {
  return apiRequest<AssistantTurnResponse>('/api/assistant/poll', {
    method: 'POST',
    body: payload,
    timeoutMs: 60000,
  })
}

/** 回答工坊内显示的 ask_user_question 批次；成功后返回最新回合状态。 */
export async function answerAssistantQuestion(
  payload: AssistantQuestionAnswerRequest,
): Promise<AssistantTurnResponse> {
  return apiRequest<AssistantTurnResponse>('/api/assistant/questions/answer', {
    method: 'POST',
    body: payload,
    timeoutMs: 15000,
  })
}

/** 请求停止当前运行中的助手任务。 */
export async function cancelAssistant(conversation_id?: string): Promise<AssistantCancelResponse> {
  return apiRequest<AssistantCancelResponse>('/api/assistant/cancel', {
    method: 'POST',
    body: conversation_id ? { conversation_id } : {},
    timeoutMs: 15000,
  })
}

/** 助手模型引用：provider + model，可带 reasoningEffort。 */
export interface AssistantModelRef {
  provider: string
  model: string
  reasoningEffort?: string | null
}

/** DSH 模型目录中的一项。 */
export interface AssistantReasoningEffort {
  id: string
  name?: string | null
  description?: string | null
}

export interface AssistantModelReasoning {
  efforts: AssistantReasoningEffort[]
  defaultEffort?: string | null
}

export interface AssistantModelOption {
  provider: string
  model: string
  name?: string | null
  description?: string | null
  provider_name?: string | null
  reasoningEffort?: string | null
  /** DSH resolveModelInfo 返回的思考深度范围。 */
  reasoning?: AssistantModelReasoning | null
}

/** /api/assistant/models 里的 DSH 连接状态。 */
export interface AssistantModelDshInfo {
  connected: boolean
  version?: string | null
  error?: string | null
}

/** `GET /api/assistant/models` 响应。 */
export interface AssistantModelsResponse {
  models: AssistantModelOption[]
  default_model: AssistantModelRef | null
  selected_model: AssistantModelRef | null
  dsh: AssistantModelDshInfo
  [key: string]: unknown
}

/** `PUT/DELETE /api/assistant/model` 响应（`selected_model` 为准，其余字段容错）。 */
export interface AssistantModelUpdateResponse {
  selected_model: AssistantModelRef | null
  default_model?: AssistantModelRef | null
  models?: AssistantModelOption[]
  dsh?: AssistantModelDshInfo
  [key: string]: unknown
}

/** 读取 DSH 提供的助手模型目录、默认模型与当前选择。 */
export async function getAssistantModels(): Promise<AssistantModelsResponse> {
  return apiRequest<AssistantModelsResponse>('/api/assistant/models', { timeoutMs: 15000 })
}

/** 选择助手模型（下一条消息 / 新对话生效）。 */
export async function setAssistantModel(payload: AssistantModelRef): Promise<AssistantModelUpdateResponse> {
  return apiRequest<AssistantModelUpdateResponse>('/api/assistant/model', {
    method: 'PUT',
    body: payload,
    timeoutMs: 15000,
  })
}

/** 清除手动选择，恢复跟随 DSH 默认模型。 */
export async function clearAssistantModel(): Promise<AssistantModelUpdateResponse> {
  return apiRequest<AssistantModelUpdateResponse>('/api/assistant/model', {
    method: 'DELETE',
    timeoutMs: 15000,
  })
}

/** 重置当前会话（新对话）：后端返回空 session 与空消息。 */
export async function resetAssistant(): Promise<AssistantResetResponse> {
  return apiRequest<AssistantResetResponse>('/api/assistant/reset', {
    method: 'POST',
    body: {},
    timeoutMs: 15000,
  })
}
