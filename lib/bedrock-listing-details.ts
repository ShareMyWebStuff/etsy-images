import { BedrockRuntimeClient, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import {
  getListingEditorData, saveGeneratedListingComponents, saveListingDetails,
  setListingColoursFromThumbnail, setListingEtsySku,
  type ListingEditorContext, type ListingEditorData,
} from '@/lib/listing-editor';
import { normalizeListingArtworkOrientation } from '@/lib/listing-print-crops';
import { prisma } from '@/lib/prisma';
import { GeneratedEtsyTagLengthError } from '@/lib/generated-etsy-tags';
import { ETSY_PRIMARY_COLOURS } from '@/lib/etsy-colours';
import {
  assembleListingCopy, parseListingCopyPayload, parseListingCopyResponse,
  type ListingCopyComponent, type ListingCopySource,
} from '@/lib/listing-copy-prompt';
import {
  buildListingCopyContext, buildListingTagRepairPrompt, componentOutput, creativeComponent,
  existingListingCopy, listingCopyInputHash, planListingCopy,
} from '@/lib/listing-copy-plan';
import {
  copyHash, loadListingCopyRevision, loadListingCopyStates, recordBedrockUsage, saveListingCopyStates, withListingCopyLock,
  type ListingCopyState,
} from '@/lib/bedrock-generation-state';
import { buildListingCopyOutputConfig } from '@/lib/listing-copy-output';

export { buildListingCopyContext, buildListingTagRepairPrompt } from '@/lib/listing-copy-plan';
export const DEFAULT_BEDROCK_MODEL_ID = 'anthropic.claude-sonnet-4-6';
const BEDROCK_REQUEST_TIMEOUT_MS = 240_000;

function configuredModelId() {
  return process.env.AWS_BEDROCK_MODEL_ID?.trim() || DEFAULT_BEDROCK_MODEL_ID;
}

async function sendListingDetailsPrompt(
  prompt: string, modelId: string, listingId: number, components: ListingCopyComponent[], repair = false,
) {
  const region = process.env.AWS_REGION?.trim() || process.env.AWS_DEFAULT_REGION?.trim();
  if (!region) throw new Error('Set AWS_REGION before generating listing details with AWS Bedrock.');
  const outputConfig = buildListingCopyOutputConfig(modelId, components);
  const client = new BedrockRuntimeClient({ region, maxAttempts: 1,
    requestHandler: new NodeHttpHandler({ connectionTimeout: 10_000,
      requestTimeout: BEDROCK_REQUEST_TIMEOUT_MS, socketTimeout: BEDROCK_REQUEST_TIMEOUT_MS,
      throwOnRequestTimeout: true }) });
  const startedAt = Date.now();
  const purpose = repair ? 'listing-tag-repair' : 'listing-copy';
  let response;
  try {
    response = await client.send(new ConverseCommand({ modelId,
      messages: [{ role: 'user', content: [{ text: prompt }] }],
      ...(outputConfig ? { outputConfig } : {}),
      inferenceConfig: { maxTokens: components.reduce((sum, component) => sum + (component === 'tags' ? 300 : 600), 0), temperature: 0.3 },
    }));
  } catch (error) {
    await recordBedrockUsage({ modelId, listingId, purpose, outcome: 'error', durationMs: Date.now() - startedAt });
    const failure = error as { name?: string; code?: string; message?: string } | null;
    if (failure?.name === 'TimeoutError' || failure?.code === 'ETIMEDOUT') {
      throw new Error(`AWS Bedrock did not finish generating listing details within ${BEDROCK_REQUEST_TIMEOUT_MS / 1000} seconds. Please try Generate again.`, { cause: error });
    }
    if (failure?.name === 'ValidationException' && /model (?:identifier|id)|inference.profile/i.test(failure.message ?? '')) {
      throw new Error(`AWS Bedrock model "${modelId}" is not available in region "${region}". Set AWS_BEDROCK_MODEL_ID to an active model or inference profile.`, { cause: error });
    }
    throw error;
  } finally {
    client.destroy();
  }
  const responseText = response.output?.message?.content
    ?.flatMap((block) => typeof block.text === 'string' ? [block.text] : []).join('\n').trim();
  const truncated = response.stopReason === 'max_tokens';
  const filtered = ['content_filtered', 'guardrail_intervened'].includes(response.stopReason ?? '');
  await recordBedrockUsage({ modelId, listingId, purpose, ...response.usage,
    requestId: response.$metadata?.requestId, stopReason: response.stopReason,
    outcome: truncated ? 'truncated' : filtered ? 'error' : responseText ? 'success' : 'empty', durationMs: Date.now() - startedAt });
  if (truncated) throw new Error('AWS Bedrock reached the listing-copy response limit. No generated copy was saved. Please try again.');
  if (filtered) throw new Error('AWS Bedrock filtered the listing-copy response. No generated copy was saved. Review the artwork description before trying again.');
  if (!responseText) throw new Error('AWS Bedrock returned an empty listing-details response.');
  return responseText;
}

async function groupSources(data: ListingEditorData): Promise<ListingCopySource['items']> {
  if (data.template?.templateType !== 'multiple') return undefined;
  if (data.groupItems.length !== data.template.itemCount) throw new Error(`Select exactly ${data.template.itemCount} grouped listings before generating details.`);
  const sourceRows = await prisma.etsyListing.findMany({
    where: { id: { in: data.groupItems.map((item) => Number(item.id)) } },
    select: { id: true, title: true, localDirectoryName: true, listingItem: true,
      listingDescription: true, artworkOrientation: true, roomTheme: true, primaryColour: true,
      secondaryColour: true, ourCategory: { select: { roomTheme: true } } },
  });
  const sourceById = new Map(sourceRows.map((source) => [source.id, source]));
  return data.groupItems.map((item, index) => {
    const source = sourceById.get(Number(item.id));
    if (!source) throw new Error('One or more grouped source listings could not be loaded.');
    const listingName = source.localDirectoryName?.trim() || source.listingItem?.trim() || source.title;
    if (!source.listingDescription?.trim()) throw new Error(`Complete the Listing Description for ${listingName} first.`);
    return { position: index + 1, listingName, itemName: source.listingItem?.trim() || listingName,
      description: source.listingDescription.trim(), roomTheme: source.roomTheme?.trim() || source.ourCategory?.roomTheme.trim() || data.listing.roomTheme,
      orientation: normalizeListingArtworkOrientation(source.artworkOrientation),
      primaryColour: source.primaryColour ?? '', secondaryColour: source.secondaryColour ?? '' };
  });
}

function assertSource(source: ListingCopySource) {
  const missing = Object.entries({ 'Section name': source.sectionName, 'Listing name': source.listingName,
    'Listing item': source.subject, 'Listing description': source.description, 'Room theme': source.roomTheme })
    .filter(([label, value]) => !value?.trim() && !(label === 'Listing description' && source.items?.length))
    .map(([label]) => label);
  if (missing.length) throw new Error(`Complete ${missing.join(', ')} on Overview before generating details.`);
}

function chooseGroupColours(items: NonNullable<ListingCopySource['items']>) {
  const allowed = new Set<string>(ETSY_PRIMARY_COLOURS.map(({ value }) => value));
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const [colour, weight] of [[item.primaryColour, 2], [item.secondaryColour, 1]] as const) {
      if (allowed.has(colour)) counts.set(colour, (counts.get(colour) ?? 0) + weight);
    }
  }
  return [...counts].sort(([a, av], [b, bv]) => bv - av || a.localeCompare(b)).map(([colour]) => colour);
}

