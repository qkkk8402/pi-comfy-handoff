import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { extname, relative, resolve, isAbsolute } from 'node:path';

const MAX_PREVIEW_BYTES = 1024 * 1024;

export interface ImagePreview {
  data: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

function imageMime(path: string, bytes: Buffer): ImagePreview['mimeType'] | undefined {
  const extension = extname(path).toLowerCase();
  if (extension === '.png' && bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    return 'image/png';
  }
  if ((extension === '.jpg' || extension === '.jpeg') && bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (extension === '.webp' && bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

/** Read one bounded image only when both its lexical and canonical paths stay in the project. */
export async function readProjectImagePreview(cwd: string, outputPath: string): Promise<ImagePreview | undefined> {
  try {
    const root = await realpath(cwd);
    const candidate = resolve(outputPath);
    if (!within(root, candidate)) return undefined;
    const canonical = await realpath(candidate);
    if (canonical !== candidate || !within(root, canonical)) return undefined;

    // O_NOFOLLOW prevents swapping the final path to a symlink between the
    // canonical-path check and opening the file.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(candidate, flags);
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size <= 0 || info.size > MAX_PREVIEW_BYTES) return undefined;
      const bytes = Buffer.alloc(MAX_PREVIEW_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const result = await handle.read(bytes, length, bytes.length - length, length);
        if (result.bytesRead === 0) break;
        length += result.bytesRead;
      }
      if (length > MAX_PREVIEW_BYTES) return undefined;
      const imageBytes = bytes.subarray(0, length);
      const mimeType = imageMime(candidate, imageBytes);
      if (!mimeType) return undefined;
      return { data: imageBytes.toString('base64'), mimeType };
    } finally {
      await handle.close();
    }
  } catch {
    // Preview is an optional presentation affordance; output files remain usable
    // through their existing paths when a preview cannot be read safely.
    return undefined;
  }
}
