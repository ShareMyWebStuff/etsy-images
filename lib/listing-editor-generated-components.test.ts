import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  shop: vi.fn(), section: vi.fn(), subSection: vi.fn(), listing: vi.fn(),
  update: vi.fn(), updateMany: vi.fn(), deleteTags: vi.fn(), createTags: vi.fn(), transaction: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: {
  etsyShop: { findUnique: mocks.shop },
  etsyShopSection: { findFirst: mocks.section },
  etsyShopSubSection: { findFirst: mocks.subSection },
  etsyListing: { findFirst: mocks.listing },
  adminProductPrice: { findMany: vi.fn().mockResolvedValue([]) },
  $transaction: mocks.transaction,
} }));

import { saveGeneratedListingComponents } from '@/lib/listing-editor';

const context = { shopId: '66615491', sectionId: '15', subSectionId: '27', listingId: '548' };
const tags = Array.from({length:13}, (_, index) => `tag ${index + 1}`);

beforeEach(() => {
  vi.clearAllMocks();
  mocks.shop.mockResolvedValue({ id: 1, etsyShopId: 66615491n });
  mocks.section.mockResolvedValue({ id: 15 });
  mocks.subSection.mockResolvedValue({ id: 27 });
  mocks.listing.mockResolvedValue({ id: 548, ourCategory: null });
  mocks.transaction.mockImplementation(async (run) => run({
    etsyListing: { update: mocks.update, updateMany: mocks.updateMany },
    etsyListingTag: { deleteMany: mocks.deleteTags, createMany: mocks.createTags },
  }));
  mocks.updateMany.mockResolvedValue({count:1});
});

describe('saving selected generated listing components', () => {
  it('saves physical copy without overwriting digital copy or manually edited tags', async () => {
    await saveGeneratedListingComponents(context, {
      printTitle: 'Fox print', printDescription: 'A friendly woodland fox.',
    });
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({ where: {id:548}, data: {
      title: 'Fox print', description: 'A friendly woodland fox.',
      detailsChanged: true, lastLocalChangeAt: expect.any(Date),
    } });
    expect(mocks.deleteTags).not.toHaveBeenCalled(); expect(mocks.createTags).not.toHaveBeenCalled();
  });

  it('saves only tags while preserving both descriptions and their change flags', async () => {
    await saveGeneratedListingComponents(context, {tags});
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({where:{id:548}, data:{
      tagsChanged:true, lastLocalChangeAt:expect.any(Date),
    }});
    expect(mocks.deleteTags).toHaveBeenCalledExactlyOnceWith({where:{listingId:548}});
    expect(mocks.createTags).toHaveBeenCalledExactlyOnceWith({data:tags.map((tag,position)=>({listingId:548,tag,position}))});
  });

  it('supports digital-only copy without requiring physical fields', async () => {
    await saveGeneratedListingComponents(context, {digitalTitle:'Fox printable',digitalDescription:'Six printable artwork files.'});
    expect(mocks.update).toHaveBeenCalledExactlyOnceWith({where:{id:548}, data:{
      digitalTitle:'Fox printable',digitalDescription:'Six printable artwork files.',
      detailsChanged:true,lastLocalChangeAt:expect.any(Date),
    }});
    expect(mocks.deleteTags).not.toHaveBeenCalled();
  });

  it('commits copy and its generation state in the same transaction', async () => {
    const saveState=vi.fn();
    await saveGeneratedListingComponents(context,{tags},{afterSave:saveState});
    expect(saveState).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      etsyListing:expect.objectContaining({update:mocks.update}),
    }));
    expect(mocks.createTags.mock.invocationCallOrder[0]).toBeLessThan(saveState.mock.invocationCallOrder[0]);
  });

  it('rolls back copy when its generation state cannot be saved',async()=>{
    const committed:unknown[]=[];
    const transaction={etsyListing:{update:vi.fn()},etsyListingTag:{deleteMany:vi.fn(),createMany:vi.fn()}};
    mocks.transaction.mockImplementation(async run=>{
      // Commit staged writes only after the Prisma callback resolves successfully.
      const result=await run(transaction);
      committed.push(...transaction.etsyListing.update.mock.calls);
      return result;
    });
    const saveState=vi.fn().mockRejectedValue(new Error('Generation state could not be saved'));
    await expect(saveGeneratedListingComponents(context,{
      printTitle:'Fox print',printDescription:'A friendly fox.',
    },{afterSave:saveState})).rejects.toThrow('Generation state could not be saved');
    expect(transaction.etsyListing.update).toHaveBeenCalledOnce();
    expect(saveState).toHaveBeenCalledExactlyOnceWith(transaction);
    expect(committed).toEqual([]);
  });

  it('atomically refuses stale copy before replacing tags or recording generation state',async()=>{
    const expectedUpdatedAt=new Date('2026-11-28T12:00:00.000Z');
    mocks.updateMany.mockResolvedValue({count:0});
    const saveState=vi.fn();
    await expect(saveGeneratedListingComponents(context,{tags},{expectedUpdatedAt,afterSave:saveState}))
      .rejects.toThrow('The listing changed during copy generation');
    expect(mocks.updateMany).toHaveBeenCalledExactlyOnceWith({where:{id:548,updatedAt:expectedUpdatedAt},data:{
      tagsChanged:true,lastLocalChangeAt:expect.any(Date),
    }});
    expect(mocks.update).not.toHaveBeenCalled();expect(mocks.deleteTags).not.toHaveBeenCalled();
    expect(mocks.createTags).not.toHaveBeenCalled();expect(saveState).not.toHaveBeenCalled();
  });

  it.each([
    {}, {printTitle:'Fox print'}, {digitalDescription:'Missing title'},
    {printTitle:'Fox print',printDescription:' '},
    {tags:[]}, {tags:tags.slice(1)}, {tags:[...tags.slice(1),tags[1].toUpperCase()]},
    {tags:['a'.repeat(21),...tags.slice(1)]},
  ])('rejects incomplete or invalid components before writing (%j)',async generated=>{
    await expect(saveGeneratedListingComponents(context,generated)).rejects.toThrow();
    expect(mocks.transaction).not.toHaveBeenCalled();expect(mocks.update).not.toHaveBeenCalled();
  });
});
