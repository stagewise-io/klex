import { crc32 } from 'node:zlib';

/**
 * Largest inline media payload sent to a provider, in decoded bytes. OpenAI
 * and Gemini reject single images above 20 MB.
 */
export const MAX_INLINE_MEDIA_BYTES = 20 * 1024 * 1024;

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export type InlineMediaCheck = { ok: true } | { ok: false; reason: string };

/**
 * Checks inline media before it is sent to a provider. A provider rejects a
 * request carrying an image it cannot decode, and every later request that
 * replays it, so a corrupt payload must never reach one.
 *
 * Base64 must be canonical: whitespace-free apart from line breaks, padded,
 * and a multiple of four characters. PNG chunks are walked to `IEND` with
 * their CRCs, a WebP must hold the bytes its RIFF header declares, and JPEG
 * and GIF need their signature. Other types are only size-checked.
 */
export function checkInlineMedia(
  mediaType: string,
  data: string | Uint8Array,
): InlineMediaCheck {
  let bytes: Uint8Array;
  if (typeof data === 'string') {
    const compact = data.replaceAll(/[\r\n]/g, '');
    if (compact.length === 0) return { ok: false, reason: 'no data' };
    if (compact.length % 4 !== 0 || !BASE64.test(compact))
      return {
        ok: false,
        reason: `invalid base64 (${compact.length} characters)`,
      };
    if ((compact.length / 4) * 3 > MAX_INLINE_MEDIA_BYTES + 2)
      return tooLarge((compact.length / 4) * 3);
    bytes = Buffer.from(compact, 'base64');
  } else {
    bytes = data;
  }
  if (bytes.length === 0) return { ok: false, reason: 'no data' };
  if (bytes.length > MAX_INLINE_MEDIA_BYTES) return tooLarge(bytes.length);
  return checkImageBytes(mediaType, bytes);
}

function tooLarge(bytes: number): InlineMediaCheck {
  return {
    ok: false,
    reason: `${Math.round(bytes / 1024 / 1024)} MB exceeds the ${MAX_INLINE_MEDIA_BYTES / 1024 / 1024} MB limit`,
  };
}

type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';

const DECLARED_FORMATS: Record<string, ImageFormat> = {
  'image/png': 'png',
  'image/apng': 'png',
  'image/jpeg': 'jpeg',
  'image/jpg': 'jpeg',
  'image/pjpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

function sniff(bytes: Uint8Array): ImageFormat | null {
  if (startsWith(bytes, PNG_SIGNATURE)) return 'png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'jpeg';
  const head = Buffer.from(bytes.subarray(0, 12)).toString('latin1');
  if (head.startsWith('GIF87a') || head.startsWith('GIF89a')) return 'gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'webp';
  return null;
}

function checkImageBytes(
  mediaType: string,
  bytes: Uint8Array,
): InlineMediaCheck {
  const key = mediaType.toLowerCase();
  const declared = Object.hasOwn(DECLARED_FORMATS, key)
    ? DECLARED_FORMATS[key]
    : undefined;
  // Providers sniff the content, so a mislabeled but intact image is fine.
  const format = sniff(bytes);
  if (format === null)
    return declared === undefined
      ? { ok: true }
      : { ok: false, reason: `not a ${declared.toUpperCase()} image` };
  if (format === 'png') return checkPng(bytes);
  if (format === 'webp') return checkWebp(bytes);
  return { ok: true };
}

function checkPng(bytes: Uint8Array): InlineMediaCheck {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = PNG_SIGNATURE.length;
  while (offset + 12 <= view.length) {
    const length = view.readUInt32BE(offset);
    const end = offset + 12 + length;
    if (end > view.length) return { ok: false, reason: 'truncated PNG chunk' };
    const typeAndData = view.subarray(offset + 4, offset + 8 + length);
    if (crc32(typeAndData) !== view.readUInt32BE(offset + 8 + length))
      return { ok: false, reason: 'corrupt PNG chunk (CRC mismatch)' };
    if (view.toString('latin1', offset + 4, offset + 8) === 'IEND')
      return { ok: true };
    offset = end;
  }
  return { ok: false, reason: 'truncated PNG (no IEND chunk)' };
}

function checkWebp(bytes: Uint8Array): InlineMediaCheck {
  if (bytes.length < 16) return { ok: false, reason: 'truncated WebP' };
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.readUInt32LE(4) + 8 > view.length
    ? { ok: false, reason: 'truncated WebP' }
    : { ok: true };
}

function startsWith(bytes: Uint8Array, prefix: Uint8Array): boolean {
  if (bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++)
    if (bytes[i] !== prefix[i]) return false;
  return true;
}
