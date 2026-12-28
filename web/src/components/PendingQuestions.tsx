/**
 * 工坊内的 ask_user_question 回答卡片。
 *
 * DSH 的阻塞式提问会由 dsh-manju-workbench 插件转交到工坊当前会话；用户
 * 在工坊里提交回答后，插件把答案送回仍在等待的 DSH 回合。卡片只负责展示
 * 与提交这一批问题，不直接改动会话消息（提交结果交给父组件 applyTurn）。
 */
import { useMemo, useState } from 'react'
import { errorText } from '../api/client'
import {
  answerAssistantQuestion,
  type AssistantPendingQuestion,
  type AssistantQuestionAnswerItem,
  type AssistantQuestionItem,
  type AssistantTurnResponse,
} from '../api/assistant'
import { Button } from './ui/ui'
import { Icon } from './ui/Icon'

interface PendingQuestionsProps {
  batches: AssistantPendingQuestion[]
  conversationId?: string | null
  disabled?: boolean
  compact?: boolean
  onTurn: (res: AssistantTurnResponse) => void
  onError?: (message: string) => void
}

interface Draft {
  selected: string[]
  custom: string
  skipped: boolean
}

/** 与 DSH 自身的提问 UI 保持一致：拆出推荐标记但原样提交原始选项值。 */
function parseRecommendedLabel(label: string): { label: string; recommended: boolean } {
  const suffix = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i
  return suffix.test(label)
    ? { label: label.replace(suffix, ''), recommended: true }
    : { label, recommended: false }
}

function recommendedOptions(question: AssistantQuestionItem): string[] {
  const labels = (question.options ?? []).map((option) => option.label)
  const candidates = question.multiSelect === true ? labels : labels.slice(0, 1)
  return candidates.filter((label) => parseRecommendedLabel(label).recommended)
}

function initialDrafts(questions: AssistantQuestionItem[]): Draft[] {
  return questions.map((question) => ({
    selected: recommendedOptions(question),
    custom: '',
    skipped: false,
  }))
}

function answerForDraft(question: AssistantQuestionItem, draft: Draft): AssistantQuestionAnswerItem {
  if (draft.skipped) return { id: question.id, selected: [] }
  const custom = draft.custom.trim()
  return {
    id: question.id,
    selected: custom === '' || question.multiSelect === true ? draft.selected : [],
    ...(custom === '' ? {} : { custom }),
  }
}

function answeredText(answer: AssistantQuestionAnswerItem | undefined): string {
  if (!answer) return '未回答'
  const labels = answer.selected.map(parseRecommendedLabel).map((item) => item.label)
  const custom = (answer.custom || '').trim()
  if (!labels.length && !custom) return '已跳过'
  return [labels.join('、'), custom ? `补充：${custom}` : ''].filter(Boolean).join(' · ')
}

