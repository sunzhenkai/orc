import { AsyncLocalStorage } from 'node:async_hooks';

interface SemaphoreWaiter {
  readonly grant: () => void;
  readonly abort: (err: Error) => void;
  readonly signal?: AbortSignal;
  onAbort?: () => void;
}

export interface SemaphorePermit {
  /** Whether this permit currently holds an active concurrency slot. */
  readonly held: boolean;
  /** Release the currently held permit (idempotent). */
  release(): void;
  /**
   * Temporarily releases the currently held permit while `fn` runs (for example,
   * while awaiting interactive human approval), then re-acquires a permit before
   * returning or rethrowing. Strictly preserves permit counts across normal return,
   * thrown errors, and AbortSignal cancellation during re-acquire.
   */
  yieldDuring<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T>;
}

class ManagedSemaphorePermit implements SemaphorePermit {
  private releaseFn: (() => void) | null;
  private closed = false;
  private activeYields = 0;
  private reacquirePromise: Promise<void> | null = null;

  constructor(
    private readonly semaphore: ConcurrencySemaphore,
    initialRelease: () => void,
  ) {
    this.releaseFn = initialRelease;
  }

  get held(): boolean {
    return !this.closed && this.releaseFn !== null;
  }

  release(): void {
    this.closed = true;
    const rel = this.releaseFn;
    if (rel) {
      this.releaseFn = null;
      rel();
    }
  }

  async yieldDuring<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (this.closed) {
      throw new Error('Cannot yield a released concurrency permit.');
    }
    if (signal?.aborted) {
      throw new Error('Operation cancelled while waiting for concurrency slot.');
    }

    // Serialize entry after any in-flight re-acquire from a preceding yield wave.
    while (this.reacquirePromise) {
      await this.reacquirePromise.catch(() => {});
      if (this.closed) {
        throw new Error('Cannot yield a released concurrency permit.');
      }
      if (signal?.aborted) {
        throw new Error('Operation cancelled while waiting for concurrency slot.');
      }
    }

    if (this.activeYields === 0) {
      if (!this.releaseFn) {
        // Permit was already lost on an earlier aborted re-acquire; do not release another slot.
        return await fn();
      }
      const rel = this.releaseFn;
      this.releaseFn = null;
      this.activeYields = 1;
      rel();
    } else {
      // A sibling/enclosing yieldDuring already released the slot; join its active yield wave.
      this.activeYields += 1;
    }

    let value: T | undefined;
    let hasFnError = false;
    let fnError: unknown;
    try {
      value = await fn();
    } catch (err) {
      hasFnError = true;
      fnError = err;
    }

    this.activeYields -= 1;

    if (this.closed || this.activeYields > 0) {
      // Either outer permit closed or sibling yields are still active; keep slot released.
      if (hasFnError) throw fnError;
      return value as T;
    }

    // Last active yield in this wave exited: serialize single re-acquire back onto this permit.
    const reacquire = (async () => {
      const reacquired = await this.semaphore.acquire(signal);
      if (this.closed) {
        reacquired();
      } else {
        this.releaseFn = reacquired;
      }
    })();
    this.reacquirePromise = reacquire;
    try {
      await reacquire;
    } catch (reacquireErr) {
      if (hasFnError) throw fnError;
      throw reacquireErr;
    } finally {
      if (this.reacquirePromise === reacquire) {
        this.reacquirePromise = null;
      }
    }

    if (hasFnError) throw fnError;
    return value as T;
  }
}

/**
 * Lightweight FIFO concurrency semaphore with AbortSignal-aware queueing.
 * Transfers released permits directly to the next waiter without race windows,
 * and cleans up aborted waiters without leaking active permit counts.
 */
export class ConcurrencySemaphore {
  private active = 0;
  private readonly waiters: SemaphoreWaiter[] = [];
  private readonly permitStorage = new AsyncLocalStorage<ManagedSemaphorePermit>();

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

  async acquirePermit(signal?: AbortSignal): Promise<SemaphorePermit> {
    const release = await this.acquire(signal);
    return new ManagedSemaphorePermit(this, release);
  }

  async run<T>(fn: (permit: SemaphorePermit) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const permit = new ManagedSemaphorePermit(this, await this.acquire(signal));
    try {
      return await this.permitStorage.run(permit, () => fn(permit));
    } finally {
      permit.release();
    }
  }

  /**
   * Temporarily releases the active concurrency permit while `fn` runs, then re-acquires
   * before returning or rethrowing. Must be called inside `run(...)` (or directly on a
   * `SemaphorePermit` from `acquirePermit()`) so permit counts remain strictly conserved.
   */
  async yieldDuring<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const currentPermit = this.permitStorage.getStore();
    if (!currentPermit) {
      throw new Error(
        'yieldDuring() must be called inside run() or via SemaphorePermit.yieldDuring().',
      );
    }
    return currentPermit.yieldDuring(fn, signal);
  }

  private releaseOne(): void {
    const next = this.waiters.shift();
    if (next) {
      next.grant();
    } else {
      this.active = Math.max(0, this.active - 1);
    }
  }

  private createRelease(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseOne();
    };
  }
}
