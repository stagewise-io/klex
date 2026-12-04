import { realpathSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import {
  calculateNextStableVersion,
  extractChangelogSection,
  generateChangelogSection,
  inferVersionBump,
  prependChangelog,
  readReleaseHistory,
} from './stable-release.ts';

interface PackageJson {
  version: string;
  [key: string]: unknown;
}

/** Paths are relative to the repository root. */
export interface StableReleaseProduct {
  readonly changelogPath: string;
  readonly customNotesPath: string;
  readonly packagePath: string;
  readonly scope: string;
  readonly tagPrefix: string;
}

export const klexRelease: StableReleaseProduct = {
  changelogPath: 'apps/klex/CHANGELOG.md',
  customNotesPath: '.release-notes/klex.md',
  packagePath: 'apps/klex/package.json',
  scope: 'klex',
  tagPrefix: 'v',
};

function formatDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

async function writeGithubOutput(
  outputPath: string,
  values: Readonly<Record<string, string>>,
): Promise<void> {
  const delimiter = `KLEX_RELEASE_${Date.now()}`;
  const lines = Object.entries(values).flatMap(([key, value]) =>
    value.includes('\n')
      ? [`${key}<<${delimiter}`, value.trimEnd(), delimiter]
      : [`${key}=${value}`],
  );
  await writeFile(outputPath, `${lines.join('\n')}\n`, { flag: 'a' });
}

export async function prepareStableRelease(options: {
  readonly date: string;
  readonly githubOutput?: string;
  readonly product?: StableReleaseProduct;
  /** Throws to reject the computed version before any file is written. */
  readonly validateVersion?: (version: string, tags: readonly string[]) => void;
  readonly repoRoot: string;
}): Promise<{
  readonly bump: string;
  readonly notes: string;
  readonly tag: string;
  readonly version: string;
}> {
  const product = options.product ?? klexRelease;
  const packagePath = path.join(options.repoRoot, product.packagePath);
  const changelogPath = path.join(options.repoRoot, product.changelogPath);
  const customNotesPath = path.join(options.repoRoot, product.customNotesPath);
  const packageJson = JSON.parse(
    await readFile(packagePath, 'utf8'),
  ) as PackageJson;
  const { commits, tags } = readReleaseHistory(options.repoRoot, {
    scope: product.scope,
    tagPrefix: product.tagPrefix,
  });
  const bump = inferVersionBump(commits, product.scope);
  const version = calculateNextStableVersion(packageJson.version, bump);
  options.validateVersion?.(version, tags);
  const customNotes = await readFile(customNotesPath, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    },
  );
  const section = generateChangelogSection(
    version,
    commits,
    options.date,
    customNotes,
  );
  const existingChangelog = await readFile(changelogPath, 'utf8').catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '';
      throw error;
    },
  );
  packageJson.version = version;
  await writeFile(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
  await writeFile(changelogPath, prependChangelog(existingChangelog, section));
  if (customNotes !== null) await rm(customNotesPath);

  const result = {
    bump,
    notes: extractChangelogSection(
      await readFile(changelogPath, 'utf8'),
      version,
    ),
    tag: `${product.tagPrefix}${version}`,
    version,
  };
  if (options.githubOutput) {
    await writeGithubOutput(options.githubOutput, result);
  }
  return result;
}

/** Command-line entry point shared by every product's prepare script. */
export async function runPrepareStableRelease(
  argv: readonly string[],
  release: Pick<
    Parameters<typeof prepareStableRelease>[0],
    'product' | 'validateVersion'
  > = {},
): Promise<void> {
  const { values } = parseArgs({
    args: argv.filter((argument, index) => index > 0 || argument !== '--'),
    options: {
      date: { type: 'string' },
      'github-output': { type: 'string' },
      'repo-root': { type: 'string' },
    },
    strict: true,
  });
  const repoRoot = path.resolve(values['repo-root'] ?? process.cwd());
  const result = await prepareStableRelease({
    ...release,
    date: values.date ?? formatDate(new Date()),
    repoRoot,
    ...(values['github-output']
      ? { githubOutput: values['github-output'] }
      : {}),
  });
  if (!values['github-output'])
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
) {
  await runPrepareStableRelease(process.argv.slice(2));
}
