import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  send: vi.fn(), client: vi.fn(), destroy: vi.fn(), handler: vi.fn(),
  get: vi.fn(), save: vi.fn(), details: vi.fn(), sku: vi.fn(), colours: vi.fn(),
  load: vi.fn(), revision: vi.fn(), saveStates: vi.fn(), usage: vi.fn(), lock: vi.fn(), sources: vi.fn(),
}));
vi.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: class {
    constructor(config: unknown) { mocks.client(config); }
    send = mocks.send;
    destroy = mocks.destroy;
  },
  ConverseCommand: class { constructor(readonly input: unknown) {} },
}));
vi.mock('@smithy/node-http-handler', () => ({ NodeHttpHandler: class { constructor(config: unknown) { mocks.handler(config); } } }));
vi.mock('@/lib/listing-editor', () => ({
  getListingEditorData: mocks.get,
  saveGeneratedListingComponents: mocks.save,
  saveListingDetails: mocks.details,
  setListingEtsySku: mocks.sku,
  setListingColoursFromThumbnail: mocks.colours,
}));
vi.mock('@/lib/prisma', () => ({ prisma: { etsyListing: { findMany: mocks.sources } } }));
vi.mock('@/lib/bedrock-generation-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bedrock-generation-state')>();
  return { ...actual, loadListingCopyStates: mocks.load, loadListingCopyRevision: mocks.revision, saveListingCopyStates: mocks.saveStates,
    recordBedrockUsage: mocks.usage, withListingCopyLock: mocks.lock };
});

import {
  DEFAULT_BEDROCK_MODEL_ID, generateListingDetailsWithBedrock, generateMultipleListingDetailsWithBedrock,
} from './bedrock-listing-details';
import { copyHash, type ListingCopyState } from './bedrock-generation-state';
import { assembleListingCopy, type ListingCreativeCopy, type ListingCopyComponent } from './listing-copy-prompt';
import { buildListingCopyContext, componentOutput, creativeComponent, listingCopyInputHash } from './listing-copy-plan';
import type { ListingEditorContext, ListingEditorData } from './listing-editor';
import type { GeneratedListingDetails } from './combined-listing-details-prompt';

const context: ListingEditorContext = { shopId: '1', sectionId: '2', subSectionId: '3', listingId: '42' };
const tags = ['turtle art', 'sea creature art', 'nursery wall art', 'turtle nursery', 'green turtle', 'ocean nursery', 'childrens room', 'animal wall art', 'nature art', 'baby shower gift', 'wall decor', 'coastal nursery', 'playroom art'];
const physical = { title: 'Green Sea Turtle | Nursery Print',
  introduction: 'A calm green turtle brings gentle character to a child’s room.',
  about: 'The rounded shell and soft green tones give this friendly turtle a peaceful character, ready to complement a sea creature nursery theme.' };
const digital = { ...physical, title: 'Green Sea Turtle | Nursery Printable' };
const transaction = { $executeRaw: vi.fn() };
const revision = new Date('2026-11-28T12:00:00.000Z');
let data: ListingEditorData;
let states: ListingCopyState[];

function initialData(): ListingEditorData {
  return {
    context, section: { id: '2', sectionName: 'Sea Creatures Wall Art', hasEtsySection: true },
    listing: { id: '42', title: 'Saved physical title', description: 'Saved physical description',
      digitalTitle: 'Saved digital title', digitalDescription: 'Saved digital description', quantity: 10, digitalQuantity: 10,
      localDirectoryName: 'Green Sea Turtle', listingItem: 'Green Sea Turtle', listingDescription: 'Soft green tones, calm expression and a rounded shell.',
      roomTheme: 'Sea Creatures', artworkOrientation: 'portrait', etsySku: 'SEA_TURTLE', primaryColour: 'green', secondaryColour: 'beige' },
    template: { id: 1, name: 'Sea Creatures', templateType: 'single', itemCount: 1,
      printsFrames: true, digitalDownload: false, customisePrints: false, customTop: false, customBottom: false },
    etsyProducts: { config: { giftMessageEnabled: false },
      frames: [{ key: 'no_frame', label: 'No Frame', enabled: true }, { key: 'black', label: 'Black', enabled: true }],
      sizes: [{ key: 'a4', label: 'A4', enabled: true }] },
    materials: [{ id: '1', value: 'Heavyweight matte art paper, at least 200gsm' }],
    tags: tags.map((value, index) => ({ id: String(index), value })), groupItems: [],
  } as unknown as ListingEditorData;
}

