import { formatPhysicalPrintSizesForPrompt } from '@/lib/details-generate-prompt';
import type { GeneratedListingDetails } from '@/lib/combined-listing-details-prompt';
import type { ListingEditorData } from '@/lib/listing-editor';
import { effectiveListingTemplateSettings } from '@/lib/listing-template-settings';
import { printableDownloadDescriptionGuide } from '@/lib/printable-download-specs';
import { normalizeListingArtworkOrientation } from '@/lib/listing-print-crops';
import {
  assembleListingCopy, buildListingCopyPrompt,
  type ListingCopyComponent, type ListingCopyProducts, type ListingCopySource, type ListingCreativeCopy,
} from '@/lib/listing-copy-prompt';
import { copyHash, LISTING_COPY_PROMPT_VERSION, type ListingCopyState } from '@/lib/bedrock-generation-state';

export const LISTING_COPY_LICENCE = 'Personal use only: printing for the buyer’s own home décor or one personal printed gift is permitted. File sharing, redistribution, digital resale, commercial reproduction, selling printed copies, and modifying the artwork for resale are prohibited. A printing service may receive the relevant file only to produce the permitted personal print or gift.';

export function buildListingCopyContext(data: ListingEditorData, groupSources?: ListingCopySource['items']) {
  const settings = effectiveListingTemplateSettings(data.template, data.etsyProducts.config);
  const physical = settings.printsFrames || settings.customisePrints;
  const frames = data.etsyProducts.frames.filter((frame) => frame.enabled);
  const personalisationAreas = [settings.customTop ? 'top' : '', settings.customBottom ? 'bottom' : ''].filter(Boolean);
  const source: ListingCopySource = {
    sectionName: data.section.sectionName,
    listingName: data.listing.localDirectoryName?.trim() || data.listing.listingItem,
    subject: data.listing.listingItem,
    description: data.listing.listingDescription,
    roomTheme: data.listing.roomTheme,
    orientation: data.listing.artworkOrientation,
    ...(groupSources ? { items: groupSources } : {}),
  };
  const orientations = [...new Set(groupSources?.map((item) => item.orientation) ?? [source.orientation])];
  const products: ListingCopyProducts = {
    physical, digital: settings.digitalDownload,
    framed: physical && frames.some((frame) => frame.key !== 'no_frame'),
    unframed: physical && frames.some((frame) => frame.key === 'no_frame'),
    paperDetails: data.materials.map(({ value }) => value).join(', ') || 'Heavyweight matte art paper, at least 200gsm',
    printSizes: formatPhysicalPrintSizesForPrompt(data.etsyProducts.sizes.filter((size) => size.enabled)),
    frameColours: frames.filter((frame) => frame.key !== 'no_frame')
      .map((frame) => frame.key === 'oak' ? 'Natural Oak' : frame.label).join(', '),
    personalisationDetails: settings.customisePrints
      ? `Optional ${personalisationAreas.join(' and ')} text personalisation is available.` : '',
    giftMessageEnabled: data.etsyProducts.config.giftMessageEnabled,
    digitalFilesIncluded: settings.digitalDownload ? orientations.map((orientation) => [
      ...(groupSources ? [`${orientation.toUpperCase()} ARTWORK FILES`] : []),
      printableDownloadDescriptionGuide(normalizeListingArtworkOrientation(orientation)),
    ].join('\n')).join('\n\n') : '',
    recommendedPaper: 'Good-quality matte photo or art paper around 200–250 gsm',
    licenceType: LISTING_COPY_LICENCE,
    itemCount: groupSources?.length ?? 1,
  };
  return { source, products };
}

export function enabledListingCopyComponents(products: ListingCopyProducts): ListingCopyComponent[] {
  if (!products.physical && !products.digital) throw new Error('Enable at least one product format before generating listing copy.');
  return [...(products.physical ? ['physical' as const] : []), ...(products.digital ? ['digital' as const] : []), 'tags'];
}

export function componentOutput(copy: Partial<GeneratedListingDetails>, component: ListingCopyComponent) {
  if (component === 'tags') return { tags: copy.tags ?? [] };
  return component === 'physical'
    ? { printTitle: copy.printTitle ?? '', printDescription: copy.printDescription ?? '' }
    : { digitalTitle: copy.digitalTitle ?? '', digitalDescription: copy.digitalDescription ?? '' };
}

