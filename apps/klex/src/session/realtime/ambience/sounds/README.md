# Call ambience sounds

Raw 24 kHz mono signed 16-bit little-endian PCM, embedded with esbuild's `binary` loader. Every clip is public domain or CC0 and was downloaded from Wikimedia Commons.

| File | Source | Author | License |
| --- | --- | --- | --- |
| `keyboard.pcm` | [Laptop keyboard.ogg](https://commons.wikimedia.org/wiki/File:Laptop_keyboard.ogg) | russiandoll | Public domain |
| `pen-writing.pcm` | [Writing with feltpen.ogg](https://commons.wikimedia.org/wiki/File:Writing_with_feltpen.ogg) | stephan | Public domain |
| `pen-strike.pcm` | [Pencil scratchings.ogg](https://commons.wikimedia.org/wiki/File:Pencil_scratchings.ogg) | gypsygirl | Public domain |
| `mouse-click.pcm` | [Computer mouse single click.ogg](https://commons.wikimedia.org/wiki/File:Computer_mouse_single_click.ogg) | Darklanlan | CC0 1.0 |

## Processing

Each clip was converted with ffmpeg to 24 kHz mono, high-passed at 150 Hz, and peak-normalized to -1 dBFS. Playback gains live in `../ambient-mixer.ts`.

- `keyboard.pcm`: 12.0 s to 24.5 s of the source. The last 0.5 s is crossfaded into the start so the 12 s clip loops without a seam.
- `pen-writing.pcm`: 1.7 s from 3.3 s, faded in over 0.06 s and out over the last 0.25 s.
- `pen-strike.pcm`: 0.34 s from 5.10 s, faded out over the last 0.14 s.
- `mouse-click.pcm`: 0.20 s from 0.28 s, noise-gated and faded out.

To replace a clip, keep the format and run `pnpm vitest run src/session/realtime/ambience` from `apps/klex`.