function response(value: ListingCreativeCopy | string, extra: Record<string, unknown> = {}) {
  return { output: { message: { content: [{ text: typeof value === 'string' ? value : `<ETSY_COPY_DATA>${JSON.stringify(value)}</ETSY_COPY_DATA>` }] } },
    stopReason: 'end_turn', usage: { inputTokens: 700, outputTokens: 400 }, $metadata: { requestId: 'bedrock-request-42' }, ...extra };
}

function apply(copy: Partial<GeneratedListingDetails>) {
  if (copy.printTitle !== undefined) data.listing.title = copy.printTitle;
  if (copy.printDescription !== undefined) data.listing.description = copy.printDescription;
  if (copy.digitalTitle !== undefined) data.listing.digitalTitle = copy.digitalTitle;
  if (copy.digitalDescription !== undefined) data.listing.digitalDescription = copy.digitalDescription;
  if (copy.tags !== undefined) data.tags = copy.tags.map((value, index) => ({ id: String(index), value }));
}

function seed(components: ListingCopyComponent[] = ['physical', 'tags']) {
  const { source, products } = buildListingCopyContext(data);
  const creative: ListingCreativeCopy = Object.fromEntries(components.map((component) => [component,
    component === 'physical' ? physical : component === 'digital' ? digital : tags]));
  const rendered = assembleListingCopy(source, products, creative);
  apply(rendered);
  states = components.map((component) => ({ component,
    inputHash: listingCopyInputHash(source, products, component, DEFAULT_BEDROCK_MODEL_ID),
    outputHash: copyHash(componentOutput(rendered, component)), creative: creativeComponent(creative, component) }));
}

function promptAt(index: number) {
  return mocks.send.mock.calls[index][0].input.messages[0].content[0].text as string;
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AWS_REGION', 'eu-west-2');
  vi.stubEnv('AWS_DEFAULT_REGION', '');
  vi.stubEnv('AWS_BEDROCK_MODEL_ID', '');
  data = initialData();
  states = [];
  mocks.get.mockImplementation(async () => structuredClone(data));
  mocks.load.mockImplementation(async () => structuredClone(states));
  mocks.revision.mockResolvedValue(revision);
  mocks.lock.mockImplementation(async (_listingId, work) => work());
  mocks.saveStates.mockImplementation(async (_id, _model, next: ListingCopyState[]) => {
    states = [...states.filter((state) => !next.some((updated) => updated.component === state.component)), ...structuredClone(next)];
  });
  mocks.save.mockImplementation(async (_context, generated, options) => {
    await options?.afterSave?.(transaction);
    apply(generated);
  });
  mocks.sources.mockResolvedValue([]);
  mocks.send.mockResolvedValue(response({ physical, tags }));
});
afterEach(() => vi.unstubAllEnvs());

