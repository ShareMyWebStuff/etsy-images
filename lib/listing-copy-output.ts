import type { OutputConfig } from '@aws-sdk/client-bedrock-runtime';
import type { ListingCopyComponent } from '@/lib/listing-copy-prompt';

/** Enable native output constraints only for the model family verified by this application. */
export function buildListingCopyOutputConfig(
  modelId: string, components: readonly ListingCopyComponent[],
): OutputConfig | undefined {
  // Also matches geographic inference profiles and ARNs that identify this model.
  // Opaque application profiles and other models continue using validated JSON prompting.
  if (!/anthropic\.claude-sonnet-4-6(?:$|[:/])/u.test(modelId)) return undefined;
  const requested = (['physical', 'digital', 'tags'] as const).filter((component) => components.includes(component));
  if (!requested.length || components.some((component) => !requested.includes(component))) {
    throw new Error('Choose valid listing-copy components for structured output.');
  }
  const product = { type: 'object', properties: {
    title: { type: 'string' }, introduction: { type: 'string' }, about: { type: 'string' },
  }, required: ['title', 'introduction', 'about'], additionalProperties: false };
  // Claude's structured-output subset excludes string lengths and a 13-item minimum.
  // The existing parser still enforces title/tag limits, counts and safe copy.
  const schema = { type: 'object', properties: Object.fromEntries(requested.map((component) => [component,
    component === 'tags' ? { type: 'array', items: { type: 'string' } } : product])),
  required: requested, additionalProperties: false };
  return { textFormat: { type: 'json_schema', structure: {
    jsonSchema: { name: 'etsy_listing_copy', schema: JSON.stringify(schema) },
  } } };
}
