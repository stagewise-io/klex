import { lstat, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createEntityStore,
  type EntityStore,
  type Fact,
  factText,
  SELF_ENTITY_ID,
} from './writer/entities';
import {
  MAX_FACT_LENGTH,
  MAX_PROFILE_FACT_LENGTH,
  MAX_SECTION_FACTS,
  MAX_SECTION_SIZE,
  sectionSize,
} from './writer/entities/facts';
import { createWriterState } from './writer/state';

// Removing a wrapper can join its neighbors into another wrapper.
export function stripSoulTags(content: string): string {
  let previous: string;
  do {
    previous = content;
    content = content.replace(/<\/?soul\b[^>]*>/gi, '');
  } while (content !== previous);
  return content;
}

/** Assigned at creation. Autobiographical facts require actual activity evidence. */
const DEFAULT_CHARACTER =
  'You are curious, candid and considerate.\nYou exercise independent judgment, acknowledge uncertainty and change your mind when the evidence warrants it. You learn from how your work lands with others.';

function facts(text: string): Fact[] {
  // Plain Markdown may contain headings, citation-like links and long paragraphs.
  // Never turn legacy prose into tool-managed provenance.
  return text.split(/\r?\n/).flatMap((line) => {
    let rest = line.trim().replaceAll('](history:', '](history%3A');
    const result: Fact[] = [];
    while (rest) {
      let end = Math.min(rest.length, MAX_FACT_LENGTH - 2);
      if (end < rest.length) {
        const space = rest.lastIndexOf(' ', end);
        if (space > 0) end = space;
        else if (/[\uD800-\uDBFF]/.test(rest[end - 1]!)) end--;
      }
      const text = factText(rest.slice(0, end).replace(/^#/, '\\#'));
      result.push({ text, sources: [], history: [] });
      rest = rest.slice(end).trimStart();
    }
    return result;
  });
}

// Generation must satisfy the current fact contract. Legacy Markdown is more permissive.
export function parseGeneratedProfile(content: string) {
  const match = /^## Character\n([\s\S]+?)(?:\n## Job\n([\s\S]+))?$/.exec(
    content.replaceAll('\r\n', '\n'),
  );
  if (!match) return null;
  function parse(body: string): Fact[] {
    const lines = body
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
    const result = lines.map((line) => {
      if (/^[-*]$/.test(line)) throw new Error('Empty bullet');
      const text = factText(line.replace(/^[-*]\s+/, ''));
      if (text.length > MAX_PROFILE_FACT_LENGTH || text.startsWith('#'))
        throw new Error('Invalid profile fact');
      return { text, sources: [], history: [] };
    });
    if (
      !result.length ||
      result.length > MAX_SECTION_FACTS ||
      sectionSize(result) > MAX_SECTION_SIZE ||
      new Set(result.map((f) => f.text)).size !== result.length
    )
      throw new Error('Invalid profile section');
    return result;
  }
  try {
    return {
      Character: parse(match[1]!),
      Job: match[2] === undefined ? [] : parse(match[2]),
    };
  } catch {
    return null;
  }
}

export function parseSelfSections(content: string) {
  const parts = { Character: [] as string[], Job: [] as string[] };
  let current = parts.Character;
  for (const line of content.split(/\r?\n/)) {
    const heading = /^#{1,6}\s+(character|job)\s*$/i.exec(line.trim());
    if (heading)
      current =
        heading[1]!.toLowerCase() === 'job' ? parts.Job : parts.Character;
    else {
      if (/^#{1,6}\s/.test(line.trim())) current = parts.Character;
      current.push(line.replace(/^\s*[-*]\s+(.+)$/, '$1'));
    }
  }
  return {
    Character: facts(parts.Character.join('\n')),
    Job: facts(parts.Job.join('\n')),
  };
}

export function createSelf(
  store: EntityStore,
  profile: ReturnType<typeof parseSelfSections>,
  signal?: AbortSignal,
) {
  return store.create(
    { title: SELF_ENTITY_ID, tags: ['self'], loadOn: [{ type: 'always' }] },
    {
      General: facts('This is my own memory across conversations.'),
      Character: profile.Character.length
        ? profile.Character
        : facts(DEFAULT_CHARACTER),
      ...(profile.Job.length ? { Job: profile.Job } : {}),
    },
    signal,
  );
}
export async function seedSelf(dataDirectory: string) {
  const directory = join(dataDirectory, 'extensions/io.stagewise/memory');
  const store = createEntityStore(join(directory, 'entities'));
  await store.start();
  await migrateSelf(directory, store);
}

function missingFile(error: NodeJS.ErrnoException) {
  if (error.code === 'ENOENT') return null;
  throw error;
}

/** Under the agent lock, after registered preflight and legacy note conversion. */
export async function migrateSelf(directory: string, store: EntityStore) {
  const source = join(directory, '../soul/SOUL.md');
  const legacy = await readFile(source, 'utf8')
    .then(stripSoulTags)
    .catch(missingFile);
  const self = store.get(SELF_ENTITY_ID);
  const state = createWriterState(directory);
  await state.start();
  const profile = parseSelfSections(legacy ?? '');
  // Persist the compatibility floor before writing notes. Only existing, cited
  // memories need model review. Never run inference under the startup lock.
  if (state.get().jobReviewPending === undefined) {
    const pending =
      !self?.sections.Job?.length &&
      !profile.Job.length &&
      store
        .list()
        .some((entity) =>
          Object.values(entity.sections).some((section) =>
            section.some((fact) => fact.sources.length > 0),
          ),
        );
    await state.update((draft) => {
      draft.jobReviewPending = pending;
    });
  }
  if (self && legacy === null && self.sections.Character?.length) return;
  // Seed Character only. Job is absent until an assignment is known.
  if (!self) {
    await createSelf(store, profile);
  } else {
    if (!profile.Character.length && !self.sections.Character?.length)
      profile.Character = facts(DEFAULT_CHARACTER);
    // An interrupted archive may leave the source document beside the committed note.
    const additions: Record<string, Fact[]> = {};
    for (const [key, incoming] of Object.entries(profile)) {
      const prior = self.sections[key] ?? [];
      if (key === 'Job' && prior.length) continue;
      const seen = new Set(prior.map((f) => f.text));
      const extra = incoming.filter((f) => !seen.has(f.text));
      if (extra.length) additions[key] = [...prior, ...extra];
    }
    if (Object.keys(additions).length)
      await store.update(self.id, {}, additions, [], undefined, 'admin');
  }
  if (legacy !== null) {
    const archive = source + '.migrated';
    const existing = await lstat(archive).catch(missingFile);
    if (existing)
      throw new Error(
        'Cannot archive SOUL.md: preserve the existing backup at ' +
          archive +
          ' and move it aside before retrying.',
      );
    await rename(source, archive);
  }
}
