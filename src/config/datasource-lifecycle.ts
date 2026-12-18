import { AsyncLocalStorage } from 'async_hooks';

export interface DestroyableDataSource {
  isInitialized: boolean;
  destroy(): Promise<unknown>;
  driver?: {
    disconnect?: () => Promise<unknown>;
    postgres?: {
      Pool?: {
        name?: string;
      };
    };
  };
  options?: {
    driver?: {
      Pool?: {
        name?: string;
      };
    };
  };
}

export interface TrackedDataSourceOptions {
  /**
   * True when the underlying driver shares a single process-wide connection/DB
   * instance across DataSource instances (e.g. `typeorm-pglite`'s
   * `PGliteInstance` singleton). Operations on a shared singleton are
   * serialized so an aborted attempt's in-flight `initialize()` or teardown
   * cannot overwrite or close a retry's live singleton instance.
   */
  sharedSingleton?: boolean;
}

interface SharedSingletonOwner {
  dataSource: DestroyableDataSource;
  pending: boolean;
  succeeded: boolean;
}

interface TrackedDataSourceEntry {
  dataSource: DestroyableDataSource;
  initPromise: Promise<unknown>;
  initSettled: boolean;
  destroyPromise?: Promise<void>;
  sharedOwner?: SharedSingletonOwner;
}

interface BootstrapScope {
  aborted: boolean;
  entries: TrackedDataSourceEntry[];
}

const bootstrapScopeStorage = new AsyncLocalStorage<BootstrapScope>();
const activeSharedSingletons = new Set<SharedSingletonOwner>();
const inFlightSharedSingletonOps = new Set<Promise<unknown>>();

function trackSharedSingletonOp<T>(run: Promise<T>): Promise<T> {
  inFlightSharedSingletonOps.add(run);
  void run.then(
    () => {
      inFlightSharedSingletonOps.delete(run);
    },
    () => {
      inFlightSharedSingletonOps.delete(run);
    },
  );
  return run;
}

function isSharedPgliteDataSource(dataSource: DestroyableDataSource): boolean {
  const poolCtor =
    dataSource.options?.driver?.Pool ?? dataSource.driver?.postgres?.Pool;
  return poolCtor?.name === 'PGlitePool';
}

function hasOtherActiveSharedSingleton(
  exclude?: SharedSingletonOwner,
): boolean {
  let hasActive = false;
  for (const owner of activeSharedSingletons) {
    if (owner === exclude) {
      continue;
    }
    const stillActive =
      owner.pending || (owner.succeeded && owner.dataSource.isInitialized);
    if (stillActive) {
      hasActive = true;
    } else {
      activeSharedSingletons.delete(owner);
    }
  }
  return hasActive;
}

function releaseSharedOwner(owner?: SharedSingletonOwner): void {
  if (!owner) {
    return;
  }
  owner.pending = false;
  owner.succeeded = false;
  activeSharedSingletons.delete(owner);
}

function guardSharedSingletonTeardown(
  dataSource: DestroyableDataSource,
  sharedOwner?: SharedSingletonOwner,
): void {
  let destroying = false;
  const originalDestroy = dataSource.destroy.bind(dataSource);
  dataSource.destroy = async () => {
    if (hasOtherActiveSharedSingleton(sharedOwner)) {
      try {
        dataSource.isInitialized = false;
      } catch {
        // Ignore if isInitialized is read-only.
      }
      return dataSource;
    }
    releaseSharedOwner(sharedOwner);
    destroying = true;
    try {
      return await trackSharedSingletonOp(originalDestroy());
    } finally {
      destroying = false;
    }
  };

  if (typeof dataSource.driver?.disconnect === 'function') {
    const driver = dataSource.driver;
    const originalDisconnect = driver.disconnect.bind(driver);
    driver.disconnect = async () => {
      if (!destroying && hasOtherActiveSharedSingleton(sharedOwner)) {
        return;
      }
      releaseSharedOwner(sharedOwner);
      return trackSharedSingletonOp(originalDisconnect());
    };
  }
}

async function cleanupFailedDataSource(
  dataSource: DestroyableDataSource,
): Promise<void> {
  if (dataSource.isInitialized) {
    try {
      await dataSource.destroy();
    } catch {
      // Best-effort cleanup; preserve the original initialization error.
    }
  } else if (typeof dataSource.driver?.disconnect === 'function') {
    try {
      await dataSource.driver.disconnect();
    } catch {
      // Best-effort cleanup; driver may not have opened a pool yet.
    }
  }
}

async function destroyEntryOnce(entry: TrackedDataSourceEntry): Promise<void> {
  if (!entry.destroyPromise) {
    entry.destroyPromise = (async () => {
      let initFailed = false;
      try {
        await entry.initPromise;
      } catch {
        initFailed = true;
      }
      if (
        entry.sharedOwner &&
        hasOtherActiveSharedSingleton(entry.sharedOwner)
      ) {
        // Another active/live attempt owns the shared singleton (e.g. PGlite);
        // do not tear down its database when this stale attempt settles.
        return;
      }
      if (initFailed) {
        await cleanupFailedDataSource(entry.dataSource);
      } else if (entry.dataSource.isInitialized) {
        try {
          await entry.dataSource.destroy();
        } catch {
          // Best-effort cleanup; preserve the original initialization error.
        }
      }
    })();
  }
  await entry.destroyPromise;
}