function QuestionBatchCard({
  batch,
  conversationId,
  disabled,
  compact,
  onTurn,
  onError,
}: {
  batch: AssistantPendingQuestion
  conversationId?: string | null
  disabled?: boolean
  compact?: boolean
  onTurn: (res: AssistantTurnResponse) => void
  onError?: (message: string) => void
}) {
  const questions = batch.questions ?? []
  const [drafts, setDrafts] = useState<Draft[]>(() => initialDrafts(questions))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Active cards are keyed by batch id; if the backend re-delivers a refreshed
  // question list, make sure the draft array tracks it without discarding the
  // answers the user already typed.
  const count = Math.max(questions.length, drafts.length)

  const updateDraft = (index: number, update: (current: Draft) => Draft) => {
    setError(null)
    setDrafts((current) => current.map((item, i) => (i === index ? update(item) : item)))
  }

  const selectOption = (index: number, label: string) => {
    const question = questions[index]
    updateDraft(index, (current) => {
      if (question.multiSelect === true) {
        const selected = current.selected.includes(label)
          ? current.selected.filter((item) => item !== label)
          : [...current.selected, label]
        return { selected, custom: current.custom, skipped: false }
      }
      return { selected: [label], custom: '', skipped: false }
    })
  }

  const setCustom = (index: number, value: string) => {
    const question = questions[index]
    updateDraft(index, (current) => ({
      selected: question.multiSelect === true ? current.selected : [],
      custom: value,
      skipped: false,
    }))
  }

  const toggleSkip = (index: number) => {
    updateDraft(index, (current) => (current.skipped
      ? { ...current, skipped: false }
      : { selected: [], custom: '', skipped: true }))
  }

  const submit = async () => {
    if (busy || disabled) return
    const missing = questions.findIndex((_, index) => {
      const draft = drafts[index]
      return !draft || (!draft.skipped && draft.selected.length === 0 && draft.custom.trim() === '')
    })
    if (missing >= 0) {
      setError(`请回答第 ${missing + 1} 题，或点「跳过此题」。`)
      return
    }
    const answers = questions.map((question, index) => answerForDraft(question, drafts[index]))
    setBusy(true)
    setError(null)
    try {
      const res = await answerAssistantQuestion({
        conversation_id: conversationId ?? undefined,
        question_id: batch.id,
        answers,
      })
      onTurn(res)
    } catch (e) {
      setBusy(false)
      const message = errorText(e)
      setError(message)
      onError?.(message)
    }
  }

  const hasRecommended = questions.some((question) => recommendedOptions(question).length > 0)
  const choiceHint = hasRecommended
    ? '带「推荐」的选项已预选，可随时更改'
    : questions.every((question) => Boolean(question.intent))
      ? '请选择一个选项后提交'
      : questions.every((question) => !question.options?.length)
        ? '可直接填写回答，或跳过此题'
        : '请选择选项或填写补充回答'

  return (
    <section
      className={`question-card${compact ? ' question-card--compact' : ''}${busy ? ' is-busy' : ''}`}
      aria-label="助手需要你回答问题"
    >
      <header className="question-card__head">
        <span className="question-card__icon" aria-hidden="true">
          <Icon name="alert" size={14} />
        </span>
        <div className="question-card__heading">
          <div className="question-card__title">助手需要你的回答</div>
          <div className="question-card__sub">
            共 {questions.length} 题 · 提交后将自动继续，无需到 DSH 中操作
          </div>
        </div>
        {batch.status === 'continued' ? (
          <span className="question-card__badge">已超时，仍可回答</span>
        ) : null}
      </header>

      {count === 0 ? (
        <div className="question-card__empty">问题内容为空。</div>
      ) : (
        questions.map((question, index) => {
          const draft = drafts[index] ?? { selected: [], custom: '', skipped: false }
          const inputName = `assistant-question-${batch.id}-${question.id}-${index}`
          // Approval / plan-review cards are decisions between fixed actions;
          // do not offer free text or skip for them.
          const constrained = Boolean(question.intent)
          return (
            <fieldset key={`${question.id}-${index}`} className={`question-item${draft.skipped ? ' is-skipped' : ''}`}>
              <legend className="question-item__head">
                <span className="question-item__header">{question.header || `问题 ${index + 1}`}</span>
                {draft.skipped ? <span className="question-item__skipped">已跳过</span> : null}
              </legend>
              <div className="question-item__text">{question.question}</div>
              {question.detail ? (
                <pre className="question-item__detail">{question.detail}</pre>
              ) : null}
              {question.options && question.options.length ? (
                <div
                  className="question-item__options"
                  role={question.multiSelect === true ? 'group' : 'radiogroup'}
                  aria-label={question.question}
                >
                  {question.options.map((option) => {
                    const display = parseRecommendedLabel(option.label)
                    const checked = draft.selected.includes(option.label)
                    return (
                      <label
                        key={option.label}
                        className={`question-option${checked ? ' is-checked' : ''}`}
                      >
                        <input
                          type={question.multiSelect === true ? 'checkbox' : 'radio'}
                          name={inputName}
                          value={option.label}
                          checked={checked}
                          disabled={busy || disabled}
                          onChange={() => selectOption(index, option.label)}
                        />
                        <span className="question-option__main">
                          <span className="question-option__label">
                            {display.label}
                            {display.recommended ? <span className="question-option__rec">推荐</span> : null}
                          </span>
                          {option.description ? (
                            <span className="question-option__desc">{option.description}</span>
                          ) : null}
                        </span>
                      </label>
                    )
                  })}
                </div>
              ) : null}
              {!constrained ? (
                <>
                  <label className="question-item__custom">
                    <span>其他 / 补充回答</span>
                    <textarea
                      className="input question-item__textarea"
                      value={draft.custom}
                      onChange={(e) => setCustom(index, e.target.value)}
                      placeholder="也可以直接输入你的回答…"
                      rows={compact ? 2 : 2}
                      disabled={busy || disabled || draft.skipped}
                      spellCheck={false}
                    />
                  </label>
                  <div className="question-item__foot">
                    <button
                      type="button"
                      className={`question-item__skipbtn${draft.skipped ? ' is-active' : ''}`}
                      onClick={() => toggleSkip(index)}
                      disabled={busy || disabled}
                    >
                      {draft.skipped ? '取消跳过' : '跳过此题'}
                    </button>
                  </div>
                </>
              ) : null}
            </fieldset>
          )
        })
      )}

      {error || batch.error ? (
        <div className="question-card__error" role="alert">
          <Icon name="alertTriangle" size={12} /> {error || batch.error}
        </div>
      ) : null}

      <footer className="question-card__foot">
        <span className="question-card__hint">{choiceHint}</span>
        <Button
          size="sm"
          variant="primary"
          iconRight="arrowRight"
          onClick={() => void submit()}
          loading={busy}
          disabled={busy || disabled || !questions.length}
        >
          {busy ? '提交中…' : '提交回答并继续'}
        </Button>
      </footer>
    </section>
  )
}

