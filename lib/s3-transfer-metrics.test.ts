import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getS3TransferTotals, recordS3Transfer, withS3TransferMetrics } from './s3-transfer-metrics';

beforeEach(() => { vi.spyOn(console, 'info').mockImplementation(() => {}); });
const summaries = () => vi.mocked(console.info).mock.calls.map(([line]) => JSON.parse(String(line)));

describe('S3 request transfer summaries', () => {
  it('keeps overlapping request scopes independent and logs once for each', async () => {
    let resumeFirst!: () => void;
    const pause = new Promise<void>((resolve) => { resumeFirst = resolve; });
    const first = withS3TransferMetrics('listing-images', async () => {
      recordS3Transfer({ operation: 'GET' });
      recordS3Transfer({ operation: 'GET_BYTES', bytes: 1024 });
      await pause;
      recordS3Transfer({ operation: 'PUT' });
      recordS3Transfer({ operation: 'PUT_BYTES', bytes: 256 });
      return 'first';
    });
    const second = withS3TransferMetrics('printable-download', async () => {
      recordS3Transfer({ operation: 'GET' });
      recordS3Transfer({ operation: 'GET_BYTES', bytes: 4096 });
      recordS3Transfer({ operation: 'HEAD' });
      recordS3Transfer({ operation: 'CACHE_HIT' });
      recordS3Transfer({ operation: 'CACHE_MISS' });
      return 'second';
    });
    await expect(second).resolves.toBe('second');
    resumeFirst();
    await expect(first).resolves.toBe('first');
    expect(console.info).toHaveBeenCalledTimes(2);
    expect(summaries()).toEqual([
      expect.objectContaining({ purpose: 'printable-download', s3ToServerBytes: 4096, serverToS3Bytes: 0,
        getRequests: 1, putRequests: 0, headRequests: 1, cacheHits: 1, cacheMisses: 1, outcome: 'success' }),
      expect.objectContaining({ purpose: 'listing-images', s3ToServerBytes: 1024, serverToS3Bytes: 256,
        getRequests: 1, putRequests: 1, headRequests: 0, cacheHits: 0, cacheMisses: 0, outcome: 'success' }),
    ]);
  });

  it('records consumed transfer on failure and preserves the original error', async () => {
    const failure = new Error('generation failed');
    await expect(withS3TransferMetrics('listing-overview', async () => {
      recordS3Transfer({ operation: 'GET' });
      recordS3Transfer({ operation: 'GET_BYTES', bytes: 123 });
      throw failure;
    })).rejects.toBe(failure);
    expect(console.info).toHaveBeenCalledTimes(1);
    expect(summaries()[0]).toMatchObject({ s3ToServerBytes: 123, outcome: 'error' });
  });

  it('recognises a handled HTTP error without changing the response', async () => {
    const response = new Response('{"error":"generation failed"}', { status: 500 });
    await expect(withS3TransferMetrics('listing-overview', async () => response)).resolves.toBe(response);
    expect(summaries()[0]).toMatchObject({ responseStatus: 500, outcome: 'error' });
    expect(await response.json()).toEqual({ error: 'generation failed' });
  });

  it('does not emit individual operation logs and returns isolated process snapshots', () => {
    const before = getS3TransferTotals();
    recordS3Transfer({ operation: 'GET' });
    recordS3Transfer({ operation: 'GET_BYTES', bytes: 17 });
    recordS3Transfer({ operation: 'PUT' });
    recordS3Transfer({ operation: 'PUT_BYTES', bytes: Number.NaN });
    const after = getS3TransferTotals();
    expect(after.s3ToServerBytes - before.s3ToServerBytes).toBe(17);
    expect(after.getRequests - before.getRequests).toBe(1);
    expect(after.putRequests - before.putRequests).toBe(1);
    expect(after.serverToS3Bytes).toBe(before.serverToS3Bytes);
    expect(console.info).not.toHaveBeenCalled();
    expect(before).not.toBe(after);
  });

  it('keeps telemetry logging failures from changing successful work', async () => {
    vi.mocked(console.info).mockImplementation(() => { throw new Error('log sink unavailable'); });
    await expect(withS3TransferMetrics('listing-overview', async () => 'done')).resolves.toBe('done');
  });

  it('counts failed logical requests without inventing transferred body bytes', async () => {
    await withS3TransferMetrics('listing-download-generation', async () => {
      recordS3Transfer({ operation: 'GET' });
      recordS3Transfer({ operation: 'PUT' });
      recordS3Transfer({ operation: 'HEAD' });
    });
    expect(summaries()[0]).toMatchObject({ getRequests: 1, putRequests: 1, headRequests: 1,
      s3ToServerBytes: 0, serverToS3Bytes: 0 });
  });
});
