import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListingEditorData } from '@/lib/listing-editor';

const settings = vi.hoisted(() => ({ promptVersion: 1 }));
vi.mock('@/lib/bedrock-generation-state', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/bedrock-generation-state')>();
  return { ...actual, get LISTING_COPY_PROMPT_VERSION() { return settings.promptVersion; } };
});

import { copyHash, type ListingCopyState } from '@/lib/bedrock-generation-state';
import {
  assembleListingCopy, type ListingCopyProducts, type ListingCopySource, type ListingCreativeCopy,
} from '@/lib/listing-copy-prompt';
import {
  buildListingCopyContext, componentOutput, creativeComponent, enabledListingCopyComponents,
  listingCopyInputHash, planListingCopy,
} from '@/lib/listing-copy-plan';

const modelId = 'test-model';
const source: ListingCopySource = {
  sectionName: 'Woodland Art', listingName: 'Fox', subject: 'Fox',
  description: 'An orange fox with a friendly expression.', roomTheme: 'Woodland nursery', orientation: 'portrait',
};
const products: ListingCopyProducts = {
  physical: true, digital: true, framed: true, unframed: true,
  paperDetails: 'Heavyweight matte art paper', printSizes: 'A4 21 x 29.7 cm',
  frameColours: 'Black, White', personalisationDetails: '', giftMessageEnabled: false,
  digitalFilesIncluded: 'Portrait artwork file guide', recommendedPaper: '200gsm matte paper',
  licenceType: 'Personal use only.', itemCount: 1,
};
const creative: ListingCreativeCopy = {
  physical: {title: 'Fox Nursery Print', introduction: 'Bring a friendly woodland fox into the nursery.',
    about: 'Its orange coat and gentle expression create a warm welcome for a woodland themed room.'},
  digital: {title: 'Fox Nursery Printable', introduction: 'Create a woodland nursery with this printable fox artwork.',
    about: 'The friendly expression and orange coat offer a playful focal point for a nursery or reading corner.'},
  tags: Array.from({length:13}, (_,index)=>`fox art ${index + 1}`),
};

function baseline(productValues = products, sourceValues = source) {
  const current = assembleListingCopy(sourceValues, productValues, creative);
  const stored: ListingCopyState[] = enabledListingCopyComponents(productValues).map(component=>({
    component, inputHash:listingCopyInputHash(sourceValues,productValues,component,modelId),
    outputHash:copyHash(componentOutput(current,component)),creative:creativeComponent(creative,component),
  }));
  return {current,stored};
}

beforeEach(()=>{settings.promptVersion=1;});

