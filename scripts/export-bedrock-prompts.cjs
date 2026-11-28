// Export real, populated Bedrock request examples without inference or database writes.
// node --env-file=.env --env-file-if-exists=.env.local scripts/export-bedrock-prompts.cjs --before
// node --env-file=.env --env-file-if-exists=.env.local scripts/export-bedrock-prompts.cjs --after
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { PrismaClient } = require('@prisma/client');

const directory = path.resolve('output/bedrock-review');
const flags = new Set(process.argv.slice(2));
const json = value => JSON.stringify(value, (_key, item) => typeof item === 'bigint' ? item.toString() : item, 2);
const write = (name, value) => fs.writeFile(path.join(directory, name), typeof value === 'string' ? value : json(value));
const read = async name => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'));
const digest = value => createHash('sha256').update(value).digest('hex');
const defaultModel = 'anthropic.claude-sonnet-4-6';
const modelId = () => process.env.AWS_BEDROCK_MODEL_ID?.trim() || defaultModel;
const request = (prompt, maxTokens) => ({ modelId: modelId(), messages: [{ role: 'user', content: [{ text: prompt }] }], inferenceConfig: { maxTokens, temperature: 0.3 } });
const promptDocument = (title, description, prompt) => `# ${title}\n\n${description}\n\nThe complete user-message text follows. It contains ${Array.from(prompt).length.toLocaleString('en-GB')} characters. There are no image content blocks.\n\n\`\`\`text\n${prompt}\n\`\`\`\n`;

async function preserveBaselineSources() {
  const names = ['bedrock-listing-details', 'combined-listing-details-prompt', 'details-generate-prompt', 'download-details-prompt', 'generated-etsy-tags', 'etsy-listing-title'];
  await fs.mkdir(path.join(directory, 'baseline-source'), { recursive: true });
  for (const name of names) {
    const target = path.join(directory, 'baseline-source', `${name}.ts`);
    let source;
    try { source = await fs.readFile(target, 'utf8'); }
    catch { source = await fs.readFile(path.resolve('lib', `${name}.ts`), 'utf8'); }
    for (const dependency of names) source = source.replaceAll(`@/lib/${dependency}`, `./${dependency}`);
    await fs.writeFile(target, source);
  }
}

