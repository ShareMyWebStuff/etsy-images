import { describe, expect, it } from 'vitest';
import { GeneratedEtsyTagLengthError } from '@/lib/generated-etsy-tags';
import {
  assembleListingCopy,
  buildListingCopyPrompt,
  parseListingCopyPayload,
  parseListingCopyResponse,
  type ListingCopyProducts,
  type ListingCopySource,
  type ListingCreativeCopy,
} from './listing-copy-prompt';

const source: ListingCopySource = {
  sectionName: 'Sea Creatures Wall Art', listingName: 'Green Sea Turtle', subject: 'Green Sea Turtle',
  description: 'Soft green tones, a calm expression and a rounded shell.', roomTheme: 'Sea Creatures', orientation: 'portrait',
};
const products: ListingCopyProducts = {
  physical: true, digital: true, framed: true, unframed: true,
  paperDetails: 'Heavyweight matte art paper, at least 200gsm', printSizes: 'A4 — 21 × 29.7 cm, 8 × 10 in',
  frameColours: 'Black, White, Natural Oak', personalisationDetails: 'Optional top and bottom text personalisation is available.',
  giftMessageEnabled: true, digitalFilesIncluded: 'A-SERIES FILE\nA4 — 21 × 29.7 cm\nFile dimensions: 7016 × 9933 px',
  recommendedPaper: 'Matte photo or art paper around 200–250 gsm', licenceType: 'Personal use only. No file sharing or commercial reproduction.', itemCount: 1,
};
const tags = ['turtle art', 'sea creature art', 'nursery wall art', 'turtle nursery', 'green turtle', 'ocean nursery', 'childrens room', 'animal wall art', 'nature art', 'baby shower gift', 'wall decor', 'coastal nursery', 'playroom art'];
const physical = {
  title: 'Green Sea Turtle | Nursery Print', introduction: 'Bring the calm character of this green sea turtle to a nursery or child’s bedroom with a gentle artwork inspired by the sea.',
  about: 'The softly rounded shell, gentle green tones and calm expression give this turtle a peaceful character. Its sea creature theme makes it a natural companion for an ocean inspired nursery, a reading corner or a child’s bedroom. The design offers a friendly focal point for a room and a thoughtful way to welcome a little one with artwork chosen especially for their space.',
};
const digital = { ...physical, title: 'Green Sea Turtle | Nursery Printable' };
const creative: ListingCreativeCopy = { physical, digital, tags };
const wrapped = (value: unknown) => `<ETSY_COPY_DATA>${JSON.stringify(value)}</ETSY_COPY_DATA>`;

describe('compact listing-copy requests', () => {
  it('sends creative facts once and keeps specification/boilerplate changes out of the prompt', () => {
    const prompt = buildListingCopyPrompt(source, products, ['physical', 'digital', 'tags']);
    const changed = buildListingCopyPrompt(source, { ...products,
      paperDetails: 'Different paper', printSizes: '20 × 30 in', frameColours: 'Silver', giftMessageEnabled: false,
      digitalFilesIncluded: 'A completely different file guide', recommendedPaper: 'Different recommendation', licenceType: 'Changed licence',
    }, ['physical', 'digital', 'tags']);
    expect(prompt).toBe(changed);
    expect(prompt).toContain(source.description);
    expect(prompt).not.toContain(products.digitalFilesIncluded);
    expect(prompt).not.toContain(products.paperDetails);
    expect(prompt).not.toContain('ZIP');
    expect(prompt.length).toBeLessThan(6500);
  });

  it('asks only for selected outputs and never requests a disabled product', () => {
    const prompt = buildListingCopyPrompt(source, { ...products, digital: false }, ['tags']);
    expect(prompt).toContain('REQUESTED COMPONENTS: tags');
    const schema = JSON.parse(prompt.split('Required structure:\n')[1]);
    expect(Object.keys(schema)).toEqual(['tags']);
    expect(prompt).not.toContain('<ETSY_COPY_DATA>');
    expect(prompt).not.toContain('25–40 words');
    expect(prompt).not.toContain('ETSY TITLE CHARACTER RULES');
    expect(() => buildListingCopyPrompt(source, { ...products, digital: false }, ['digital'])).toThrow('disabled');
    expect(() => buildListingCopyPrompt(source, products, [])).toThrow('at least one');
  });
});

