import { AsyncLocalStorage } from 'node:async_hooks';

export type S3TransferOperation = 'GET' | 'PUT' | 'HEAD' | 'GET_BYTES' | 'PUT_BYTES' | 'CACHE_HIT' | 'CACHE_MISS';
type S3TransferCounters = {
  s3ToServerBytes: number;
  serverToS3Bytes: number;
  getRequests: number;
  putRequests: number;
  headRequests: number;
  cacheHits: number;
  cacheMisses: number;
};

const scopes = new AsyncLocalStorage<S3TransferCounters>();
const empty = (): S3TransferCounters => ({
  s3ToServerBytes: 0, serverToS3Bytes: 0, getRequests: 0, putRequests: 0,
  headRequests: 0, cacheHits: 0, cacheMisses: 0,
});
const processTotals = empty();

/** Count logical requests and completed body bytes separately; SDK-internal retries are not separate events. */
export function recordS3Transfer(event: { operation: S3TransferOperation; bytes?: number }) {
  const bytes = Number.isSafeInteger(event.bytes) && event.bytes! > 0 ? event.bytes! : 0;
  const update = (counters: S3TransferCounters) => {
    switch (event.operation) {
      case 'GET': counters.getRequests++; break;
      case 'PUT': counters.putRequests++; break;
      case 'HEAD': counters.headRequests++; break;
      case 'GET_BYTES': counters.s3ToServerBytes += bytes; break;
      case 'PUT_BYTES': counters.serverToS3Bytes += bytes; break;
      case 'CACHE_HIT': counters.cacheHits++; break;
      case 'CACHE_MISS': counters.cacheMisses++; break;
    }
  };
  update(processTotals);
  const scope = scopes.getStore();
  if (scope) update(scope);
}

/** A local diagnostic snapshot, with no object keys or product data. */
export function getS3TransferTotals(): Readonly<S3TransferCounters> {
  return { ...processTotals };
}

/** Emit one private server-log summary, keeping concurrent request counters independent. */
export async function withS3TransferMetrics<T>(purpose: string, work: () => Promise<T>): Promise<T> {
  const counters = empty();
  const startedAt = Date.now();
  let outcome: 'success' | 'error' = 'error';
  let responseStatus: number | undefined;
  return scopes.run(counters, async () => {
    try {
      const result = await work();
      if (typeof Response !== 'undefined' && result instanceof Response) responseStatus = result.status;
      outcome = responseStatus !== undefined && responseStatus >= 400 ? 'error' : 'success';
      return result;
    } finally {
      try {
        console.info(JSON.stringify({
          event: 's3-transfer-summary', purpose, ...counters,
          durationMs: Math.max(0, Date.now() - startedAt), outcome,
          ...(responseStatus === undefined ? {} : { responseStatus }),
        }));
      } catch {
        // Logging must never replace the request result or its original error.
      }
    }
  });
}