type ListingCopyGenerationOptions = { force?: boolean; components?: ListingCopyComponent[] };

async function generateListingCopy(context: ListingEditorContext, grouped: boolean, options: ListingCopyGenerationOptions) {
  const listingId = Number(context.listingId);
  if (!Number.isSafeInteger(listingId) || listingId < 1) throw new Error('Invalid listing id.');
  return withListingCopyLock(listingId, async () => {
    const data = await getListingEditorData(context);
    if (!data) throw new Error('Listing not found.');
    if ((data.template?.templateType === 'multiple') !== grouped) throw new Error('The listing template changed. Reload the listing before generating.');
    const items = await groupSources(data);
    const { source, products } = buildListingCopyContext(data, items);
    assertSource(source);
    if (products.physical && !products.framed && !products.unframed) {
      throw new Error('Enable a framed or unframed print option before generating physical copy.');
    }
    const modelId = configuredModelId();
    const stored = await loadListingCopyStates(listingId);
    const current = existingListingCopy(data);
    const plan = planListingCopy(source, products, current, stored, modelId, options.force, options.components);
    let generated = { ...plan.localCopy };
    const states: ListingCopyState[] = [...plan.states];
    if (plan.prompt) {
      let response = await sendListingDetailsPrompt(plan.prompt, modelId, listingId, plan.pending);
      let creative;
      try {
        creative = parseListingCopyResponse(response, plan.pending);
      } catch (error) {
        if (!(error instanceof GeneratedEtsyTagLengthError) || !plan.pending.includes('tags')) throw error;
        const raw = parseListingCopyPayload(response);
        const repair = await sendListingDetailsPrompt(buildListingTagRepairPrompt(source, products, raw.tags as string[]), modelId, listingId, ['tags'], true);
        const repairedTags = parseListingCopyResponse(repair, ['tags']).tags;
        response = `<ETSY_COPY_DATA>${JSON.stringify({ ...raw, tags: repairedTags })}</ETSY_COPY_DATA>`;
        creative = parseListingCopyResponse(response, plan.pending);
      }
      const rendered = assembleListingCopy(source, products, creative);
      generated = { ...generated, ...rendered };
      for (const component of plan.pending) states.push({ component,
        inputHash: plan.inputHashes[component]!, outputHash: copyHash(componentOutput(rendered, component)),
        creative: creativeComponent(creative, component) });
    }
    if (Object.keys(generated).length) {
      const expectedUpdatedAt = await loadListingCopyRevision(listingId);
      const latest = await getListingEditorData(context);
      if (!latest) throw new Error('Listing not found.');
      const latestContext = buildListingCopyContext(latest, await groupSources(latest));
      const latestCopy = existingListingCopy(latest);
      for (const state of states) {
        if (listingCopyInputHash(latestContext.source, latestContext.products, state.component, modelId) !== state.inputHash
          || copyHash(componentOutput(current, state.component)) !== copyHash(componentOutput(latestCopy, state.component))
          || copyHash(latestContext.source) !== copyHash(source)
          || copyHash(latestContext.products) !== copyHash(products)) {
          throw new Error('The listing changed during copy generation. No generated copy was saved. Please Generate again with the latest settings.');
        }
      }
      await saveGeneratedListingComponents(context, generated, {
        expectedUpdatedAt,
        afterSave: (transaction) => saveListingCopyStates(listingId, modelId, states, transaction),
      });
    }
    const tagsOnly = plan.components.length === 1 && plan.components[0] === 'tags';
    const quantities = {
      ...(products.physical && (data.listing.quantity ?? 0) <= 0 ? { quantity: 999 } : {}),
      ...(products.digital && (data.listing.digitalQuantity ?? 0) <= 0 ? { digitalQuantity: 999 } : {}),
    };
    if (!tagsOnly && Object.keys(quantities).length) await saveListingDetails({ ...context, ...quantities });
    if (!tagsOnly && !data.listing.etsySku) await setListingEtsySku(context);
    if (!tagsOnly && items?.length) {
      const colours = chooseGroupColours(items);
      if (!data.listing.primaryColour || !data.listing.secondaryColour) {
        if (colours.length >= 2) await saveListingDetails({ ...context, primaryColour: colours[0], secondaryColour: colours[1] });
        else await setListingColoursFromThumbnail(context);
      }
    } else if (!tagsOnly) {
      await setListingColoursFromThumbnail(context);
    }
    const refreshed = await getListingEditorData(context);
    if (!refreshed) throw new Error('The generated copy was saved, but the listing could not be reloaded.');
    return refreshed;
  }, copyHash({ context, grouped, force: options.force ?? false, components: options.components?.slice().sort() }));
}

export function generateListingDetailsWithBedrock(context: ListingEditorContext, options: ListingCopyGenerationOptions = {}) {
  return generateListingCopy(context, false, options);
}

export function generateMultipleListingDetailsWithBedrock(context: ListingEditorContext, options: ListingCopyGenerationOptions = {}) {
  return generateListingCopy(context, true, options);
}