async function exportBefore(vite, database) {
  await preserveBaselineSources();
  const { getListingForContext, mapEditorData } = await vite.ssrLoadModule('/lib/listing-editor.ts');
  const { effectiveListingTemplateSettings } = await vite.ssrLoadModule('/lib/listing-template-settings.ts');
  const rows = await database.etsyListing.findMany({
    where: { isLocal: true, subSectionId: { not: null }, listingDescription: { not: null } },
    include: { ourCategory: true, productConfig: true, subSection: true }, orderBy: { id: 'asc' },
  });
  const eligible = rows.filter(row => row.ourCategory?.templateType !== 'multiple'
    && effectiveListingTemplateSettings(row.ourCategory, row.productConfig).printsFrames
    && !effectiveListingTemplateSettings(row.ourCategory, row.productConfig).digitalDownload
    && row.productConfig?.digitalDownload === false && row.listingDescription.length > 150
    && row.thumbnailWidthPixels && row.thumbnailHeightPixels);
  const selected = eligible.find(row => row.id === 512) ?? eligible[0];
  if (!selected) throw new Error('No complete physical-only source listing was found.');
  const context = { shopId: selected.shopId, sectionId: String(selected.subSection.shopSectionId), subSectionId: String(selected.subSectionId), listingId: String(selected.id) };
  // getListingEditorData initializes product rows. Use its underlying read/mapping
  // steps with a database client that rejects writes, including legacy metadata writes.
  const source = await getListingForContext(context);
  const data = await mapEditorData(context, source);
  const { buildCombinedListingDetailsPrompt, missingCombinedListingDetailsPromptFields } = await vite.ssrLoadModule('/output/bedrock-review/baseline-source/combined-listing-details-prompt.ts');
  const { formatPhysicalPrintSizesForPrompt } = await vite.ssrLoadModule('/output/bedrock-review/baseline-source/details-generate-prompt.ts');
  const { printableDownloadDescriptionGuide } = await vite.ssrLoadModule('/lib/printable-download-specs.ts');
  const areas = data.etsyProducts.config.customisePrints ? [data.etsyProducts.config.customTop ? 'top' : null, data.etsyProducts.config.customBottom ? 'bottom' : null].filter(Boolean) : [];
  const values = {
    sectionName: data.section.sectionName, listingName: data.listing.localDirectoryName ?? data.listing.title,
    animalName: data.listing.listingItem, animalDescription: data.listing.listingDescription, roomTheme: data.listing.roomTheme,
    digitalDownload: data.etsyProducts.config.digitalDownload,
    paperDetails: data.materials.map(({ value }) => value).join(', ') || 'Heavyweight matte art paper, at least 200gsm',
    printSizes: formatPhysicalPrintSizesForPrompt(data.etsyProducts.sizes.filter(size => size.enabled)),
    frameColours: data.etsyProducts.frames.filter(frame => frame.key !== 'no_frame' && frame.enabled).map(frame => frame.key === 'oak' ? 'Natural Oak' : frame.label).join(', '),
    personalisationDetails: areas.length ? `Optional ${areas.join(' and ')} text personalisation is available.` : '',
    giftMessageEnabled: data.etsyProducts.config.giftMessageEnabled,
    digitalFilesIncluded: printableDownloadDescriptionGuide(data.listing.artworkOrientation), orientation: data.listing.artworkOrientation,
    fileType: 'jpeg', recommendedPaper: 'Good-quality matte photo or art paper around 200–250 gsm',
    licenceType: 'Personal use only: printing for the buyer’s own home décor or one personal printed gift is permitted. File sharing, redistribution, digital resale, commercial reproduction, selling printed copies, and modifying the artwork for resale are prohibited. A printing service may receive the relevant file only to produce the permitted personal print or gift.',
  };
  const missing = missingCombinedListingDetailsPromptFields(values);
  if (missing.length) throw new Error(`The selected listing needs: ${missing.join(', ')}.`);
  const prompt = buildCombinedListingDetailsPrompt(values);
  const { generateValidatedListingResponse, GeneratedEtsyTagLengthError } = await vite.ssrLoadModule('/output/bedrock-review/baseline-source/generated-etsy-tags.ts');
  const intercepted = [];
  let parseCount = 0;
  await generateValidatedListingResponse(prompt, async text => { intercepted.push(text); return ''; }, () => {
    if (!parseCount++) throw new GeneratedEtsyTagLengthError(['scarecrow nursery wall art']);
    return true;
  });
  const pin = await database.pinterestPin.findFirst({ where: { listingId: selected.id }, orderBy: { id: 'asc' } });
  let pinterest = null;
  if (pin) {
    const { loadPinterestDescriptionSource } = await vite.ssrLoadModule('/lib/pinterest/description-service.ts');
    pinterest = { pinId: pin.id, ...(await loadPinterestDescriptionSource(selected.id, pin.boardId, pin.destinationUrl, pin.creativeType)) };
  }
  const snapshot = {
    capturedAt: new Date().toISOString(), selection: { id: selected.id, name: values.listingName, context,
      effectiveProducts: effectiveListingTemplateSettings(selected.ourCategory, selected.productConfig),
      templateName: selected.ourCategory?.name, templateDigitalDownload: selected.ourCategory?.digitalDownload,
      digitalDownloadOverride: selected.productConfig?.digitalDownloadOverride },
    method: 'getListingForContext + mapEditorData with all database write operations rejected; getListingEditorData initialization deliberately bypassed',
    editorData: data, baselineValues: values, baselinePrompt: prompt, baselineCorrectionExample: intercepted[1],
    baselineRequest: request(prompt, 10000), pinterest,
  };
  await write('source-snapshot.json', snapshot);
  await write('before-request.json', snapshot.baselineRequest);
  await write('before-tag-retry-request.json', request(intercepted[1], 10000));
  await write('before.md', promptDocument(`Before: ${values.listingName}`, `Real listing ${selected.id}. Effective digital downloads are disabled. The previous Generate path still requested complete physical and digital descriptions plus tags in one response. This is the exact populated first-request text, exported without inference.`, prompt));
  await write('before-tag-retry-example.md', promptDocument('Before: conditional full-response retry', 'This request only occurred after an overlong generated tag. The response-dependent example uses the illustrative rejected tag "scarecrow nursery wall art" (26 characters). The request text is produced by the original application retry function; no model output was generated. It resends the entire original prompt and asks for all listing content again.', intercepted[1]));
  if (pinterest) {
    const pinSource = await fs.readFile(path.resolve('lib/pinterest/bedrock-copy.ts'), 'utf8');
    const system = pinSource.match(/const SYSTEM_PROMPT = `([\s\S]*?)`;/)?.[1];
    if (!system) throw new Error('Could not capture the Pinterest system prompt.');
    const text = JSON.stringify({ product: pinterest.context });
    await write('pinterest-before-request.json', { modelId: modelId(), system: [{ text: system }], messages: [{ role: 'user', content: [{ text }] }], inferenceConfig: { maxTokens: 1000, temperature: 0.2 } });
    await write('pinterest-before.md', `# Separate Pinterest description request\n\nListing ${selected.id}, Pin ${pin.id}. Generate on the listing editor does not make this request. It is made separately when creating a Pin without supplied copy or choosing Regenerate Description.\n\n## System text\n\n\`\`\`text\n${system}\n\`\`\`\n\n## User-message text\n\n\`\`\`json\n${text}\n\`\`\`\n`);
  }
  console.log(json({ mode: 'before', listingId: selected.id, name: values.listingName, effectiveDigitalDownload: snapshot.selection.effectiveProducts.digitalDownload, characters: Array.from(prompt).length, sha256: digest(prompt), pinterestPinId: pin?.id ?? null, inferenceCalls: 0, databaseWrites: 0 }));
}

