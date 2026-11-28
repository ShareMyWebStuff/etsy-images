import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  shop: vi.fn(), section: vi.fn(), subSection: vi.fn(), listing: vi.fn(), update: vi.fn(),
  query: vi.fn(), prices: vi.fn(), transaction: vi.fn(), fileCreate: vi.fn(), fileUpdate: vi.fn(), deleteFiles: vi.fn(), deleteZips: vi.fn(),
  read: vi.fn(), cachedRead: vi.fn(), write: vi.fn(), verify: vi.fn(), mkdir: vi.fn(),
  generate: vi.fn(), guide: vi.fn(),
}));
vi.mock('@/lib/prisma', () => ({ prisma: {
  etsyShop: { findUnique: mocks.shop }, etsyShopSection: { findFirst: mocks.section },
  etsyShopSubSection: { findFirst: mocks.subSection }, etsyListing: { findFirst: mocks.listing, update: mocks.update },
  adminProductPrice: { findMany: mocks.prices },
  $queryRaw: mocks.query, $transaction: mocks.transaction,
} }));
vi.mock('@/lib/local-shop-directory', () => ({ getListingDirectoryPath: () => 'D:\\Listings\\Current' }));
vi.mock('@/lib/dropbox-bundle', () => ({
  inspectListingZipStorage: vi.fn(), isDropboxInstructionPdfFile: () => false,
}));
vi.mock('@/lib/s3-listing-storage', () => ({
  readFile: mocks.read, readCachedFile: mocks.cachedRead, writeFile: mocks.write,
  verifyFile: mocks.verify, mkdir: mocks.mkdir, unlink: vi.fn(),
}));
vi.mock('@/lib/printable-download-generator', () => ({
  createPrintableDownload: mocks.generate, createHowToPrintGuide: mocks.guide,
}));
vi.mock('sharp', () => ({ default: (input: Buffer) => {
  const chain = { rotate: () => chain, metadata: async () => input.toString() === 'source thumbnail'
    ? { width: 400, height: 500, format: 'png' }
    : { width: 7200, height: 10800, format: 'jpeg', density: 300 } };
  return chain;
} }));

import { generateListingHowToPrintGuide, generateListingPrintableDownload } from './listing-editor';
import { createListingPrintCropSettings, fourByFivePrintCropDraft } from './listing-print-crops';

const context = { shopId: '66615491', sectionId: '2', subSectionId: '3', listingId: '79' };
const source = Buffer.from('source thumbnail');
const jpeg = Buffer.from('original quality 95 master bytes');
const pdf = Buffer.from('%PDF-original guide bytes');
const updatedAt = new Date('2026-11-28T10:00:00.000Z');

function initialListing() {
  return {
    id: 79, etsyId: 'etsy-listing-79', title: 'Turtle', localDirectoryName: 'Turtle',
    description: 'A turtle print.', listingItem: 'Turtle', listingDescription: 'Friendly green turtle.', roomTheme: 'Sea creatures',
    state: 'active', quantity: 10, priceAmount: 3499, priceDivisor: 100, priceCurrencyCode: 'GBP', taxonomyId: 121,
    shopSectionId: null, whoMade: 'i_did', whenMade: '2020_2026', isSupply: false, shouldAutoRenew: true,
    isPersonalizable: false, language: 'en-GB', primaryColour: 'green', secondaryColour: 'beige', etsyProductType: 'physical',
    numberOfItems: 1, includeAllItems: false, thumbnailFileName: 'thumbnail.png', thumbnailOriginalFileName: 'Thumbnail.png',
    thumbnailUpdatedAt: updatedAt, thumbnailWidthPixels: 400, thumbnailHeightPixels: 500,
    detailsChanged: false, tagsChanged: false, imagesChanged: false, downloadsChanged: false, productsChanged: false,
    downloadsRevision: 4, zippedRevision: 0, hasEverZipped: false, dropboxRevision: 0, dropboxSyncedAt: null,
    tags: [], materials: [], styles: [], images: [], files: [] as Array<Record<string, unknown>>,
    zippedFiles: [], videos: [], translations: [], inventoryItems: [], personalizations: [], buyerPrices: [],
    productConfig: null, products: [], dropboxFiles: [], dropboxBundle: null, ourCategory: null,
  };
}
let listing = initialListing();

