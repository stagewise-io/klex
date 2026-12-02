import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (path: string) => readFileSync(`${root}${path}`);
const config = JSON.parse(
  read('scripts/voice-previews/voices.json').toString(),
) as {
  locales: Record<string, { line: string }>;
  voiceSets: Record<string, string[]>;
  models: Record<string, { voiceSet: string }>;
};
const manifest = JSON.parse(
  read('public/voice-previews/manifest.json').toString(),
) as {
  locales: Record<
    string,
    {
      line: string;
      models: Record<
        string,
        Record<
          string,
          { file: string; bytes: number; durationMs: number; sha256: string }
        >
      >;
    }
  >;
};

describe('voice preview samples', () => {
  it('covers every configured locale, model and voice with the configured line', () => {
    for (const [locale, { line }] of Object.entries(config.locales)) {
      expect(manifest.locales[locale]?.line).toBe(line);
      for (const [modelId, { voiceSet }] of Object.entries(config.models))
        expect(
          Object.keys(manifest.locales[locale]?.models[modelId] ?? {}).sort(),
        ).toEqual([...(config.voiceSets[voiceSet] ?? [])].sort());
    }
  });

  it('matches every committed file and stays within the size budget', () => {
    for (const [locale, { models }] of Object.entries(manifest.locales))
      for (const [modelId, voices] of Object.entries(models))
        for (const [voiceId, sample] of Object.entries(voices)) {
          expect(sample.file).toBe(`${locale}/${modelId}/${voiceId}.mp3`);
          const bytes = read(`public/voice-previews/${sample.file}`);
          expect(bytes.length).toBe(sample.bytes);
          expect(createHash('sha256').update(bytes).digest('hex')).toBe(
            sample.sha256,
          );
          expect(bytes.length).toBeLessThan(80_000);
          expect(sample.durationMs).toBeGreaterThanOrEqual(2_000);
          expect(sample.durationMs).toBeLessThanOrEqual(10_000);
        }
  });

  it('records every model separately instead of sharing samples', () => {
    for (const { models } of Object.values(manifest.locales)) {
      const hashes = Object.values(models).flatMap((voices) =>
        Object.values(voices).map(({ sha256 }) => sha256),
      );
      expect(new Set(hashes).size).toBe(hashes.length);
    }
  });
});
