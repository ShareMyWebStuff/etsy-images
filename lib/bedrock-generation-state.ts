import { createHash, randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/prisma';
import type { ListingCopyComponent, ListingCreativeCopy } from '@/lib/listing-copy-prompt';

export const LISTING_COPY_PROMPT_VERSION = 1;

export function copyHash(value: unknown): string {
  function stable(item: unknown): unknown {
    if (Array.isArray(item)) return item.map(stable);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, stable(v)]));
    }
    return item;
  }
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

export type ListingCopyState = {
  component: ListingCopyComponent;
  inputHash: string;
  outputHash: string;
  creative: ListingCreativeCopy;
};

export async function loadListingCopyRevision(listingId: number): Promise<Date> {
  const rows = await prisma.$queryRaw<Array<{ updatedAt: Date }>>(Prisma.sql`
    SELECT updatedAt FROM etsy_listings WHERE id = ${listingId}`);
  if (!rows[0]) throw new Error('Listing not found.');
  return rows[0].updatedAt;
}

export async function loadListingCopyStates(listingId: number): Promise<ListingCopyState[]> {
  const rows = await prisma.$queryRaw<Array<{
    component: ListingCopyComponent; inputHash: string; outputHash: string; creativeJson: unknown;
  }>>(Prisma.sql`SELECT component, inputHash, outputHash, creativeJson
    FROM bedrock_listing_copy_states WHERE listingId = ${listingId}`);
  return rows.map((row) => ({ ...row, creative: typeof row.creativeJson === 'string'
    ? JSON.parse(row.creativeJson) as ListingCreativeCopy : row.creativeJson as ListingCreativeCopy }));
}

export async function saveListingCopyStates(
  listingId: number, modelId: string, states: ListingCopyState[], transaction?: Prisma.TransactionClient,
) {
  const statements = states.map((state) => Prisma.sql`
    INSERT INTO bedrock_listing_copy_states
      (listingId, component, inputHash, outputHash, creativeJson, modelId, promptVersion, generatedAt)
    VALUES (${listingId}, ${state.component}, ${state.inputHash}, ${state.outputHash},
      ${JSON.stringify(state.creative)}, ${modelId}, ${LISTING_COPY_PROMPT_VERSION}, UTC_TIMESTAMP(3))
    ON DUPLICATE KEY UPDATE inputHash = VALUES(inputHash), outputHash = VALUES(outputHash),
      creativeJson = VALUES(creativeJson), modelId = VALUES(modelId),
      promptVersion = VALUES(promptVersion), generatedAt = VALUES(generatedAt)
  `);
  if (transaction) {
    for (const statement of statements) await transaction.$executeRaw(statement);
  } else {
    await prisma.$transaction(statements.map((statement) => prisma.$executeRaw(statement)));
  }
}

export type BedrockUsageEvent = {
  modelId: string;
  purpose: string;
  listingId?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheWriteInputTokens?: number;
  requestId?: string;
  stopReason?: string;
  outcome: 'success' | 'error' | 'truncated' | 'empty';
  durationMs: number;
};

/** Record provider-reported usage without storing prompts or product copy. */
export async function recordBedrockUsage(event: BedrockUsageEvent) {
  try {
    await prisma.$executeRaw(Prisma.sql`INSERT INTO bedrock_usage_events
      (modelId, purpose, listingId, inputTokens, outputTokens, cacheReadInputTokens,
       cacheWriteInputTokens, requestId, stopReason, outcome, durationMs, createdAt)
      VALUES (${event.modelId}, ${event.purpose}, ${event.listingId ?? null},
        ${event.inputTokens ?? null}, ${event.outputTokens ?? null},
        ${event.cacheReadInputTokens ?? null}, ${event.cacheWriteInputTokens ?? null},
        ${event.requestId ?? null}, ${event.stopReason ?? null}, ${event.outcome},
        ${event.durationMs}, UTC_TIMESTAMP(3))`);
  } catch {
    // A telemetry failure must not discard a paid response or cause regeneration.
    console.warn('Unable to persist Bedrock usage.', JSON.stringify(event));
  }
}

const pending = new Map<string, { identity: string; operation: Promise<unknown> }>();

/** Coalesce local requests, and use a lease to prevent duplicate calls across workers. */
export function withListingCopyLock<T>(listingId: number, work: () => Promise<T>, identity = ''): Promise<T> {
  const key = `listing-copy:${listingId}`;
  const existing = pending.get(key);
  if (existing) return existing.identity === identity ? existing.operation as Promise<T>
    : Promise.reject(new Error('Listing copy is already being generated. Please wait for that run to finish.'));
  const owner = randomUUID();
  const operation = (async () => {
    await prisma.$executeRaw(Prisma.sql`INSERT INTO bedrock_generation_locks (lockKey, owner, expiresAt)
      VALUES (${key}, ${owner}, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 20 MINUTE))
      ON DUPLICATE KEY UPDATE
        owner = IF(expiresAt < UTC_TIMESTAMP(3), VALUES(owner), owner),
        expiresAt = IF(expiresAt < UTC_TIMESTAMP(3), VALUES(expiresAt), expiresAt)`);
    const lease = await prisma.$queryRaw<Array<{ owner: string }>>(Prisma.sql`
      SELECT owner FROM bedrock_generation_locks WHERE lockKey = ${key}`);
    if (lease[0]?.owner !== owner) throw new Error('Listing copy is already being generated. Please wait for that run to finish.');
    try {
      return await work();
    } finally {
      try {
        await prisma.$executeRaw(Prisma.sql`DELETE FROM bedrock_generation_locks
          WHERE lockKey = ${key} AND owner = ${owner}`);
      } catch {
        // A release failure must not mask completed generation or its original error.
        console.warn('Unable to release listing-copy generation lock. It will expire automatically.');
      }
    }
  })();
  pending.set(key, { identity, operation });
  void operation.finally(() => { if (pending.get(key)?.operation === operation) pending.delete(key); }).catch(() => {});
  return operation;
}