beforeEach(() => {
  vi.resetAllMocks();
  listing = initialListing();
  mocks.shop.mockResolvedValue({ id: 1, etsyShopId: 66615491n, shopName: 'Shop' });
  mocks.section.mockResolvedValue({ id: 2, title: 'Sea creatures', etsyShopSectionId: 2 });
  mocks.subSection.mockResolvedValue({ id: 3, name: 'Singles', numberOfDownloads: 7, includeAllDownloads: false });
  mocks.listing.mockImplementation(async () => listing);
  mocks.prices.mockResolvedValue([]);
  mocks.query.mockResolvedValue([{ artworkOrientation: 'portrait', printCropSettings: createListingPrintCropSettings(
    fourByFivePrintCropDraft(400, 500, 'portrait'),
    { fileName: 'thumbnail.png', updatedAt: updatedAt.toISOString(), width: 400, height: 500 },
  ) }]);
  mocks.fileCreate.mockImplementation(async ({ data }) => {
    const file = { id: listing.files.length + 1, ...data };
    listing.files.push(file);
    return file;
  });
  mocks.fileUpdate.mockImplementation(async ({ where, data }) => {
    const file = listing.files.find((item) => item.id === where.id)!;
    Object.assign(file, data);
    return file;
  });
  mocks.transaction.mockImplementation(async (work) => work({
    etsyListingFile: { create: mocks.fileCreate, update: mocks.fileUpdate, deleteMany: mocks.deleteFiles },
    etsyListingZip: { deleteMany: mocks.deleteZips }, etsyListing: { update: mocks.update },
  }));
  mocks.cachedRead.mockResolvedValue(source);
  mocks.generate.mockResolvedValue({ buffer: jpeg, width: 7200, height: 10800, density: 300,
    fileType: 'jpeg', orientation: 'portrait', ratio: '2x3', originalFileName: 'Turtle_2x3.jpeg' });
  mocks.guide.mockResolvedValue({ buffer: pdf });
});

describe('printable storage transfers', () => {
  it('uses cached source bytes and metadata/checksum checks rather than downloading the saved master twice', async () => {
    const result = await generateListingPrintableDownload(context, '2x3');
    expect(mocks.cachedRead).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/[\\/]thumbnail[\\/]thumbnail\.png$/));
    expect(mocks.generate).toHaveBeenCalledWith(source, '2x3', 'Turtle', undefined,
      expect.any(Object), expect.any(Object), expect.any(String));
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/Turtle_2x3\.jpg$/), jpeg);
    expect(mocks.verify).toHaveBeenCalledTimes(2);
    for (const [filePath, expected] of mocks.verify.mock.calls) {
      expect(filePath).toMatch(/Turtle_2x3\.jpg$/);
      expect(expected).toBe(jpeg);
    }
    expect(mocks.read).not.toHaveBeenCalled();
    expect(result.files).toContainEqual(expect.objectContaining({ widthPixels: 7200, heightPixels: 10800, jpegQuality: 95 }));
    expect(mocks.verify.mock.invocationCallOrder[0]).toBeLessThan(mocks.transaction.mock.invocationCallOrder[0]);
    expect(mocks.verify.mock.invocationCallOrder[1]).toBeGreaterThan(mocks.transaction.mock.invocationCallOrder[0]);
  });

  it('checks the print guide in storage before and after recording it without full output GETs', async () => {
    const result = await generateListingHowToPrintGuide(context);
    expect(mocks.cachedRead).toHaveBeenCalledOnce();
    expect(mocks.guide).toHaveBeenCalledExactlyOnceWith('Turtle', 'portrait');
    expect(mocks.verify).toHaveBeenCalledTimes(2);
    expect(mocks.verify.mock.calls.every(([filePath, expected]) => /Turtle_HowToPrintGuide\.pdf$/.test(filePath) && expected === pdf)).toBe(true);
    expect(mocks.read).not.toHaveBeenCalled();
    expect(result.files).toContainEqual(expect.objectContaining({ fileName: 'Turtle_HowToPrintGuide.pdf', sizeBytes: pdf.length }));
  });

  it.each([
    ['master', () => generateListingPrintableDownload(context, '2x3')],
    ['guide', () => generateListingHowToPrintGuide(context)],
  ])('does not record the %s when its first integrity verification fails', async (_label, generate) => {
    mocks.verify.mockRejectedValueOnce(new Error('Stored checksum mismatch'));
    await expect(generate()).rejects.toThrow('Stored checksum mismatch');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.fileCreate).not.toHaveBeenCalled();
  });

  it.each([
    ['master', () => generateListingPrintableDownload(context, '2x3')],
    ['guide', () => generateListingHowToPrintGuide(context)],
  ])('still rejects a %s that changes after its database record was saved', async (_label, generate) => {
    mocks.verify.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Stored checksum mismatch after recording'));
    await expect(generate()).rejects.toThrow('after recording');
    expect(mocks.transaction).toHaveBeenCalledOnce();
    expect(mocks.verify).toHaveBeenCalledTimes(2);
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('retains exact JPEG dimensions and DPI validation before recording the file', async () => {
    mocks.generate.mockResolvedValue({ buffer: jpeg, width: 7201, height: 10800, density: 300,
      fileType: 'jpeg', orientation: 'portrait', ratio: '2x3' });
    await expect(generateListingPrintableDownload(context, '2x3')).rejects.toThrow('dimensions, format or DPI');
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.read).not.toHaveBeenCalled();
  });
});
