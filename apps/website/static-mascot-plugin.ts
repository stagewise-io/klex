import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import type { Plugin } from 'vite';

import {
  mascotAssetInputHash,
  mascotAssetInputPaths,
} from './mascot-asset-inputs.ts';

interface MascotManifest {
  inputHash: string;
  entries: Record<string, { src: string; hash: string }>;
}

/** Builds consume committed artwork and never launch a browser. */
export function staticMascots(): Plugin {
  const manifestUrl = new URL('./mascot-assets.json', import.meta.url);
  return {
    name: 'klex-static-mascots',
    resolveId(id) {
      if (id === 'virtual:klex-static-mascots') return '\0klex-static-mascots';
    },
    async load(id) {
      if (id !== '\0klex-static-mascots') return;
      this.addWatchFile(fileURLToPath(manifestUrl));
      for (const path of mascotAssetInputPaths)
        this.addWatchFile(fileURLToPath(new URL(path, import.meta.url)));
      const manifest: MascotManifest = JSON.parse(
        await readFile(manifestUrl, 'utf8'),
      );
      if (manifest.inputHash !== (await mascotAssetInputHash())) {
        throw new Error(
          'Static mascot assets are stale. Run pnpm --filter @klex/website generate:mascots and commit the generated files.',
        );
      }
      for (const asset of new Map(
        Object.values(manifest.entries).map((asset) => [asset.src, asset]),
      ).values()) {
        if (
          !/^\/mascot-static\/mascot-static-[a-f0-9]{16}\.(png|svg)$/.test(
            asset.src,
          )
        )
          throw new Error(`Invalid mascot asset path: ${asset.src}`);
        const source = await readFile(
          new URL(`./public${asset.src}`, import.meta.url),
        );
        if (createHash('sha256').update(source).digest('hex') !== asset.hash)
          throw new Error(`Static mascot asset is corrupt: ${asset.src}`);
      }
      return `export default ${JSON.stringify(Object.fromEntries(Object.entries(manifest.entries).map(([name, asset]) => [name, { src: asset.src }])))};`;
    },
  };
}