/**
 * Runs a bootstrap attempt inside an isolated scope that tracks any TypeORM
 * DataSources initialized during `NestFactory.create()` / `nestApp.init()`.
 *
 * If the callback throws before `nestApp` is assigned (for example, a provider
 * throws inside `NestFactory.create()` after TypeORM has already connected, or
 * a startup query fails inside `dataSource.initialize()` after the driver
 * opened its pool), already-settled DataSources in this scope are destroyed or
 * disconnected before rethrowing. Any still-pending `initialize()` is detached
 * for immediate cleanup upon settlement so a stalled DB connect cannot hang
 * `bootstrap()` or block retries.
 */
export async function runWithDataSourceCleanup<T>(
  fn: () => Promise<T>,
): Promise<T> {
  const scope: BootstrapScope = {
    aborted: false,
    entries: [],
  };

  return bootstrapScopeStorage.run(scope, async () => {
    try {
      const result = await fn();
      // Boot succeeded: transfer any shared-singleton entries to live state
      // and release scope references so NestApplication owns their lifecycle.
      for (const entry of scope.entries) {
        if (entry.sharedOwner) {
          entry.sharedOwner.pending = false;
          entry.sharedOwner.succeeded = true;
        }
      }
      scope.entries.length = 0;
      return result;
    } catch (error) {
      scope.aborted = true;
      const tracked = scope.entries.splice(0, scope.entries.length);
      for (const entry of tracked) {
        releaseSharedOwner(entry.sharedOwner);
      }
      for (const entry of tracked) {
        if (entry.initSettled) {
          await destroyEntryOnce(entry);
        } else {
          // Do not block rethrowing on an unbounded in-flight DB connect;
          // clean up automatically as soon as it settles.
          void entry.initPromise.then(
            () => destroyEntryOnce(entry),
            () => destroyEntryOnce(entry),
          );
        }
      }
      throw error;
    }
  });
}

export function isBootstrapAborted(): boolean {
  return bootstrapScopeStorage.getStore()?.aborted === true;
}

/**
 * Tracks a DataSource created during an active bootstrap scope and awaits its
 * initialization. If initialization fails after opening a driver pool, or if
 * the scope is aborted before or during initialization, the DataSource is
 * destroyed or disconnected so no pool is leaked.
 */
export async function initializeTrackedDataSource<
  T extends DestroyableDataSource & { initialize(): Promise<T> },
>(dataSource: T, options?: TrackedDataSourceOptions): Promise<T> {
  const scope = bootstrapScopeStorage.getStore();
  if (scope?.aborted) {
    throw new Error('Bootstrap aborted before DataSource initialization');
  }

  const isSharedSingleton =
    options?.sharedSingleton ?? isSharedPgliteDataSource(dataSource);
  if (isSharedSingleton) {
    while (inFlightSharedSingletonOps.size > 0) {
      await Promise.allSettled(Array.from(inFlightSharedSingletonOps));
      if (scope?.aborted) {
        throw new Error('Bootstrap aborted before DataSource initialization');
      }
    }
  }

  // Zero awaits between observing inFlightSharedSingletonOps.size === 0 and
  // registering both sharedOwner and this attempt's in-flight op.
  const sharedOwner: SharedSingletonOwner | undefined =
    scope && isSharedSingleton
      ? { dataSource, pending: true, succeeded: false }
      : undefined;
  if (sharedOwner) {
    activeSharedSingletons.add(sharedOwner);
  }
  if (isSharedSingleton) {
    guardSharedSingletonTeardown(dataSource, sharedOwner);
  }

  let finishSharedOp: (() => void) | undefined;
  if (isSharedSingleton) {
    const sharedOpPromise = new Promise<void>((resolve) => {
      finishSharedOp = resolve;
    });
    trackSharedSingletonOp(sharedOpPromise);
  }

  try {
    const initPromise = dataSource.initialize();
    const entry: TrackedDataSourceEntry | undefined = scope
      ? { dataSource, initPromise, initSettled: false, sharedOwner }
      : undefined;
    if (scope && entry) {
      scope.entries.push(entry);
    }

    let initialized: T;
    try {
      initialized = await initPromise;
    } catch (error) {
      if (entry) {
        entry.initSettled = true;
        releaseSharedOwner(entry.sharedOwner);
        await destroyEntryOnce(entry);
        if (scope) {
          const idx = scope.entries.indexOf(entry);
          if (idx !== -1) {
            scope.entries.splice(idx, 1);
          }
        }
      } else if (!isSharedSingleton || !hasOtherActiveSharedSingleton()) {
        await cleanupFailedDataSource(dataSource);
      }
      throw error;
    }

    if (entry) {
      entry.initSettled = true;
    }

    if (scope?.aborted && entry) {
      releaseSharedOwner(entry.sharedOwner);
      await destroyEntryOnce(entry);
      throw new Error('Bootstrap aborted during DataSource initialization');
    }

    return initialized;
  } finally {
    finishSharedOp?.();
  }
}
