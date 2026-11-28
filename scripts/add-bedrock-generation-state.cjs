const { loadEnvConfig } = require('@next/env');
const { PrismaClient } = require('@prisma/client');
loadEnvConfig(process.cwd(), true);
const prisma = new PrismaClient();

async function main() {
  // Additive and repeatable: existing listing content and sync flags are untouched.
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS bedrock_listing_copy_states (
    listingId INT NOT NULL,
    component VARCHAR(16) NOT NULL,
    inputHash CHAR(64) NOT NULL,
    outputHash CHAR(64) NOT NULL,
    creativeJson JSON NOT NULL,
    modelId VARCHAR(255) NOT NULL,
    promptVersion INT NOT NULL,
    generatedAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (listingId, component)
  ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS bedrock_usage_events (
    id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    modelId VARCHAR(255) NOT NULL,
    purpose VARCHAR(64) NOT NULL,
    listingId INT NULL,
    inputTokens INT NULL,
    outputTokens INT NULL,
    cacheReadInputTokens INT NULL,
    cacheWriteInputTokens INT NULL,
    requestId VARCHAR(128) NULL,
    stopReason VARCHAR(64) NULL,
    outcome VARCHAR(16) NOT NULL,
    durationMs INT NOT NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    INDEX bedrock_usage_listing_created (listingId, createdAt),
    INDEX bedrock_usage_purpose_created (purpose, createdAt)
  ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  await prisma.$executeRawUnsafe(`CREATE TABLE IF NOT EXISTS bedrock_generation_locks (
    lockKey VARCHAR(191) NOT NULL PRIMARY KEY,
    owner CHAR(36) NOT NULL,
    expiresAt DATETIME(3) NOT NULL
  ) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  console.log('Bedrock copy cache, usage and lock tables are ready.');
}
main().catch((error) => {
  console.error('Unable to prepare Bedrock tables:', error.message);
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