describe('listing-copy validation', () => {
  it('parses requested product fields and normalizes repeated title symbols', () => {
    const value = parseListingCopyResponse(wrapped({ physical: { ...physical, title: 'Turtle & Sea | Nursery & Playroom' }, tags }), ['physical', 'tags']);
    expect(value.physical?.title).toBe('Turtle & Sea | Nursery and Playroom');
    expect(value.tags).toEqual(tags);
    expect(value).not.toHaveProperty('digital');
  });

  it('rejects missing or unsolicited components and malformed product shapes', () => {
    expect(() => parseListingCopyResponse(wrapped(creative), ['physical'])).toThrow('exactly physical');
    expect(() => parseListingCopyResponse(wrapped({}), ['physical'])).toThrow('exactly physical');
    expect(() => parseListingCopyResponse(wrapped({ physical: { ...physical, description: 'Unrequested full description' } }), ['physical'])).toThrow('exactly title');
    expect(() => parseListingCopyResponse(`${wrapped({ tags })}\n${wrapped({ tags })}`, ['tags'])).toThrow('ambiguous');
  });

  it('rejects unsafe, empty, excessive and overlong title content', () => {
    for (const introduction of ['', '<script>alert(1)</script>', 'https://external.example', '{{UNRESOLVED}}', 'word '.repeat(81)]) {
      expect(() => parseListingCopyResponse(wrapped({ physical: { ...physical, introduction } }), ['physical'])).toThrow();
    }
    expect(() => parseListingCopyResponse(wrapped({ physical: { ...physical, title: 'a'.repeat(141) } }), ['physical'])).toThrow('140');
  });

  it('requires 13 distinct tags and exposes overlong tags to the existing targeted retry', () => {
    expect(() => parseListingCopyResponse(wrapped({ tags: tags.slice(0, 12) }), ['tags'])).toThrow('13');
    expect(() => parseListingCopyResponse(wrapped({ tags: [...tags.slice(0, 12), tags[0].toUpperCase()] }), ['tags'])).toThrow('distinct');
    expect(() => parseListingCopyResponse(wrapped({ tags: [...tags.slice(0, 12), 'blue morpho butterfly'] }), ['tags'])).toThrow(GeneratedEtsyTagLengthError);
  });
});

