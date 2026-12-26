import { describe, expect, it, vi } from 'vitest';

import type { ManagedInstallation } from './discovery';
import { UpdateManager } from './update-manager';

const installation: ManagedInstallation = {
  channel: 'stable',
  currentExecutable: '/install/current/klex',
  receipt: {
    archiveSha256: 'a'.repeat(64),
    binDir: '/install/bin',
    channel: 'stable',
    installDir: '/install',
    installedAt: '2026-09-05T00:00:00Z',
    manifestUrl: 'https://example.com/ignored.json',
    modifiedPathFiles: [],
    schemaVersion: 1,
    target: 'linux-x64-gnu',
    version: '1.2.3',
  },
  root: '/install',
  runningExecutable: '/install/versions/1.2.3/klex',
  target: 'linux-x64-gnu',
  version: '1.2.3',
};

function manifest(version: string) {
  return {
    artifacts: [
      {
        archiveFileName: `klex-${version}-linux-x64-gnu.tar.gz`,
        archiveSha256: 'b'.repeat(64),
        archiveSize: 100,
        nodeVersion: '26.1.0',
        notarized: false,
        signed: false,
        target: 'linux-x64-gnu',
        url: 'https://example.com/klex.tar.gz',
        verified: false,
      },
    ],
    channel: 'stable',
    gitCommit: 'c'.repeat(40),
    schemaVersion: 1,
    version,
  };
}

function validatedInstallation(version: string): ManagedInstallation {
  return {
    ...installation,
    currentExecutable: `/install/current/klex`,
    receipt: { ...installation.receipt, version },
    runningExecutable: `/install/versions/${version}/klex`,
    version,
  };
}

function fetchManifest(version: string): typeof fetch {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(manifest(version)), {
        headers: { 'content-type': 'application/json' },
        status: 200,
      }),
  );
}

