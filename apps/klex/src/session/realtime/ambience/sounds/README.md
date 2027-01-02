# Call ambience sounds

`ambience.opus` packs every clip into one mono 48 kHz Ogg Opus stream at 32 kbps, embedded with esbuild's `binary` loader. The bundled ffmpeg decodes it once per process. `PACK_INDEX` in `../sounds.ts` holds each clip's sample span.

| Clips | Source | Author | License |
| --- | --- | --- | --- |
| Room tone | [JM_AMB_Room Tone 01_MONO](https://freesound.org/people/Julien_Matthey/sounds/837886/) | Julien_Matthey | CC0 1.0 |
| 7 typing phrases | `keyboard-1` to `keyboard-4` | Recorded by stagewise | Owned by stagewise |
| 5 pen writing | `write-1` to `write-4` | Recorded by stagewise | Owned by stagewise |
| 4 pen strike-through | `strike-1` to `strike-4` | Recorded by stagewise | Owned by stagewise |
| 2 mouse clicks | [Computer mouse single click.ogg](https://commons.wikimedia.org/wiki/File:Computer_mouse_single_click.ogg) | Darklanlan | CC0 1.0 |
| 1 mouse click | [Computer Mouse Click.wav](https://commons.wikimedia.org/wiki/File:Computer_Mouse_Click.wav) | FlowgerWikiCommons | CC0 1.0 |

## Processing

Every clip was converted to 48 kHz mono, high-passed twice with a 2-pole filter (100 Hz for typing, 120 Hz for room tone and pen, 150 Hz for clicks), trimmed to 45 dB below its peak, and faded at both ends. Clips are normalized to -36 dBFS RMS over their active parts (frames within 30 dB of the loudest). A limiter with 2 ms lookahead and 40 ms release holds peaks at -18 dBFS, so sharp keystrokes never stick out of the bed. Playback levels relative to the bot's voice live in `AMBIENCE_LEVEL_DB` in `../ambient-mixer.ts`.

- Room tone: the steadiest 21 s of the source, with its last second crossfaded into the start at equal power so the 20 s loop has no seam.
- Typing: `keyboard-1` to `keyboard-3` whole, and `keyboard-4` cut into four phrases at its three quietest pauses.
- Pen writing: `write-1` cut in two at its pause, and `write-2` to `write-4` whole.
- Mouse clicks: press and release, and press only, both from the Wikimedia single click, plus the second recording.

Clips sit 120 ms apart in the pack so Opus frames never bleed between them. Encode with `ffmpeg -f s16le -ar 48000 -ac 1 -i pack.raw -c:a libopus -b:a 32k -application audio -frame_duration 20 -map_metadata -1 ambience.opus`, then update `PACK_INDEX` and run `pnpm vitest run src/session/realtime/ambience` from `apps/klex`.