describe('listing-copy JSON response envelopes', () => {
  const value = { physical, tags };
  const json = JSON.stringify(value);

  it.each([
    ['raw JSON', json],
    ['JSON code fence', `\`\`\`json\n${json}\n\`\`\``],
    ['plain code fence', `\`\`\`\n${json}\n\`\`\``],
    ['same-line plain code fence', `\`\`\`${json}\`\`\``],
    ['legacy data wrapper', wrapped(value)],
    ['data wrapper containing a JSON fence', `<ETSY_COPY_DATA>\n\`\`\`json\n${json}\n\`\`\`\n</ETSY_COPY_DATA>`],
    ['JSON fence containing a data wrapper', `\`\`\`json\n${wrapped(value)}\n\`\`\``],
    ['fences outside and inside a data wrapper', `\`\`\`\n<ETSY_COPY_DATA>\n\`\`\`json\n${json}\n\`\`\`\n</ETSY_COPY_DATA>\n\`\`\``],
    ['data wrapper amid commentary', `Here is the completed listing copy:\n${wrapped(value)}\nThe copy is ready.`],
    ['one JSON fence amid commentary', `Here is the completed listing copy:\n\`\`\`json\n${json}\n\`\`\`\nThe copy is ready.`],
    ['one bare object amid commentary', `Here is the requested JSON:\n${json}\nDone.`],
  ])('accepts one complete object as %s while preserving normal schema validation', (_label, response) => {
    expect(parseListingCopyPayload(response)).toEqual(value);
    expect(parseListingCopyResponse(response, ['physical', 'tags'])).toEqual(value);
  });

  it('leaves braces, escaped quotes and marker-like text inside JSON string values intact', () => {
    const data = { physical: { ...physical,
      about: 'A "friendly" turtle {in green} with literal <ETSY_COPY_DATA> and </ETSY_COPY_DATA> text.' } };
    expect(parseListingCopyPayload(JSON.stringify(data))).toEqual(data);
    expect(parseListingCopyPayload(wrapped(data))).toEqual(data);
    // Transport decoding never removes HTML-looking data; content validation still rejects it.
    expect(() => parseListingCopyResponse(wrapped(data), ['physical'])).toThrow('unsafe');
    const backticks = { about: 'Literal ```json text is data inside this string.' };
    expect(parseListingCopyPayload(`\`\`\`json\n${JSON.stringify(backticks)}\n\`\`\``)).toEqual(backticks);
  });

  it.each([
    ['two wrapped objects', `${wrapped(value)}\n${wrapped(value)}`],
    ['two fenced objects', `\`\`\`json\n${json}\n\`\`\`\n\`\`\`json\n${json}\n\`\`\``],
    ['wrapped and fenced objects', `${wrapped(value)}\n\`\`\`json\n${json}\n\`\`\``],
    ['bare second object after a wrapper', `${wrapped(value)}\n${json}`],
    ['bare first object before a fence', `${json}\n\`\`\`json\n${json}\n\`\`\``],
    ['two bare objects', `${json}\n${json}`],
    ['truncated bare JSON', json.slice(0, -1)],
    ['truncated wrapped JSON', `<ETSY_COPY_DATA>${json.slice(0, -1)}</ETSY_COPY_DATA>`],
    ['missing closing marker', `<ETSY_COPY_DATA>${json}`],
    ['missing opening marker', `${json}</ETSY_COPY_DATA>`],
    ['missing closing fence', `\`\`\`json\n${json}`],
    ['invalid JSON', '<ETSY_COPY_DATA>{invalid}</ETSY_COPY_DATA>'],
    ['array root', JSON.stringify([value])],
    ['fenced array root', `\`\`\`json\n${JSON.stringify([value])}\n\`\`\``],
    ['unsupported fence language', `\`\`\`javascript\n${json}\n\`\`\``],
    ['prose without any JSON', 'The listing copy is ready.'],
  ])('rejects %s with an explanatory JSON error', (_label, response) => {
    expect(() => parseListingCopyPayload(response)).toThrow('invalid listing-copy JSON');
  });

  it('preserves strict missing/extra-key and unsafe-content checks for newly accepted envelopes', () => {
    expect(() => parseListingCopyResponse(JSON.stringify({ physical, tags, extra: 'unsolicited' }), ['physical', 'tags'])).toThrow('exactly');
    expect(() => parseListingCopyResponse(`\`\`\`json\n${JSON.stringify({ physical: { ...physical, about: '<script>alert(1)</script>' } })}\n\`\`\``, ['physical'])).toThrow('unsafe');
    expect(() => parseListingCopyResponse(JSON.stringify({ physical }), ['physical', 'tags'])).toThrow('exactly');
  });

  it('scans one bare object without treating quoted braces, escaped quotes or nested arrays as boundaries', () => {
    const data = { physical: { ...physical, about: 'A "friendly" turtle {in green} beside a shell shaped like }. The quoted word is "calm".' }, tags };
    const response = `Here is the requested JSON:\n${JSON.stringify(data)}\nDone.`;
    expect(parseListingCopyPayload(response)).toEqual(data);
    expect(parseListingCopyResponse(response, ['physical', 'tags'])).toEqual(data);
    const nested = { nested: [{ details: { values: [1, 2, { name: 'Brace } and quote " remain data' }] } }] };
    expect(parseListingCopyPayload(`Result:\n${JSON.stringify(nested)}\nFinished.`)).toEqual(nested);
    expect(() => parseListingCopyResponse(`Result:\n${JSON.stringify(nested)}\nFinished.`, ['physical'])).toThrow('exactly');
  });

  it.each([
    ['two bare objects amid prose', `Here:\n${json}\nAnother:\n${json}\nDone.`],
    ['a truncated object amid prose', `Here:\n${json.slice(0, -1)}\nDone.`],
    ['a truncated quoted string', 'Here:\n{"physical":{"about":"A turtle } with an unfinished quote\nDone.'],
    ['a root array amid prose', `Here:\n[${json}]\nDone.`],
    ['malformed JSON inside balanced braces', 'Here:\n{"physical": invalid}\nDone.'],
    ['a second partial object', `Here:\n${json}\n{"unfinished":`],
    ['an extra closing brace', `Here:\n${json}}\nDone.`],
  ])('rejects %s instead of guessing a brace range', (_label, response) => {
    expect(() => parseListingCopyPayload(response)).toThrow('invalid listing-copy JSON');
  });

  it('bounds scanning work for oversized model responses', () => {
    expect(() => parseListingCopyPayload(`Here:\n${' '.repeat(128 * 1024)}${json}`)).toThrow('supported JSON size');
  });
});

