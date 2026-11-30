// Upload checks and on-disk storage (BUILD_SPEC 6.2 Upload, 12.2).
// The portal only checks that files are what they claim to be; the farm does the
// real mesh checks (watertight, units, size) in M1.
import { open, mkdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';

export const MAX_TRIANGLES = 2_000_000;
export const VIEW_SIZE = 512;
export const MAX_VIEW_BYTES = 2 * 1024 * 1024;
export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

export type StlCheck =
  { ok: true; format: 'binary' | 'ascii'; triangles: number } | { ok: false; reason: string };

/** Recognise binary or ASCII STL from the file on disk without loading it all. */
export async function checkStl(file: string): Promise<StlCheck> {
  const { size } = await stat(file);
  if (size < 84) return { ok: false, reason: 'The file is too small to be an STL model.' };
  const handle = await open(file, 'r');
  try {
    const head = Buffer.alloc(84);
    await handle.read(head, 0, 84, 0);
    const count = head.readUInt32LE(80);
    if (count > 0 && size === 84 + count * 50) {
      if (count > MAX_TRIANGLES)
        return {
          ok: false,
          reason: `The model has more than ${MAX_TRIANGLES.toLocaleString('en-AU')} triangles. Export it at a coarser resolution.`,
        };
      return { ok: true, format: 'binary', triangles: count };
    }
    // ASCII: "solid … facet normal … endsolid". Scan in chunks for facets.
    if (!/^\s*solid\b/i.test(head.toString('latin1')))
      return { ok: false, reason: 'This is not an STL file. Export your part as STL.' };
    let facets = 0,
      carry = '',
      sawEnd = false;
    const chunk = Buffer.alloc(1 << 20);
    for (let pos = 0; pos < size; pos += chunk.length) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, pos);
      const text = carry + chunk.toString('latin1', 0, bytesRead);
      facets += (text.match(/facet\s+normal/gi) ?? []).length;
      if (/endsolid/i.test(text)) sawEnd = true;
      carry = text.slice(-32);
      facets -= (carry.match(/facet\s+normal/gi) ?? []).length; // counted again next chunk
      if (facets > MAX_TRIANGLES)
        return {
          ok: false,
          reason: 'The model has too many triangles. Export it at a coarser resolution.',
        };
    }
    facets += (carry.match(/facet\s+normal/gi) ?? []).length;
    if (!facets || !sawEnd)
      return { ok: false, reason: 'The STL file is empty or cut off. Export it again.' };
    return { ok: true, format: 'ascii', triangles: facets };
  } finally {
    await handle.close();
  }
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** A preview view must be a real 512 × 512 PNG. */
export function checkPng(bytes: Buffer, size = VIEW_SIZE): boolean {
  return (
    bytes.length >= 33 &&
    bytes.length <= MAX_VIEW_BYTES &&
    bytes.subarray(0, 8).equals(PNG_MAGIC) &&
    bytes.toString('latin1', 12, 16) === 'IHDR' &&
    bytes.readUInt32BE(16) === size &&
    bytes.readUInt32BE(20) === size
  );
}

export function isJpeg(bytes: Buffer): boolean {
  return bytes.length > 4 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}

/** File names inside a job folder. Nothing else can be requested or written. */
export const JOB_FILE_NAME =
  /^(model\.stl|oriented-auto\.stl|view-[0-3]\.png|thumbnail\.png|photo-\d{1,3}\.(jpg|png))$/;

export class JobStorage {
  readonly root: string;
  constructor(dataDir: string) {
    this.root = path.resolve(dataDir);
  }
  dir(jobId: string): string {
    if (!/^[a-zA-Z0-9-]+$/.test(jobId)) throw new Error('Invalid job id');
    return path.join(this.root, 'jobs', jobId);
  }
  file(jobId: string, name: string): string {
    if (!JOB_FILE_NAME.test(name)) throw new Error('Invalid file name');
    return path.join(this.dir(jobId), name);
  }
  tmpDir(): string {
    return path.join(this.root, 'tmp');
  }
  async ensure(): Promise<void> {
    await mkdir(path.join(this.root, 'jobs'), { recursive: true });
    await mkdir(this.tmpDir(), { recursive: true });
  }
  /** Move a finished temp file into the job folder (same disk, so rename is atomic). */
  async place(tmp: string, jobId: string, name: string): Promise<void> {
    await mkdir(this.dir(jobId), { recursive: true });
    await rename(tmp, this.file(jobId, name));
  }
  async removeJob(jobId: string): Promise<void> {
    await rm(this.dir(jobId), { recursive: true, force: true });
  }
}
