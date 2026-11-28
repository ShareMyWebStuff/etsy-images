import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ execute: vi.fn(), query: vi.fn(), transaction: vi.fn() }));
vi.mock('@/lib/prisma', () => ({ prisma: {
  $executeRaw: mocks.execute, $queryRaw: mocks.query, $transaction: mocks.transaction,
} }));

import { copyHash, recordBedrockUsage, saveListingCopyStates, withListingCopyLock } from './bedrock-generation-state';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.execute.mockResolvedValue(1);
  mocks.query.mockImplementation(async () => [{ owner: mocks.execute.mock.calls[0][0].values[1] }]);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('listing generation leases', () => {
  it('coalesces identical in-process requests into one operation and releases its lease', async () => {
    let finish!: (value: string) => void;
    const work = vi.fn(() => new Promise<string>((resolve) => { finish = resolve; }));
    const first = withListingCopyLock(101, work, 'normal');
    const second = withListingCopyLock(101, work, 'normal');
    expect(first).toBe(second);
    await vi.waitFor(() => expect(work).toHaveBeenCalledTimes(1));
    finish('done');
    await expect(first).resolves.toBe('done');
    expect(mocks.execute).toHaveBeenCalledTimes(2);
    expect(mocks.execute.mock.calls[1][0].strings.join('')).toContain('DELETE FROM bedrock_generation_locks');
  });

  it('rejects a different simultaneous scope rather than silently dropping it', async () => {
    let finish!: () => void;
    const first = withListingCopyLock(102, () => new Promise<void>((resolve) => { finish = resolve; }), 'normal');
    await vi.waitFor(() => expect(finish).toBeDefined());
    const other = vi.fn();
    await expect(withListingCopyLock(102, other, 'force-tags')).rejects.toThrow('already being generated');
    expect(other).not.toHaveBeenCalled();
    finish(); await first;
  });

  it('does not invoke inference when another worker owns the lease', async () => {
    mocks.query.mockResolvedValue([{ owner: 'another-worker' }]);
    const work = vi.fn();
    await expect(withListingCopyLock(103, work)).rejects.toThrow('already being generated');
    expect(work).not.toHaveBeenCalled();
    expect(mocks.execute).toHaveBeenCalledTimes(1);
  });

  it('retains completed work if lease cleanup fails', async () => {
    mocks.execute.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error('cleanup unavailable'));
    await expect(withListingCopyLock(104, async () => 'saved')).resolves.toBe('saved');
    expect(console.warn).toHaveBeenCalled();
  });

  it('allows a later retry after failed work releases its lease', async () => {
    await expect(withListingCopyLock(105, async () => { throw new Error('provider failed'); })).rejects.toThrow('provider failed');
    mocks.query.mockImplementation(async () => [{ owner: mocks.execute.mock.calls[2][0].values[1] }]);
    await expect(withListingCopyLock(105, async () => 'recovered')).resolves.toBe('recovered');
  });
});

describe('durable usage and copy state', () => {
  it('keeps copy hashes stable across object-key order', () => {
    expect(copyHash({ b: 2, a: { d: 4, c: 3 } })).toBe(copyHash({ a: { c: 3, d: 4 }, b: 2 }));
  });

  it('writes state inside the caller transaction rather than starting another', async () => {
    const execute = vi.fn().mockResolvedValue(1);
    await saveListingCopyStates(12, 'model', [{ component: 'tags', inputHash: 'a', outputHash: 'b', creative: { tags: ['art'] } }],
      { $executeRaw: execute } as never);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.execute).not.toHaveBeenCalled();
  });

  it('does not discard paid responses when usage persistence fails', async () => {
    mocks.execute.mockRejectedValue(new Error('storage unavailable'));
    await expect(recordBedrockUsage({ modelId: 'model', purpose: 'listing-copy', inputTokens: 90,
      outputTokens: 40, outcome: 'success', durationMs: 500 })).resolves.toBeUndefined();
    expect(console.warn).toHaveBeenCalled();
  });
});
