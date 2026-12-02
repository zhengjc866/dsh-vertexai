/**
 * Durable local gallery & file storage for generated Vertex AI images.
 * Persists PNG/JPEG/WebP/GIF files and manifest metadata under `$DSH_HOME/storages/dsh-vertex/images/`.
 *
 * @module dsh-vertex/images
 */

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, unlink } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write';
import { dshHomeDisplay, resolveDshHome } from '@deepseek-ai/dsh-home-paths';
import {
  PLUGIN_PACKAGE_NAME,
  type VertexApiMode,
  type VertexGeneratedImageRecord,
} from './shared.js';

export type GeneratedImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

const MAX_GALLERY_RECORDS = 150;
const SAFE_BASENAME_RE = /^[a-zA-Z0-9._-]+$/;

interface ImageManifestDocument {
  version: 1;
  records: VertexGeneratedImageRecord[];
}

export function normalizeGeneratedMediaType(raw: string | undefined): GeneratedImageMediaType {
  const lower = (raw ?? '').trim().toLowerCase();
  if (lower === 'image/jpeg' || lower === 'image/jpg') return 'image/jpeg';
  if (lower === 'image/webp') return 'image/webp';
  if (lower === 'image/gif') return 'image/gif';
  return 'image/png';
}

function extensionForMediaType(mediaType: GeneratedImageMediaType): string {
  switch (mediaType) {
    case 'image/jpeg':
      return 'jpg';
    case 'image/webp':
      return 'webp';
    case 'image/gif':
      return 'gif';
    case 'image/png':
    default:
      return 'png';
  }
}

export interface SaveGeneratedImageInput {
  bytes: Uint8Array;
  mediaType: string;
  model: string;
  prompt: string;
  aspectRatio?: string;
  imageSize?: string;
  apiMode: Exclude<VertexApiMode, 'auto'>;
  createdAtMs?: number;
}

export class VertexImageStore {
  readonly imagesDir: string;
  readonly displayDir: string;
  readonly manifestPath: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(options?: { imagesDir?: string; dshHome?: string }) {
    if (options?.imagesDir) {
      this.imagesDir = resolve(options.imagesDir);
      this.displayDir = this.imagesDir;
    } else {
      const home = resolveDshHome(options?.dshHome);
      this.imagesDir = join(home, 'storages', PLUGIN_PACKAGE_NAME, 'images');
      this.displayDir = `${dshHomeDisplay(home)}/storages/${PLUGIN_PACKAGE_NAME}/images`;
    }
    this.manifestPath = join(this.imagesDir, 'manifest.json');
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(op, op);
    this.writeQueue = next.catch(() => {});
    return next;
  }