describe('selective Bedrock listing generation', () => {
  it('requests and saves only physical copy and tags when digital downloads are disabled', async () => {
    const result = await generateListingDetailsWithBedrock(context);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(promptAt(0)).toContain('REQUESTED COMPONENTS: physical, tags');
    expect(promptAt(0)).not.toContain('File dimensions');
    expect(mocks.send.mock.calls[0][0].input).toMatchObject({
      modelId: DEFAULT_BEDROCK_MODEL_ID, inferenceConfig: { maxTokens: 900, temperature: 0.3 },
      outputConfig: { textFormat: { type: 'json_schema' } },
    });
    expect(mocks.client).toHaveBeenCalledWith(expect.objectContaining({ region: 'eu-west-2', maxAttempts: 1 }));
    expect(mocks.save).toHaveBeenCalledTimes(1);
    const saved = mocks.save.mock.calls[0][1];
    expect(saved).toMatchObject({ printTitle: physical.title, tags });
    expect(saved).not.toHaveProperty('digitalTitle');
    expect(saved).not.toHaveProperty('digitalDescription');
    expect(saved.printDescription).not.toMatch(/digital|download|JPEG/iu);
    expect(result.listing.digitalDescription).toBe('Saved digital description');
    expect(mocks.saveStates).toHaveBeenCalledWith(42, DEFAULT_BEDROCK_MODEL_ID,
      expect.arrayContaining([expect.objectContaining({ component: 'physical' }), expect.objectContaining({ component: 'tags' })]), transaction);
    expect(mocks.destroy).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['plain JSON', JSON.stringify({ physical, tags })],
    ['a fenced JSON object', `\`\`\`json\n${JSON.stringify({ physical, tags })}\n\`\`\``],
  ])('saves valid copy returned as %s without another paid request', async (_format, text) => {
    mocks.send.mockResolvedValue(response(text));
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save.mock.calls[0][1]).toMatchObject({ printTitle: physical.title, tags });
    expect(mocks.save.mock.calls[0][1].printDescription).toContain(physical.introduction);
    expect(mocks.save.mock.calls[0][1].printDescription).toContain(physical.about);
    expect(mocks.save.mock.calls[0][1]).not.toHaveProperty('digitalDescription');
    expect(mocks.saveStates).toHaveBeenCalledTimes(1);
  });

  it.each([
    'eu.anthropic.claude-sonnet-4-6',
    'arn:aws:bedrock:eu-west-2:123456789012:inference-profile/eu.anthropic.claude-sonnet-4-6',
  ])('requests native structured output for supported inference profile %s', async (modelId) => {
    vi.stubEnv('AWS_BEDROCK_MODEL_ID', modelId);
    mocks.send.mockResolvedValue(response(JSON.stringify({ physical, tags })));
    await generateListingDetailsWithBedrock(context);
    const input = mocks.send.mock.calls[0][0].input;
    expect(input.modelId).toBe(modelId);
    expect(input.outputConfig).toMatchObject({ textFormat: { type: 'json_schema' } });
    const schema = JSON.parse(input.outputConfig.textFormat.structure.jsonSchema.schema);
    expect(Object.keys(schema.properties).sort()).toEqual(['physical', 'tags']);
    expect(schema.required.slice().sort()).toEqual(['physical', 'tags']);
    expect(schema.additionalProperties).toBe(false);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it.each([
    'amazon.nova-lite-v1:0',
    'arn:aws:bedrock:eu-west-2:123456789012:application-inference-profile/opaque-profile',
  ])('keeps models without known native schema support on the prompt JSON path: %s', async (modelId) => {
    vi.stubEnv('AWS_BEDROCK_MODEL_ID', modelId);
    mocks.send.mockResolvedValue(response(JSON.stringify({ physical, tags })));
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send.mock.calls[0][0].input).not.toHaveProperty('outputConfig');
    expect(mocks.save.mock.calls[0][1]).toMatchObject({ printTitle: physical.title, tags });
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('makes no Bedrock request or generated-copy save when successful inputs and output are unchanged', async () => {
    seed();
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.client).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveStates).not.toHaveBeenCalled();
  });

  it('requests only digital copy and tags for a digital-only template', async () => {
    data.template = { ...data.template!, printsFrames: false, digitalDownload: true };
    mocks.send.mockResolvedValue(response({ digital, tags }));
    await generateListingDetailsWithBedrock(context);
    expect(promptAt(0)).toContain('REQUESTED COMPONENTS: digital, tags');
    expect(promptAt(0)).not.toContain('File dimensions');
    const saved = mocks.save.mock.calls[0][1];
    expect(saved).toMatchObject({ digitalTitle: digital.title, tags });
    expect(saved.digitalDescription).toContain('NO PHYSICAL ITEM WILL BE SENT');
    expect(saved.digitalDescription).toContain('File dimensions: 7016 × 9933 px');
    expect(saved).not.toHaveProperty('printTitle');
    expect(saved).not.toHaveProperty('printDescription');
    expect(data.listing.description).toBe('Saved physical description');
  });

  it('generates newly enabled digital copy while reusing physical prose and rebuilding its promotion locally', async () => {
    seed();
    data.template = { ...data.template!, digitalDownload: true };
    mocks.send.mockResolvedValue(response({ digital, tags }));
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(promptAt(0)).toContain('REQUESTED COMPONENTS: digital, tags');
    const saved = mocks.save.mock.calls[0][1];
    expect(saved.printTitle).toBe(physical.title);
    expect(saved.printDescription).toContain(physical.about);
    expect(saved.printDescription).toContain('PREFER A DIGITAL DOWNLOAD?');
    expect(saved.digitalTitle).toBe(digital.title);
  });

  it('rebuilds changed factual sections locally without another paid request', async () => {
    seed();
    const before = data.listing.description;
    data.etsyProducts.sizes = [{ key: 'a3', label: 'A3', enabled: true }] as ListingEditorData['etsyProducts']['sizes'];
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(data.listing.description).not.toBe(before);
    expect(data.listing.description).toContain('29.7 × 42 cm');
    expect(mocks.save.mock.calls[0][1]).not.toHaveProperty('tags');
    expect(mocks.saveStates.mock.calls[0][2]).toHaveLength(1);
  });

  it('preserves manually edited tags while requesting only the pending physical component', async () => {
    seed();
    states = states.filter((state) => state.component === 'tags');
    data.tags = [{ id: '99', value: 'my manual tag' }];
    mocks.send.mockResolvedValue(response({ physical }));
    await generateListingDetailsWithBedrock(context);
    expect(promptAt(0)).toContain('REQUESTED COMPONENTS: physical');
    expect(promptAt(0)).not.toContain('REQUESTED COMPONENTS: physical, tags');
    expect(mocks.save.mock.calls[0][1]).not.toHaveProperty('tags');
    expect(data.tags).toEqual([{ id: '99', value: 'my manual tag' }]);
  });

  it('repairs only overlong tags and retains the first valid creative product copy', async () => {
    const invalidTags = [...tags.slice(0, 12), 'blue morpho butterfly'];
    mocks.send.mockResolvedValueOnce(response({ physical, tags: invalidTags }))
      .mockResolvedValueOnce(response({ tags }));
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(promptAt(1)).toContain('REQUESTED COMPONENTS: tags');
    expect(promptAt(1)).toContain('TAG REPAIR');
    expect(promptAt(1)).not.toContain(physical.about);
    expect(mocks.send.mock.calls[1][0].input.inferenceConfig.maxTokens).toBe(300);
    expect(mocks.save.mock.calls[0][1].printTitle).toBe(physical.title);
    expect(mocks.save.mock.calls[0][1].printDescription).toContain(physical.about);
    expect(mocks.save.mock.calls[0][1].tags).toEqual(tags);
    expect(mocks.usage.mock.calls.map(([event]) => event.purpose)).toEqual(['listing-copy', 'listing-tag-repair']);
  });

  it('repairs overlong tags from plain JSON while preserving all first-response product prose', async () => {
    const invalidTags = [...tags.slice(0, 12), 'blue morpho butterfly'];
    mocks.send.mockResolvedValueOnce(response(JSON.stringify({ physical, tags: invalidTags })))
      .mockResolvedValueOnce(response(JSON.stringify({ tags })));
    await generateListingDetailsWithBedrock(context);
    expect(mocks.send).toHaveBeenCalledTimes(2);
    expect(promptAt(1)).toContain('REQUESTED COMPONENTS: tags');
    expect(promptAt(1)).not.toContain(physical.introduction);
    expect(promptAt(1)).not.toContain(physical.about);
    const repairInput = mocks.send.mock.calls[1][0].input;
    expect(repairInput.inferenceConfig.maxTokens).toBe(300);
    expect(repairInput.outputConfig).toMatchObject({ textFormat: { type: 'json_schema' } });
    const schema = JSON.parse(repairInput.outputConfig.textFormat.structure.jsonSchema.schema);
    expect(Object.keys(schema.properties)).toEqual(['tags']);
    expect(schema.required).toEqual(['tags']);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    expect(mocks.save.mock.calls[0][1]).toMatchObject({ printTitle: physical.title, tags });
    expect(mocks.save.mock.calls[0][1].printDescription).toContain(physical.introduction);
    expect(mocks.save.mock.calls[0][1].printDescription).toContain(physical.about);
    expect(mocks.saveStates.mock.calls[0][2]).toEqual(expect.arrayContaining([
      expect.objectContaining({ component: 'physical', creative: { physical } }),
      expect.objectContaining({ component: 'tags', creative: { tags } }),
    ]));
  });

  it('rewrites only tags without changing quantities, SKU, colours or descriptions', async () => {
    seed();
    data.listing.quantity = 0; data.listing.digitalQuantity = 0; data.listing.etsySku = '';
    const before = data.listing.description;
    mocks.send.mockResolvedValue(response({ tags }));
    await generateListingDetailsWithBedrock(context, { force: true, components: ['tags'] });
    expect(promptAt(0)).toContain('REQUESTED COMPONENTS: tags');
    expect(mocks.save.mock.calls[0][1]).toEqual({ tags });
    expect(mocks.save.mock.calls[0][2]).toEqual(expect.objectContaining({ expectedUpdatedAt: revision }));
    expect(data.listing.description).toBe(before);
    expect(mocks.details).not.toHaveBeenCalled();
    expect(mocks.sku).not.toHaveBeenCalled();
    expect(mocks.colours).not.toHaveBeenCalled();
  });

  it('records provider usage and refuses truncated output without saving or retrying', async () => {
    mocks.send.mockResolvedValue(response({ physical, tags }, { stopReason: 'max_tokens', usage: { inputTokens: 701, outputTokens: 900 } }));
    await expect(generateListingDetailsWithBedrock(context)).rejects.toThrow('response limit');
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveStates).not.toHaveBeenCalled();
    expect(mocks.details).not.toHaveBeenCalled();
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({
      listingId: 42, modelId: DEFAULT_BEDROCK_MODEL_ID, purpose: 'listing-copy', outcome: 'truncated',
      inputTokens: 701, outputTokens: 900, requestId: 'bedrock-request-42', stopReason: 'max_tokens',
    }));
    expect(JSON.stringify(mocks.usage.mock.calls)).not.toContain(physical.about);
  });

  it.each(['content_filtered', 'guardrail_intervened'])('rejects %s output without saving or another paid request', async (stopReason) => {
    mocks.send.mockResolvedValue(response(JSON.stringify({ physical, tags }), { stopReason }));
    await expect(generateListingDetailsWithBedrock(context)).rejects.toThrow('filtered the listing-copy response');
    expect(mocks.send).toHaveBeenCalledTimes(1);
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveStates).not.toHaveBeenCalled();
    expect(mocks.details).not.toHaveBeenCalled();
    expect(mocks.sku).not.toHaveBeenCalled();
    expect(mocks.colours).not.toHaveBeenCalled();
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'listing-copy', stopReason, outcome: 'error' }));
  });

  it('does not make another paid request for invalid JSON or missing required fields', async () => {
    for (const invalid of ['<ETSY_COPY_DATA>{invalid}</ETSY_COPY_DATA>', '{"physical":', '```json\n{invalid}\n```',
      JSON.stringify({ physical }), `<ETSY_COPY_DATA>${JSON.stringify({ physical })}</ETSY_COPY_DATA>`]) {
      mocks.send.mockClear().mockResolvedValue(response(invalid));
      await expect(generateListingDetailsWithBedrock(context)).rejects.toThrow();
      expect(mocks.send).toHaveBeenCalledTimes(1);
    }
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveStates).not.toHaveBeenCalled();
  });

  it('refuses to overwrite copy when source facts change while the model is running', async () => {
    mocks.send.mockImplementation(async () => {
      data.listing.listingDescription = 'The turtle now has a different pose.';
      return response({ physical, tags });
    });
    await expect(generateListingDetailsWithBedrock(context)).rejects.toThrow('listing changed during');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(mocks.saveStates).not.toHaveBeenCalled();
    expect(mocks.usage).toHaveBeenCalledWith(expect.objectContaining({ outcome: 'success' }));
  });

  it('refuses stale physical orientation facts even though orientation needs no new creative', async () => {
    mocks.send.mockImplementation(async () => {
      data.listing.artworkOrientation = 'landscape';
      return response({ physical, tags });
    });
    await expect(generateListingDetailsWithBedrock(context)).rejects.toThrow('listing changed during');
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('refuses to overwrite a manual edit made while the model is running', async () => {
    mocks.send.mockImplementation(async () => {
      data.listing.description = 'Edited by the user while waiting.';
      return response({ physical, tags });
    });
    await expect(generateListingDetailsWithBedrock(context)).rejects.toThrow('listing changed during');
    expect(mocks.save).not.toHaveBeenCalled();
    expect(data.listing.description).toBe('Edited by the user while waiting.');
  });

  it('generates a disabled-digital grouped listing from every selected source artwork', async () => {
    data.template = { ...data.template!, templateType: 'multiple', itemCount: 2 };
    data.listing.listingItem = 'Sea creatures';
    data.listing.listingDescription = '';
    data.groupItems = [{ id: '51', position: 1 }, { id: '52', position: 2 }] as ListingEditorData['groupItems'];
    mocks.sources.mockResolvedValue([
      { id: 51, title: 'Turtle', localDirectoryName: 'Turtle', listingItem: 'Turtle', listingDescription: 'Soft green shell.', artworkOrientation: 'portrait', roomTheme: 'Sea', primaryColour: 'green', secondaryColour: 'blue' },
      { id: 52, title: 'Shark', localDirectoryName: 'Shark', listingItem: 'Shark', listingDescription: 'Friendly blue shark.', artworkOrientation: 'landscape', roomTheme: 'Sea', primaryColour: 'blue', secondaryColour: 'green' },
    ]);
    await generateMultipleListingDetailsWithBedrock(context);
    expect(promptAt(0)).toContain('Soft green shell.');
    expect(promptAt(0)).toContain('Friendly blue shark.');
    expect(promptAt(0)).toContain('REQUESTED COMPONENTS: physical, tags');
    expect(mocks.sources).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: [51, 52] } } }));
    const saved = mocks.save.mock.calls[0][1];
    expect(saved.printDescription).toContain('set of 2 prints');
    expect(saved.printDescription).toContain('Included artworks: Turtle, Shark.');
    expect(saved).not.toHaveProperty('digitalDescription');
  });
});
