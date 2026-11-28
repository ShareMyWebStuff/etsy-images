import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import { S3SourceCache } from './s3-source-cache';

const temporary: string[] = [];
const base = path.resolve('.tmp');
async function directory() {
  await fs.mkdir(base, { recursive: true });
  const result = await fs.mkdtemp(path.join(base, 's3-source-cache-test-'));
  temporary.push(result); return result;
}
afterEach(async () => {
  for (const target of temporary.splice(0)) {
    if (!path.resolve(target).startsWith(`${base}${path.sep}s3-source-cache-test-`)) throw new Error('Invalid test cleanup path.');
    await fs.rm(target, { recursive: true, force: true });
  }
});

describe('versioned S3 source cache', () => {
  it('reuses bytes without exposing mutable shared buffers to callers', async () => {
    const cache = new S3SourceCache({ memoryBytes: 100, diskBytes: 0, maxFileBytes: 100 });
    const load = vi.fn().mockResolvedValue(Buffer.from('artwork'));
    const hit = vi.fn();
    const first = await cache.read('object-version-1', 7, load, hit);
    first.fill(0);
    expect((await cache.read('object-version-1', 7, load, hit)).toString()).toBe('artwork');
    expect(load).toHaveBeenCalledTimes(1);
    expect(hit.mock.calls.map(([cached]) => cached)).toEqual([false, true]);
  });

  it('coalesces concurrent downloads of the same version', async () => {
    const cache = new S3SourceCache({ memoryBytes: 100, diskBytes: 0, maxFileBytes: 100 });
    let finish!: (data: Buffer) => void;
    const load = vi.fn(() => new Promise<Buffer>((resolve) => { finish = resolve; }));
    const first = cache.read('object-version-1', 3, load, vi.fn());
    const second = cache.read('object-version-1', 3, load, vi.fn());
    await vi.waitFor(() => expect(load).toHaveBeenCalledOnce());
    finish(Buffer.from('one'));
    const [a, b] = await Promise.all([first, second]);
    expect(a.equals(b)).toBe(true); expect(a).not.toBe(b);
  });

  it('never reuses an old version after the remote identity changes', async () => {
    const cache = new S3SourceCache({ memoryBytes: 100, diskBytes: 0, maxFileBytes: 100 });
    const load = vi.fn().mockResolvedValueOnce(Buffer.from('old')).mockResolvedValueOnce(Buffer.from('new'));
    await cache.read('etag-old', 3, load, vi.fn());
    expect((await cache.read('etag-new', 3, load, vi.fn())).toString()).toBe('new');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reuses validated disk bytes across cache instances and detects disk corruption', async () => {
    const options = { directory: await directory(), memoryBytes: 0, diskBytes: 1000, maxFileBytes: 100 };
    const load = vi.fn().mockResolvedValue(Buffer.from('artwork'));
    await new S3SourceCache(options).read('persisted-version', 7, load, vi.fn());
    await new S3SourceCache(options).read('persisted-version', 7, load, vi.fn());
    expect(load).toHaveBeenCalledTimes(1);
    const blob = (await fs.readdir(options.directory)).find((name) => name.endsWith('.bin'))!;
    await fs.writeFile(path.join(options.directory, blob), 'corrupt');
    expect((await new S3SourceCache(options).read('persisted-version', 7, load, vi.fn())).toString()).toBe('artwork');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('bounds memory and disk usage by evicting older entries', async () => {
    const options = { directory: await directory(), memoryBytes: 4, diskBytes: 4, maxFileBytes: 10 };
    const cache = new S3SourceCache(options);
    const load = vi.fn().mockResolvedValue(Buffer.from('four'));
    await cache.read('first', 4, load, vi.fn());
    await cache.read('second', 4, load, vi.fn());
    const blobs = (await fs.readdir(options.directory)).filter((name) => name.endsWith('.bin'));
    expect(blobs).toHaveLength(1);
    await cache.read('first', 4, load, vi.fn());
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('does not cache oversized sources or a body with unexpected length', async () => {
    const cache = new S3SourceCache({ memoryBytes: 100, diskBytes: 0, maxFileBytes: 5 });
    const load = vi.fn().mockResolvedValue(Buffer.from('large source'));
    await cache.read('oversized', 12, load, vi.fn());
    await cache.read('oversized', 12, load, vi.fn());
    const wrong = vi.fn().mockResolvedValue(Buffer.from('wrong'));
    await cache.read('length-mismatch', 4, wrong, vi.fn());
    await cache.read('length-mismatch', 4, wrong, vi.fn());
    expect(load).toHaveBeenCalledTimes(2); expect(wrong).toHaveBeenCalledTimes(2);
  });

  it('cleans stale crash remnants while leaving unrelated local files alone', async () => {
    const cacheDirectory = await directory();
    const metadata = `${'a'.repeat(64)}.json`;
    const pending = `${'b'.repeat(64)}.82b0b16c-1178-4e3b-86a7-774f1f7eaa83.tmp`;
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const name of [metadata, pending]) {
      await fs.writeFile(path.join(cacheDirectory, name), 'orphan');
      await fs.utimes(path.join(cacheDirectory, name), old, old);
    }
    await fs.writeFile(path.join(cacheDirectory, 'keep.txt'), 'unrelated');
    await new S3SourceCache({ directory: cacheDirectory, memoryBytes: 0, diskBytes: 100, maxFileBytes: 100 })
      .read('new-entry', 3, async () => Buffer.from('art'), vi.fn());
    const remaining = await fs.readdir(cacheDirectory);
    expect(remaining).not.toContain(metadata); expect(remaining).not.toContain(pending);
    expect(remaining).toContain('keep.txt');
  });

  it('does not retain failed downloads', async () => {
    const cache = new S3SourceCache({ memoryBytes: 100, diskBytes: 0, maxFileBytes: 100 });
    const load = vi.fn().mockRejectedValueOnce(new Error('S3 failure')).mockResolvedValueOnce(Buffer.from('art'));
    await expect(cache.read('retry', 3, load, vi.fn())).rejects.toThrow('S3 failure');
    expect((await cache.read('retry', 3, load, vi.fn())).toString()).toBe('art');
  });
});
