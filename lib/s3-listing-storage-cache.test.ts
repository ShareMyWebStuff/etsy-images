import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const aws = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: class { send = aws.send; },
  GetObjectCommand: class { constructor(readonly input: Record<string, unknown>) {} },
  HeadObjectCommand: class { constructor(readonly input: Record<string, unknown>) {} },
  PutObjectCommand: class { constructor(readonly input: Record<string, unknown>) {} },
  CopyObjectCommand: class { constructor(readonly input: Record<string, unknown>) {} },
  DeleteObjectCommand: class { constructor(readonly input: Record<string, unknown>) {} },
  DeleteObjectsCommand: class { constructor(readonly input: Record<string, unknown>) {} },
  ListObjectsV2Command: class { constructor(readonly input: Record<string, unknown>) {} },
}));
vi.mock('@/lib/s3-source-cache', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/s3-source-cache')>();
  return { ...actual, s3SourceCache: new actual.S3SourceCache({ memoryBytes: 1024 * 1024, diskBytes: 0, maxFileBytes: 1024 * 1024 }) };
});

import { readCachedFile, readFile, verifyFile, writeFile } from './s3-listing-storage';
import { withS3TransferMetrics } from './s3-transfer-metrics';
const location = (name: string) => `D:/Etsy/EtsyListings/Test Shop/Cache/${name}`;
const body = (value: string) => ({ Body: { transformToByteArray: async () => Buffer.from(value) } });
const sha = (value: string) => createHash('sha256').update(value).digest('base64');
const missing = () => Object.assign(new Error('Not found'), { $metadata: { httpStatusCode: 404 } });
const count = (name: string) => aws.send.mock.calls.filter(([command]) => command.constructor.name === name).length;

beforeEach(() => { vi.resetAllMocks(); vi.spyOn(console, 'info').mockImplementation(() => {}); });

describe('freshness-checked source reads', () => {
  it('replaces repeated full GETs with current-identity HEADs and isolated local buffers', async () => {
    aws.send.mockImplementation(async (command) => command.constructor.name === 'HeadObjectCommand'
      ? { ETag: 'source-v1', VersionId: 'v1', ContentLength: 3 } : body('one'));
    await withS3TransferMetrics('cache-test', async () => {
      const first = await readCachedFile(location('source.png'));
      first.fill(0);
      expect((await readCachedFile(location('source.png'))).toString()).toBe('one');
    });
    expect(count('GetObjectCommand')).toBe(1); expect(count('HeadObjectCommand')).toBe(2);
    const summary = JSON.parse(vi.mocked(console.info).mock.calls[0][0] as string);
    expect(summary).toMatchObject({ getRequests: 1, headRequests: 2, cacheHits: 1, cacheMisses: 1, s3ToServerBytes: 3 });
    expect(aws.send.mock.calls.find(([command]) => command.constructor.name === 'GetObjectCommand')![0].input)
      .toMatchObject({ IfMatch: 'source-v1', VersionId: 'v1' });
  });

  it('observes replacements and deletion rather than returning stale bytes', async () => {
    let current = 'one'; let etag = 'mutable-v1'; let removed = false;
    aws.send.mockImplementation(async (command) => {
      if (command.constructor.name === 'HeadObjectCommand') {
        if (removed) throw missing();
        return { ETag: etag, ContentLength: 3 };
      }
      return body(current);
    });
    await readCachedFile(location('mutable.png'));
    current = 'two'; etag = 'mutable-v2';
    expect((await readCachedFile(location('mutable.png'))).toString()).toBe('two');
    removed = true;
    await expect(readCachedFile(location('mutable.png'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(count('GetObjectCommand')).toBe(2);
  });

  it('keeps ordinary readFile independent for rollback and verification callers', async () => {
    aws.send.mockImplementation(async (command) => command.constructor.name === 'HeadObjectCommand'
      ? { ETag: 'ordinary-v1', ContentLength: 3 } : body('one'));
    await readCachedFile(location('ordinary.png'));
    await readFile(location('ordinary.png')); await readFile(location('ordinary.png'));
    expect(count('GetObjectCommand')).toBe(3);
  });

  it('does not cache a replacement under the previous identity when the conditional GET fails', async () => {
    aws.send.mockImplementation(async (command) => {
      if (command.constructor.name === 'HeadObjectCommand') return { ETag: 'racing-v1', ContentLength: 3 };
      if (command.input.IfMatch) throw Object.assign(new Error('Changed'), { $metadata: { httpStatusCode: 412 } });
      return body('new');
    });
    expect((await readCachedFile(location('racing.png'))).toString()).toBe('new');
    expect(count('GetObjectCommand')).toBe(2);
  });
});

describe('independent checksum verification without full output downloads', () => {
  it('supplies a server-validated SHA-256 on upload and checks the stored checksum', async () => {
    aws.send.mockImplementation(async (command) => command.constructor.name === 'HeadObjectCommand'
      ? { ContentLength: 4, ChecksumSHA256: sha('data'), ChecksumType: 'FULL_OBJECT' } : {});
    await writeFile(location('guide.pdf'), Buffer.from('data'));
    await verifyFile(location('guide.pdf'), Buffer.from('data'));
    expect(count('PutObjectCommand')).toBe(1); expect(count('GetObjectCommand')).toBe(0);
    expect(aws.send.mock.calls[0][0].input).toMatchObject({ ChecksumAlgorithm: 'SHA256', ChecksumSHA256: sha('data') });
    expect(aws.send.mock.calls[1][0].input).toMatchObject({ ChecksumMode: 'ENABLED' });
  });

  it('rejects a wrong stored checksum even immediately after writing the supplied bytes', async () => {
    aws.send.mockResolvedValueOnce({}).mockResolvedValueOnce({ ContentLength: 4, ChecksumSHA256: sha('oops') });
    await writeFile(location('corrupted.pdf'), Buffer.from('data'));
    await expect(verifyFile(location('corrupted.pdf'), Buffer.from('data'))).rejects.toThrow('checksum differs');
    expect(count('GetObjectCommand')).toBe(0);
  });

  it('rejects a stored length mismatch before accepting any checksum', async () => {
    aws.send.mockResolvedValue({ ContentLength: 5, ChecksumSHA256: sha('data') });
    await expect(verifyFile(location('wrong-size.pdf'), Buffer.from('data'))).rejects.toThrow('size differs');
  });

  it.each([{}, { ContentLength: 4 }, { ContentLength: 4, ChecksumType: 'COMPOSITE', ChecksumSHA256: 'composite-sha' }])(
    'independently downloads legacy or composite-checksum content when necessary: %j', async (head) => {
      aws.send.mockImplementation(async (command) => command.constructor.name === 'HeadObjectCommand' ? head : body('data'));
      await verifyFile(location('legacy.pdf'), Buffer.from('data'));
      expect(count('GetObjectCommand')).toBe(1);
    },
  );

  it('retains byte verification when checksum retrieval permissions are unavailable', async () => {
    aws.send.mockRejectedValueOnce(Object.assign(new Error('KMS permission'), { $metadata: { httpStatusCode: 403 } }))
      .mockResolvedValueOnce(body('data'));
    await verifyFile(location('encrypted.pdf'), Buffer.from('data'));
    expect(count('GetObjectCommand')).toBe(1);
  });

  it('still rejects corruption on the legacy independent-download path', async () => {
    aws.send.mockResolvedValueOnce({ ContentLength: 4 }).mockResolvedValueOnce(body('oops'));
    await expect(verifyFile(location('legacy-corrupt.pdf'), Buffer.from('data'))).rejects.toThrow('stored bytes differ');
  });
});