function AnsweredBatchCard({ batch, compact }: { batch: AssistantPendingQuestion; compact?: boolean }) {
  const answers = new Map((batch.answers ?? []).map((answer) => [answer.id, answer]))
  return (
    <section
      className={`question-card question-card--answered${compact ? ' question-card--compact' : ''}`}
      aria-label="已回答的问题"
    >
      <header className="question-card__head">
        <span className="question-card__icon question-card__icon--done" aria-hidden="true">
          <Icon name="check" size={14} />
        </span>
        <div className="question-card__heading">
          <div className="question-card__title">已回答</div>
          <div className="question-card__sub">答案已交给 DSH 助手</div>
        </div>
      </header>
      {batch.questions.map((question) => (
        <div key={question.id} className="question-answer">
          <div className="question-answer__q">{question.question}</div>
          <div className="question-answer__a">{answeredText(answers.get(question.id))}</div>
        </div>
      ))}
    </section>
  )
}

export function PendingQuestions({
  batches,
  conversationId,
  disabled,
  compact,
  onTurn,
  onError,
}: PendingQuestionsProps): JSX.Element | null {
  const visible = useMemo(
    () => (batches ?? []).filter((batch) => batch && Array.isArray(batch.questions) && batch.questions.length > 0),
    [batches],
  )
  const active = visible.filter((batch) => batch.status === 'pending' || batch.status === 'continued')
  const answered = visible.filter((batch) => batch.status === 'answered')
  if (!active.length && !answered.length) return null
  return (
    <div className={`pending-questions${compact ? ' pending-questions--compact' : ''}`}>
      {active.map((batch) => (
        <QuestionBatchCard
          key={batch.id}
          batch={batch}
          conversationId={conversationId}
          disabled={disabled}
          compact={compact}
          onTurn={onTurn}
          onError={onError}
        />
      ))}
      {answered.slice(-1).map((batch) => (
        <AnsweredBatchCard key={batch.id} batch={batch} compact={compact} />
      ))}
    </div>
  )
}
