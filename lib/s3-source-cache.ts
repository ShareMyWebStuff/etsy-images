import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import path from 'node:path';

type CachedBytes = { contents: Buffer; digest: string };
export type SourceCacheOptions = {
  directory?: string;
  memoryBytes: number;
  diskBytes: number;
  maxFileBytes: number;
};

/** Caches only bytes already downloaded from S3, identified by freshly checked remote metadata. */
export class S3SourceCache {
  private readonly memory = new Map<string, CachedBytes>();
  private memorySize = 0;
  private readonly pending = new Map<string, Promise<Buffer>>();
  private diskMaintenance: Promise<void> = Promise.resolve();

  constructor(private readonly options: SourceCacheOptions) {}

  private id(identity: string) { return createHash('sha256').update(identity).digest('hex'); }

  private remember(id: string, contents: Buffer, digest: string) {
    if (contents.length > this.options.memoryBytes) return;
    const previous = this.memory.get(id);
    if (previous) this.memorySize -= previous.contents.length;
    this.memory.delete(id);
    this.memory.set(id, { contents: Buffer.from(contents), digest });
    this.memorySize += contents.length;
    while (this.memorySize > this.options.memoryBytes && this.memory.size) {
      const oldest = this.memory.entries().next().value!;
      this.memory.delete(oldest[0]); this.memorySize -= oldest[1].contents.length;
    }
  }

  private async diskRead(id: string): Promise<CachedBytes | null> {
    if (!this.options.directory || this.options.diskBytes <= 0) return null;
    try {
      const [contents, metadata] = await Promise.all([
        fs.readFile(path.join(this.options.directory, `${id}.bin`)),
        fs.readFile(path.join(this.options.directory, `${id}.json`), 'utf8'),
      ]);
      const record = JSON.parse(metadata) as { bytes?: number; digest?: string };
      const digest = createHash('sha256').update(contents).digest('hex');
      if (record.bytes !== contents.length || record.digest !== digest) return null;
      const now = new Date();
      await fs.utimes(path.join(this.options.directory, `${id}.bin`), now, now).catch(() => {});
      return { contents, digest };
    } catch { return null; }
  }

  private async diskWrite(id: string, contents: Buffer, digest: string) {
    const directory = this.options.directory;
    if (!directory || this.options.diskBytes <= 0 || contents.length > this.options.diskBytes) return;
    const temporary = `${id}.${randomUUID()}.tmp`;
    try {
      await fs.mkdir(directory, { recursive: true });
      const capacity = await fs.statfs(directory);
      // Leave room for the application and image renderer rather than filling the disk.
      if (capacity.bavail * capacity.bsize < contents.length + 512 * 1024 * 1024) return;
      await fs.writeFile(path.join(directory, temporary), contents);
      await fs.rename(path.join(directory, temporary), path.join(directory, `${id}.bin`));
      await fs.writeFile(path.join(directory, `${id}.json`), JSON.stringify({ bytes: contents.length, digest }));
      this.diskMaintenance = this.diskMaintenance.then(() => this.pruneDisk()).catch(() => {});
      await this.diskMaintenance;
    } catch {
      // Cache availability is optional; source storage and verification still work.
      await fs.unlink(path.join(directory, temporary)).catch(() => {});
    }
  }

  private async pruneDisk() {
    const directory = this.options.directory;
    if (!directory) return;
    const names = await fs.readdir(directory);
    const known = new Set(names);
    const orphanCutoff = Date.now() - 24 * 60 * 60 * 1000;
    await Promise.all(names.filter((name) => /^[a-f0-9]{64}\.[a-f0-9-]{36}\.tmp$/.test(name)
      || (/^[a-f0-9]{64}\.json$/.test(name) && !known.has(name.replace(/\.json$/, '.bin'))))
      .map(async (name) => {
        const target = path.join(directory, name);
        try { if ((await fs.stat(target)).mtimeMs < orphanCutoff) await fs.unlink(target); }
        catch { /* Another worker may already have cleaned it. */ }
      }));
    const entries = (await Promise.all(names.filter((name) => /^[a-f0-9]{64}\.bin$/.test(name)).map(async (name) => {
      try { const stat = await fs.stat(path.join(directory, name)); return { name, size: stat.size, touched: stat.mtimeMs }; }
      catch { return null; }
    }))).filter((entry) => entry !== null);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries.sort((a, b) => a.touched - b.touched)) {
      if (total <= this.options.diskBytes) break;
      try {
        await fs.unlink(path.join(directory, entry.name));
        total -= entry.size;
        await fs.unlink(path.join(directory, entry.name.replace(/\.bin$/, '.json'))).catch(() => {});
      } catch { /* Do not pretend a file was removed when the filesystem refused. */ }
    }
  }

  async read(identity: string, expectedBytes: number, load: () => Promise<Buffer>, hit: (cached: boolean) => void): Promise<Buffer> {
    if (expectedBytes > this.options.maxFileBytes || this.options.maxFileBytes <= 0) { hit(false); return load(); }
    const id = this.id(identity);
    const memory = this.memory.get(id);
    if (memory) {
      this.memory.delete(id); this.memory.set(id, memory);
      hit(true); return Buffer.from(memory.contents);
    }
    const existing = this.pending.get(id);
    if (existing) { hit(true); return Buffer.from(await existing); }
    const operation = (async () => {
      const disk = await this.diskRead(id);
      if (disk && disk.contents.length === expectedBytes) {
        hit(true); this.remember(id, disk.contents, disk.digest); return disk.contents;
      }
      hit(false);
      const contents = await load();
      if (contents.length === expectedBytes) {
        const digest = createHash('sha256').update(contents).digest('hex');
        this.remember(id, contents, digest);
        await this.diskWrite(id, contents, digest);
      }
      return contents;
    })();
    this.pending.set(id, operation);
    try { return Buffer.from(await operation); }
    finally { if (this.pending.get(id) === operation) this.pending.delete(id); }
  }
}

function cacheSetting(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return process.env[name]?.trim() && Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

export const s3SourceCache = new S3SourceCache({
  directory: path.resolve(process.env.S3_SOURCE_CACHE_DIRECTORY || path.join(process.cwd(), '.tmp', 's3-source-cache')),
  memoryBytes: cacheSetting('S3_SOURCE_CACHE_MEMORY_MB', 128) * 1024 * 1024,
  diskBytes: cacheSetting('S3_SOURCE_CACHE_DISK_MB', 2048) * 1024 * 1024,
  maxFileBytes: cacheSetting('S3_SOURCE_CACHE_MAX_FILE_MB', 256) * 1024 * 1024,
});
