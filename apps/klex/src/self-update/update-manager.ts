import { join } from 'node:path';

import { isNewerReleaseVersion, releaseManifestSchema } from '../release';
import {
  discoverManagedInstallation,
  type ManagedInstallation,
} from './discovery';
import { runImmutableInstaller } from './installer-runner';
import { readLimitedResponse } from './read-limited-response';

const REPOSITORY = 'stagewise-io/klex';
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const DEFERRED_INSTALL_POLL_MS = 15_000;
const DISK_SPACE_BACKOFF_INITIAL_MS = 30 * 60_000;
const DISK_SPACE_BACKOFF_MAX_MS = 6 * 60 * 60_000;
// Installer diagnostics for a full disk: install.sh/install.ps1's own preflight,
// tar/curl on POSIX, and the Windows I/O error text.
const DISK_SPACE_FAILURE =
  /not enough free disk space|no space left on device|ENOSPC|not enough space on the disk/i;

/**
 * Returns why an install must wait right now, for example a live realtime
 * call, or `undefined` when installing is fine.
 */
export type InstallDeferral = () => string | undefined;

export interface InstallBlocker {
  readonly reason: 'deferred' | 'disk-space';
  readonly message: string;
  /** Epoch milliseconds after which a disk-space backoff ends. */
  readonly retryAt?: number;
}

export type UpdateState =
  | { readonly status: 'idle' | 'checking' | 'up-to-date' }
  | { readonly status: 'available'; readonly version: string }
  | {
      readonly status: 'installing';
      readonly message: string;
      readonly version: string;
    }
  | {
      readonly status: 'failed';
      readonly message: string;
      readonly version?: string;
    }
  | { readonly status: 'restarting'; readonly version: string };

export interface UpdateManagerOptions {
  readonly checkIntervalMs?: number;
  /** How often a deferred install re-evaluates its deferral. */
  readonly deferredInstallPollMs?: number;
  readonly fetchImplementation?: typeof fetch;
  readonly now?: () => number;
  readonly installation: ManagedInstallation;
  readonly onRestartRequested: (
    installation: ManagedInstallation,
  ) => Promise<void> | void;
  readonly runInstaller?: typeof runImmutableInstaller;
  readonly validateInstallation?: (
    version: string,
  ) => Promise<ManagedInstallation | null>;
}

export class UpdateManager {
  readonly #options: UpdateManagerOptions;
  readonly #listeners = new Set<(state: UpdateState) => void>();
  #state: UpdateState = { status: 'idle' };
  #checkPromise: Promise<void> | undefined;
  #installController: AbortController | undefined;
  #installPromise: Promise<void> | undefined;
  #interval: NodeJS.Timeout | undefined;
  #checkController: AbortController | undefined;
  #offeredRelease:
    | { readonly gitCommit: string; readonly version: string }
    | undefined;
  #deferral: InstallDeferral | undefined;
  #deferredInstallTimer: NodeJS.Timeout | undefined;
  #diskSpaceBackoffMs = 0;
  #diskSpaceRetryAt = 0;

  constructor(options: UpdateManagerOptions) {
    this.#options = options;
  }

  /**
   * Postpones installs while `deferral` returns a reason. A deferred install
   * starts by itself once the reason clears. Pass `undefined` to remove it.
   */
  setInstallDeferral(deferral: InstallDeferral | undefined): void {
    this.#deferral = deferral;
    if (!deferral) this.#clearDeferredInstall();
  }

  /** Why `install()` would not start an install right now, if anything. */
  installBlocker(): InstallBlocker | undefined {
    const now = this.#now();
    if (now < this.#diskSpaceRetryAt) {
      return {
        reason: 'disk-space',
        message: 'Not enough free disk space for the last update attempt',
        retryAt: this.#diskSpaceRetryAt,
      };
    }
    const deferred = this.#deferral?.();
    if (deferred) return { reason: 'deferred', message: deferred };
    return undefined;
  }

  getState(): UpdateState {
    return this.#state;
  }

  subscribe(listener: (state: UpdateState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  start(): void {
    if (this.#interval) return;
    void this.check();
    this.#interval = setInterval(
      () => void this.check(),
      this.#options.checkIntervalMs ?? 4 * 60 * 60 * 1000,
    );
    this.#interval.unref();
  }

  stop(): void {
    if (this.#interval) clearInterval(this.#interval);
    this.#interval = undefined;
    this.#checkController?.abort();
    this.#clearDeferredInstall();
  }

  check(): Promise<void> {
    if (this.#checkPromise) return this.#checkPromise;
    if (this.#installPromise) return Promise.resolve();
    this.#checkPromise = this.#performCheck().finally(() => {
      this.#checkPromise = undefined;
    });
    return this.#checkPromise;
  }

  async cancelInstall(): Promise<void> {
    const install = this.#installPromise;
    if (!install) return;
    this.#installController?.abort();
    await install;
  }

  /**
   * Installs the offered release. Automatic installs honor the install
   * deferral and the full-disk backoff; an explicit request from a person
   * (the update banner) does not, since they may have just freed space.
   */
  install(options: { readonly automatic?: boolean } = {}): Promise<void> {
    if (this.#installPromise) return this.#installPromise;
    if (this.#state.status !== 'available' && this.#state.status !== 'failed') {
      return Promise.resolve();
    }
    const version = this.#state.version;
    if (!version || this.#offeredRelease?.version !== version)
      return Promise.resolve();
    if (options.automatic) {
      // A full disk stays full for a while; retrying every poll only re-runs the
      // installer against it. The next check after the backoff re-offers it.
      const blocker = this.installBlocker();
      if (blocker?.reason === 'disk-space') return Promise.resolve();
      if (blocker) {
        this.#scheduleDeferredInstall();
        return Promise.resolve();
      }
    }
    this.#clearDeferredInstall();
    this.#setState({
      status: 'installing',
      message: 'Preparing update',
      version,
    });
    this.#installPromise = this.#performInstall(version).finally(() => {
      this.#installPromise = undefined;
    });
    return this.#installPromise;
  }

  #now(): number {
    return (this.#options.now ?? Date.now)();
  }

  #scheduleDeferredInstall(): void {
    if (this.#deferredInstallTimer) return;
    this.#deferredInstallTimer = setTimeout(() => {
      this.#deferredInstallTimer = undefined;
      void this.install({ automatic: true });
    }, this.#options.deferredInstallPollMs ?? DEFERRED_INSTALL_POLL_MS);
    this.#deferredInstallTimer.unref();
  }

