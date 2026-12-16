import type { ModuleLogger, RootLogger } from '@stagewise/logger';

import type { Drain, DrainOutcome } from '@/drain';
import type { UpdateManager, UpdateState } from '@/self-update';

/** Busy time after which a drain gives up and the restart proceeds anyway. */
export const AUTO_UPDATE_DRAIN_TIMEOUT_MS = 10 * 60_000;

export interface AutoUpdateDependencies {
  logging: RootLogger;
  updateManager: Pick<
    UpdateManager,
    'getState' | 'subscribe' | 'install' | 'installBlocker'
  >;
  drain: Pick<Drain, 'drain'>;
  /** Busy time budget. Time spent in a realtime call does not count. */
  drainTimeoutMs?: number;
}

export interface AutoUpdate {
  /** Installs every offered update in the background. Idempotent. */
  start(): void;
  /** Stops reacting to update offers. Does not abort a running drain. */
  close(): void;
  /**
   * Drains the agent with the update budget. Call right before the restart.
   * Repeated calls share one drain.
   */
  drainForRestart(): Promise<DrainOutcome>;
}

interface AutoUpdateModuleDependencies
  extends Omit<AutoUpdateDependencies, 'logging'> {
  logger: ModuleLogger;
}

class AutoUpdateModule implements AutoUpdate {
  private unsubscribe: (() => void) | undefined;
  private drainPromise: Promise<DrainOutcome> | undefined;
  private lastStatus: UpdateState['status'] | undefined;

  constructor(private readonly deps: AutoUpdateModuleDependencies) {}

  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.deps.updateManager.subscribe((state) =>
      this.handleState(state),
    );
    this.handleState(this.deps.updateManager.getState());
  }

  close(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  drainForRestart(): Promise<DrainOutcome> {
    this.drainPromise ??= this.deps.drain.drain({
      reason: 'update',
      timeoutMs: this.deps.drainTimeoutMs ?? AUTO_UPDATE_DRAIN_TIMEOUT_MS,
      // No outside deadline: a live call may finish before the restart.
      pauseWhileCalling: true,
    });
    return this.drainPromise;
  }

  private handleState(state: UpdateState): void {
    // Logged on the transition so installs the manager resumes by itself, for
    // example after a call ends, are announced too.
    if (state.status === 'installing' && this.lastStatus !== 'installing') {
      this.deps.logger.info(
        { event: 'auto_update.install_started', version: state.version },
        'Installing update automatically',
      );
    }
    this.lastStatus = state.status;
    // A failed install is retried when the next periodic check re-offers
    // the release, so only `available` triggers an install.
    if (state.status !== 'available') return;
    const blocker = this.deps.updateManager.installBlocker();
    // Every periodic check re-offers the release. While the manager holds
    // installs back (live call, full-disk backoff) that is not news.
    if (blocker) {
      this.deps.logger.debug(
        {
          event: 'auto_update.install_blocked',
          reason: blocker.reason,
          message: blocker.message,
          version: state.version,
        },
        'Automatic update install is on hold',
      );
    }
    void this.deps.updateManager.install({ automatic: true });
  }
}

export function createAutoUpdate(deps: AutoUpdateDependencies): AutoUpdate {
  const { logging, ...rest } = deps;
  return new AutoUpdateModule({
    ...rest,
    logger: logging.child({
      name: 'auto-update',
      bindings: { module: 'auto-update' },
    }),
  });
}
