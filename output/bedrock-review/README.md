# Bedrock request review

Real listing: **Mr Scarecrow on a Red Tractor** (ID 512), shop 66615491, section Scarecrows. Physical products are enabled; effective digital downloads are disabled by the listing override.

- [Before](before.md): exact populated original Generate request. It requested physical copy, digital copy and tags even for this physical-only listing.
- [After](after.md): exact populated new first-generation request for the same captured editor inputs.
- [Physical copy only](after-physical-only.md) and [tags only](after-tags-only.md): populated selective requests for the same listing when only that component needs inference.
- [Before conditional retry](before-tag-retry-example.md) and [after conditional retry](after-tag-retry-example.md): executable examples using an illustrative overlong tag, not actual model responses.
- [Separate Pinterest request](pinterest-before.md): listing Generate does not trigger Pinterest.
- The JSON request files show model, message blocks and inference settings, including separate conditional retry envelopes. `source-snapshot.json` preserves the full mapped editor inputs and safe product configuration used by both versions; it contains no credentials.

First-request text falls from **36,758** to **3,720 characters** (89.9% less). Character counts are measured locally; token usage and prices require actual Bedrock usage records. Output savings also come from omitting the disabled digital description and rendering fixed headings, specifications, file guides, ordering, delivery and licence sections in the application. Current saved titles, descriptions and manual tags are not included in the new inference prompt.

Generate sends one initial listing-copy request, or zero when its creative is reusable. Mockups and the six artwork masters are generated locally. Physical fulfilment still needs those six master files; the customer printing guide, Dropbox and delivery PDF are skipped when downloads are disabled.

The first generation establishes component fingerprints. Existing legacy copy without fingerprints needs that initial compact generation. Later unchanged runs reuse stored component output and make no inference calls; a change requests only affected components. Manual edits of successful copy are preserved while its creative inputs remain unchanged. Retry examples are conditional and do not imply that a second request always occurs.

No Bedrock inference, listing saves, product initialization, publishing, or database writes were performed for these exports. The exporter rejects database write operations.

Reproduce from the repository root:

```powershell
node --env-file=.env --env-file-if-exists=.env.local scripts/export-bedrock-prompts.cjs --before
node --env-file=.env --env-file-if-exists=.env.local scripts/export-bedrock-prompts.cjs --after
```

The before step uses the preserved baseline source. The after step uses the saved baseline editor snapshot, so the comparison uses identical input data.

The new requests ask for a plain JSON object and use native JSON-schema output on Sonnet 4.6. The schema is included in the corresponding JSON request files. The parser also accepts legacy marked replies and unambiguous JSON code fences, while retaining all field and tag validation. Changing only the response envelope preserves already successful creative-cache entries.
