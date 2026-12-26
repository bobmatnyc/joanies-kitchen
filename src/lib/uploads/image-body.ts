/**
 * jk-T0e: reads an upload body under a size limit and identifies an image by content.
 *
 * Why: `request.formData()` holds the whole body before any size check, and the
 * declared MIME type is chosen by the client.
 * What: `readBodyWithin` stops at the first byte over the limit; `sniffImageType`
 * returns the type the leading bytes prove, or null.
 * Test: `src/app/api/upload/__tests__/route.test.ts`
 */

export type ImageType = 'image/jpeg' | 'image/png' | 'image/webp';

/** File extension stored for each accepted type; the client's file name is not used. */
export const IMAGE_EXTENSIONS: Record<ImageType, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
};

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

export function sniffImageType(bytes: Uint8Array): ImageType | null {
  const startsWith = (signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
  if (startsWith(JPEG_SIGNATURE)) return 'image/jpeg';
  if (startsWith(PNG_SIGNATURE)) return 'image/png';
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/** The body, or null when it is larger than `maxBytes`. A missing body reads as empty. */
export async function readBodyWithin(
  request: Pick<Request, 'body' | 'headers'>,
  maxBytes: number
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get('content-length')) > maxBytes) return null;
  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