describe('application-assembled listing descriptions', () => {
  it('rebuilds factual sections while preserving creative copy and tags', () => {
    const before = assembleListingCopy(source, products, creative);
    const after = assembleListingCopy(source, { ...products, printSizes: 'A3 — 29.7 × 42 cm', frameColours: 'White', paperDetails: 'New paper details' }, creative);
    expect(after.printTitle).toBe(before.printTitle);
    expect(after.tags).toEqual(before.tags);
    expect(after.printDescription).toContain(physical.about);
    expect(after.printDescription).toContain('A3 — 29.7 × 42 cm');
    expect(after.printDescription).not.toContain('8 × 10 in');
    expect(after.printDescription).toContain('Available frame finishes: White.');
    expect(after.printDescription).toContain('New paper details');
    expect(after.digitalDescription).toBe(before.digitalDescription);
  });

  it('omits disabled digital output and promotion even if cached digital creative exists', () => {
    const result = assembleListingCopy(source, { ...products, digital: false }, creative);
    expect(result).not.toHaveProperty('digitalTitle');
    expect(result).not.toHaveProperty('digitalDescription');
    expect(result.printDescription).not.toMatch(/digital|JPEG|download|licence/iu);
    expect(result.printDescription).toContain('GIFT MESSAGES');
  });

  it('does not offer disabled framed or unframed options', () => {
    const unframed = assembleListingCopy(source, { ...products, framed: false }, { physical });
    expect(unframed.printDescription).not.toContain('Framed:');
    expect(unframed.printDescription).not.toContain('Black');
    expect(unframed.printDescription).not.toContain('wooden frame');
    expect(unframed.printDescription).toContain('Frames are not included');
    const framed = assembleListingCopy(source, { ...products, unframed: false }, { physical });
    expect(framed.printDescription).not.toContain('Unframed:');
    expect(framed.printDescription).not.toContain('choose an unframed');
    expect(framed.printDescription).toContain('Frames are included');
  });

  it('keeps gift messages and personalisation out of digital copy and preserves the guide exactly once', () => {
    const result = assembleListingCopy(source, products, { digital });
    expect(result).not.toHaveProperty('printDescription');
    expect(result.digitalDescription).not.toContain('GIFT MESSAGES');
    expect(result.digitalDescription).not.toContain(products.personalisationDetails);
    expect(result.digitalDescription?.split(products.digitalFilesIncluded)).toHaveLength(2);
    expect(result.digitalDescription).toContain('six high-resolution JPEG');
    expect(result.digitalDescription).toContain('How_To_Print_Guide.pdf');
    expect(result.digitalDescription).toContain(products.licenceType);
    expect(result.digitalDescription).toContain('NO PHYSICAL ITEM WILL BE SENT');
  });

  it('represents grouped artwork counts and mixed orientations in factual sections', () => {
    const group = { ...source, subject: 'Sea creatures', items: ['Turtle', 'Shark', 'Whale'].map((name, index) => ({
      position: index + 1, listingName: name, itemName: name, description: 'Friendly sea creature', roomTheme: 'Sea creatures',
      orientation: index === 0 ? 'landscape' : 'portrait', primaryColour: 'blue', secondaryColour: 'green',
    })) };
    const result = assembleListingCopy(group, { ...products, itemCount: 3 }, creative);
    expect(result.printDescription).toContain('set of 3 prints');
    expect(result.printDescription).toContain('Included artworks: Turtle, Shark, Whale.');
    expect(result.printDescription).toContain('landscape and portrait');
    expect(result.digitalDescription).toContain('one labelled download link for each of the 3 artworks');
    expect(result.digitalDescription).toContain('These are 3 different artworks');
  });
});