  private async readManifest(): Promise<ImageManifestDocument> {
    if (!existsSync(this.manifestPath)) {
      return { version: 1, records: [] };
    }
    try {
      const raw = await readFile(this.manifestPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ImageManifestDocument>;
      return {
        version: 1,
        records: Array.isArray(parsed.records) ? parsed.records : [],
      };
    } catch {
      return { version: 1, records: [] };
    }
  }

  private async writeManifest(doc: ImageManifestDocument): Promise<void> {
    await writeFileAtomic(this.manifestPath, JSON.stringify(doc, null, 2), {
      mode: 0o600,
      dirMode: 0o700,
    });
  }

  private safeImagePath(fileName: string): string | undefined {
    const base = basename(fileName);
    if (!base || base !== fileName || !SAFE_BASENAME_RE.test(base)) return undefined;
    return join(this.imagesDir, base);
  }

  async saveImage(input: SaveGeneratedImageInput): Promise<VertexGeneratedImageRecord> {
    const mediaType = normalizeGeneratedMediaType(input.mediaType);
    const ext = extensionForMediaType(mediaType);
    const createdAtMs = input.createdAtMs ?? Date.now();
    const id = randomUUID().replace(/-/g, '').slice(0, 12);
    const fileName = `img-${createdAtMs}-${id}.${ext}`;
    const filePath = join(this.imagesDir, fileName);

    const record: VertexGeneratedImageRecord = {
      id,
      fileName,
      filePath,
      mediaType,
      bytes: input.bytes.byteLength,
      model: input.model,
      prompt: input.prompt.slice(0, 500),
      ...(input.aspectRatio && input.aspectRatio !== 'auto' ? { aspectRatio: input.aspectRatio } : {}),
      ...(input.imageSize && input.imageSize !== 'auto' ? { imageSize: input.imageSize } : {}),
      apiMode: input.apiMode,
      createdAtMs,
    };

    return this.enqueue(async () => {
      await mkdir(this.imagesDir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(filePath, input.bytes, { mode: 0o600, dirMode: 0o700 });

      const doc = await this.readManifest();
      doc.records.unshift(record);
      while (doc.records.length > MAX_GALLERY_RECORDS) {
        const evicted = doc.records.pop();
        if (evicted) {
          const evictedPath = this.safeImagePath(evicted.fileName);
          if (evictedPath) {
            await unlink(evictedPath).catch(() => {});
          }
        }
      }
      await this.writeManifest(doc);
      return record;
    });
  }

  async listImages(options?: {
    includeDataUrls?: boolean;
    limit?: number;
  }): Promise<VertexGeneratedImageRecord[]> {
    const doc = await this.readManifest();
    const limit = Math.max(1, Math.min(options?.limit ?? 48, MAX_GALLERY_RECORDS));
    const out: VertexGeneratedImageRecord[] = [];
    for (const rec of doc.records) {
      if (out.length >= limit) break;
      const diskPath = this.safeImagePath(rec.fileName);
      if (!diskPath || !existsSync(diskPath)) continue;
      if (options?.includeDataUrls) {
        try {
          const raw = await readFile(diskPath);
          out.push({
            ...rec,
            dataUrl: `data:${rec.mediaType};base64,${raw.toString('base64')}`,
          });
          continue;
        } catch {
          // ignore unreadable item
        }
      }
      out.push(rec);
    }
    return out;
  }

  async readImageDataUrl(id: string): Promise<{ record: VertexGeneratedImageRecord; dataUrl: string } | undefined> {
    const doc = await this.readManifest();
    const rec = doc.records.find((r) => r.id === id);
    if (!rec) return undefined;
    const diskPath = this.safeImagePath(rec.fileName);
    if (!diskPath || !existsSync(diskPath)) return undefined;
    const raw = await readFile(diskPath);
    return {
      record: rec,
      dataUrl: `data:${rec.mediaType};base64,${raw.toString('base64')}`,
    };
  }

  /**
   * Read an image strictly contained inside this gallery store by file path or filename.
   */
  async readImageDataUrlByPath(
    candidatePath: string,
  ): Promise<{ record: VertexGeneratedImageRecord; dataUrl: string } | undefined> {
    const fileName = basename(candidatePath.trim());
    if (!fileName) return undefined;
    const expectedPath = this.safeImagePath(fileName);
    if (!expectedPath || resolve(candidatePath) !== resolve(expectedPath)) {
      return undefined;
    }
    const doc = await this.readManifest();
    const rec = doc.records.find((r) => r.fileName === fileName);
    if (!rec || !existsSync(expectedPath)) return undefined;
    const raw = await readFile(expectedPath);
    return {
      record: rec,
      dataUrl: `data:${rec.mediaType};base64,${raw.toString('base64')}`,
    };
  }

  async deleteImage(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const doc = await this.readManifest();
      const idx = doc.records.findIndex((r) => r.id === id);
      if (idx === -1) return false;
      const [removed] = doc.records.splice(idx, 1);
      if (removed) {
        const diskPath = this.safeImagePath(removed.fileName);
        if (diskPath) await unlink(diskPath).catch(() => {});
      }
      await this.writeManifest(doc);
      return true;
    });
  }

  async clear(): Promise<void> {
    return this.enqueue(async () => {
      const doc = await this.readManifest();
      for (const rec of doc.records) {
        const diskPath = this.safeImagePath(rec.fileName);
        if (diskPath) await unlink(diskPath).catch(() => {});
      }
      await this.writeManifest({ version: 1, records: [] });
    });
  }
}
