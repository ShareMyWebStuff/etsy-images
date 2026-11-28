import { describe, expect, it } from 'vitest';
import { buildListingCopyOutputConfig } from './listing-copy-output';

describe('Bedrock listing JSON output contract', () => {
  it('requires exactly the requested product fields and preserves local business validation', () => {
    const output = buildListingCopyOutputConfig('anthropic.claude-sonnet-4-6', ['physical', 'digital', 'tags']);
    expect(output?.textFormat?.type).toBe('json_schema');
    const schema = JSON.parse(output!.textFormat!.structure!.jsonSchema!.schema!);
    expect(schema).toMatchObject({ type: 'object', required: ['physical', 'digital', 'tags'], additionalProperties: false });
    expect(schema.properties.physical).toMatchObject({ required: ['title', 'introduction', 'about'], additionalProperties: false });
    expect(schema.properties.digital).toMatchObject({ required: ['title', 'introduction', 'about'], additionalProperties: false });
    expect(schema.properties.tags).toEqual({ type: 'array', items: { type: 'string' } });
    // These unsupported Claude schema constraints would reject the request before inference.
    for (const keyword of ['maxLength', 'minLength', 'minItems', 'maxItems']) {
      expect(JSON.stringify(schema)).not.toContain(keyword);
    }
  });

  it('does not ask a tags-only correction to reproduce valid product prose', () => {
    const output = buildListingCopyOutputConfig('eu.anthropic.claude-sonnet-4-6', ['tags']);
    const schema = JSON.parse(output!.textFormat!.structure!.jsonSchema!.schema!);
    expect(schema.required).toEqual(['tags']);
    expect(Object.keys(schema.properties)).toEqual(['tags']);
  });

  it('does not pass unsupported output parameters to other or opaque models', () => {
    expect(buildListingCopyOutputConfig('amazon.nova-lite-v1:0', ['tags'])).toBeUndefined();
    expect(buildListingCopyOutputConfig('arn:aws:bedrock:eu-west-2:123456789012:application-inference-profile/opaque', ['tags'])).toBeUndefined();
  });
});
