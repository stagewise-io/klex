import { describe, expect, it } from 'vitest';

import { checkInlineMedia, MAX_INLINE_MEDIA_BYTES } from './inline-media';

/** A 1x1 grayscale PNG. */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNgAAAAAgABSK+kcQAAAABJRU5ErkJggg==';

function corrupt(base64: string, byteIndex: number): string {
  const bytes = Buffer.from(base64, 'base64');
  bytes[byteIndex] = (bytes[byteIndex] ?? 0) ^ 0xff;
  return bytes.toString('base64');
}

describe('checkInlineMedia', () => {
  it('accepts an intact PNG as base64, wrapped base64, and bytes', () => {
    expect(checkInlineMedia('image/png', PNG)).toEqual({ ok: true });
    expect(
      checkInlineMedia('image/png', `${PNG.slice(0, 40)}\r\n${PNG.slice(40)}`),
    ).toEqual({ ok: true });
    expect(
      checkInlineMedia('image/png', new Uint8Array(Buffer.from(PNG, 'base64'))),
    ).toEqual({ ok: true });
  });

  it('rejects base64 that lost a character, as the sandbox images did', () => {
    for (const truncated of [
      PNG.slice(0, -1),
      PNG.slice(0, 30) + PNG.slice(31),
    ]) {
      const check = checkInlineMedia('image/png', truncated);
      expect(check).toEqual({
        ok: false,
        reason: `invalid base64 (${PNG.length - 1} characters)`,
      });
    }
    expect(checkInlineMedia('image/png', 'not base64!')).toMatchObject({
      ok: false,
    });
    expect(checkInlineMedia('image/png', '')).toEqual({
      ok: false,
      reason: 'no data',
    });
  });

  it('walks PNG chunks so a cut or damaged image is caught', () => {
    const bytes = Buffer.from(PNG, 'base64');
    const cut = bytes.subarray(0, bytes.length - 12).toString('base64');
    expect(checkInlineMedia('image/png', cut)).toEqual({
      ok: false,
      reason: 'truncated PNG (no IEND chunk)',
    });
    expect(
      checkInlineMedia('image/png', bytes.subarray(0, 50).toString('base64')),
    ).toEqual({ ok: false, reason: 'truncated PNG chunk' });
    // Byte 27 is IHDR's filter method, the field OpenAI reported as 255.
    expect(checkInlineMedia('image/png', corrupt(PNG, 27))).toEqual({
      ok: false,
      reason: 'corrupt PNG chunk (CRC mismatch)',
    });
  });

  it('requires the declared image signature but trusts other types', () => {
    const text = Buffer.from('plain text').toString('base64');
    expect(checkInlineMedia('image/png', text)).toEqual({
      ok: false,
      reason: 'not a PNG image',
    });
    expect(checkInlineMedia('image/jpeg', text)).toEqual({
      ok: false,
      reason: 'not a JPEG image',
    });
    expect(checkInlineMedia('application/pdf', text)).toEqual({ ok: true });
    expect(checkInlineMedia('audio/wav', text)).toEqual({ ok: true });
    for (const inherited of ['constructor', 'toString', '__proto__'])
      expect(checkInlineMedia(inherited, text)).toEqual({ ok: true });
    // Providers sniff content, so a mislabeled intact image passes.
    expect(checkInlineMedia('image/jpeg', PNG)).toEqual({ ok: true });
  });

  it('checks the size a WebP header declares', () => {
    const webp = Buffer.alloc(32);
    webp.write('RIFF', 0, 'latin1');
    webp.writeUInt32LE(24, 4);
    webp.write('WEBP', 8, 'latin1');
    expect(checkInlineMedia('image/webp', webp.toString('base64'))).toEqual({
      ok: true,
    });
    webp.writeUInt32LE(4096, 4);
    expect(checkInlineMedia('image/webp', webp.toString('base64'))).toEqual({
      ok: false,
      reason: 'truncated WebP',
    });
  });

  it('rejects media above the provider limit', () => {
    const check = checkInlineMedia(
      'application/pdf',
      new Uint8Array(MAX_INLINE_MEDIA_BYTES + 1),
    );
    expect(check).toMatchObject({ ok: false });
  });
});
