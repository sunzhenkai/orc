interface SemaphoreWaiter {
  readonly grant: () => void;
  readonly abort: (err: Error) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Lightweight FIFO concurrency semaphore with AbortSignal-aware queueing.
 * Transfers released permits directly to the next waiter without race windows,
 * and cleans up aborted waiters without leaking active permit counts.
 */
export class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];

  constructor(private readonly limit: number) {
    if (!Number.isFinite(limit) || limit < 1) {
      throw new Error(`ConcurrencySemaphore limit must be >= 1, got ${limit}`);
    }
  }

  get activeCount(): number {
    return this.active;
  }

  get waitingCount(): number {
    return this.waiters.length;
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      throw new Error('Operation cancelled while waiting for concurrency slot.');
    }

    if (this.active < this.limit) {
      this.active += 1;
      return this.createRelease();
    }

    await new Promise<void>((resolve, reject) => {
      const waiter: SemaphoreWaiter = {
        grant: () => {
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
          }
          resolve();
        },
        abort: (err: Error) => {
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener('abort', waiter.onAbort);
          }
          reject(err);
        },
        ...(signal ? { signal } : {}),
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
            waiter.abort(new Error('Operation cancelled while waiting for concurrency slot.'));
          }
        };
        waiter.onAbort = onAbort;
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.waiters.push(waiter);
    });

    return this.createRelease();
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) {
        next.grant();
      } else {
        this.active = Math.max(0, this.active - 1);
      }
    };
  }
}
