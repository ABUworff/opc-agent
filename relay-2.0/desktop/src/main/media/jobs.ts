/**
 * B7.8：媒体任务表。长任务异步启动，gen.status 轮询进度/帧数/ETA。
 * 任务只存在于当前进程；重启后旧 jobId 回 not-found（不伪造 done）。
 */
export type JobStatus = 'running' | 'done' | 'failed'

export type MediaJob = {
  id: string
  kind: string
  status: JobStatus
  done: number
  total: number
  startedAt: number
  finishedAt?: number
  asset?: string
  path?: string
  error?: string
}

const jobs = new Map<string, MediaJob>()
let seq = 0

export function createJob(kind: string, total: number): MediaJob {
  seq += 1
  const job: MediaJob = {
    id: `job_${Date.now().toString(36)}${seq.toString(36)}`,
    kind,
    status: 'running',
    done: 0,
    total,
    startedAt: Date.now()
  }
  jobs.set(job.id, job)
  return job
}

export function updateJob(id: string, patch: Partial<MediaJob>): void {
  const job = jobs.get(id)
  if (!job) return
  Object.assign(job, patch)
  if (patch.status === 'done' || patch.status === 'failed') job.finishedAt = Date.now()
}

export function getJob(id: string): MediaJob | null {
  return jobs.get(id) ?? null
}

export function failRunningJobs(reason: string): number {
  let count = 0
  for (const job of jobs.values()) {
    if (job.status !== 'running') continue
    updateJob(job.id, { status: 'failed', error: reason })
    count += 1
  }
  return count
}

export function publicJob(job: MediaJob): MediaJob & { etaMs: number | null; percent: number } {
  const elapsed = (job.finishedAt ?? Date.now()) - job.startedAt
  const percent = job.total > 0 ? Math.min(100, Math.round((job.done / job.total) * 100)) : 0
  const etaMs =
    job.status === 'running' && job.done > 0
      ? Math.round((elapsed / job.done) * Math.max(0, job.total - job.done))
      : null
  return { ...job, percent, etaMs }
}
