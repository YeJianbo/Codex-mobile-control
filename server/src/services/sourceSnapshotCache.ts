export type SourceReadStatus = "fresh" | "refreshing" | "stale" | "unavailable";

export type SourceState = {
  status: SourceReadStatus;
  updatedAt?: number;
  error?: string;
};

export type BoundedSourceResult<T> = {
  value: T;
  status: SourceReadStatus;
  updatedAt?: number;
  error?: string;
};

type CacheSlot<T> = {
  value?: T;
  updatedAt: number;
  error?: string;
  inflight?: Promise<void>;
  coldSince?: number;
  lastAttemptAt: number;
};

/**
 * Singleflight bounded source cache: slow sources fall back to their last known
 * snapshot or cold empty state within `budgetMs`, while the background refresh
 * finishes asynchronously for subsequent requests.
 */
export class BoundedSourceCache<T = unknown> {
  private readonly slots = new Map<string, CacheSlot<T>>();

  peek(key: string): { value: T; updatedAt: number } | undefined {
    const slot = this.slots.get(key);
    return slot?.value !== undefined ? { value: slot.value, updatedAt: slot.updatedAt } : undefined;
  }

  state(key: string): SourceState {
    const slot = this.slots.get(key);
    if (!slot) return { status: "refreshing" };
    if (slot.inflight) {
      return {
        status: slot.value !== undefined ? "stale" : "refreshing",
        ...(slot.updatedAt ? { updatedAt: slot.updatedAt } : {}),
        ...(slot.error ? { error: slot.error } : {}),
      };
    }
    if (slot.error) {
      return {
        status: slot.value !== undefined ? "stale" : "unavailable",
        ...(slot.updatedAt ? { updatedAt: slot.updatedAt } : {}),
        error: slot.error,
      };
    }
    return {
      status: slot.value !== undefined ? "fresh" : "refreshing",
      ...(slot.updatedAt ? { updatedAt: slot.updatedAt } : {}),
    };
  }

  async read<V extends T>(
    key: string,
    loader: () => Promise<V>,
    options: {
      fallbackEmpty: V;
      budgetMs?: number;
      ttlMs?: number;
      force?: boolean;
      waitForFresh?: boolean;
      /** Return true when the refreshed value is structurally identical to the
       * cached one. Keeping the old reference (and skipping onSettled) stops a
       * periodic poll from waking every client and rebuilding the merged list. */
      reuse?: (previous: T, next: V) => boolean;
      onSettled?: (value: V) => void;
    },
  ): Promise<BoundedSourceResult<V>> {
    const budgetMs = options.budgetMs ?? 350;
    const ttlMs = options.ttlMs ?? 0;
    let slot = this.slots.get(key) as CacheSlot<V> | undefined;
    if (!slot) {
      slot = { updatedAt: 0, lastAttemptAt: 0 };
      this.slots.set(key, slot);
    }

    const now = Date.now();
    if (!options.force && !slot.inflight && ttlMs > 0) {
      if (slot.error === undefined && slot.value !== undefined && now - slot.updatedAt < ttlMs) {
        return { value: slot.value, status: "fresh", updatedAt: slot.updatedAt };
      }
      if (slot.error !== undefined && now - slot.lastAttemptAt < ttlMs) {
        return slot.value !== undefined
          ? { value: slot.value, status: "stale", updatedAt: slot.updatedAt, error: slot.error }
          : { value: options.fallbackEmpty, status: "unavailable", error: slot.error };
      }
    }

    if (!slot.inflight) {
      slot.lastAttemptAt = now;
      // Cold reads share one deadline: waves arriving while the first loader
      // is still running must race the REMAINING budget, not start a full one
      // of their own — stacked budgets made slow-source cold starts P95 over
      // target even though every wave was waiting on the same loader.
      slot.coldSince = slot.value === undefined ? now : undefined;
      const run = Promise.resolve()
        .then(loader)
        .then(
          (value) => {
            const previous = slot!.value;
            const unchanged = previous !== undefined && options.reuse?.(previous, value) === true;
            if (!unchanged) slot!.value = value;
            // Keep the TTL anchored to this successful probe; otherwise an
            // unchanged source would look expired and re-run its loader on
            // every sidebar poll.
            slot!.updatedAt = Date.now();
            slot!.error = undefined;
            if (!unchanged) options.onSettled?.(value);
          },
          (reason) => {
            slot!.error = reason instanceof Error ? reason.message : String(reason);
          },
        )
        .finally(() => {
          if (slot!.inflight === run) {
            slot!.inflight = undefined;
            slot!.coldSince = undefined;
          }
        });
      slot.inflight = run;
    }

    // Stale-while-revalidate. A sidebar poll used to wait up to budgetMs for
    // every source whose 2s TTL had expired, so a warm cache still cost ~800ms
    // (two sequential stages) per request. Once a source has any snapshot, hand
    // it back immediately and let the refresh land in the background; the
    // source's onSettled callback publishes thread.read-state.changed for the
    // clients that need the new rows. Cold reads still wait for the budget.
    if (!options.force && !options.waitForFresh && ttlMs > 0 && slot.value !== undefined) {
      return {
        value: slot.value,
        status: "stale",
        updatedAt: slot.updatedAt,
        ...(slot.error ? { error: slot.error } : {}),
      };
    }

    const pending = slot.inflight;
    let timedOut = false;
    const remaining = slot.coldSince === undefined
      ? budgetMs
      : Math.max(1, budgetMs - (Date.now() - slot.coldSince));
    let timer:NodeJS.Timeout|undefined;
    try{
      await Promise.race([
        pending,
        new Promise<void>((resolve)=>{
          timer=setTimeout(()=>{timedOut=true;resolve();},remaining);
          timer.unref?.();
        }),
      ]);
    }finally{
      if(timer)clearTimeout(timer);
    }

    if (!timedOut && slot.error === undefined && slot.value !== undefined) {
      return { value: slot.value, status: "fresh", updatedAt: slot.updatedAt };
    }
    if (slot.value !== undefined) {
      return {
        value: slot.value,
        status: "stale",
        updatedAt: slot.updatedAt,
        ...(slot.error ? { error: slot.error } : {}),
      };
    }
    if (timedOut && slot.error === undefined && slot.value === undefined) {
      return { value: options.fallbackEmpty, status: "refreshing" };
    }
    return {
      value: options.fallbackEmpty,
      status: "unavailable",
      ...(slot.error ? { error: slot.error } : {}),
    };
  }

  clear(key?: string): void {
    if (key !== undefined) this.slots.delete(key);
    else this.slots.clear();
  }
}