  #clearDeferredInstall(): void {
    if (this.#deferredInstallTimer) clearTimeout(this.#deferredInstallTimer);
    this.#deferredInstallTimer = undefined;
  }

  #recordInstallFailure(message: string): void {
    if (!DISK_SPACE_FAILURE.test(message)) return;
    this.#diskSpaceBackoffMs = Math.min(
      this.#diskSpaceBackoffMs * 2 || DISK_SPACE_BACKOFF_INITIAL_MS,
      DISK_SPACE_BACKOFF_MAX_MS,
    );
    this.#diskSpaceRetryAt = this.#now() + this.#diskSpaceBackoffMs;
  }

  #setState(state: UpdateState): void {
    this.#state = state;
    for (const listener of this.#listeners) listener(state);
  }

  async #performCheck(): Promise<void> {
    const previousOffer = this.#offeredRelease;
    if (!previousOffer) this.#setState({ status: 'checking' });
    const controller = new AbortController();
    this.#checkController = controller;
    const timeout = setTimeout(() => controller.abort(), 10_000);
    timeout.unref();
    try {
      const url = manifestUrl(this.#options.installation.channel);
      const response = await (this.#options.fetchImplementation ?? fetch)(url, {
        redirect: 'follow',
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const bytes = await readLimitedResponse(
        response,
        MAX_MANIFEST_BYTES,
        'Manifest is too large',
      );
      const manifest = releaseManifestSchema.parse(
        JSON.parse(new TextDecoder().decode(bytes)),
      );
      if (
        manifest.channel !== this.#options.installation.channel ||
        !manifest.artifacts.some(
          (artifact) => artifact.target === this.#options.installation.target,
        )
      ) {
        throw new Error('Release manifest does not match this installation');
      }
      if (
        isNewerReleaseVersion(
          manifest.version,
          this.#options.installation.version,
        )
      ) {
        this.#offeredRelease = {
          gitCommit: manifest.gitCommit,
          version: manifest.version,
        };
        this.#setState({ status: 'available', version: manifest.version });
      } else {
        this.#offeredRelease = undefined;
        this.#setState({ status: 'up-to-date' });
      }
    } catch {
      // Version checks are opportunistic. Preserve a valid existing offer when
      // a later poll fails so a temporary outage does not remove the banner.
      if (previousOffer) {
        this.#setState({ status: 'available', version: previousOffer.version });
      } else {
        this.#setState({ status: 'idle' });
      }
    } finally {
      clearTimeout(timeout);
      if (this.#checkController === controller)
        this.#checkController = undefined;
    }
  }

  async #performInstall(version: string): Promise<void> {
    const controller = new AbortController();
    this.#installController = controller;
    try {
      const release = this.#offeredRelease;
      if (!release || release.version !== version) {
        throw new Error('Update metadata is no longer available');
      }
      await (this.#options.runInstaller ?? runImmutableInstaller)({
        gitCommit: release.gitCommit,
        installRoot: this.#options.installation.root,
        platform: process.platform,
        signal: controller.signal,
        version,
        onProgress: (message) =>
          this.#setState({ status: 'installing', message, version }),
      });
      if (controller.signal.aborted) throw new Error('Update cancelled');
      const updatedInstallation = await this.#validateInstallation(version);
      if (controller.signal.aborted) throw new Error('Update cancelled');
      if (!updatedInstallation) {
        throw new Error('Installed update could not be verified');
      }
      this.#diskSpaceBackoffMs = 0;
      this.#diskSpaceRetryAt = 0;
      this.#setState({ status: 'restarting', version });
      await this.#options.onRestartRequested(updatedInstallation);
    } catch (error) {
      const message = controller.signal.aborted
        ? 'Update cancelled'
        : error instanceof Error
          ? error.message
          : 'Update failed';
      if (!controller.signal.aborted) this.#recordInstallFailure(message);
      this.#setState({ status: 'failed', message, version });
    } finally {
      if (this.#installController === controller)
        this.#installController = undefined;
    }
  }

  async #validateInstallation(
    version: string,
  ): Promise<ManagedInstallation | null> {
    if (this.#options.validateInstallation) {
      return this.#options.validateInstallation(version);
    }
    const executableName = process.platform === 'win32' ? 'klex.exe' : 'klex';
    const installation = await discoverManagedInstallation({
      executablePath: join(
        this.#options.installation.root,
        'versions',
        version,
        executableName,
      ),
      platform: process.platform,
      target: this.#options.installation.target,
      version,
    });
    if (
      installation?.root !== this.#options.installation.root ||
      installation.channel !== this.#options.installation.channel
    ) {
      return null;
    }
    return installation;
  }
}

function manifestUrl(channel: 'stable' | 'nightly'): string {
  return `https://github.com/${REPOSITORY}/releases/download/channel-${channel}/release-manifest.json`;
}