async function exportAfter(vite) {
  const snapshot = await read('source-snapshot.json');
  const { buildListingCopyContext, buildListingTagRepairPrompt } = await vite.ssrLoadModule('/lib/bedrock-listing-details.ts');
  const { buildListingCopyPrompt } = await vite.ssrLoadModule('/lib/listing-copy-prompt.ts');
  const { buildListingCopyOutputConfig } = await vite.ssrLoadModule('/lib/listing-copy-output.ts');
  const nativeRequest = (prompt, components) => {
    const outputConfig = buildListingCopyOutputConfig(modelId(), components);
    return { ...request(prompt, components.reduce((sum, component) => sum + (component === 'tags' ? 300 : 600), 0)),
      ...(outputConfig ? { outputConfig } : {}) };
  };
  const { source, products } = buildListingCopyContext(snapshot.editorData);
  const components = [...(products.physical ? ['physical'] : []), ...(products.digital ? ['digital'] : []), 'tags'];
  const prompt = buildListingCopyPrompt(source, products, components);
  const repairTags = ['scarecrow nursery wall art', ...Array.from({ length: 12 }, (_, index) => `farm artwork ${index + 1}`)];
  const retry = buildListingTagRepairPrompt(source, products, repairTags);
  await write('after-request.json', nativeRequest(prompt, components));
  await write('after-tag-retry-request.json', nativeRequest(retry, ['tags']));
  await write('after.md', promptDocument(`After: ${snapshot.selection.name}`, `The same saved listing ${snapshot.selection.id} and editor inputs are used. This example is a first generation with no stored fingerprints; the application sends only its enabled physical copy and tags. An unchanged repeat reuses saved output.`, prompt));
  await write('after-tag-retry-example.md', promptDocument('After: conditional tags-only retry', 'Illustrative correction for the same rejected tag used in the before example. The application repairs only tags and retains the physical copy from the first response. No inference was performed.', retry));
  for (const component of components) {
    const selectedPrompt = buildListingCopyPrompt(source, products, [component]);
    await write(`after-${component}-only-request.json`, nativeRequest(selectedPrompt, [component]));
    await write(`after-${component}-only.md`, promptDocument(`After: ${component} only — ${snapshot.selection.name}`,
      component === 'tags' ? 'This is the tags-only request for the same listing, used by Regenerate tags or when only its tags need inference. Saved titles and descriptions are preserved.'
        : 'This is the request for physical creative copy only for the same listing. It is used when physical creative is missing or invalidated and tags are already reusable. Existing tags are preserved.', selectedPrompt));
  }
  const before = Array.from(snapshot.baselinePrompt).length;
  const after = Array.from(prompt).length;
  const result = { listingId: snapshot.selection.id, name: snapshot.selection.name, components, beforeCharacters: before, afterCharacters: after, inputCharacterReductionPercent: Number(((1 - after / before) * 100).toFixed(1)), beforeSha256: digest(snapshot.baselinePrompt), afterSha256: digest(prompt), inferenceCalls: 0, databaseWrites: 0 };
  await write('comparison.json', result);
  await write('README.md', `# Bedrock request review\n\nReal listing: **${snapshot.selection.name}** (ID ${snapshot.selection.id}), shop ${snapshot.selection.context.shopId}, section ${snapshot.editorData.section.sectionName}. Physical products are enabled; effective digital downloads are disabled by the listing override.\n\n- [Before](before.md): exact populated original Generate request. It requested physical copy, digital copy and tags even for this physical-only listing.\n- [After](after.md): exact populated new first-generation request for the same captured editor inputs.\n- [Before conditional retry](before-tag-retry-example.md) and [after conditional retry](after-tag-retry-example.md): executable examples using an illustrative overlong tag, not actual model responses.\n- [Separate Pinterest request](pinterest-before.md): listing Generate does not trigger Pinterest.\n- The JSON request files show model, message blocks and inference settings, including separate conditional retry envelopes. \`source-snapshot.json\` preserves the full mapped editor inputs and safe product configuration used by both versions; it contains no credentials.\n\nFirst-request text falls from **${before.toLocaleString('en-GB')}** to **${after.toLocaleString('en-GB')} characters** (${result.inputCharacterReductionPercent}% less). Character counts are measured locally; token usage and prices require actual Bedrock usage records. Output savings also come from omitting the disabled digital description and rendering fixed headings, specifications, file guides, ordering, delivery and licence sections in the application. Current saved titles, descriptions and manual tags are not included in the new inference prompt.\n\nThe first generation establishes component fingerprints. Existing legacy copy without fingerprints needs that initial compact generation. Later unchanged runs reuse stored component output and make no inference calls; a change requests only affected components. Manual edits of successful copy are preserved while its creative inputs remain unchanged. Retry examples are conditional and do not imply that a second request always occurs.\n\nNo Bedrock inference, listing saves, product initialization, publishing, or database writes were performed for these exports. The exporter rejects database write operations.\n\nReproduce from the repository root:\n\n\`\`\`powershell\nnode --env-file=.env --env-file-if-exists=.env.local scripts/export-bedrock-prompts.cjs --before\nnode --env-file=.env --env-file-if-exists=.env.local scripts/export-bedrock-prompts.cjs --after\n\`\`\`\n\nThe before step uses the preserved baseline source. The after step uses the saved baseline editor snapshot, so the comparison uses identical input data.\n`);
  await write('README.md', (await fs.readFile(path.join(directory, 'README.md'), 'utf8'))
    .replace('- [Before conditional retry]', '- [Physical copy only](after-physical-only.md) and [tags only](after-tags-only.md): populated selective requests for the same listing when only that component needs inference.\n- [Before conditional retry]')
    .replace('The first generation establishes component fingerprints.', 'Generate sends one initial listing-copy request, or zero when its creative is reusable. Mockups and the six artwork masters are generated locally. Physical fulfilment still needs those six master files; the customer printing guide, Dropbox and delivery PDF are skipped when downloads are disabled.\n\nThe first generation establishes component fingerprints.'));
  await write('README.md', `${await fs.readFile(path.join(directory, 'README.md'), 'utf8')}\nThe new requests ask for a plain JSON object and use native JSON-schema output on Sonnet 4.6. The schema is included in the corresponding JSON request files. The parser also accepts legacy marked replies and unambiguous JSON code fences, while retaining all field and tag validation. Changing only the response envelope preserves already successful creative-cache entries.\n`);
  console.log(json(result));
}

async function main() {
  await fs.mkdir(directory, { recursive: true });
  const base = new PrismaClient();
  const allowed = new Set(['findUnique', 'findUniqueOrThrow', 'findFirst', 'findFirstOrThrow', 'findMany', 'count', 'aggregate', 'groupBy', '$queryRaw', '$queryRawUnsafe']);
  const database = base.$extends({ query: { async $allOperations({ operation, args, query }) {
    if (!allowed.has(operation)) throw new Error(`Prompt export blocked database operation: ${operation}`);
    return query(args);
  } } });
  globalThis.prisma = database;
  const { createServer } = await import('vite');
  const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, watch: null }, resolve: { alias: { '@': process.cwd() } } });
  try {
    if (flags.has('--after')) await exportAfter(vite);
    else await exportBefore(vite, database);
  } finally { await vite.close(); await base.$disconnect(); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
