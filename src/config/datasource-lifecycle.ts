import { AsyncLocalStorage } from 'async_hooks';

export interface DestroyableDataSource {
  isInitialized: boolean;
  destroy(): Promise<unknown>;
}

interface TrackedDataSourceEntry {
  dataSource: DestroyableDataSource;
  initPromise: Promise<unknown>;
  destroyPromise?: Promise<void>;
}

interface BootstrapScope {
  aborted: boolean;
  entries: TrackedDataSourceEntry[];
}

const bootstrapScopeStorage = new AsyncLocalStorage<BootstrapScope>();

async function destroyEntryOnce(entry: TrackedDataSourceEntry): Promise<void> {
  if (!entry.destroyPromise) {
    entry.destroyPromise = (async () => {
      try {
        await entry.initPromise;
      } catch {
        // Ignore initialization failure; check isInitialized below.
      }
      if (entry.dataSource.isInitialized) {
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
 * throws inside `NestFactory.create()` after TypeORM has already connected),
 * every DataSource initialized within this scope is destroyed before rethrowing
 * so retries cannot leak database connection pools.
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
        await destroyEntryOnce(entry);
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
 * initialization. If the scope is aborted before or during initialization, the
 * DataSource is destroyed (or never initialized) so no pool is leaked.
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
    ? { dataSource, initPromise }
    : undefined;
  if (scope && entry) {
    scope.entries.push(entry);
  }

  let initialized: T;
  try {
    initialized = await initPromise;
  } catch (error) {
    if (scope && entry && !dataSource.isInitialized) {
      const idx = scope.entries.indexOf(entry);
      if (idx !== -1) {
        scope.entries.splice(idx, 1);
      }
    }
    throw error;
  }

  if (scope?.aborted && entry) {
    await destroyEntryOnce(entry);
    throw new Error('Bootstrap aborted during DataSource initialization');
  }

  return initialized;
}
