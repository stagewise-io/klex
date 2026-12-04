import type { StableReleaseProduct } from '../../../klex/scripts/release/prepare-stable-release.ts';
import { runPrepareStableRelease } from '../../../klex/scripts/release/prepare-stable-release.ts';
import { compareVersions } from './semver.ts';
import { releaseTag } from './targets.ts';

export const desktopRelease: StableReleaseProduct = {
  changelogPath: 'apps/desktop/CHANGELOG.md',
  customNotesPath: '.release-notes/klex-desktop.md',
  packagePath: 'apps/desktop/package.json',
  scope: 'desktop',
  tagPrefix: releaseTag(''),
};

const RELEASED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Nightly installs update only to a higher semver version, and nightlies run
 * ahead of the package version, so a stable release must sort above every
 * published desktop release, nightlies included.
 */
export function assertAboveReleasedVersions(
  version: string,
  tags: readonly string[],
): void {
  const prefix = desktopRelease.tagPrefix;
  for (const tag of tags) {
    const released = tag.startsWith(prefix) ? tag.slice(prefix.length) : '';
    if (!RELEASED_VERSION.test(released)) continue;
    if (compareVersions(version, released) <= 0) {
      throw new Error(
        `Klex Desktop ${version} would not sort above the released ${tag}`,
      );
    }
  }
}

if (import.meta.main) {
  await runPrepareStableRelease(process.argv.slice(2), {
    product: desktopRelease,
    validateVersion: assertAboveReleasedVersions,
  });
}
