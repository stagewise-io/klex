import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export const mascotAssetInputPaths = [
  './generate-mascot-assets.ts',
  './mascot-asset-inputs.ts',
  './node_modules/@klex/mascot/package.json',
  './node_modules/@stagewise/ui/package.json',
  './src/new/bot-looks.ts',
  './src/shared/mascot-shapes.ts',
  './src/mascot/presets.ts',
  './src/new/static-mascot/artwork.tsx',
];

/** Include renderer code and dependencies so stale committed assets fail fast. */
export async function mascotAssetInputHash() {
  const hash = createHash('sha256');
  for (const path of mascotAssetInputPaths) {
    hash.update(path);
    hash.update(
      (await readFile(new URL(path, import.meta.url), 'utf8')).replace(
        /\r\n/g,
        '\n',
      ),
    );
  }
  return hash.digest('hex');
}
