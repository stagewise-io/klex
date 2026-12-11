import keyboardPcm from './sounds/keyboard.pcm';
import mouseClickPcm from './sounds/mouse-click.pcm';
import penStrikePcm from './sounds/pen-strike.pcm';
import penWritingPcm from './sounds/pen-writing.pcm';

/** Clips are stored as 24 kHz mono PCM16 to halve their bundle size. */
const STORED_SAMPLE_RATE_HZ = 24_000;
export const AMBIENCE_SAMPLE_RATE_HZ = 48_000;

export type AmbienceSoundName =
  | 'keyboard'
  | 'mouse-click'
  | 'pen-writing'
  | 'pen-strike';

export type AmbienceSounds = Readonly<Record<AmbienceSoundName, Int16Array>>;

const STORED: Readonly<Record<AmbienceSoundName, Uint8Array>> = {
  keyboard: keyboardPcm,
  'mouse-click': mouseClickPcm,
  'pen-writing': penWritingPcm,
  'pen-strike': penStrikePcm,
};

let decoded: AmbienceSounds | undefined;

export function loadAmbienceSounds(): AmbienceSounds {
  decoded ??= Object.freeze(
    Object.fromEntries(
      Object.entries(STORED).map(([name, data]) => [
        name,
        upsample24To48(decodePcm16(data)),
      ]),
    ) as Record<AmbienceSoundName, Int16Array>,
  );
  return decoded;
}

function decodePcm16(data: Uint8Array): Int16Array {
  const result = new Int16Array(Math.floor(data.byteLength / 2));
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  for (let index = 0; index < result.length; index += 1)
    result[index] = view.getInt16(index * 2, true);
  return result;
}

function upsample24To48(input: Int16Array): Int16Array {
  const ratio = AMBIENCE_SAMPLE_RATE_HZ / STORED_SAMPLE_RATE_HZ;
  const output = new Int16Array(input.length * ratio);
  for (let index = 0; index < input.length; index += 1) {
    const sample = input[index]!;
    const next = input[index + 1] ?? sample;
    output[index * 2] = sample;
    output[index * 2 + 1] = Math.round((sample + next) / 2);
  }
  return output;
}
