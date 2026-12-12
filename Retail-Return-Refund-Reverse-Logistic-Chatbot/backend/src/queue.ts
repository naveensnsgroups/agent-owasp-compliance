/**
 * FIFO Concurrency Queue for chat graph runs.
 * - Limits simultaneous LLM/LangGraph executions to `maxConcurrent` across all users.
 * - Serializes turns within the same `threadId` so checkpoints never collide.
 * - Notifies waiting requests with their live queue position and drops cancelled/disconnected jobs.
 */
export interface QueuedJob {
  threadId: string;
  signal: AbortSignal;
  onQueued?: (position: number) => void;
  run: () => Promise<void>;
}

interface PendingEntry extends QueuedJob {
  resolve: () => void;
  reject: (err: unknown) => void;
}

export class ChatQueue {
  private readonly maxConcurrent: number;
  private readonly maxQueueSize: number;
  private activeCount = 0;
  private readonly activeThreads = new Set<string>();
  private readonly waiting: PendingEntry[] = [];

  constructor(maxConcurrent = 50, maxQueueSize = 500) {
    this.maxConcurrent = Math.max(1, maxConcurrent);
    this.maxQueueSize = Math.max(1, maxQueueSize);
  }

  get stats() {
    return { active: this.activeCount, queued: this.waiting.length };
  }

  enqueue(job: QueuedJob): Promise<void> {
    if (this.waiting.length >= this.maxQueueSize) {
      return Promise.reject(Object.assign(new Error("Chat queue is full. Please try again shortly."), { status: 503 }));
    }

    return new Promise<void>((resolve, reject) => {
      const entry: PendingEntry = { ...job, resolve, reject };

      if (job.signal.aborted) {
        resolve();
        return;
      }

      const onAbort = () => {
        const idx = this.waiting.indexOf(entry);
        if (idx >= 0) {
          this.waiting.splice(idx, 1);
          this.notifyPositions();
          resolve();
        }
      };
      job.signal.addEventListener("abort", onAbort, { once: true });

      this.waiting.push(entry);
      const pos = this.waiting.length;
      if (this.activeCount >= this.maxConcurrent || this.activeThreads.has(job.threadId)) {
        job.onQueued?.(pos);
      }
      this.drain();
    });
  }

  private notifyPositions() {
    this.waiting.forEach((item, index) => {
      if (!item.signal.aborted) {
        item.onQueued?.(index + 1);
      }
    });
  }

  private drain() {
    while (this.activeCount < this.maxConcurrent) {
      const nextIdx = this.waiting.findIndex((item) => !this.activeThreads.has(item.threadId));
      if (nextIdx < 0) break;

      const [entry] = this.waiting.splice(nextIdx, 1);
      if (entry.signal.aborted) {
        entry.resolve();
        continue;
      }

      this.activeCount += 1;
      this.activeThreads.add(entry.threadId);
      this.notifyPositions();

      void entry
        .run()
        .then(() => entry.resolve(), (err) => entry.reject(err))
        .finally(() => {
          this.activeCount -= 1;
          this.activeThreads.delete(entry.threadId);
          this.drain();
        });
    }
  }
}

export interface WebhookJob {
  jobName: string;
  url: string;
  payload: unknown;
  headers?: Record<string, string>;
  idempotencyKey?: string;
  timeoutMs?: number;
  maxAttempts?: number;
}

export interface WebhookDeliveryResult {
  ok: boolean;
  status?: number;
  data?: any;
  error?: string;
  attempts: number;
}

/**
 * Exponential-backoff retry runner with Dead-Letter Queue (`app_webhook_dlq`) persistence.
 * Retries transient network errors, HTTP 429, and HTTP 5xx; records permanent failures to DLQ.
 */
export async function executeWebhookWithRetry(
  job: WebhookJob,
  persistDlq: (entry: {
    jobName: string;
    url: string;
    idempotencyKey?: string;
    payload: unknown;
    attempts: number;
    lastStatus?: number;
    lastError?: string;
  }) => Promise<void>
): Promise<WebhookDeliveryResult> {
  const maxAttempts = Math.max(1, job.maxAttempts ?? 4);
  const timeoutMs = job.timeoutMs ?? 15_000;
  let lastStatus: number | undefined;
  let lastError: string | undefined;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(job.headers ?? {}),
        ...(job.idempotencyKey ? { "X-Idempotency-Key": job.idempotencyKey } : {}),
      };
      const res = await fetch(job.url, {
        method: "POST",
        headers,
        body: JSON.stringify(job.payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = res.status;
      if (res.ok) {
        const data = await res.json().catch(() => null);
        return { ok: true, status: res.status, data, attempts: attempt };
      }
      const errBody = await res.text().catch(() => "");
      lastError = `HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 180)}` : ""}`;
      // Do not retry client 4xx errors except 429 Too Many Requests
      if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        break;
      }
    } catch (err: any) {
      lastStatus = undefined;
      lastError = err?.message || "Network error";
    }

    if (attempt < maxAttempts) {
      const backoffMs = Math.min(8000, 750 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 250);
      await new Promise((r) => setTimeout(r, backoffMs));
    }
  }

  await persistDlq({
    jobName: job.jobName,
    url: job.url,
    idempotencyKey: job.idempotencyKey,
    payload: job.payload,
    attempts: maxAttempts,
    lastStatus,
    lastError,
  }).catch(() => {});

  return { ok: false, status: lastStatus, error: lastError, attempts: maxAttempts };
}