describe('selective Bedrock listing-copy planning',()=>{
  it('reuses unchanged creative and rendered copy without a request or save',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy(source,products,current,stored,modelId);
    expect(result.pending).toEqual([]);expect(result.prompt).toBeNull();
    expect(result.localCopy).toEqual({});expect(result.states).toEqual([]);
  });

  it('invalidates all enabled creative components when the source description changes',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy({...source,description:'A sleeping fox beneath a crescent moon.'},products,current,stored,modelId);
    expect(result.pending).toEqual(['physical','digital','tags']);
    expect(result.prompt).toContain('A sleeping fox beneath a crescent moon.');
    expect(result.localCopy).toEqual({});
  });

  it.each([13,12,1])('preserves a manually edited valid set of %i tags without requesting or replacing them',count=>{
    const {current,stored}=baseline();current.tags=Array.from({length:count},(_,index)=>`chosen tag ${index+1}`);
    const result=planListingCopy(source,products,current,stored,modelId);
    expect(result.pending).toEqual([]);expect(result.prompt).toBeNull();
    expect(result.localCopy).not.toHaveProperty('tags');
    expect(result.states.some(state=>state.component==='tags')).toBe(false);
  });

  it('preserves manually edited descriptions when only factual product settings change',()=>{
    const {current,stored}=baseline();current.printDescription='My own complete Etsy description.';
    const result=planListingCopy(source,{...products,printSizes:'A3 29.7 x 42 cm'},current,stored,modelId);
    expect(result.pending).toEqual([]);expect(result.localCopy).not.toHaveProperty('printDescription');
  });

  it('updates sizes, gift messages and file guides locally while preserving artwork copy and tags',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy(source,{...products,printSizes:'A3 29.7 x 42 cm',giftMessageEnabled:true,
      digitalFilesIncluded:'Updated high-resolution file guide'},current,stored,modelId);
    expect(result.pending).toEqual([]);expect(result.prompt).toBeNull();
    expect(result.localCopy.printDescription).toContain('A3 29.7 x 42 cm');
    expect(result.localCopy.printDescription).toContain('GIFT MESSAGES');
    expect(result.localCopy.printDescription).toContain(creative.physical!.about);
    expect(result.localCopy.digitalDescription).toContain('Updated high-resolution file guide');
    expect(result.localCopy.digitalDescription).not.toContain('GIFT MESSAGES');
    expect(result.localCopy).not.toHaveProperty('tags');
    expect(result.states.map(state=>state.component)).toEqual(['physical','digital']);
    const refreshed=planListingCopy(source,{...products,printSizes:'A3 29.7 x 42 cm',giftMessageEnabled:true,
      digitalFilesIncluded:'Updated high-resolution file guide'}, {...current,...result.localCopy},
      stored.map(state=>result.states.find(updated=>updated.component===state.component)??state),modelId);
    expect(refreshed.pending).toEqual([]);expect(refreshed.localCopy).toEqual({});
  });

  it('requests only digital copy and updated tags when digital downloads become enabled',()=>{
    const physicalOnly={...products,digital:false};const {current,stored}=baseline(physicalOnly);
    const result=planListingCopy(source,products,current,stored,modelId);
    expect(result.pending).toEqual(['digital','tags']);
    expect(result.prompt).toContain('REQUESTED COMPONENTS: digital, tags');
    expect(result.localCopy.printTitle).toBe(current.printTitle);
    expect(result.localCopy.printDescription).toContain('PREFER A DIGITAL DOWNLOAD?');
    expect(result.localCopy).not.toHaveProperty('digitalDescription');
  });

  it('omits disabled product components even if old creative and generated output exist',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy(source,{...products,digital:false},current,stored,modelId);
    expect(result.components).toEqual(['physical','tags']);expect(result.pending).toEqual(['tags']);
    expect(result.localCopy).not.toHaveProperty('digitalTitle');expect(result.localCopy).not.toHaveProperty('digitalDescription');
    expect(result.localCopy.printDescription).not.toContain('PREFER A DIGITAL DOWNLOAD?');
  });

  it('refreshes orientation text locally rather than regenerating artwork copy',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy({...source,orientation:'landscape'},
      {...products,digitalFilesIncluded:'Landscape artwork file guide'},current,stored,modelId);
    expect(result.pending).toEqual([]);expect(result.prompt).toBeNull();
    expect(result.localCopy.printDescription).toContain('Artwork orientation: landscape.');
    expect(result.localCopy.digitalDescription).toContain('Landscape artwork file guide');
    expect(result.localCopy).not.toHaveProperty('tags');
  });

  it('restores accidentally missing copy or zero tags locally from successful creative',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy(source,products,{...current,printDescription:'',tags:[]},stored,modelId);
    expect(result.pending).toEqual([]);expect(result.localCopy.printDescription).toBe(current.printDescription);
    expect(result.localCopy.tags).toEqual(current.tags);
  });

  it('requests fresh creative after model or prompt-version changes',()=>{
    const {current,stored}=baseline();
    expect(planListingCopy(source,products,current,stored,'another-model').pending).toEqual(['physical','digital','tags']);
    settings.promptVersion=2;
    expect(planListingCopy(source,products,current,stored,modelId).pending).toEqual(['physical','digital','tags']);
  });

  it('lets explicit force regenerate manually edited copy and tags',()=>{
    const {current,stored}=baseline();current.printDescription='My text';current.tags=['my tag'];
    const result=planListingCopy(source,products,current,stored,modelId,true);
    expect(result.pending).toEqual(['physical','digital','tags']);expect(result.localCopy).toEqual({});
  });

  it('supports an explicit tags-only rewrite without changing either product description',()=>{
    const {current,stored}=baseline();
    const result=planListingCopy(source,products,current,stored,modelId,true,['tags']);
    expect(result.pending).toEqual(['tags']);expect(result.components).toEqual(['tags']);
    expect(result.localCopy).toEqual({});expect(result.prompt).toContain('REQUESTED COMPONENTS: tags');
    expect(result.prompt).not.toContain('25–40 words');
  });

  it('rejects requested disabled components instead of sending a paid request',()=>{
    expect(()=>planListingCopy(source,{...products,digital:false},{},[],modelId,true,['digital'])).toThrow('enabled');
  });

  it('rejects a listing without any enabled product formats before creating a prompt',()=>{
    expect(()=>planListingCopy(source,{...products,physical:false,digital:false},{},[],modelId)).toThrow('Enable at least one');
  });
});

describe('listing copy product dependencies',()=>{
  it('uses effective product settings and rebuilds orientation guides in local facts',()=>{
    const data={section:{sectionName:source.sectionName},listing:{
      localDirectoryName:'Fox',listingItem:source.subject,listingDescription:source.description,
      roomTheme:source.roomTheme,artworkOrientation:'landscape',
    },template:{printsFrames:true,digitalDownload:true,customisePrints:false},etsyProducts:{
      config:{printsFramesOverride:false,digitalDownloadOverride:true,giftMessageEnabled:false},
      frames:[{key:'no_frame',label:'Unframed',enabled:true}],sizes:[{key:'a4',label:'A4',enabled:true}],
    },materials:[]} as unknown as ListingEditorData;
    const context=buildListingCopyContext(data);
    expect(context.products.physical).toBe(false);expect(context.products.digital).toBe(true);
    expect(context.products.framed).toBe(false);expect(context.products.unframed).toBe(false);
    expect(context.products.digitalFilesIncluded).toContain('File dimensions: 9933');
    expect(enabledListingCopyComponents(context.products)).toEqual(['digital','tags']);
  });
});