export function componentComplete(copy: Partial<GeneratedListingDetails>, component: ListingCopyComponent) {
  const values = componentOutput(copy, component);
  return Object.values(values).every((value) => Array.isArray(value)
    ? value.length > 0 && value.length <= 13 && new Set(value.map((tag) => tag.toLocaleLowerCase())).size === value.length
      && value.every((tag) => tag.trim() && Array.from(tag).length <= 20)
    : Boolean(value.trim()));
}

/** Hash creative dependencies only: standard specifications are rendered locally. */
export function listingCopyInputHash(
  source: ListingCopySource, products: ListingCopyProducts, component: ListingCopyComponent, modelId: string,
) {
  const relevantProducts = component === 'physical' ? { ...products, digital: false }
    : component === 'digital' ? { ...products, physical: false, framed: false, unframed: false, personalisationDetails: '' }
      : products;
  return copyHash({ version: LISTING_COPY_PROMPT_VERSION, modelId,
    // Response envelopes are transport formatting, not new artwork facts or copywriting rules.
    // Keep the v1 canonical representation so this JSON-format fix reuses successful creative.
    prompt: buildListingCopyPrompt(source, relevantProducts, [component], 'legacy') });
}

export function existingListingCopy(data: ListingEditorData): Partial<GeneratedListingDetails> {
  return {
    printTitle: data.listing.title, printDescription: data.listing.description,
    digitalTitle: data.listing.digitalTitle, digitalDescription: data.listing.digitalDescription,
    tags: data.tags.map(({ value }) => value),
  };
}

export function planListingCopy(
  source: ListingCopySource, products: ListingCopyProducts, current: Partial<GeneratedListingDetails>,
  stored: ListingCopyState[], modelId: string, force = false, only?: readonly ListingCopyComponent[],
) {
  const enabled = enabledListingCopyComponents(products);
  if (only && (!only.length || only.some((component) => !enabled.includes(component)))) {
    throw new Error('Choose enabled listing-copy components to generate.');
  }
  const components = only ? enabled.filter((component) => only.includes(component)) : enabled;
  const pending: ListingCopyComponent[] = [];
  const localCopy: Partial<GeneratedListingDetails> = {};
  const states: ListingCopyState[] = [];
  const inputHashes = Object.fromEntries(components.map((component) => [component,
    listingCopyInputHash(source, products, component, modelId)])) as Partial<Record<ListingCopyComponent, string>>;
  for (const component of components) {
    const state = stored.find((candidate) => candidate.component === component);
    if (force || !state || state.inputHash !== inputHashes[component]) {
      pending.push(component);
      continue;
    }
    // A manual edit of successful copy is authoritative until its creative inputs change.
    if (componentComplete(current, component) && copyHash(componentOutput(current, component)) !== state.outputHash) continue;
    const rendered = assembleListingCopy(source, products, state.creative);
    const output = componentOutput(rendered, component);
    if (copyHash(componentOutput(current, component)) !== copyHash(output)) {
      Object.assign(localCopy, output);
      states.push({ ...state, outputHash: copyHash(output) });
    }
  }
  return { components, pending, localCopy, states, inputHashes,
    prompt: pending.length ? buildListingCopyPrompt(source, products, pending) : null };
}

export function creativeComponent(copy: ListingCreativeCopy, component: ListingCopyComponent): ListingCreativeCopy {
  if (component === 'physical') return { physical: copy.physical };
  if (component === 'digital') return { digital: copy.digital };
  return { tags: copy.tags };
}

/** A retry asks only for tags and keeps already valid artwork copy. */
export function buildListingTagRepairPrompt(source: ListingCopySource, products: ListingCopyProducts, tags: string[]) {
  return `${buildListingCopyPrompt(source, products, ['tags'])}\n\nTAG REPAIR\nThe previous tags failed the 20-character limit. Preserve relevant valid phrases where possible; return a complete set of exactly 13 distinct valid tags only.\nPrevious tags (data): ${JSON.stringify(tags)}`;
}
