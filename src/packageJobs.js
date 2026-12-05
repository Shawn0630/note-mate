// Background jobs for Admin Python package installs / removes.
//
// pip can take minutes for big wheels, so an install/remove never
// blocks its HTTP request: POST creates a job and returns 202
// {jobId}; the client polls GET /api/admin/packages/jobs/:id. Jobs
// run one at a time (a simple queue — two concurrent pip runs in one
// interpreter are not safe) and live in memory only: a server restart
// drops them, and the Admin list re-reads the truth from pip anyway.
// The job's `detail` carries the last output tail for the status line.

let nextId = 1;
const jobs = new Map();
let queue = Promise.resolve();

export function createPackageJob(kind, label) {
  const job = {
    id: `pkg-${nextId++}`,
    kind, // 'install' | 'remove'
    label,
    status: 'queued', // 'queued' | 'running' | 'done' | 'failed'
    detail: '',
    error: null,
    startedAt: null,
    finishedAt: null,
  };
  jobs.set(job.id, job);
  return job;
}

/** Run `fn(job)` for the job, serialised behind the queue. `fn`
    updates job.detail as it goes and throws on failure. */
export function runPackageJob(job, fn) {
  const run = queue.then(async () => {
    job.status = 'running';
    job.startedAt = new Date().toISOString();
    try {
      await fn(job);
      job.status = 'done';
    } catch (err) {
      job.status = 'failed';
      job.error = String((err && err.message) || err).slice(0, 500);
    } finally {
      job.finishedAt = new Date().toISOString();
    }
    return job;
  });
  // The queue must never stick on a rejection.
  queue = run.catch(() => {});
  return run;
}

export function getPackageJob(id) {
  return jobs.get(id) || null;
}

/** Test hook: clear the in-memory job store. */
export function __resetPackageJobs() {
  jobs.clear();
  nextId = 1;
  queue = Promise.resolve();
}
