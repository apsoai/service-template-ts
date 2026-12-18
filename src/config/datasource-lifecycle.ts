import { AsyncLocalStorage } from 'async_hooks';

export interface DestroyableDataSource {
  isInitialized: boolean;
  destroy(): Promise<unknown>;
  driver?: {
    disconnect?: () => Promise<unknown>;
  };
}

interface TrackedDataSourceEntry {
  dataSource: DestroyableDataSource;
  initPromise: Promise<unknown>;
  initSettled: boolean;
  destroyPromise?: Promise<void>;
}

interface BootstrapScope {
  aborted: boolean;
  entries: TrackedDataSourceEntry[];
}

const bootstrapScopeStorage = new AsyncLocalStorage<BootstrapScope>();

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
      // Boot succeeded: release references to tracked DataSources; the live
      // NestApplication owns their lifecycle from here on.
      scope.entries.length = 0;
      return result;
    } catch (error) {
      scope.aborted = true;
      const tracked = scope.entries.splice(0, scope.entries.length);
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
>(dataSource: T): Promise<T> {
  const scope = bootstrapScopeStorage.getStore();
  if (scope?.aborted) {
    throw new Error('Bootstrap aborted before DataSource initialization');
  }

  const initPromise = dataSource.initialize();
  const entry: TrackedDataSourceEntry | undefined = scope
    ? { dataSource, initPromise, initSettled: false }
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
      await destroyEntryOnce(entry);
      if (scope) {
        const idx = scope.entries.indexOf(entry);
        if (idx !== -1) {
          scope.entries.splice(idx, 1);
        }
      }
    } else {
      await cleanupFailedDataSource(dataSource);
    }
    throw error;
  }

  if (entry) {
    entry.initSettled = true;
  }

  if (scope?.aborted && entry) {
    await destroyEntryOnce(entry);
    throw new Error('Bootstrap aborted during DataSource initialization');
  }

  return initialized;
}
