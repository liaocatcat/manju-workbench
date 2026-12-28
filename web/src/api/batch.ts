import { apiRequest } from './client'

/** Shared batch helpers used by every page's multi-select action bar. */

export interface BatchJobCancelResult {
  cancelled: number
  requested: number
  job_ids: string[]
  requested_job_ids: string[]
  skipped?: Array<{ job_id: string; status: string }>
  missing?: string[]
  errors: Array<{ job_id: string; error: string }>
}

export interface BatchJobRetryResult {
  retried: number
  job_ids: string[]
  source_job_ids?: string[]
  skipped?: Array<{ job_id: string; status: string }>
  missing?: string[]
  errors: Array<{ job_id: string; error: string }>
}

/**
 * Cancel many jobs in one request.  Pass `projectId` + `all` to cancel every
 * active job of a project, or `jobIds` for a hand-picked selection.
 */
export async function cancelJobsBatch(
  jobIds: string[],
  opts: { projectId?: string; all?: boolean; confirm?: boolean } = {},
): Promise<BatchJobCancelResult> {
  const data = await apiRequest<BatchJobCancelResult>('/batch/jobs/cancel', {
    method: 'POST',
    body: {
      job_ids: jobIds,
      project_id: opts.projectId,
      all: opts.all,
      confirm: opts.confirm ?? true,
    },
    timeoutMs: 30000,
  })
  return data ?? { cancelled: 0, requested: 0, job_ids: [], requested_job_ids: [], errors: [] }
}

/** Retry many failed/cancelled/interrupted jobs; each becomes a new queued job. */
export async function retryJobsBatch(
  jobIds: string[],
  opts: { confirm?: boolean } = {},
): Promise<BatchJobRetryResult> {
  const data = await apiRequest<BatchJobRetryResult>('/batch/jobs/retry', {
    method: 'POST',
    body: { job_ids: jobIds, confirm: opts.confirm ?? true },
    timeoutMs: 30000,
  })
  return data ?? { retried: 0, job_ids: [], errors: [] }
}

/** Retry every failed/cancelled/interrupted job (optionally one project), capped by limit. */
export async function retryAllJobsBatch(
  opts: { projectId?: string; limit?: number; confirm?: boolean } = {},
): Promise<BatchJobRetryResult> {
  const data = await apiRequest<BatchJobRetryResult>('/batch/jobs/retry', {
    method: 'POST',
    body: { all: true, project_id: opts.projectId, limit: opts.limit ?? 200, confirm: opts.confirm ?? true },
    timeoutMs: 60000,
  })
  return data ?? { retried: 0, job_ids: [], errors: [] }
}

export interface BatchRunResult<T = unknown> {
  total: number
  ok: number
  failed: number
  errors: Array<{ key: string; error: string }>
  results: T[]
}

/**
 * Run one async operation per selected item (sequentially by default).
 * Pages use this for actions that only have single-item APIs; it keeps a
 * consistent success/failure summary and never throws mid-way.
 */
export async function runBatch<T, R = unknown>(
  items: T[],
  fn: (item: T, index: number) => Promise<R>,
  opts: { keyOf?: (item: T, index: number) => string; concurrency?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<BatchRunResult<R>> {
  const keyOf = opts.keyOf ?? ((item: T, i: number) => String(item ?? i))
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 1, items.length || 1))
  const results: R[] = new Array(items.length)
  const errors: Array<{ key: string; error: string }> = []
  let cursor = 0
  let done = 0
  const worker = async () => {
    while (true) {
      const i = cursor
      cursor += 1
      if (i >= items.length) return
      try {
        results[i] = await fn(items[i], i)
      } catch (e) {
        errors.push({ key: keyOf(items[i], i), error: e instanceof Error ? e.message : String(e) })
      }
      done += 1
      opts.onProgress?.(done, items.length)
    }
  }
  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  const ok = items.length - errors.length
  return { total: items.length, ok, failed: errors.length, errors, results }
}

/** Human-readable summary for a batch run/toast. */
export function batchSummary(label: string, r: { ok: number; failed: number; errors?: Array<{ key?: string; error: string }> }): { tone: 'success' | 'warn'; text: string; detail?: string } {
  if (!r.failed) return { tone: 'success', text: `${label}：成功 ${r.ok} 项` }
  const detail = (r.errors ?? []).slice(0, 3).map((e) => `${e.key ? `${e.key}: ` : ''}${e.error}`).join('；')
  return {
    tone: 'warn',
    text: `${label}：成功 ${r.ok} 项，失败 ${r.failed} 项`,
    detail: detail || undefined,
  }
}