describe('UpdateManager', () => {
  it.each(['1.2.3', '1.2.2'])(
    'does not offer equal or older release %s',
    async (version) => {
      const manager = new UpdateManager({
        installation,
        fetchImplementation: fetchManifest(version),
        onRestartRequested: vi.fn(),
      });
      await manager.check();
      expect(manager.getState()).toEqual({ status: 'up-to-date' });
    },
  );

  it('silently returns to idle on network and metadata failures', async () => {
    const manager = new UpdateManager({
      installation,
      fetchImplementation: vi.fn(async () => {
        throw new Error('offline');
      }),
      onRestartRequested: vi.fn(),
    });
    await manager.check();
    expect(manager.getState()).toEqual({ status: 'idle' });
  });

  it('preserves an existing offer when a later check fails', async () => {
    const fetchImplementation = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(manifest('1.2.4')), { status: 200 }),
      )
      .mockRejectedValueOnce(new Error('offline'));
    const manager = new UpdateManager({
      installation,
      fetchImplementation,
      onRestartRequested: vi.fn(),
    });
    await manager.check();
    await manager.check();
    expect(manager.getState()).toEqual({
      status: 'available',
      version: '1.2.4',
    });
  });

  it('deduplicates checks and install attempts, then requests restart after success', async () => {
    let finishInstall: (() => void) | undefined;
    const runner = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishInstall = resolve;
        }),
    );
    const restart = vi.fn();
    const fetchImplementation = fetchManifest('1.2.4');
    const manager = new UpdateManager({
      installation,
      fetchImplementation,
      onRestartRequested: restart,
      runInstaller: runner,
      validateInstallation: async (version) => validatedInstallation(version),
    });
    await Promise.all([manager.check(), manager.check()]);
    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(manager.getState()).toEqual({
      status: 'available',
      version: '1.2.4',
    });
    const first = manager.install();
    const second = manager.install();
    expect(runner).toHaveBeenCalledOnce();
    finishInstall?.();
    await Promise.all([first, second]);
    expect(restart).toHaveBeenCalledWith(
      expect.objectContaining({
        runningExecutable: '/install/versions/1.2.4/klex',
      }),
    );
    expect(manager.getState()).toEqual({
      status: 'restarting',
      version: '1.2.4',
    });
  });

  it('cancels an active installer before resolving the cancellation request', async () => {
    const runner = vi.fn(
      async ({ signal }: { signal?: AbortSignal }) =>
        new Promise<void>((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('installer terminated')),
            { once: true },
          );
        }),
    );
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: vi.fn(),
      runInstaller: runner,
    });
    await manager.check();
    const install = manager.install();
    await manager.cancelInstall();
    await install;
    expect(manager.getState()).toEqual({
      status: 'failed',
      message: 'Update cancelled',
      version: '1.2.4',
    });
  });

  it('does not restart when cancellation arrives during validation', async () => {
    let finishValidation: ((value: ManagedInstallation) => void) | undefined;
    let validationStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      validationStarted = resolve;
    });
    const restart = vi.fn();
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: restart,
      runInstaller: vi.fn(async () => undefined),
      validateInstallation: async () => {
        validationStarted?.();
        return new Promise<ManagedInstallation>((resolve) => {
          finishValidation = resolve;
        });
      },
    });
    await manager.check();
    const install = manager.install();
    await started;
    const cancellation = manager.cancelInstall();
    finishValidation?.(validatedInstallation('1.2.4'));
    await Promise.all([install, cancellation]);
    expect(restart).not.toHaveBeenCalled();
    expect(manager.getState()).toMatchObject({
      status: 'failed',
      message: 'Update cancelled',
    });
  });

  it('stops reading an oversized manifest without a content length', async () => {
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        controller.enqueue(new Uint8Array(600 * 1024));
      },
    });
    const manager = new UpdateManager({
      installation,
      fetchImplementation: vi.fn(
        async () => new Response(body, { status: 200 }),
      ),
      onRestartRequested: vi.fn(),
    });
    await manager.check();
    expect(manager.getState()).toEqual({ status: 'idle' });
    expect(pulls).toBeLessThan(10);
  });

  it('rejects an installer result that cannot be verified', async () => {
    const restart = vi.fn();
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: restart,
      runInstaller: vi.fn(async () => undefined),
      validateInstallation: async () => null,
    });
    await manager.check();
    await manager.install();
    expect(manager.getState()).toMatchObject({
      status: 'failed',
      message: 'Installed update could not be verified',
    });
    expect(restart).not.toHaveBeenCalled();
  });

  it('exposes installer failure and permits retry', async () => {
    const runner = vi
      .fn()
      .mockRejectedValueOnce(
        new Error('another install operation is already running'),
      )
      .mockResolvedValueOnce(undefined);
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: vi.fn(),
      runInstaller: runner,
      validateInstallation: async (version) => validatedInstallation(version),
    });
    await manager.check();
    await manager.install();
    expect(manager.getState()).toMatchObject({ status: 'failed' });
    await manager.install();
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('defers installs while the deferral reports a reason, then installs by itself', async () => {
    let calling = true;
    const runner = vi.fn(async () => undefined);
    const restart = vi.fn();
    const manager = new UpdateManager({
      installation,
      deferredInstallPollMs: 5,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: restart,
      runInstaller: runner,
      validateInstallation: async (version) => validatedInstallation(version),
    });
    manager.setInstallDeferral(() =>
      calling ? 'A realtime call is active' : undefined,
    );
    await manager.check();
    await manager.install({ automatic: true });
    expect(runner).not.toHaveBeenCalled();
    expect(manager.getState()).toEqual({
      status: 'available',
      version: '1.2.4',
    });
    expect(manager.installBlocker()).toEqual({
      reason: 'deferred',
      message: 'A realtime call is active',
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runner).not.toHaveBeenCalled();
    calling = false;
    await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
    expect(runner).toHaveBeenCalledOnce();
  });

  it('drops a pending deferred install when stopped', async () => {
    const runner = vi.fn(async () => undefined);
    const manager = new UpdateManager({
      installation,
      deferredInstallPollMs: 5,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: vi.fn(),
      runInstaller: runner,
    });
    let calling = true;
    manager.setInstallDeferral(() => (calling ? 'call' : undefined));
    await manager.check();
    await manager.install({ automatic: true });
    manager.stop();
    calling = false;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runner).not.toHaveBeenCalled();
  });

  it('backs off after a full-disk failure instead of retrying every poll', async () => {
    let now = 1_000_000;
    const runner = vi
      .fn()
      .mockRejectedValueOnce(
        new Error(
          'Updater failed with exit code 1: klex: error: not enough free disk space to install klex 1.2.4',
        ),
      )
      .mockRejectedValueOnce(
        new Error('Updater failed with exit code 1: No space left on device'),
      )
      .mockResolvedValueOnce(undefined);
    const restart = vi.fn();
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      now: () => now,
      onRestartRequested: restart,
      runInstaller: runner,
      validateInstallation: async (version) => validatedInstallation(version),
    });
    await manager.check();
    await manager.install({ automatic: true });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(manager.installBlocker()).toMatchObject({
      reason: 'disk-space',
      retryAt: now + 30 * 60_000,
    });

    // Periodic checks keep re-offering the release; none reaches the installer.
    now += 29 * 60_000;
    await manager.check();
    await manager.install({ automatic: true });
    expect(runner).toHaveBeenCalledTimes(1);

    now += 2 * 60_000;
    await manager.check();
    await manager.install({ automatic: true });
    expect(runner).toHaveBeenCalledTimes(2);
    expect(manager.installBlocker()).toMatchObject({
      reason: 'disk-space',
      retryAt: now + 60 * 60_000,
    });

    now += 61 * 60_000;
    await manager.check();
    await manager.install({ automatic: true });
    expect(runner).toHaveBeenCalledTimes(3);
    expect(restart).toHaveBeenCalledOnce();
    expect(manager.installBlocker()).toBeUndefined();
  });

  it('caps the full-disk backoff', async () => {
    let now = 0;
    const runner = vi.fn(async () => {
      throw new Error('ENOSPC: no space left on device, write');
    });
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      now: () => now,
      onRestartRequested: vi.fn(),
      runInstaller: runner,
    });
    for (let attempt = 0; attempt < 6; attempt += 1) {
      await manager.check();
      await manager.install({ automatic: true });
      now = manager.installBlocker()?.retryAt ?? now;
    }
    expect(runner).toHaveBeenCalledTimes(6);
    await manager.check();
    await manager.install({ automatic: true });
    expect(manager.installBlocker()?.retryAt).toBe(now + 6 * 60 * 60_000);
  });

  it('does not back off for other installer failures', async () => {
    const runner = vi.fn(async () => {
      throw new Error('checksum mismatch');
    });
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: vi.fn(),
      runInstaller: runner,
    });
    await manager.check();
    await manager.install();
    expect(manager.installBlocker()).toBeUndefined();
    await manager.install();
    expect(runner).toHaveBeenCalledTimes(2);
  });

  it('lets an explicit install bypass the deferral and the full-disk backoff', async () => {
    const runner = vi
      .fn()
      .mockRejectedValueOnce(new Error('No space left on device'))
      .mockResolvedValueOnce(undefined);
    const restart = vi.fn();
    const manager = new UpdateManager({
      installation,
      fetchImplementation: fetchManifest('1.2.4'),
      onRestartRequested: restart,
      runInstaller: runner,
      validateInstallation: async (version) => validatedInstallation(version),
    });
    manager.setInstallDeferral(() => 'A realtime call is active');
    await manager.check();
    await manager.install();
    expect(manager.installBlocker()).toMatchObject({ reason: 'disk-space' });
    await manager.install();
    expect(runner).toHaveBeenCalledTimes(2);
    expect(restart).toHaveBeenCalledOnce();
  });
});
