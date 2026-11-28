import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { ZipArchive } from 'archiver';
import { imageSize } from 'image-size';
import sharp from 'sharp';
import {
  DEFAULT_ARTWORK_BACKGROUND_COLOUR,
  normalizeArtworkBackgroundColour,
  validateArtworkBackgroundColour,
  type ArtworkBackgroundColour,
} from '@/lib/artwork-background-colours';
import { inspectListingZipStorage, isDropboxInstructionPdfFile } from '@/lib/dropbox-bundle';
import { getListingDirectoryPath } from '@/lib/local-shop-directory';
import { getListingTodoItems, type ListingTodoItem } from '@/lib/listing-completeness';
import { ETSY_PRIMARY_COLOURS } from '@/lib/etsy-colours';
import { normalizeEtsyListingTitle } from '@/lib/etsy-listing-title';
import { validateEtsyDescription } from '@/lib/delivery-description';
import { detectDominantEtsyColours } from '@/lib/etsy-image-colours';
import type { GeneratedListingDetails } from '@/lib/combined-listing-details-prompt';
import {
  assignGeneratedListingSku,
  ETSY_PRODUCT_FRAMES,
  ETSY_PRODUCT_SIZES,
  ensureListingProductDefaults,
  getTemplateProductOptions,
  saveListingSku,
  type EtsyProductSizeKey,
} from '@/lib/listing-products';
import { prisma } from '@/lib/prisma';
import { getNextPrintSize } from '@/lib/print-sizes';
import { renderOurCategoryImageTemplate } from '@/lib/our-categories';
import { ETSY_MAX_DOWNLOAD_FILES, ETSY_MAX_FILE_SIZE_BYTES } from '@/lib/etsy-download-limits';
import { LISTING_EDITOR_MAX_IMAGES } from '@/lib/listing-image-limits';
import { LISTING_PAPER_SIZE_SPECS } from '@/lib/listing-paper-size-groups';
import { removeListingImages } from '@/lib/listing-image-reset';
import {
  markListingImageGenerationComplete,
  recordListingTemplateImageRevision,
} from '@/lib/listing-image-generation-state';
import {
  DEFAULT_LISTING_PERSONALISATION_TEXT_AREAS,
  effectiveListingPersonalisationTextAreas,
  parseListingPersonalisationTextAreas,
  validateListingPersonalisationTextAreas,
  type ListingPersonalisationTextAreas,
  type ListingPersonalisationTextAreaSettings,
} from '@/lib/personalisation-text-areas';
import { createListingPersonalisationPreview } from '@/lib/listing-personalisation-preview';
import {
  createListingPrintCropSettings,
  normalizeListingArtworkOrientation,
  parseCurrentListingPrintCropSettings,
  type ListingArtworkOrientation,
  type ListingPrintCropSettings,
} from '@/lib/listing-print-crops';
import { DEFAULT_PERSONALISATION_FONT_ID, getPersonalisationFont } from '@/lib/personalisation-fonts';
import { createHowToPrintGuide, createPrintableDownload } from '@/lib/printable-download-generator';
import { getPrintableDownloadRole, hasRequiredPrintableDownloads, PRINTABLE_DOWNLOAD_SPECS, type PrintableDownloadRatio, type PrintableDownloadRole } from '@/lib/printable-download-specs';
import { validateOurCategoryTemplatePersonalisation } from '@/lib/our-category-template-personalisation';
import { copyFile, listGeneratedListingImageFiles, mkdir, readCachedFile, readFile, readImagePreview, readdir, rename, rm, stat, unlink, verifyFile, writeFile } from '@/lib/s3-listing-storage';
import { PRICE_OPTIONS } from '@/lib/set-prices-core';
import { getTemplateDownloadSectionId, hasRequiredTemplateDownloadSection } from '@/lib/template-download-section';
import { effectiveListingCustomisation } from '@/lib/listing-customisation';
import { effectiveListingTemplateSettings } from '@/lib/listing-template-settings';
import { getListingTemplateOrientationPlans } from '@/lib/listing-template-orientation';
import { selectListingTemplateOrientation } from '@/lib/template-orientation';
import { getListingTemplateArtworkPlan, type ListingTemplateArtworkPlan } from '@/lib/listing-template-artwork';
import { invalidateListingTemplateArtworkConsumers } from '@/lib/listing-template-artwork-dependencies';
import { analyseListingThumbnailDimensions, type ListingThumbnailRatio } from '@/lib/listing-thumbnail-ratio';

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const VIDEO_EXTENSIONS = new Set(['.mp4', '.mov', '.webm']);

export type ListingEditorContext = {
  shopId: string;
  sectionId: string;
  subSectionId: string;
  listingId: string;
};

type PendingListingChange = 'Thumbnail' | 'Etsy Products' | 'Images' | 'Details' | 'Tags' | 'Digital Downloads' | 'Dropbox';

export type ListingEditorData = {
  context: ListingEditorContext;
  templateArtwork?: ListingTemplateArtworkPlan | null;
  shop: {
    id: string;
    shopName: string;
  };
  section: {
    id: string;
    sectionName: string;
    hasEtsySection: boolean;
  };
  subSection: {
    id: string;
    name: string;
    numberOfDownloads: number | null;
    includeAllDownloads: boolean;
  };
  listing: {
    id: string;
    etsyId: string | null;
    title: string;
    localDirectoryName: string | null;
    description: string;
    digitalTitle: string;
    digitalDescription: string;
    digitalQuantity: number | null;
    listingDescription: string;
    artworkOrientation: ListingArtworkOrientation;
    listingItem: string;
    listingItemInherited: boolean;
    roomTheme: string;
    roomThemeInherited: boolean;
    backgroundColour: ArtworkBackgroundColour;
    backgroundColourInherited: boolean;
    personalisationHeaderText: string;
    personalisationFooterText: string;
    personalisationFontId: string;
    personalisationTextAreas: ListingPersonalisationTextAreaSettings | null;
    printCropSettings: ListingPrintCropSettings | null;
    status: string;
    quantity: number | null;
    priceAmount: number | null;
    priceDivisor: number | null;
    priceCurrencyCode: string;
    taxonomyId: number | null;
    shopSectionId: number | null;
    whoMade: string;
    whenMade: string;
    isSupply: boolean;
    shouldAutoRenew: boolean;
    isPersonalizable: boolean;
    language: string;
    primaryColour: string;
    secondaryColour: string;
    listingType: string;
    etsySku: string;
    numberOfItems: number | null;
    includeAllItems: boolean;
    thumbnailUpdatedAt: string | null;
    imagesNeedRegeneration?: boolean;
    orientationWarning?: string | null;
  };
  template: {
    id: number;
    name: string;
    templateType: 'single' | 'multiple';
    itemCount: number;
    followedTemplateId: number | null;
    printsFrames: boolean;
    customisePrints: boolean;
    customTop: boolean;
    customBottom: boolean;
    digitalDownload: boolean;
    sharedPhysicalDelivery?: boolean;
    backgroundColour: ArtworkBackgroundColour;
    portraitEnabled?: boolean;
    landscapeEnabled?: boolean;
    downloadSection: { title: string; etsyShopSectionId: number } | null;
    imageTemplates: Array<{ id: string; name: string; position: number; generated: boolean; enabled?: boolean; disabledReason?: string | null }>;
  } | null;
  groupCandidates: Array<{
    id: string;
    name: string;
    sectionId: string;
    subSectionId: string;
    thumbnailFileName: string | null;
  }>;
  groupItems: Array<{
    id: string;
    position: number;
    name: string;
    sectionId: string;
    subSectionId: string;
    thumbnailFileName: string | null;
    printCropSettings?: ListingPrintCropSettings | null;
  }>;
  sales: {
    itemsSold: number;
    orderCount: number;
    lastSoldAt: string | null;
  };
  thumbnail: {
    fileName: string;
    originalFileName: string | null;
    updatedAt: string | null;
    widthPixels: number | null;
    heightPixels: number | null;
    ratio: ListingThumbnailRatio | null;
  } | null;
  pendingChanges: PendingListingChange[];
  readyToUpload: boolean;
  missingUploadFields: string[];
  todoItems: ListingTodoItem[];
  tags: Array<{ id: string; value: string }>;
  materials: Array<{ id: string; value: string }>;
  styles: Array<{ id: string; value: string }>;
  images: Array<{
    id: string;
    fileName: string;
    originalFileName: string | null;
    rank: number | null;
    updatedAt: string;
    ourCategoryImageTemplateId: string | null;
  }>;
  files: Array<{
    id: string;
    fileName: string;
    originalFileName: string | null;
    rank: number | null;
    sizeBytes: number | null;
    widthPixels: number | null;
    heightPixels: number | null;
    jpegQuality: number;
    zipNumber: number | null;
  }>;
  zippedFiles: Array<{ id: string; zipNumber: number; fileName: string; sizeBytes: number }>;
  videos: Array<{ id: string; fileName: string; originalFileName: string | null; rank: number | null }>;
  translations: Array<{ id: string; language: string; title: string; description: string }>;
  inventory: Array<{ id: string; name: string; value: string; sku: string; price: number | null; quantity: number | null }>;
  personalization: Array<{ id: string; instructions: string; isRequired: boolean; charCountMax: number | null }>;
  buyerPrices: Array<{ id: string; amount: number; divisor: number; currencyCode: string; note: string }>;
  etsyProducts: {
    config: {
      listOnEtsy: boolean;
      digitalDownload: boolean;
      printsFrames: boolean;
      printsFramesOverride?: boolean | null;
      digitalDownloadOverride?: boolean | null;
      customTop: boolean;
      customBottom: boolean;
      customisePrints: boolean;
      giftMessageEnabled: boolean;
      downloadSectionId: number | null;
      returnPolicyId: string | null;
    };
    sizes: Array<{ key: string; label: string; enabled: boolean }>;
    frames: Array<{ key: string; label: string; enabled: boolean }>;
    products: Array<{
      id: string;
      key: string;
      type: string;
      sizeKey: string | null;
      sizeLabel: string | null;
      frame: string | null;
      sku: string;
      priceKey: string;
      priceAmountPence: number;
      currencyCode: string;
      etsyListingId: string | null;
      etsyProductId: string | null;
      etsyOfferingId: string | null;
    }>;
    prices: Array<{
      key: string;
      label: string;
      category: string;
      amountPence: number;
      currencyCode: string;
    }>;
  };
  dropbox: {
    bundle: { folderPath: string; sharedUrl: string | null; updatedAt: string } | null;
    current: boolean;
    canCreateZips: boolean;
    zipsCurrent: boolean;
    message: string | null;
    action: 'create' | 'update' | null;
  };
};

export type SaveListingDetailsInput = ListingEditorContext & {
  title?: string;
  description?: string;
  digitalTitle?: string;
  digitalDescription?: string;
  digitalQuantity?: number | null;
  listingDescription?: string;
  status?: string;
  quantity?: number | null;
  priceAmount?: number | null;
  priceDivisor?: number | null;
  priceCurrencyCode?: string;
  taxonomyId?: number | null;
  shopSectionId?: number | null;
  whoMade?: string;
  whenMade?: string;
  isSupply?: boolean;
  shouldAutoRenew?: boolean;
  isPersonalizable?: boolean;
  language?: string;
  primaryColour?: string;
  secondaryColour?: string;
  etsySku?: string;
};

export type CollectionKind =
  | 'tag'
  | 'material'
  | 'style'
  | 'translation'
  | 'inventory'
  | 'personalization'
  | 'buyerPrice';

export type UploadKind = 'thumbnail' | 'image' | 'file' | 'video';

type ImageOrderItem = { id: string };

function normalize(value: string | null | undefined) {
  return value?.trim() ?? '';
}

function normalizeEtsyColour(value: string) {
  const normalized = normalize(value);
  if (!normalized) return null;
  if (!ETSY_PRIMARY_COLOURS.some((colour) => colour.value === normalized)) {
    throw new Error('Choose a valid Etsy colour.');
  }
  return normalized;
}

function toInt(value: string, label: string) {
  const numericValue = Number(value);

  if (!Number.isInteger(numericValue)) {
    throw new Error(`Invalid ${label}.`);
  }

  return numericValue;
}

function toRawJson(value: unknown) {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

function cleanFileName(fileName: string) {
  const extension = path.extname(fileName).toLowerCase();
  const baseName = path.basename(fileName, extension).replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');

  return `${baseName || 'file'}${extension}`;
}

function getMissingUploadFields(listing: {
  title: string;
  description: string | null;
  listingDescription: string | null;
  quantity: number | null;
  priceAmount: number | null;
  priceDivisor: number | null;
  taxonomyId: number | null;
  whoMade: string | null;
  whenMade: string | null;
  isSupply: boolean | null;
  thumbnailFileName: string | null;
}) {
  return [
    normalize(listing.title) ? null : 'Title',
    normalize(listing.description) ? null : 'Description',
    normalize(listing.listingDescription) ? null : 'Listing description',
    listing.quantity !== null && listing.quantity > 0 ? null : 'Quantity',
    listing.priceAmount !== null && listing.priceDivisor !== null && listing.priceDivisor > 0 ? null : 'Price',
    listing.taxonomyId !== null ? null : 'Taxonomy',
    normalize(listing.whoMade) ? null : 'Who made it',
    normalize(listing.whenMade) ? null : 'When made',
    listing.isSupply !== null ? null : 'Supply type',
    normalize(listing.thumbnailFileName) ? null : 'Thumbnail',
  ].filter((field): field is string => field !== null);
}

export async function getListingForContext(context: ListingEditorContext) {
  const etsyShopId = BigInt(context.shopId);
  const sectionId = toInt(context.sectionId, 'section id');
  const subSectionId = toInt(context.subSectionId, 'sub section id');
  const listingId = toInt(context.listingId, 'listing id');

  const shop = await prisma.etsyShop.findUnique({
    where: {
      etsyShopId,
    },
    select: {
      id: true,
      etsyShopId: true,
      shopName: true,
      title: true,
    },
  });

  if (!shop) {
    throw new Error('Shop not found.');
  }

  const section = await prisma.etsyShopSection.findFirst({
    where: {
      id: sectionId,
      OR: [
        {
          shopId: shop.id,
        },
        {
          etsyShopId: shop.etsyShopId,
        },
      ],
    },
    select: {
      id: true,
      title: true,
      etsyShopSectionId: true,
    },
  });

  if (!section) {
    throw new Error('Section not found.');
  }

  const subSection = await prisma.etsyShopSubSection.findFirst({
    where: {
      id: subSectionId,
      shopSectionId: section.id,
    },
    select: {
      id: true,
      name: true,
      numberOfDownloads: true,
      includeAllDownloads: true,
    },
  });

  if (!subSection) {
    throw new Error('Sub section not found.');
  }

  const listing = await prisma.etsyListing.findFirst({
    where: {
      id: listingId,
      subSectionId: subSection.id,
    },
    include: {
      tags: {
        orderBy: [{ position: 'asc' }, { tag: 'asc' }],
      },
      materials: {
        orderBy: [{ position: 'asc' }, { material: 'asc' }],
      },
      styles: {
        orderBy: [{ position: 'asc' }, { style: 'asc' }],
      },
      images: {
        orderBy: [{ rank: 'asc' }, { id: 'asc' }],
      },
      files: {
        orderBy: [{ rank: 'asc' }, { id: 'asc' }],
      },
      zippedFiles: {
        orderBy: [{ zipNumber: 'asc' }],
      },
      videos: {
        orderBy: [{ rank: 'asc' }, { id: 'asc' }],
      },
      translations: {
        orderBy: [{ language: 'asc' }],
      },
      inventoryItems: {
        orderBy: [{ id: 'asc' }],
      },
      personalizations: {
        orderBy: [{ id: 'asc' }],
      },
      buyerPrices: {
        orderBy: [{ id: 'asc' }],
      },
      productConfig: true,
      products: {
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
      },
      dropboxFiles: {
        orderBy: [{ groupNumber: 'asc' }, { id: 'asc' }],
      },
      dropboxBundle: true,
      ourCategory: {
        include: {
          downloadSection: { select: { title: true, etsyShopSectionId: true } },
          imageTemplates: { orderBy: [{ position: 'asc' }, { id: 'asc' }] },
        },
      },
      groupItems: {
        orderBy: [{ position: 'asc' }, { id: 'asc' }],
        include: {
          sourceListing: {
            select: {
              id: true,
              title: true,
              localDirectoryName: true,
              thumbnailFileName: true,
              thumbnailUpdatedAt: true,
              printCropSettings: true,
              artworkOrientation: true,
              subSectionId: true,
              subSection: { select: { shopSectionId: true } },
            },
          },
        },
      },
      orderItems: {
        where: { order: { is: { isPaid: true, isCanceled: false } } },
        select: {
          orderId: true,
          quantity: true,
          order: { select: { orderedAt: true } },
        },
      },
    },
  });

  if (!listing) {
    throw new Error('Listing not found.');
  }
  const listingExtraRows = typeof prisma.$queryRaw === 'function'
    ? await prisma.$queryRaw<Array<{
      personalisationTextAreas: Prisma.JsonValue | null;
      printCropSettings: Prisma.JsonValue | null;
      artworkOrientation: string | null;
      listingImagesRevision: number;
      listingImagesGeneratedRevision: number;
    }>>`
      SELECT personalisationTextAreas, printCropSettings, artworkOrientation,
             listingImagesRevision, listingImagesGeneratedRevision
      FROM etsy_listings
      WHERE id = ${listing.id}
    `
    : [];
  const [listingExtraRow] = listingExtraRows;
  const listingWithExtras = {
    ...listing,
    personalisationTextAreas: listingExtraRow?.personalisationTextAreas ?? null,
    printCropSettings: listingExtraRow?.printCropSettings ?? null,
    artworkOrientation: normalizeListingArtworkOrientation(listingExtraRow?.artworkOrientation),
    imageGenerationState: {
      revision: Number(listingExtraRow?.listingImagesRevision ?? 0),
      generatedRevision: Number(listingExtraRow?.listingImagesGeneratedRevision ?? 0),
      needsRegeneration: Number(listingExtraRow?.listingImagesGeneratedRevision ?? 0)
        < Number(listingExtraRow?.listingImagesRevision ?? 0),
    },
  };

  const followedTemplateId = listing.ourCategory?.templateType === 'multiple'
    ? listing.ourCategory.followedTemplateId
    : null;
  const groupCandidates = followedTemplateId === null ? [] : await prisma.etsyListing.findMany({
    where: {
      shopId: shop.etsyShopId.toString(),
      ourCategoryId: followedTemplateId,
      id: { not: listing.id },
    },
    select: {
      id: true,
      title: true,
      localDirectoryName: true,
      thumbnailFileName: true,
      subSectionId: true,
      subSection: { select: { shopSectionId: true } },
    },
    orderBy: [{ localDirectoryName: 'asc' }, { title: 'asc' }],
  });

  const adminPrices = await prisma.adminProductPrice.findMany({
    select: {
      productKey: true,
      amountPence: true,
      currencyCode: true,
    },
  });

  return {
    shop,
    section,
    subSection,
    listing: listingWithExtras,
    groupCandidates,
    adminPrices,
  };
}

export async function mapEditorData(
  context: ListingEditorContext,
  data: Awaited<ReturnType<typeof getListingForContext>>,
): Promise<ListingEditorData> {
  const missingUploadFields = getMissingUploadFields(data.listing);
  const templateProductOptions = getTemplateProductOptions(
    data.listing.ourCategory,
    data.listing.etsyProductType === 'digital' ? 'digital' : 'physical',
  );
  const savedPrices = new Map(data.adminPrices.map((price) => [price.productKey, price]));
  const prices = PRICE_OPTIONS.map((option) => {
    const saved = savedPrices.get(option.key);
    return {
      key: option.key,
      label: option.label,
      category: option.category,
      amountPence: saved?.amountPence ?? option.defaultAmountPence,
      currencyCode: saved?.currencyCode ?? 'GBP',
    };
  });
  const priceByKey = new Map<string, (typeof prices)[number]>(prices.map((price) => [price.key, price]));
  const sizeLabels = new Map<string, string>(ETSY_PRODUCT_SIZES.map((size) => [size.key, size.label]));
  const rawListing = data.listing.rawJson && typeof data.listing.rawJson === 'object' && !Array.isArray(data.listing.rawJson)
    ? data.listing.rawJson as Record<string, unknown>
    : null;
  const importedReturnPolicyId = typeof rawListing?.return_policy_id === 'string' || typeof rawListing?.return_policy_id === 'number'
    ? String(rawListing.return_policy_id)
    : null;
  const defaultListingSku = (data.listing.localDirectoryName ?? data.listing.title)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLocaleUpperCase()
    .replace(/[^A-Z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || `LISTING-${data.listing.id}`;
  const defaultListingItem = (data.listing.localDirectoryName ?? data.listing.title).slice(0, 100);
  const listingPath = getListingDirectoryPath(
    data.shop.shopName ?? data.shop.title ?? `Shop ${data.shop.etsyShopId}`,
    data.section.title,
    data.subSection.name,
    data.listing.localDirectoryName ?? `Listing-${data.listing.id}`,
  );
  const listingTemplateSettings = effectiveListingTemplateSettings(data.listing.ourCategory, data.listing.productConfig);
  const requiresDropbox = listingTemplateSettings.digitalDownload;
  const zipStorageStatus = requiresDropbox ? await inspectListingZipStorage(data.listing, listingPath) : null;
  const zippedFilesAreCurrent = zipStorageStatus?.valid ?? false;
  const hasDigitalDownloads = data.listing.files.some((file) => !isDropboxInstructionPdfFile(file));
  const groupedDropboxNeedsPdf = data.listing.dropboxFiles.length > 0;
  const hasDropboxInstructionPdf = data.listing.files.some(isDropboxInstructionPdfFile);
  const isMultipleTemplate = data.listing.ourCategory?.templateType === 'multiple';
  const artworkOrientation = normalizeListingArtworkOrientation(data.listing.artworkOrientation);
  const printCropSettings = parseCurrentListingPrintCropSettings(data.listing.printCropSettings, {
    fileName: data.listing.thumbnailFileName,
    updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
    orientation: artworkOrientation,
  });
  let thumbnailWidthPixels = data.listing.thumbnailWidthPixels ?? printCropSettings?.source.width ?? null;
  let thumbnailHeightPixels = data.listing.thumbnailHeightPixels ?? printCropSettings?.source.height ?? null;
  if (data.listing.thumbnailFileName && (!thumbnailWidthPixels || !thumbnailHeightPixels)) {
    try {
      const metadata = await sharp(await readCachedFile(path.join(
        listingPath,
        'thumbnail',
        data.listing.thumbnailFileName,
      )), { failOn: 'error' }).metadata();
      thumbnailWidthPixels = metadata.width ?? null;
      thumbnailHeightPixels = metadata.height ?? null;
    } catch {
      // Keep the listing editor available if a legacy thumbnail cannot be inspected.
    }
  }
  if (thumbnailWidthPixels && thumbnailHeightPixels
    && (data.listing.thumbnailWidthPixels !== thumbnailWidthPixels
      || data.listing.thumbnailHeightPixels !== thumbnailHeightPixels)) {
    await prisma.etsyListing.update({
      where: { id: data.listing.id },
      data: { thumbnailWidthPixels, thumbnailHeightPixels },
    });
  }
  let thumbnailRatio: ListingThumbnailRatio | null = null;
  if (thumbnailWidthPixels && thumbnailHeightPixels) {
    try {
      thumbnailRatio = analyseListingThumbnailDimensions(thumbnailWidthPixels, thumbnailHeightPixels).ratio;
    } catch {
      // Legacy thumbnails may predate the current 2:3 / 4:5 validation.
    }
  }
  const listingCustomisation = effectiveListingCustomisation(
    data.listing.ourCategory,
    data.listing.productConfig,
  );
  const personalisationTextAreas = parseListingPersonalisationTextAreas(data.listing.personalisationTextAreas);
  const templateBackgroundColour = normalizeArtworkBackgroundColour(
    data.listing.ourCategory?.backgroundColour ?? DEFAULT_ARTWORK_BACKGROUND_COLOUR,
  );
  const backgroundColour = normalizeArtworkBackgroundColour(
    data.listing.backgroundColour ?? templateBackgroundColour,
  );
  const orientationPlan = data.listing.ourCategory
    ? (await getListingTemplateOrientationPlans([data.listing.ourCategory.id])).get(data.listing.ourCategory.id)
    : undefined;
  const sourceOrientations = new Map<number, ListingArtworkOrientation>(isMultipleTemplate
    ? data.listing.groupItems.map((item) => [item.position, normalizeListingArtworkOrientation(item.sourceListing.artworkOrientation)])
    : [[1, normalizeListingArtworkOrientation(data.listing.artworkOrientation)]]);
  const orientationSelection = orientationPlan
    ? selectListingTemplateOrientation(orientationPlan, normalizeListingArtworkOrientation(data.listing.artworkOrientation), sourceOrientations)
    : null;
  const hasSceneRoles = orientationPlan?.rows.some((role) => role.orientationSpecific || role.error || role.portrait.sceneId || role.landscape.sceneId);
  const templateArtwork = hasSceneRoles ? await getListingTemplateArtworkPlan(context) : null;
  const expectedTemplateImageIds = templateArtwork
    ? templateArtwork.roles.map((role) => role.id)
    : orientationSelection?.expectedIds
    ?? data.listing.ourCategory?.imageTemplates.map((template) => template.id) ?? [];
  const generatedTemplateImageIds = new Set(data.listing.images.flatMap((image) => (
    image.ourCategoryImageTemplateId == null ? [] : [image.ourCategoryImageTemplateId]
  )));
  const hasAllTemplateImages = expectedTemplateImageIds.length > 0
    && templateArtwork?.valid !== false
    && !data.listing.imageGenerationState.needsRegeneration
    && expectedTemplateImageIds.every((templateId) => generatedTemplateImageIds.has(templateId));
  const dropboxIsCurrent = Boolean(data.listing.dropboxBundle?.sharedUrl?.trim())
    && data.listing.dropboxSyncedAt !== null
    && data.listing.dropboxRevision === data.listing.downloadsRevision
    && (!groupedDropboxNeedsPdf || hasDropboxInstructionPdf);
  const todoItems = getListingTodoItems({
    isMultiple: isMultipleTemplate,
    hasTemplate: data.listing.ourCategory !== null,
    hasGroupSelection: !isMultipleTemplate || (data.listing.groupItems ?? []).length === data.listing.ourCategory?.itemCount,
    hasDownloadInstructions: hasDropboxInstructionPdf,
    hasListingDescription: isMultipleTemplate || normalize(data.listing.listingDescription).length > 0,
    hasThumbnail: normalize(data.listing.thumbnailFileName).length > 0,
    hasThumbnailSizes: isMultipleTemplate || printCropSettings !== null,
    requiresTextAreas: !isMultipleTemplate && listingCustomisation.customisePrints,
    hasTextAreas: !listingCustomisation.customisePrints || personalisationTextAreas !== null,
    hasRequiredImages: hasAllTemplateImages,
    hasRequiredDigitalDownloads: !isMultipleTemplate && hasRequiredPrintableDownloads(data.listing.files),
    hasCurrentZips: zippedFilesAreCurrent,
    hasCurrentDropbox: dropboxIsCurrent,
    requiresDropbox,
    hasDownloadSection: hasRequiredTemplateDownloadSection(data.listing.ourCategory ? {
      ...data.listing.ourCategory,
      ...listingTemplateSettings,
    } : null),
    hasTags: data.listing.tags.length > 0,
    hasTitle: normalize(data.listing.title).length > 0,
    hasEtsyDescription: normalize(data.listing.description).length > 0,
    hasQuantity: (data.listing.quantity ?? 0) > 0,
    hasDigitalTitle: normalize(data.listing.digitalTitle).length > 0,
    hasDigitalDescription: normalize(data.listing.digitalDescription).length > 0,
    hasDigitalQuantity: (data.listing.digitalQuantity ?? 0) > 0,
    hasPrimaryColour: normalize(data.listing.primaryColour).length > 0,
    hasSecondaryColour: normalize(data.listing.secondaryColour).length > 0,
    hasEtsySku: normalize(data.listing.productConfig?.sku).length > 0,
  });
  if (templateArtwork && !templateArtwork.valid) todoItems.unshift(...templateArtwork.errors.map((label): ListingTodoItem => ({ label, tab: 'overview' })));
  let dropboxMessage: string | null = null;
  if (!requiresDropbox) {
    dropboxMessage = 'Dropbox is only needed for listings sold as digital downloads.';
  } else if (!hasDigitalDownloads) {
    dropboxMessage = 'Add at least one file to Digital Downloads before creating Dropbox.';
  } else if (groupedDropboxNeedsPdf && !hasDropboxInstructionPdf) {
    dropboxMessage = 'Create or update Dropbox to generate the Etsy download PDF.';
  } else if (data.listing.dropboxBundle && !dropboxIsCurrent) {
    dropboxMessage = 'Please update Dropbox because the digital downloads have changed.';
  }
  const saleItems = data.listing.orderItems ?? [];
  const saleOrderCount = new Set(saleItems.map((item) => item.orderId)).size;
  const itemsSold = saleItems.reduce((total, item) => total + Math.max(1, item.quantity), 0);
  const lastSoldAt = saleItems.reduce<Date | null>((latest, item) => {
    const orderedAt = item.order.orderedAt;
    return orderedAt && (!latest || orderedAt > latest) ? orderedAt : latest;
  }, null);

  return {
    context,
    templateArtwork,
    shop: {
      id: data.shop.etsyShopId.toString(),
      shopName: data.shop.shopName ?? data.shop.title ?? `Shop ${data.shop.etsyShopId}`,
    },
    section: {
      id: String(data.section.id),
      sectionName: data.section.title,
      hasEtsySection: data.section.etsyShopSectionId !== null,
    },
    subSection: {
      id: String(data.subSection.id),
      name: data.subSection.name,
      numberOfDownloads: data.subSection.numberOfDownloads,
      includeAllDownloads: data.subSection.includeAllDownloads,
    },
    listing: {
      id: String(data.listing.id),
      etsyId: data.listing.etsyId,
      title: data.listing.title,
      localDirectoryName: data.listing.localDirectoryName,
      description: data.listing.description ?? '',
      digitalTitle: data.listing.digitalTitle ?? '',
      digitalDescription: data.listing.digitalDescription ?? '',
      digitalQuantity: data.listing.digitalQuantity,
      listingDescription: data.listing.listingDescription ?? '',
      artworkOrientation,
      listingItem: data.listing.listingItem ?? defaultListingItem,
      listingItemInherited: data.listing.listingItem === null,
      roomTheme: data.listing.roomTheme ?? data.listing.ourCategory?.roomTheme ?? '',
      roomThemeInherited: data.listing.roomTheme === null && Boolean(data.listing.ourCategory?.roomTheme.trim()),
      backgroundColour,
      backgroundColourInherited: data.listing.backgroundColour === null,
      personalisationHeaderText: data.listing.personalisationHeaderText ?? "Rory's",
      personalisationFooterText: data.listing.personalisationFooterText ?? 'Bedroom',
      personalisationFontId: data.listing.personalisationFontId ?? DEFAULT_PERSONALISATION_FONT_ID,
      personalisationTextAreas,
      printCropSettings,
      status: data.listing.state ?? '',
      quantity: data.listing.quantity,
      priceAmount: data.listing.priceAmount,
      priceDivisor: data.listing.priceDivisor,
      priceCurrencyCode: data.listing.priceCurrencyCode ?? 'GBP',
      taxonomyId: data.listing.taxonomyId,
      shopSectionId: data.listing.shopSectionId,
      whoMade: data.listing.whoMade ?? 'i_did',
      whenMade: data.listing.whenMade ?? '2020_2026',
      isSupply: data.listing.isSupply ?? false,
      shouldAutoRenew: data.listing.shouldAutoRenew ?? true,
      isPersonalizable: data.listing.isPersonalizable ?? false,
      language: data.listing.language ?? 'en-US',
      primaryColour: data.listing.primaryColour === 'grey' ? 'gray' : data.listing.primaryColour ?? '',
      secondaryColour: data.listing.secondaryColour === 'grey' ? 'gray' : data.listing.secondaryColour ?? '',
      listingType: data.listing.etsyProductType,
      etsySku: data.listing.productConfig?.sku ?? defaultListingSku,
      numberOfItems: data.listing.numberOfItems,
      includeAllItems: data.listing.includeAllItems,
      thumbnailUpdatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
      imagesNeedRegeneration: data.listing.imageGenerationState.needsRegeneration,
      orientationWarning: templateArtwork ? templateArtwork.errors.join(' ') || null : orientationSelection?.warning ?? null,
    },
    template: data.listing.ourCategory ? {
      id: data.listing.ourCategory.id,
      name: data.listing.ourCategory.name,
      templateType: data.listing.ourCategory.templateType === 'multiple' ? 'multiple' : 'single',
      itemCount: data.listing.ourCategory.templateType === 'multiple' ? data.listing.ourCategory.itemCount : 1,
      followedTemplateId: data.listing.ourCategory.followedTemplateId,
      printsFrames: data.listing.ourCategory.printsFrames,
      customisePrints: data.listing.ourCategory.customisePrints,
      customTop: data.listing.ourCategory.customTop,
      customBottom: data.listing.ourCategory.customBottom,
      digitalDownload: data.listing.ourCategory.digitalDownload,
      sharedPhysicalDelivery: data.listing.ourCategory.printFrameSectionId !== null
        && data.listing.ourCategory.printFrameSectionId === data.listing.ourCategory.customisedSectionId,
      backgroundColour: templateBackgroundColour,
      portraitEnabled: orientationPlan?.portraitEnabled ?? true,
      landscapeEnabled: orientationPlan?.landscapeEnabled ?? true,
      downloadSection: data.listing.ourCategory.downloadSection,
      imageTemplates: data.listing.ourCategory.imageTemplates.map((template) => {
        const orientationRow = orientationSelection?.rows.find((row) => row.id === template.id);
        const artworkRole = templateArtwork?.roles.find((role) => role.id === template.id);
        return {
          id: String(template.id),
          name: template.name,
          position: template.position,
          enabled: artworkRole ? artworkRole.valid : orientationRow?.enabled ?? true,
          disabledReason: artworkRole ? artworkRole.errors.join(' ') || null : orientationRow?.disabledReason ?? null,
          generated: (artworkRole ? artworkRole.valid : orientationRow?.enabled !== false) && !data.listing.imageGenerationState.needsRegeneration
            && data.listing.images.some((image) => image.ourCategoryImageTemplateId === template.id),
        };
      }),
    } : null,
    groupCandidates: data.groupCandidates.flatMap((candidate) => candidate.subSectionId && candidate.subSection ? [{
      id: String(candidate.id),
      name: candidate.localDirectoryName ?? candidate.title,
      sectionId: String(candidate.subSection.shopSectionId),
      subSectionId: String(candidate.subSectionId),
      thumbnailFileName: candidate.thumbnailFileName,
    }] : []),
    groupItems: (data.listing.groupItems ?? []).flatMap((item) => item.sourceListing.subSectionId && item.sourceListing.subSection ? [{
      id: String(item.sourceListing.id),
      position: item.position,
      name: item.sourceListing.localDirectoryName ?? item.sourceListing.title,
      sectionId: String(item.sourceListing.subSection.shopSectionId),
      subSectionId: String(item.sourceListing.subSectionId),
      thumbnailFileName: item.sourceListing.thumbnailFileName,
      printCropSettings: parseCurrentListingPrintCropSettings(item.sourceListing.printCropSettings, {
        fileName: item.sourceListing.thumbnailFileName,
        updatedAt: item.sourceListing.thumbnailUpdatedAt?.toISOString() ?? null,
        orientation: normalizeListingArtworkOrientation(item.sourceListing.artworkOrientation),
      }),
    }] : []),
    sales: {
      itemsSold,
      orderCount: saleOrderCount,
      lastSoldAt: lastSoldAt?.toISOString() ?? null,
    },
    thumbnail: data.listing.thumbnailFileName ? {
      fileName: data.listing.thumbnailFileName,
      originalFileName: data.listing.thumbnailOriginalFileName,
      updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
      widthPixels: thumbnailWidthPixels,
      heightPixels: thumbnailHeightPixels,
      ratio: thumbnailRatio,
    } : null,
    pendingChanges: [
      data.listing.detailsChanged ? 'Details' as const : null,
      data.listing.tagsChanged ? 'Tags' as const : null,
      data.listing.imagesChanged ? 'Images' as const : null,
      data.listing.downloadsChanged ? 'Digital Downloads' as const : null,
      data.listing.productsChanged ? 'Etsy Products' as const : null,
    ].filter((area): area is Exclude<PendingListingChange, 'Thumbnail' | 'Dropbox'> => area !== null),
    readyToUpload: missingUploadFields.length === 0 && templateArtwork?.valid !== false,
    missingUploadFields: [...missingUploadFields, ...(templateArtwork?.errors ?? [])],
    todoItems,
    tags: data.listing.tags.map((tag) => ({ id: String(tag.id), value: tag.tag })),
    materials: data.listing.materials.map((material) => ({ id: String(material.id), value: material.material })),
    styles: data.listing.styles.map((style) => ({ id: String(style.id), value: style.style })),
    // Keep up to 25 local images available for preparing the listing. Etsy sync
    // continues to use only the first ten images.
    images: data.listing.images.slice(0, LISTING_EDITOR_MAX_IMAGES).map((image) => ({
      id: String(image.id),
      fileName: image.localFileName ?? image.urlFullxFull ?? image.etsyImageId ?? `Image ${image.id}`,
      originalFileName: image.originalFileName,
      rank: image.rank,
      updatedAt: image.updatedAt.toISOString(),
      ourCategoryImageTemplateId: image.ourCategoryImageTemplateId == null ? null : String(image.ourCategoryImageTemplateId),
    })),
    files: data.listing.files.map((file) => ({
      id: String(file.id),
      fileName: file.localFileName ?? file.filename ?? file.etsyListingFileId ?? `File ${file.id}`,
      originalFileName: file.originalFileName,
      rank: file.rank,
      sizeBytes: file.sizeBytes,
      widthPixels: file.widthPixels,
      heightPixels: file.heightPixels,
      jpegQuality: file.jpegQuality ?? 100,
      zipNumber: file.zipNumber,
    })),
    zippedFiles: data.listing.zippedFiles.map((zip) => ({
      id: String(zip.id),
      zipNumber: zip.zipNumber,
      fileName: zip.fileName,
      sizeBytes: zip.sizeBytes,
    })),
    videos: data.listing.videos.map((video) => ({
      id: String(video.id),
      fileName: video.localFileName ?? video.etsyVideoId ?? `Video ${video.id}`,
      originalFileName: video.originalFileName,
      rank: video.rank,
    })),
    translations: data.listing.translations.map((translation) => ({
      id: String(translation.id),
      language: translation.language,
      title: translation.title ?? '',
      description: translation.description ?? '',
    })),
    inventory: data.listing.inventoryItems.map((inventory) => ({
      id: String(inventory.id),
      name: inventory.name,
      value: inventory.value ?? '',
      sku: inventory.sku ?? '',
      price: inventory.price,
      quantity: inventory.quantity,
    })),
    personalization: data.listing.personalizations.map((personalization) => ({
      id: String(personalization.id),
      instructions: personalization.instructions,
      isRequired: personalization.isRequired,
      charCountMax: personalization.charCountMax,
    })),
    buyerPrices: data.listing.buyerPrices.map((buyerPrice) => ({
      id: String(buyerPrice.id),
      amount: buyerPrice.amount,
      divisor: buyerPrice.divisor,
      currencyCode: buyerPrice.currencyCode,
      note: buyerPrice.note ?? '',
    })),
    etsyProducts: {
      config: {
        listOnEtsy: data.listing.productConfig?.listOnEtsy ?? true,
        digitalDownload: data.listing.productConfig?.digitalDownload ?? false,
        printsFrames: data.listing.productConfig?.printsFrames ?? true,
        printsFramesOverride: data.listing.productConfig?.printsFramesOverride ?? null,
        digitalDownloadOverride: data.listing.productConfig?.digitalDownloadOverride ?? null,
        customTop: listingCustomisation.customTop,
        customBottom: listingCustomisation.customBottom,
        customisePrints: listingCustomisation.customisePrints,
        giftMessageEnabled: data.listing.productConfig?.giftMessageEnabled ?? false,
        downloadSectionId: getTemplateDownloadSectionId(data.listing.ourCategory),
        returnPolicyId: data.listing.productConfig?.returnPolicyId ?? importedReturnPolicyId,
      },
      sizes: ETSY_PRODUCT_SIZES.map((size) => ({
        key: size.key,
        label: size.label,
        enabled: templateProductOptions.sizes[size.key],
      })),
      frames: ETSY_PRODUCT_FRAMES.map((frame) => ({
        key: frame.key,
        label: frame.label,
        enabled: templateProductOptions.frames[frame.key],
      })),
      products: data.listing.products.map((product) => {
        const price = priceByKey.get(product.priceKey);
        return {
          id: String(product.id),
          key: product.productKey,
          type: product.productType,
          sizeKey: product.sizeKey,
          sizeLabel: product.sizeKey ? sizeLabels.get(product.sizeKey) ?? product.sizeKey : null,
          frame: product.frameKey === 'no_frame' ? 'no_frame' : product.frameKey ? 'frame' : null,
          sku: product.sku,
          priceKey: product.priceKey,
          priceAmountPence: price?.amountPence ?? 0,
          currencyCode: price?.currencyCode ?? 'GBP',
          etsyListingId: product.etsyListingId,
          etsyProductId: product.etsyProductId,
          etsyOfferingId: product.etsyOfferingId,
        };
      }),
      prices,
    },
    dropbox: {
      bundle: data.listing.dropboxBundle ? {
        folderPath: data.listing.dropboxBundle.folderPath,
        sharedUrl: data.listing.dropboxBundle.sharedUrl,
        updatedAt: data.listing.dropboxBundle.updatedAt.toISOString(),
      } : null,
      current: dropboxIsCurrent,
      canCreateZips: requiresDropbox && data.listing.dropboxFiles.length > 0,
      zipsCurrent: zippedFilesAreCurrent,
      message: dropboxMessage,
      action: requiresDropbox && hasDigitalDownloads ? (data.listing.dropboxBundle ? 'update' : 'create') : null,
    },
  };
}

export async function getListingEditorData(context: ListingEditorContext) {
  try {
    let data = await getListingForContext(context);
    if (data.listing.productConfig) {
      await ensureListingProductDefaults(data.listing.id);
      data = await getListingForContext(context);
    }

    return await mapEditorData(context, data);
  } catch {
    return null;
  }
}

export type AdminListingOption = {
  id: string;
  title: string;
  shopName: string;
  sectionName: string;
  subSectionName: string;
};

export async function getAdminListingOptions(): Promise<AdminListingOption[]> {
  const listings = await prisma.etsyListing.findMany({
    where: { subSectionId: { not: null } },
    orderBy: [{ title: 'asc' }],
    select: {
      id: true,
      title: true,
      shopId: true,
      subSection: {
        select: {
          name: true,
          shopSection: {
            select: {
              title: true,
              shop: { select: { shopName: true, title: true } },
            },
          },
        },
      },
    },
  });

  return listings
    .filter((listing) => listing.subSection !== null)
    .map((listing) => ({
      id: String(listing.id),
      title: listing.title,
      shopName: listing.subSection?.shopSection.shop?.shopName ?? listing.subSection?.shopSection.shop?.title ?? `Shop ${listing.shopId}`,
      sectionName: listing.subSection!.shopSection.title,
      subSectionName: listing.subSection!.name,
    }));
}

export async function getAdminListingEditorData(listingId: string) {
  const numericListingId = Number(listingId);

  if (!Number.isInteger(numericListingId)) return null;

  const listing = await prisma.etsyListing.findUnique({
    where: { id: numericListingId },
    select: {
      id: true,
      shopId: true,
      subSection: {
        select: {
          id: true,
          shopSectionId: true,
        },
      },
    },
  });

  if (!listing?.subSection) return null;

  return getListingEditorData({
    shopId: listing.shopId,
    sectionId: String(listing.subSection.shopSectionId),
    subSectionId: String(listing.subSection.id),
    listingId: String(listing.id),
  });
}

type ListingChangeArea = 'details' | 'tags' | 'images' | 'downloads';

async function refresh(context: ListingEditorContext, areas: ListingChangeArea[]) {
  await prisma.etsyListing.update({
    where: { id: toInt(context.listingId, 'listing id') },
    data: {
      lastLocalChangeAt: new Date(),
      ...(areas.includes('details') ? { detailsChanged: true } : {}),
      ...(areas.includes('tags') ? { tagsChanged: true } : {}),
      ...(areas.includes('images') ? { imagesChanged: true } : {}),
      ...(areas.includes('downloads') ? { downloadsChanged: true } : {}),
    },
  });

  const data = await getListingEditorData(context);

  if (!data) {
    throw new Error('Listing not found.');
  }

  return data;
}

export async function saveListingDetails(input: SaveListingDetailsInput) {
  const data = await getListingForContext(input);
  const supplied = (key: keyof SaveListingDetailsInput) => Object.prototype.hasOwnProperty.call(input, key);
  const printTitle = normalizeEtsyListingTitle(normalize(input.title));
  const digitalTitle = normalizeEtsyListingTitle(normalize(input.digitalTitle));
  if (supplied('description')) validateEtsyDescription(input.description ?? '');
  if (supplied('digitalDescription')) validateEtsyDescription(input.digitalDescription ?? '');

  if (supplied('title') && Array.from(printTitle).length > 140) {
    throw new Error('The Print title cannot be longer than 140 characters.');
  }
  if (supplied('digitalTitle') && Array.from(digitalTitle).length > 140) {
    throw new Error('The Digital Download title cannot be longer than 140 characters.');
  }
  if (supplied('quantity') && input.quantity !== null && input.quantity !== undefined
    && (!Number.isInteger(input.quantity) || input.quantity < 0)) {
    throw new Error('Enter a valid Print quantity.');
  }
  if (supplied('digitalQuantity') && input.digitalQuantity !== null && input.digitalQuantity !== undefined
    && (!Number.isInteger(input.digitalQuantity) || input.digitalQuantity < 0)) {
    throw new Error('Enter a valid Digital Download quantity.');
  }

  if (supplied('etsySku') && normalize(input.etsySku) !== data.listing.productConfig?.sku) {
    await saveListingSku(input, normalize(input.etsySku));
  }

  await prisma.etsyListing.update({
    where: {
      id: data.listing.id,
    },
    data: {
      ...(supplied('title') ? { title: printTitle } : {}),
      ...(supplied('description') ? { description: normalize(input.description) || null } : {}),
      ...(supplied('digitalTitle') ? { digitalTitle: digitalTitle || null } : {}),
      ...(supplied('digitalDescription') ? { digitalDescription: normalize(input.digitalDescription) || null } : {}),
      ...(supplied('digitalQuantity') ? { digitalQuantity: input.digitalQuantity } : {}),
      ...(supplied('status') ? { state: normalize(input.status) || null } : {}),
      ...(supplied('quantity') ? { quantity: input.quantity } : {}),
      ...(supplied('priceAmount') ? { priceAmount: input.priceAmount } : {}),
      ...(supplied('priceDivisor') ? { priceDivisor: input.priceDivisor } : {}),
      ...(supplied('priceCurrencyCode') ? { priceCurrencyCode: normalize(input.priceCurrencyCode) || null } : {}),
      ...(supplied('taxonomyId') ? { taxonomyId: input.taxonomyId } : {}),
      ...(supplied('shopSectionId') ? { shopSectionId: input.shopSectionId } : {}),
      ...(supplied('whoMade') ? { whoMade: normalize(input.whoMade) || null } : {}),
      ...(supplied('whenMade') ? { whenMade: normalize(input.whenMade) || null } : {}),
      ...(supplied('isSupply') ? { isSupply: input.isSupply } : {}),
      ...(supplied('shouldAutoRenew') ? { shouldAutoRenew: input.shouldAutoRenew } : {}),
      ...(supplied('isPersonalizable') ? { isPersonalizable: input.isPersonalizable } : {}),
      ...(supplied('language') ? { language: normalize(input.language) || null } : {}),
      ...(supplied('primaryColour') ? { primaryColour: normalizeEtsyColour(input.primaryColour ?? '') } : {}),
      ...(supplied('secondaryColour') ? { secondaryColour: normalizeEtsyColour(input.secondaryColour ?? '') } : {}),
    },
  });

  return refresh(input, ['details']);
}

export async function setListingColoursFromThumbnail(context: ListingEditorContext) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  if (!data.listing.thumbnailFileName) {
    throw new Error('Create or upload the thumbnail before setting Etsy colours.');
  }
  const thumbnailPath = path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName);
  const thumbnail = await readCachedFile(thumbnailPath).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('The saved thumbnail could not be found in S3. Upload or recreate it first.');
    }
    throw error;
  });
  const [primary, secondary] = await detectDominantEtsyColours(thumbnail);
  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: {
      primaryColour: primary.value,
      secondaryColour: secondary.value,
      detailsChanged: true,
      lastLocalChangeAt: new Date(),
    },
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The Etsy colours were saved, but the refreshed listing could not be loaded.');
  if (refreshed.listing.primaryColour !== primary.value || refreshed.listing.secondaryColour !== secondary.value) {
    throw new Error('The Etsy colours could not be verified after saving.');
  }
  return { data: refreshed, colours: [primary, secondary] as const };
}

export async function setListingEtsySku(context: ListingEditorContext) {
  const listingData = await getListingForContext(context);
  if (!listingData.listing.productConfig) {
    await ensureListingProductDefaults(listingData.listing.id);
  }
  const sku = await assignGeneratedListingSku(context);
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The Etsy SKU was saved, but the refreshed listing could not be loaded.');
  if (refreshed.listing.etsySku !== sku) throw new Error('The Etsy SKU could not be verified after saving.');
  return { data: refreshed, sku };
}

export async function saveListingDescription(context: ListingEditorContext, value: string) {
  const data = await getListingForContext(context);
  const listingDescription = value.trim();
  if (Array.from(listingDescription).length > 1000) {
    throw new Error('The listing description cannot be longer than 1,000 characters.');
  }
  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: {
      listingDescription: listingDescription || null,
      lastLocalChangeAt: new Date(),
    },
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function saveListingArtworkOrientation(
  context: ListingEditorContext,
  value: unknown,
) {
  const data = await getListingForContext(context);
  if (value !== 'portrait' && value !== 'landscape') {
    throw new Error('Choose Portrait or Landscape.');
  }
  const orientation: ListingArtworkOrientation = value;
  const changed = normalizeListingArtworkOrientation(data.listing.artworkOrientation) !== orientation;
  if (changed) {
    await prisma.$executeRaw`
      UPDATE etsy_listings
      SET artworkOrientation = ${orientation},
          printCropSettings = NULL,
          downloadsChanged = true,
          detailsChanged = true,
          lastLocalChangeAt = ${new Date()}
      WHERE id = ${data.listing.id}
    `;
    await invalidateListingTemplateArtworkConsumers([data.listing.id]);
  } else {
    await prisma.$executeRaw`
      UPDATE etsy_listings
      SET artworkOrientation = ${orientation}, lastLocalChangeAt = ${new Date()}
      WHERE id = ${data.listing.id}
    `;
  }
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function saveListingGroupItems(context: ListingEditorContext, sourceListingIds: string[]) {
  const data = await getListingForContext(context);
  const template = data.listing.ourCategory;
  if (!template || template.templateType !== 'multiple' || !template.followedTemplateId) {
    throw new Error('This listing does not use a multiple template.');
  }
  const sourceIds = sourceListingIds.map(Number);
  if (sourceIds.length !== template.itemCount || sourceIds.some((id) => !Number.isSafeInteger(id) || id < 1)) {
    throw new Error(`Select exactly ${template.itemCount} listings.`);
  }
  if (new Set(sourceIds).size !== sourceIds.length) throw new Error('Each grouped listing can only be selected once.');
  const sources = await prisma.etsyListing.findMany({
    where: {
      id: { in: sourceIds },
      shopId: data.shop.etsyShopId.toString(),
      ourCategoryId: template.followedTemplateId,
    },
    select: { id: true },
  });
  if (sources.length !== sourceIds.length) {
    throw new Error('Every grouped listing must use the template followed by this multiple template.');
  }
  await prisma.$transaction(async (transaction) => {
    await transaction.etsyListingGroupItem.deleteMany({ where: { groupListingId: data.listing.id } });
    await transaction.etsyListingGroupItem.createMany({
      data: sourceIds.map((sourceListingId, position) => ({
        groupListingId: data.listing.id,
        sourceListingId,
        position: position + 1,
      })),
    });
    await transaction.etsyListing.update({
      where: { id: data.listing.id },
      data: { imagesChanged: true, downloadsChanged: true, lastLocalChangeAt: new Date() },
    });
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

async function readSourceListingThumbnail(shopId: string, listingId: number, preview = false) {
  const source = await prisma.etsyListing.findFirst({
    where: { id: listingId, shopId },
    select: {
      id: true,
      thumbnailFileName: true,
      localDirectoryName: true,
      productConfig: { select: { customisePrints: true, customTop: true, customBottom: true } },
      ourCategory: { select: { customisePrints: true, customTop: true, customBottom: true } },
      subSection: {
        select: {
          name: true,
          shopSection: {
            select: {
              title: true,
              shop: { select: { shopName: true, title: true, etsyShopId: true } },
            },
          },
        },
      },
    },
  });
  const section = source?.subSection?.shopSection;
  const shop = section?.shop;
  if (!source || !source.thumbnailFileName || !source.subSection || !section || !shop) {
    throw new Error(`Listing ${listingId} does not have a thumbnail.`);
  }
  const listingPath = getListingDirectoryPath(
    shop.shopName ?? shop.title ?? `Shop ${shop.etsyShopId}`,
    section.title,
    source.subSection.name,
    source.localDirectoryName ?? `Listing-${source.id}`,
  );
  const textAreaRows = typeof prisma.$queryRaw === 'function'
    ? await prisma.$queryRaw<Array<{
      personalisationTextAreas: Prisma.JsonValue | null;
      printCropSettings: Prisma.JsonValue | null;
      artworkOrientation: string | null;
      thumbnailUpdatedAt: Date | string | null;
    }>>`
      SELECT personalisationTextAreas, printCropSettings, artworkOrientation, thumbnailUpdatedAt
      FROM etsy_listings
      WHERE id = ${source.id}
    `
    : [];
  const contents = preview
    ? await readImagePreview(path.join(listingPath, 'thumbnail', source.thumbnailFileName))
    : await readCachedFile(path.join(listingPath, 'thumbnail', source.thumbnailFileName));
  const metadata = await sharp(contents, { failOn: 'error' }).metadata();
  let sourceRatio: PrintableDownloadRatio = '2x3';
  if (metadata.width && metadata.height) {
    try {
      sourceRatio = analyseListingThumbnailDimensions(metadata.width, metadata.height).ratio;
    } catch {
      // Legacy thumbnails predate strict 2:3 / 4:5 validation.
    }
  }
  const artworkOrientation: ListingArtworkOrientation = textAreaRows[0]?.artworkOrientation === 'portrait' || textAreaRows[0]?.artworkOrientation === 'landscape'
    ? textAreaRows[0].artworkOrientation
    : metadata.width && metadata.height && metadata.width > metadata.height ? 'landscape' : 'portrait';
  return {
    fileName: source.thumbnailFileName,
    artworkOrientation,
    personalisationTextAreas: parseListingPersonalisationTextAreas(textAreaRows[0]?.personalisationTextAreas ?? null),
    printCropSettings: parseCurrentListingPrintCropSettings(textAreaRows[0]?.printCropSettings ?? null, {
      fileName: source.thumbnailFileName,
      updatedAt: textAreaRows[0]?.thumbnailUpdatedAt instanceof Date
        ? textAreaRows[0].thumbnailUpdatedAt.toISOString()
        : textAreaRows[0]?.thumbnailUpdatedAt ?? null,
      orientation: artworkOrientation,
    }),
    customisation: effectiveListingCustomisation(source.ourCategory, source.productConfig),
    sourceRatio,
    contents,
  };
}

export async function getGroupedListingThumbnail(
  context: ListingEditorContext,
  sourceListingId: string,
  preview = false,
) {
  const data = await getListingForContext(context);
  const sourceId = Number(sourceListingId);
  if (!Number.isSafeInteger(sourceId) || sourceId < 1) throw new Error('Invalid source listing id.');
  const file = await readSourceListingThumbnail(data.shop.etsyShopId.toString(), sourceId, preview);
  return preview ? { ...file, fileName: `${file.fileName}.webp` } : file;
}

type PreparedArtworkSource = Awaited<ReturnType<typeof readSourceListingThumbnail>>;

async function prepareListingImageGeneration(context: ListingEditorContext, data: Awaited<ReturnType<typeof getListingForContext>>, listingPath: string, imageTemplateId?: number) {
  const template = data.listing.ourCategory;
  if (!template) throw new Error('Choose a template for this listing before generating images.');
  if (!template.imageTemplates.length) throw new Error('The selected template has no image templates.');
  const orientation = normalizeListingArtworkOrientation(data.listing.artworkOrientation);
  const orientationPlan = (await getListingTemplateOrientationPlans([template.id])).get(template.id);
  const hasSceneRoles = orientationPlan?.rows.some((role) => role.orientationSpecific || role.error || role.portrait.sceneId || role.landscape.sceneId);
  const artworkPlan = hasSceneRoles ? await getListingTemplateArtworkPlan(context, { includeCandidates: false }) : null;
  if (artworkPlan && !artworkPlan.valid) throw new Error('Resolve the template artwork errors in ToDo before generating: ' + artworkPlan.errors.join(' '));
  const requestedRoles = imageTemplateId === undefined ? artworkPlan?.roles
    : artworkPlan?.roles.filter((role) => role.id === imageTemplateId);
  const selectedSources = new Map<string, PreparedArtworkSource>();
  for (const id of new Set(requestedRoles?.flatMap((role) => role.items.flatMap((item) => item.sourceListingId ? [item.sourceListingId] : [])) ?? [])) {
    const source = await readSourceListingThumbnail(data.shop.etsyShopId.toString(), Number(id));
    if (!source.printCropSettings) throw new Error('Complete Set Size for listing ' + id + ' before generating images.');
    selectedSources.set(id, source);
  }
  for (const role of requestedRoles ?? []) for (const item of role.items) {
    const source = selectedSources.get(item.sourceListingId!);
    if (!source || source.artworkOrientation !== item.orientation) {
      throw new Error(`${role.name}: Artwork item ${item.itemNumber} needs ${item.orientation} artwork. The source changed; reload this listing.`);
    }
  }
  const hasAdaptiveRoles = !artworkPlan || requestedRoles?.some((role) => role.mode === 'legacy' && !role.sceneId);
  if (hasAdaptiveRoles && template.templateType !== 'multiple') {
    const crops = parseCurrentListingPrintCropSettings(data.listing.printCropSettings, {
      fileName: data.listing.thumbnailFileName, updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null, orientation,
    });
    if (!crops) throw new Error('Complete Set Size before generating listing images.');
    const customisation = effectiveListingCustomisation(template, data.listing.productConfig);
    if (customisation.customisePrints && !parseListingPersonalisationTextAreas(data.listing.personalisationTextAreas)) {
      throw new Error('Complete Set Text Areas before generating listing images.');
    }
  }
  const sourceImages = new Map<number, Buffer>();
  const sourceTextAreas = new Map<number, ListingPersonalisationTextAreaSettings | null>();
  const sourceTextRatios = new Map<number, PrintableDownloadRatio>();
  const sourcePrintCrops = new Map<number, ListingPrintCropSettings | null>();
  const sourceOrientations = new Map<number, ListingArtworkOrientation>();
  const sourceCustomisation = new Map<number, ReturnType<typeof effectiveListingCustomisation>>();
  if (hasAdaptiveRoles && template.templateType === 'multiple') {
    if (data.listing.groupItems.length !== template.itemCount) {
      throw new Error(`Select and save exactly ${template.itemCount} grouped listings before generating images.`);
    }
    for (const item of data.listing.groupItems) {
      const source = selectedSources.get(String(item.sourceListingId))
        ?? await readSourceListingThumbnail(data.shop.etsyShopId.toString(), item.sourceListingId);
      sourceImages.set(item.position, source.contents);
      sourceTextAreas.set(item.position, source.personalisationTextAreas);
      sourceTextRatios.set(item.position, source.sourceRatio);
      sourcePrintCrops.set(item.position, source.printCropSettings);
      sourceOrientations.set(item.position, source.artworkOrientation);
      sourceCustomisation.set(item.position, source.customisation);
    }
  } else if (hasAdaptiveRoles) {
    if (!data.listing.thumbnailFileName) throw new Error('Upload a thumbnail before generating images.');
    sourceImages.set(1, selectedSources.get(String(data.listing.id))?.contents
      ?? await readCachedFile(path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName)));
    sourceTextAreas.set(1, parseListingPersonalisationTextAreas(data.listing.personalisationTextAreas));
    const currentCrops = parseCurrentListingPrintCropSettings(data.listing.printCropSettings, {
      fileName: data.listing.thumbnailFileName,
      updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
      orientation: normalizeListingArtworkOrientation(data.listing.artworkOrientation),
    });
    sourceTextRatios.set(1, currentCrops?.sourceRatio ?? '2x3');
    sourcePrintCrops.set(1, currentCrops);
    sourceOrientations.set(1, normalizeListingArtworkOrientation(data.listing.artworkOrientation));
    sourceCustomisation.set(1, effectiveListingCustomisation(template, data.listing.productConfig));
  }


  const orientationSelection = orientationPlan ? selectListingTemplateOrientation(orientationPlan, orientation, sourceOrientations) : null;
  if (!artworkPlan && orientationSelection?.skippedIds.length) throw new Error(orientationSelection.warning ?? 'Resolve the template orientation errors before generating images.');
  return { artworkPlan, selectedSources, sourceImages, sourceTextAreas, sourceTextRatios, sourcePrintCrops, sourceOrientations,
    sourceCustomisation, orientation, expectedIds: artworkPlan?.roles.map((role) => role.id) ?? orientationSelection?.expectedIds };
}

/** Validate every role and read its selected artwork before removing any existing listing image. */
export async function preflightListingImageGeneration(context: ListingEditorContext) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  await prepareListingImageGeneration(context, data, listingPath);
}

export async function generateListingTemplateImages(
  context: ListingEditorContext,
  imageTemplateId?: number,
) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const generationRevision = data.listing.imageGenerationState.revision;
  const template = data.listing.ourCategory;
  if (!template) throw new Error('Choose a template for this listing before generating images.');
  if (template.imageTemplates.length === 0) throw new Error('The selected template has no image templates.');
  const backgroundColour = normalizeArtworkBackgroundColour(data.listing.backgroundColour ?? template.backgroundColour);
  const prepared = await prepareListingImageGeneration(context, data, listingPath, imageTemplateId);
  const { sourceImages, sourceTextAreas, sourceTextRatios, sourcePrintCrops, sourceOrientations, sourceCustomisation, orientation } = prepared;
  const imageTemplates = imageTemplateId === undefined ? template.imageTemplates
    : template.imageTemplates.filter((imageTemplate) => imageTemplate.id === imageTemplateId);
  if (!imageTemplates.length) throw new Error('The selected image template is not available on this listing template.');

  await mkdir(listingPath, { recursive: true });
  for (const imageTemplate of imageTemplates) {
    const index = template.imageTemplates.findIndex((candidate) => candidate.id === imageTemplate.id);
    const role = prepared.artworkPlan?.roles.find((candidate) => candidate.id === imageTemplate.id);
    const scoped = role?.sceneId ? role.items.map((item) => {
      const source = prepared.selectedSources.get(item.sourceListingId!);
      if (!source) throw new Error('The selected source artwork is no longer available. Reload this listing.');
      return { itemNumber: item.itemNumber, source };
    }) : null;
    const output = await renderOurCategoryImageTemplate(
      imageTemplate.id,
      scoped ? new Map(scoped.map(({ itemNumber, source }) => [itemNumber, source.contents])) : sourceImages,
      scoped ? new Map(scoped.map(({ itemNumber, source }) => [itemNumber, source.personalisationTextAreas])) : sourceTextAreas,
      scoped ? new Map(scoped.map(({ itemNumber, source }) => [itemNumber, source.customisation])) : sourceCustomisation,
      scoped ? new Map(scoped.map(({ itemNumber, source }) => [itemNumber, source.sourceRatio])) : sourceTextRatios,
      scoped ? new Map(scoped.map(({ itemNumber, source }) => [itemNumber, source.printCropSettings])) : sourcePrintCrops,
      backgroundColour,
      scoped ? new Map(scoped.map(({ itemNumber, source }) => [itemNumber, source.artworkOrientation])) : sourceOrientations,
      orientation,
      { sourceItemNumbersAreSceneItems: Boolean(scoped) },
    );
    const fileName = `template-${imageTemplate.id}.png`;
    const targetPath = path.join(listingPath, fileName);
    let writeAttempted = false;
    try {
      const metadata = await sharp(output).metadata();
      await prisma.$transaction(async (transaction) => {
        // Assignment updates lock this same parent row before checking its
        // child images. Never recreate an old template's photo after a switch.
        const [current] = await transaction.$queryRaw<Array<{ ourCategoryId: number | null; listingImagesRevision: number }>>`
          SELECT ourCategoryId, listingImagesRevision FROM etsy_listings
          WHERE id = ${data.listing.id} FOR UPDATE
        `;
        if (!current || current.ourCategoryId !== template.id) {
          throw new Error('The assigned template changed while images were being generated. Reload the listing and generate its images again.');
        }
        if (Number(current.listingImagesRevision) !== generationRevision) {
          throw new Error('The listing images changed while generation was running. Reload the listing and generate its images again.');
        }
        // Publish only while holding the same revision lock as assignment/source
        // changes, so a stale render cannot overwrite a newer tracked image.
        writeAttempted = true;
        await writeFile(targetPath, output);
        await transaction.etsyListingImage.upsert({
          where: {
            listingId_ourCategoryImageTemplateId: {
              listingId: data.listing.id,
              ourCategoryImageTemplateId: imageTemplate.id,
            },
          },
          create: {
            listingId: data.listing.id,
            ourCategoryImageTemplateId: imageTemplate.id,
            localFileName: fileName,
            originalFileName: `${imageTemplate.name}.png`,
            rank: index + 1,
            fullWidth: metadata.width ?? null,
            fullHeight: metadata.height ?? null,
          },
          update: {
            localFileName: fileName,
            originalFileName: `${imageTemplate.name}.png`,
            rank: index + 1,
            fullWidth: metadata.width ?? null,
            fullHeight: metadata.height ?? null,
            updatedAt: new Date(),
          },
        });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
    } catch (error) {
      if (!writeAttempted) throw error;
      // The listing snapshot may be stale: a concurrent deletion can remove an
      // old reference, or another generation can commit this same filename.
      // Only clean a failed output after confirming it has no live reference.
      let currentReference: { id: number } | null;
      try {
        currentReference = await prisma.etsyListingImage.findFirst({
          where: { listingId: data.listing.id, localFileName: fileName }, select: { id: true },
        });
      } catch (lookupError) {
        const message = error instanceof Error ? error.message : 'Listing image generation failed.';
        throw new Error(`${message} The generated image was preserved because its database reference could not be checked. Run Generate again to retry safe cleanup.`,
          { cause: new AggregateError([error, lookupError]) });
      }
      if (!currentReference) {
        try { await unlinkIfPresent(targetPath); }
        catch (cleanupError) {
          const message = error instanceof Error ? error.message : 'Listing image generation failed.';
          throw new Error(`${message} The incomplete generated image could not be removed. Run Generate again to retry cleanup.`,
            { cause: new AggregateError([error, cleanupError]) });
        }
      }
      throw error;
    }
    await recordListingTemplateImageRevision(data.listing.id, imageTemplate.id, generationRevision);
  }
  if (prepared.expectedIds) await markListingImageGenerationComplete(data.listing.id, generationRevision, prepared.expectedIds);
  else await markListingImageGenerationComplete(data.listing.id, generationRevision);
  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: { imagesChanged: true, lastLocalChangeAt: new Date() },
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The images were generated, but the listing could not be reloaded.');
  return refreshed;
}

export async function deleteAllListingImages(context: ListingEditorContext, options?: { forGeneration?: boolean }) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  if (options?.forGeneration) await prepareListingImageGeneration(context, data, listingPath);
  // A deleted template can leave a generated image without a database row.
  // Include only the storage layer's reserved generated filenames, alongside
  // the registered images that this action has always removed.
  const generatedFiles = await listGeneratedListingImageFiles(listingPath);
  const images = [...data.listing.images, ...generatedFiles.map((localFileName) => ({ localFileName }))];
  await removeListingImages(listingPath, images, async () => {
    if (options?.forGeneration) {
      await prisma.$transaction(async (transaction) => {
        const [current] = await transaction.$queryRaw<Array<{ ourCategoryId: number | null; listingImagesRevision: number }>>`
          SELECT ourCategoryId, listingImagesRevision FROM etsy_listings WHERE id = ${data.listing.id} FOR UPDATE
        `;
        if (!current || current.ourCategoryId !== data.listing.ourCategory?.id
          || Number(current.listingImagesRevision) !== data.listing.imageGenerationState.revision) {
          throw new Error('The listing or its artwork selections changed. Reload it before generating again.');
        }
        await transaction.etsyListingImage.deleteMany({ where: { listingId: data.listing.id } });
        await transaction.etsyListing.update({ where: { id: data.listing.id }, data: { imagesChanged: true, lastLocalChangeAt: new Date() } });
      }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, timeout: 30_000 });
      return;
    }
    await prisma.$transaction([
      prisma.etsyListingImage.deleteMany({ where: { listingId: data.listing.id } }),
      prisma.etsyListing.update({
        where: { id: data.listing.id },
        data: { imagesChanged: true, lastLocalChangeAt: new Date() },
      }),
    ]);
  });

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The images were removed, but the listing could not be reloaded.');
  return refreshed;
}

export async function saveListingRoomTheme(context: ListingEditorContext, value: string) {
  const data = await getListingForContext(context);
  const roomTheme = value.trim();
  if (Array.from(roomTheme).length > 200) {
    throw new Error('The room theme cannot be longer than 200 characters.');
  }
  const templateRoomTheme = data.listing.ourCategory?.roomTheme.trim() ?? '';
  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: {
      roomTheme: !roomTheme || roomTheme === templateRoomTheme ? null : roomTheme,
      lastLocalChangeAt: new Date(),
    },
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function saveListingBackgroundColour(context: ListingEditorContext, value: unknown) {
  const data = await getListingForContext(context);
  const backgroundColour = validateArtworkBackgroundColour(value);
  const templateBackgroundColour = normalizeArtworkBackgroundColour(
    data.listing.ourCategory?.backgroundColour ?? DEFAULT_ARTWORK_BACKGROUND_COLOUR,
  );
  const currentBackgroundColour = normalizeArtworkBackgroundColour(
    data.listing.backgroundColour ?? templateBackgroundColour,
  );
  if (backgroundColour !== currentBackgroundColour || data.listing.backgroundColour !== null) {
    await prisma.etsyListing.update({
      where: { id: data.listing.id },
      data: {
        backgroundColour: backgroundColour === templateBackgroundColour ? null : backgroundColour,
        imagesChanged: true,
        downloadsChanged: true,
        downloadsRevision: { increment: 1 },
        lastLocalChangeAt: new Date(),
      },
    });
  }
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function saveListingItem(context: ListingEditorContext, value: string) {
  const data = await getListingForContext(context);
  const listingItem = value.trim();
  if (Array.from(listingItem).length > 100) {
    throw new Error('The listing item cannot be longer than 100 characters.');
  }
  const defaultListingItem = (data.listing.localDirectoryName ?? data.listing.title).slice(0, 100).trim();
  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: {
      listingItem: !listingItem || listingItem === defaultListingItem ? null : listingItem,
      lastLocalChangeAt: new Date(),
    },
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function savePersonalisationPromptSettings(
  context: ListingEditorContext,
  values: { headerText: string; footerText: string; fontId: string },
) {
  const data = await getListingForContext(context);
  if (Array.from(values.headerText).length > 200 || Array.from(values.footerText).length > 200) {
    throw new Error('Personalisation text cannot be longer than 200 characters.');
  }
  if (!getPersonalisationFont(values.fontId)) throw new Error('Choose a supported personalisation font.');

  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: {
      personalisationHeaderText: values.headerText,
      personalisationFooterText: values.footerText,
      personalisationFontId: values.fontId,
      lastLocalChangeAt: new Date(),
    },
  });
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function saveListingPersonalisationTextAreas(
  context: ListingEditorContext,
  value: unknown,
) {
  const data = await getListingForContext(context);
  const template = data.listing.ourCategory;
  const customisation = effectiveListingCustomisation(template, data.listing.productConfig);
  if (!customisation.customisePrints || (!customisation.customTop && !customisation.customBottom)) {
    throw new Error('The assigned template does not allow customised top or bottom text.');
  }
  if (!data.listing.thumbnailFileName) throw new Error('Upload a thumbnail before setting text areas.');
  const currentCrops = parseCurrentListingPrintCropSettings(data.listing.printCropSettings, {
    fileName: data.listing.thumbnailFileName,
    updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
    orientation: normalizeListingArtworkOrientation(data.listing.artworkOrientation),
  });
  if (!currentCrops) throw new Error('Set the thumbnail size areas before setting text areas.');
  const validated = validateListingPersonalisationTextAreas(value);
  const saved: ListingPersonalisationTextAreaSettings = {
    version: 2,
    areasByRatio: Object.fromEntries(Object.entries(validated.areasByRatio).map(([ratio, areas]) => [
      ratio,
      {
        ...areas,
        showTop: customisation.customTop && areas.showTop,
        showBottom: customisation.customBottom && areas.showBottom,
      },
    ])) as ListingPersonalisationTextAreaSettings['areasByRatio'],
  };
  await prisma.$executeRaw`
    UPDATE etsy_listings
    SET personalisationTextAreas = ${JSON.stringify(saved)}, lastLocalChangeAt = ${new Date()}
    WHERE id = ${data.listing.id}
  `;
  await invalidateListingTemplateArtworkConsumers([data.listing.id]);
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function saveListingPrintCropSettings(
  context: ListingEditorContext,
  value: unknown,
) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  if (!data.listing.thumbnailFileName) {
    throw new Error('Upload a thumbnail before setting print sizes.');
  }
  const source = await readFile(path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName)).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('The saved thumbnail file could not be found. Upload the thumbnail again.');
    }
    throw error;
  });
  const normalized = await sharp(source, { failOn: 'error' })
    .rotate()
    .toBuffer({ resolveWithObject: true });
  const sourceUpdatedAt = data.listing.thumbnailUpdatedAt ?? new Date();
  const settings = createListingPrintCropSettings(value, {
    fileName: data.listing.thumbnailFileName,
    updatedAt: sourceUpdatedAt.toISOString(),
    width: normalized.info.width,
    height: normalized.info.height,
  }, normalizeListingArtworkOrientation(data.listing.artworkOrientation));
  await prisma.$executeRaw`
    UPDATE etsy_listings
    SET thumbnailUpdatedAt = COALESCE(thumbnailUpdatedAt, ${sourceUpdatedAt}),
        printCropSettings = ${JSON.stringify(settings)},
        downloadsChanged = true,
        imagesChanged = true,
        lastLocalChangeAt = ${new Date()}
    WHERE id = ${data.listing.id}
  `;
  await invalidateListingTemplateArtworkConsumers([data.listing.id]);
  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found.');
  return refreshed;
}

export async function getListingPrintCropSourceDimensions(context: ListingEditorContext) {
  const data = await getListingForContext(context);
  if (!data.listing.thumbnailFileName) throw new Error('Upload a thumbnail before setting print sizes.');
  const width = data.listing.thumbnailWidthPixels;
  const height = data.listing.thumbnailHeightPixels;
  if (typeof width === 'number' && Number.isSafeInteger(width) && width > 0
    && typeof height === 'number' && Number.isSafeInteger(height) && height > 0) {
    return { width, height };
  }
  const listingPath = getListingDirectoryPath(
    data.shop.shopName ?? data.shop.title ?? `Shop ${data.shop.etsyShopId}`,
    data.section.title,
    data.subSection.name,
    data.listing.localDirectoryName ?? `Listing-${data.listing.id}`,
  );
  const source = await readFile(path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName)).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('The saved thumbnail file could not be found. Upload the thumbnail again.');
    }
    throw error;
  });
  const normalized = await sharp(source, { failOn: 'error' })
    .rotate()
    .toBuffer({ resolveWithObject: true });
  return { width: normalized.info.width, height: normalized.info.height };
}

export async function generateListingPersonalisationPreview(
  context: ListingEditorContext,
  values: {
    sizeKey: string;
    topText: unknown;
    bottomText: unknown;
    fontId: unknown;
    borderEnabled: boolean;
    borderSizePercent: number;
  },
) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const template = data.listing.ourCategory;
  if (!template) throw new Error('Choose a template for this listing before viewing its paper-size images.');
  if (template.templateType !== 'single') throw new Error('Paper-size image previews are available for single templates only.');
  if (!data.listing.thumbnailFileName) throw new Error('Upload a thumbnail before viewing its paper-size images.');
  const size = ETSY_PRODUCT_SIZES.find((candidate) => candidate.key === values.sizeKey);
  if (!size) throw new Error('Choose a supported paper size.');
  const productOptions = getTemplateProductOptions(template);
  if (!productOptions.sizes[size.key]) throw new Error(`${size.label} is not enabled on the assigned template.`);
  const paperSpec = LISTING_PAPER_SIZE_SPECS[size.key as EtsyProductSizeKey];
  if (!paperSpec) throw new Error('Choose a supported paper size.');
  const personalisation = validateOurCategoryTemplatePersonalisation(values.topText, values.bottomText, values.fontId);
  const placement = effectiveListingPersonalisationTextAreas(
    data.listing.personalisationTextAreas,
    effectiveListingCustomisation(template, data.listing.productConfig),
    paperSpec.ratio,
  );
  const customisation = effectiveListingCustomisation(template, data.listing.productConfig);
  if (customisation.customisePrints && !placement.saved) {
    throw new Error('Complete Set Text Areas before viewing paper-size images.');
  }
  const cropSettings = parseCurrentListingPrintCropSettings(data.listing.printCropSettings, {
    fileName: data.listing.thumbnailFileName,
    updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
    orientation: normalizeListingArtworkOrientation(data.listing.artworkOrientation),
  });
  if (!cropSettings) throw new Error('Complete Set Size before generating paper-size images.');
  const textAreas: ListingPersonalisationTextAreas = {
    showTop: placement.showTop,
    showBottom: placement.showBottom,
    top: placement.saved?.top ?? DEFAULT_LISTING_PERSONALISATION_TEXT_AREAS.top,
    bottom: placement.saved?.bottom ?? DEFAULT_LISTING_PERSONALISATION_TEXT_AREAS.bottom,
  };
  const source = await readFile(path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName)).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('The saved thumbnail file could not be found. Upload the thumbnail again.');
    }
    throw error;
  });
  return createListingPersonalisationPreview(source, {
    sizeKey: size.key as EtsyProductSizeKey,
    topText: placement.showTop ? personalisation.topText : '',
    bottomText: placement.showBottom ? personalisation.bottomText : '',
    fontId: personalisation.fontId,
    borderEnabled: values.borderEnabled,
    borderSizePercent: values.borderSizePercent,
    textAreas,
    cropRegion: cropSettings.regions[paperSpec.ratio],
    artworkPlacement: cropSettings.placements[paperSpec.ratio],
    orientation: normalizeListingArtworkOrientation(data.listing.artworkOrientation),
    backgroundColour: normalizeArtworkBackgroundColour(
      data.listing.backgroundColour ?? template.backgroundColour,
    ),
  });
}

export async function addListingCollectionItem(context: ListingEditorContext, kind: CollectionKind, payload: Record<string, unknown>) {
  const data = await getListingForContext(context);

  if (kind === 'tag') {
    const value = normalize(String(payload.value ?? ''));
    if (!value) throw new Error('Enter a tag.');
    await prisma.etsyListingTag.create({ data: { listingId: data.listing.id, tag: value } });
  } else if (kind === 'material') {
    const value = normalize(String(payload.value ?? ''));
    if (!value) throw new Error('Enter a material.');
    await prisma.etsyListingMaterial.create({ data: { listingId: data.listing.id, material: value } });
  } else if (kind === 'style') {
    const value = normalize(String(payload.value ?? ''));
    if (!value) throw new Error('Enter a style.');
    await prisma.etsyListingStyle.create({ data: { listingId: data.listing.id, style: value } });
  } else if (kind === 'translation') {
    const language = normalize(String(payload.language ?? ''));
    if (!language) throw new Error('Enter a language.');
    await prisma.etsyListingTranslation.create({
      data: {
        listingId: data.listing.id,
        language,
        title: normalize(String(payload.title ?? '')) || null,
        description: normalize(String(payload.description ?? '')) || null,
      },
    });
  } else if (kind === 'inventory') {
    await prisma.etsyListingInventory.create({
      data: {
        listingId: data.listing.id,
        name: normalize(String(payload.name ?? 'Inventory')),
        value: normalize(String(payload.value ?? '')) || null,
        sku: normalize(String(payload.sku ?? '')) || null,
        price: payload.price === null || payload.price === '' || payload.price === undefined ? null : Number(payload.price),
        quantity: payload.quantity === null || payload.quantity === '' || payload.quantity === undefined ? null : Number(payload.quantity),
      },
    });
  } else if (kind === 'personalization') {
    const instructions = normalize(String(payload.instructions ?? ''));
    if (!instructions) throw new Error('Enter personalization instructions.');
    await prisma.etsyListingPersonalization.create({
      data: {
        listingId: data.listing.id,
        instructions,
        isRequired: Boolean(payload.isRequired),
        charCountMax:
          payload.charCountMax === null || payload.charCountMax === '' || payload.charCountMax === undefined
            ? null
            : Number(payload.charCountMax),
      },
    });
  } else if (kind === 'buyerPrice') {
    await prisma.etsyListingBuyerPrice.create({
      data: {
        listingId: data.listing.id,
        amount: Number(payload.amount ?? 0),
        divisor: Number(payload.divisor ?? 100),
        currencyCode: normalize(String(payload.currencyCode ?? 'GBP')) || 'GBP',
        note: normalize(String(payload.note ?? '')) || null,
      },
    });
  }

  return refresh(context, [kind === 'tag' ? 'tags' : 'details']);
}

export async function deleteListingCollectionItem(context: ListingEditorContext, kind: CollectionKind, id: string) {
  const data = await getListingForContext(context);
  const numericId = toInt(id, 'item id');
  let deletedCount = 0;

  if (kind === 'tag') deletedCount = (await prisma.etsyListingTag.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  if (kind === 'material') {
    deletedCount = (await prisma.etsyListingMaterial.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  }
  if (kind === 'style') deletedCount = (await prisma.etsyListingStyle.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  if (kind === 'translation') {
    deletedCount = (await prisma.etsyListingTranslation.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  }
  if (kind === 'inventory') {
    deletedCount = (await prisma.etsyListingInventory.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  }
  if (kind === 'personalization') {
    deletedCount = (await prisma.etsyListingPersonalization.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  }
  if (kind === 'buyerPrice') {
    deletedCount = (await prisma.etsyListingBuyerPrice.deleteMany({ where: { id: numericId, listingId: data.listing.id } })).count;
  }

  if (deletedCount === 0) {
    throw new Error('Item not found.');
  }

  return refresh(context, [kind === 'tag' ? 'tags' : 'details']);
}

export async function saveListingTags(context: ListingEditorContext, tags: string[]) {
  const data = await getListingForContext(context);
  const normalizedTags = tags
    .map((tag) => normalize(tag))
    .filter(Boolean)
    .filter((tag, index, values) => values.findIndex((value) => value.toLocaleLowerCase() === tag.toLocaleLowerCase()) === index);

  if (normalizedTags.length > 13) {
    throw new Error('A listing can have no more than 13 tags.');
  }

  await prisma.$transaction(async (transaction) => {
    await transaction.etsyListingTag.deleteMany({
      where: { listingId: data.listing.id },
    });

    if (normalizedTags.length > 0) {
      await transaction.etsyListingTag.createMany({
        data: normalizedTags.map((tag, position) => ({
          listingId: data.listing.id,
          tag,
          position,
        })),
      });
    }
  });

  return refresh(context, ['tags']);
}

export async function saveGeneratedListingDetails(
  context: ListingEditorContext,
  generated: GeneratedListingDetails,
) {
  const data = await getListingForContext(context);
  const printTitle = normalizeEtsyListingTitle(normalize(generated.printTitle));
  const digitalTitle = normalizeEtsyListingTitle(normalize(generated.digitalTitle));
  const tags = generated.tags
    .map((tag) => normalize(tag))
    .filter(Boolean)
    .filter((tag, index, values) => values.findIndex((value) => value.toLocaleLowerCase() === tag.toLocaleLowerCase()) === index);
  if (!printTitle || !normalize(generated.printDescription)
    || !digitalTitle || !normalize(generated.digitalDescription)) {
    throw new Error('ChatGPT must return both titles and both descriptions.');
  }
  validateEtsyDescription(generated.printDescription);
  validateEtsyDescription(generated.digitalDescription);
  if (Array.from(printTitle).length > 140 || Array.from(digitalTitle).length > 140) {
    throw new Error('ChatGPT returned an Etsy title longer than 140 characters.');
  }
  if (tags.length === 0 || tags.length > 13) {
    throw new Error('ChatGPT must return between 1 and 13 distinct Etsy tags.');
  }
  const longTag = tags.find((tag) => Array.from(tag).length > 20);
  if (longTag) throw new Error(`ChatGPT returned an Etsy tag longer than 20 characters: ${longTag}`);

  await prisma.$transaction(async (transaction) => {
    await transaction.etsyListing.update({
      where: { id: data.listing.id },
      data: {
        title: printTitle,
        description: normalize(generated.printDescription),
        digitalTitle,
        digitalDescription: normalize(generated.digitalDescription),
        detailsChanged: true,
        tagsChanged: true,
        lastLocalChangeAt: new Date(),
      },
    });
    await transaction.etsyListingTag.deleteMany({ where: { listingId: data.listing.id } });
    await transaction.etsyListingTag.createMany({
      data: tags.map((tag, position) => ({ listingId: data.listing.id, tag, position })),
    });
  });

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The generated listing details were saved, but the listing could not be reloaded.');
  const savedTags = refreshed.tags.map(({ value }) => value.toLocaleLowerCase());
  if (refreshed.listing.title !== printTitle
    || refreshed.listing.description !== normalize(generated.printDescription)
    || refreshed.listing.digitalTitle !== digitalTitle
    || refreshed.listing.digitalDescription !== normalize(generated.digitalDescription)
    || tags.some((tag) => !savedTags.includes(tag.toLocaleLowerCase()))) {
    throw new Error('The generated listing details could not be verified after saving.');
  }
  return refreshed;
}

/** Save only the components requested from Bedrock, preserving all other copy. */
export async function saveGeneratedListingComponents(
  context: ListingEditorContext,
  generated: Partial<GeneratedListingDetails>,
  options?: {
    afterSave?: (transaction: Prisma.TransactionClient) => Promise<unknown>;
    expectedUpdatedAt?: Date;
  },
) {
  const hasPrint = generated.printTitle !== undefined || generated.printDescription !== undefined;
  const hasDigital = generated.digitalTitle !== undefined || generated.digitalDescription !== undefined;
  const hasTags = generated.tags !== undefined;
  if (!hasPrint && !hasDigital && !hasTags) throw new Error('No generated listing components were supplied.');

  const update: Prisma.EtsyListingUpdateManyMutationInput = { lastLocalChangeAt: new Date() };
  for (const [included, title, description, titleKey, descriptionKey] of [
    [hasPrint, generated.printTitle, generated.printDescription, 'title', 'description'],
    [hasDigital, generated.digitalTitle, generated.digitalDescription, 'digitalTitle', 'digitalDescription'],
  ] as const) {
    if (!included) continue;
    const normalizedTitle = normalizeEtsyListingTitle(normalize(title));
    const normalizedDescription = normalize(description);
    if (!normalizedTitle || !normalizedDescription) {
      throw new Error('A generated listing format must include both its title and description.');
    }
    if (Array.from(normalizedTitle).length > 140) throw new Error('The generated Etsy title is longer than 140 characters.');
    validateEtsyDescription(normalizedDescription);
    update[titleKey] = normalizedTitle;
    update[descriptionKey] = normalizedDescription;
    update.detailsChanged = true;
  }
  const tags = generated.tags?.map((tag) => normalize(tag)).filter(Boolean)
    .filter((tag, index, values) => values.findIndex((candidate) => candidate.toLocaleLowerCase() === tag.toLocaleLowerCase()) === index);
  if (hasTags) {
    if (tags?.length !== 13) throw new Error('Bedrock must return exactly 13 distinct Etsy tags.');
    const longTag = tags.find((tag) => Array.from(tag).length > 20);
    if (longTag) throw new Error(`Bedrock returned an Etsy tag longer than 20 characters: ${longTag}`);
    update.tagsChanged = true;
  }

  const data = await getListingForContext(context);
  await prisma.$transaction(async (transaction) => {
    if (options?.expectedUpdatedAt) {
      const result = await transaction.etsyListing.updateMany({
        where: { id: data.listing.id, updatedAt: options.expectedUpdatedAt }, data: update,
      });
      if (result.count !== 1) throw new Error('The listing changed during copy generation. No generated copy was saved. Please Generate again.');
    } else {
      await transaction.etsyListing.update({ where: { id: data.listing.id }, data: update });
    }
    if (tags) {
      await transaction.etsyListingTag.deleteMany({ where: { listingId: data.listing.id } });
      await transaction.etsyListingTag.createMany({
        data: tags.map((tag, position) => ({ listingId: data.listing.id, tag, position })),
      });
    }
    await options?.afterSave?.(transaction);
  });
}

async function getListingAssetDirectory(context: ListingEditorContext) {
  const data = await getListingForContext(context);
  const shopName = data.shop.shopName ?? data.shop.title ?? `Shop ${data.shop.etsyShopId}`;
  const listingDirectoryName = data.listing.localDirectoryName ?? `Listing-${data.listing.id}`;
  const listingPath = getListingDirectoryPath(shopName, data.section.title, data.subSection.name, listingDirectoryName);

  await mkdir(listingPath, { recursive: true });

  return {
    data,
    listingPath,
  };
}

async function invalidateListingPrintCrops(listingId: number) {
  await prisma.$executeRaw`
    UPDATE etsy_listings
    SET printCropSettings = NULL,
        personalisationTextAreas = NULL,
        downloadsChanged = true,
        imagesChanged = true,
        lastLocalChangeAt = ${new Date()}
    WHERE id = ${listingId}
  `;
  await invalidateListingTemplateArtworkConsumers([listingId]);
}

async function normalizeListingThumbnail(
  contents: Buffer,
  extension: string,
  clockwiseRotation: number,
) {
  if (![0, 90, 180, 270].includes(clockwiseRotation)) throw new Error('Choose a valid thumbnail rotation.');
  const autoOriented = await sharp(contents, { failOn: 'error' })
    .rotate()
    .toBuffer();
  const normalized = await sharp(autoOriented, { failOn: 'error' })
    .rotate(clockwiseRotation)
    .toBuffer({ resolveWithObject: true });
  const dimensions = analyseListingThumbnailDimensions(normalized.info.width, normalized.info.height);
  let output = sharp(normalized.data, { failOn: 'error' });
  if (dimensions.resized) {
    output = output.resize(dimensions.targetWidth, dimensions.targetHeight, { fit: 'fill', kernel: sharp.kernel.lanczos3 });
  }
  const buffer = extension === '.png'
    ? await output.png().toBuffer()
    : extension === '.webp'
      ? await output.webp({ quality: 95 }).toBuffer()
      : await output.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).toBuffer();
  return { buffer, dimensions };
}

async function fileExists(filePath: string) {
  try {
    const fileStats = await stat(filePath);
    return fileStats.isFile();
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }

    throw error;
  }
}

async function nextAssetName(kind: UploadKind, listingId: number, originalFileName: string, listingPath: string) {
  const extension = path.extname(cleanFileName(originalFileName)).toLowerCase() || (kind === 'image' || kind === 'thumbnail' ? '.jpg' : '');

  if ((kind === 'image' || kind === 'thumbnail') && !IMAGE_EXTENSIONS.has(extension)) {
    throw new Error('Choose a JPG, PNG, or WEBP image.');
  }

  if (kind === 'video' && !VIDEO_EXTENSIONS.has(extension)) {
    throw new Error('Choose an MP4, MOV, or WEBM video.');
  }

  const baseName = kind === 'image' ? 'image_' : kind === 'video' ? 'video_' : 'file_';
  const normalizedExtension = extension === '.jpeg' ? '.jpg' : extension;
  const count =
    kind === 'image'
      ? await prisma.etsyListingImage.count({ where: { listingId } })
      : kind === 'video'
        ? await prisma.etsyListingVideo.count({ where: { listingId } })
        : await prisma.etsyListingFile.count({ where: { listingId } });
  let index = count + 1;
  let fileName = `${baseName}${index}${normalizedExtension}`;

  while (await fileExists(path.join(listingPath, fileName))) {
    index += 1;
    fileName = `${baseName}${index}${normalizedExtension}`;
  }

  return fileName;
}

export async function uploadListingAsset(
  context: ListingEditorContext,
  kind: UploadKind,
  file: File,
  downloadRole?: PrintableDownloadRole,
  thumbnailRotation = 0,
) {
  const { data, listingPath } = await getListingAssetDirectory(context);

  if (kind === 'thumbnail' && data.listing.thumbnailFileName) {
    throw new Error('Delete the current thumbnail before uploading another one.');
  }
  const thumbnailExtension = path.extname(cleanFileName(file.name)).toLowerCase();
  if (kind === 'thumbnail' && !IMAGE_EXTENSIONS.has(thumbnailExtension)) {
    throw new Error('Choose a JPG, PNG, or WEBP image.');
  }

  if (kind === 'image' && data.listing.images.length >= LISTING_EDITOR_MAX_IMAGES) {
    throw new Error(`A listing can have no more than ${LISTING_EDITOR_MAX_IMAGES} images.`);
  }

  const assetDirectory = kind === 'file'
    ? path.join(listingPath, 'downloads')
    : kind === 'thumbnail'
      ? path.join(listingPath, 'thumbnail')
      : listingPath;
  await mkdir(assetDirectory, { recursive: true });
  const extension = path.extname(cleanFileName(file.name)).toLowerCase();
  if (kind === 'file' && downloadRole && getPrintableDownloadRole({ rawJson: { printableDownloadRole: downloadRole } }) !== downloadRole) {
    throw new Error('Choose a valid digital download type.');
  }
  if (kind === 'file' && downloadRole && data.listing.files.some((saved) => getPrintableDownloadRole(saved) === downloadRole)) {
    throw new Error('Delete the existing file before uploading a replacement.');
  }
  const listingNameToken = (data.listing.localDirectoryName ?? data.listing.title).replace(/\s+/g, '');
  const roleToken = downloadRole === 'guide'
    ? 'HowToPrintGuide'
    : PRINTABLE_DOWNLOAD_SPECS.find((spec) => spec.key === downloadRole)?.fileToken;
  const fileName = kind === 'thumbnail'
    ? `thumbnail${extension === '.jpeg' ? '.jpg' : extension}`
    : kind === 'file' && roleToken
      ? `${listingNameToken}_${roleToken}${extension === '.jpeg' ? '.jpg' : extension}`
    : await nextAssetName(kind, data.listing.id, file.name, assetDirectory);
  const targetPath = path.join(assetDirectory, fileName);

  let fileBuffer = Buffer.from(await file.arrayBuffer());
  let thumbnailDimensions: ReturnType<typeof analyseListingThumbnailDimensions> | null = null;
  if (kind === 'thumbnail') {
    const prepared = await normalizeListingThumbnail(
      fileBuffer,
      extension === '.jpeg' ? '.jpg' : extension,
      thumbnailRotation,
    );
    fileBuffer = prepared.buffer;
    thumbnailDimensions = prepared.dimensions;
  }
  await writeFile(targetPath, fileBuffer);

  if (kind === 'thumbnail') {
    await prisma.etsyListing.update({
      where: { id: data.listing.id },
      data: {
        thumbnailFileName: fileName,
        thumbnailOriginalFileName: file.name,
        thumbnailUpdatedAt: new Date(),
        thumbnailWidthPixels: thumbnailDimensions?.targetWidth ?? null,
        thumbnailHeightPixels: thumbnailDimensions?.targetHeight ?? null,
        artworkOrientation: thumbnailDimensions?.orientation ?? 'portrait',
      },
    });
    await invalidateListingPrintCrops(data.listing.id);
  } else if (kind === 'image') {
    await prisma.etsyListingImage.create({
      data: {
        listingId: data.listing.id,
        localFileName: fileName,
        originalFileName: file.name,
        rank: await prisma.etsyListingImage.count({ where: { listingId: data.listing.id } }),
      },
    });
  } else if (kind === 'file') {
    let dimensions: { width?: number; height?: number } = {};

    try {
      dimensions = imageSize(fileBuffer);
    } catch {
      // Non-image downloads do not have pixel dimensions.
    }

    await prisma.$transaction([
      prisma.etsyListingFile.create({
        data: {
          listingId: data.listing.id,
          localFileName: fileName,
          originalFileName: file.name,
          filename: fileName,
          filesize: `${(file.size / (1024 * 1024)).toFixed(2)} MB`,
          sizeBytes: file.size,
          widthPixels: dimensions.width ?? null,
          heightPixels: dimensions.height ?? null,
          jpegQuality: /\.jpe?g$/i.test(file.name) ? 100 : null,
          filetype: file.type || path.extname(file.name).slice(1).toLowerCase() || null,
          rawJson: toRawJson({
            ...(downloadRole ? { printableDownloadRole: downloadRole } : {}),
            localFileName: fileName,
            originalFileName: file.name,
            sizeBytes: file.size,
            widthPixels: dimensions.width ?? null,
            heightPixels: dimensions.height ?? null,
          }),
        },
      }),
      prisma.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } }),
      prisma.etsyListing.update({
        where: { id: data.listing.id },
        data: { downloadsRevision: { increment: 1 } },
      }),
    ]);
  } else {
    await prisma.etsyListingVideo.create({
      data: {
        listingId: data.listing.id,
        localFileName: fileName,
        originalFileName: file.name,
        rank: await prisma.etsyListingVideo.count({ where: { listingId: data.listing.id } }),
      },
    });
  }

  if (kind === 'file') {
    await removeListingZipFiles(listingPath, data.listing.zippedFiles);
  }

  return refresh(context, kind === 'thumbnail' ? [] : [kind === 'file' ? 'downloads' : 'images']);
}

async function unlinkIfPresent(filePath: string) {
  try {
    await unlink(filePath);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
  }
}

export async function generateListingPrintableDownload(
  context: ListingEditorContext,
  ratio: PrintableDownloadRatio,
) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  if (!data.listing.thumbnailFileName) {
    throw new Error('Create or upload the thumbnail before generating a digital download.');
  }

  const sourcePath = path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName);
  const source = await readCachedFile(sourcePath).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('The saved thumbnail file could not be found. Upload the thumbnail again.');
    }
    throw error;
  });
  const animalName = normalize(data.listing.listingItem)
    || normalize(data.listing.localDirectoryName)
    || normalize(data.listing.title)
    || `Listing ${data.listing.id}`;
  const cropSettings = parseCurrentListingPrintCropSettings(data.listing.printCropSettings, {
    fileName: data.listing.thumbnailFileName,
    updatedAt: data.listing.thumbnailUpdatedAt?.toISOString() ?? null,
    orientation: normalizeListingArtworkOrientation(data.listing.artworkOrientation),
  });
  if (!cropSettings) {
    throw new Error('Complete Set Size before generating printable downloads.');
  }
  const generated = await createPrintableDownload(
    source,
    ratio,
    animalName,
    undefined,
    cropSettings.regions[ratio],
    cropSettings.placements[ratio],
    normalizeArtworkBackgroundColour(
      data.listing.backgroundColour ?? data.listing.ourCategory?.backgroundColour,
    ),
  );
  const downloadsDirectory = path.join(listingPath, 'downloads');
  await mkdir(downloadsDirectory, { recursive: true });

  const ratioMatches = data.listing.files.filter((file) => getPrintableDownloadRole(file) === ratio);
  const existingRatio = ratioMatches[0] ?? null;
  const listingToken = (data.listing.localDirectoryName ?? data.listing.title).replace(/\s+/g, '') || `Listing${data.listing.id}`;
  const ratioToken = PRINTABLE_DOWNLOAD_SPECS.find((spec) => spec.key === ratio)?.fileToken ?? ratio;
  const ratioLocalFileName = `${listingToken}_${ratioToken}.jpg`;

  await writeFile(path.join(downloadsDirectory, ratioLocalFileName), generated.buffer);
  await verifyFile(path.join(downloadsDirectory, ratioLocalFileName), generated.buffer);
  const storedMetadata = await sharp(generated.buffer, { failOn: 'error' }).metadata();
  if (
    storedMetadata.width !== generated.width
    || storedMetadata.height !== generated.height
    || storedMetadata.format !== 'jpeg'
    || !storedMetadata.density
    || Math.abs(storedMetadata.density - generated.density) > 1
  ) {
    throw new Error('The saved digital download failed its dimensions, format or DPI verification.');
  }

  const duplicateFiles = ratioMatches.slice(1);
  const obsoleteFiles = [
    ...duplicateFiles,
    ...(existingRatio?.localFileName && existingRatio.localFileName !== ratioLocalFileName ? [existingRatio] : []),
  ];
  const obsoleteIds = [...new Set(duplicateFiles.map((file) => file.id))];
  const now = new Date();

  await prisma.$transaction(async (transaction) => {
    const ratioData = {
      etsyListingFileId: null,
      localFileName: ratioLocalFileName,
      originalFileName: ratioLocalFileName,
      filename: ratioLocalFileName,
      filesize: `${(generated.buffer.length / (1024 * 1024)).toFixed(2)} MB`,
      sizeBytes: generated.buffer.length,
      widthPixels: generated.width,
      heightPixels: generated.height,
      jpegQuality: 95,
      filetype: generated.fileType,
      rawJson: toRawJson({
        kind: 'generated_printable_download',
        printableDownloadRole: ratio,
        originalFileName: ratioLocalFileName,
        widthPixels: generated.width,
        heightPixels: generated.height,
        density: generated.density,
        orientation: generated.orientation,
      }),
    };
    if (existingRatio) {
      await transaction.etsyListingFile.update({ where: { id: existingRatio.id }, data: ratioData });
    } else {
      await transaction.etsyListingFile.create({ data: { listingId: data.listing.id, ...ratioData } });
    }

    if (obsoleteIds.length > 0) {
      await transaction.etsyListingFile.deleteMany({ where: { listingId: data.listing.id, id: { in: obsoleteIds } } });
    }
    await transaction.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } });
    await transaction.etsyListing.update({
      where: { id: data.listing.id },
      data: {
        downloadsRevision: { increment: 1 },
        downloadsChanged: true,
        lastLocalChangeAt: now,
      },
    });
  });

  await Promise.all(obsoleteFiles.flatMap((file) => file.localFileName
    && file.localFileName !== ratioLocalFileName
    ? [unlinkIfPresent(path.join(downloadsDirectory, file.localFileName))]
    : []));
  await removeListingZipFiles(listingPath, data.listing.zippedFiles);
  const refreshed = await refresh(context, []);
  const persistedRatio = refreshed.files.find((file) => (
    file.fileName === ratioLocalFileName
    && file.originalFileName === ratioLocalFileName
  ));
  if (!persistedRatio) {
    throw new Error('The generated digital download was saved to S3 but could not be verified in the database.');
  }
  await verifyFile(path.join(downloadsDirectory, ratioLocalFileName), generated.buffer);
  return refreshed;
}

export async function generateListingHowToPrintGuide(context: ListingEditorContext) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  if (!data.listing.thumbnailFileName) {
    throw new Error('Create or upload the thumbnail before generating the How to Print guide.');
  }

  const sourcePath = path.join(listingPath, 'thumbnail', data.listing.thumbnailFileName);
  const source = await readCachedFile(sourcePath).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new Error('The saved thumbnail file could not be found. Upload the thumbnail again.');
    }
    throw error;
  });
  const sourceMetadata = await sharp(source, { failOn: 'error' }).rotate().metadata();
  if (!sourceMetadata.width || !sourceMetadata.height) {
    throw new Error('The thumbnail dimensions could not be read. Upload the thumbnail again.');
  }
  const orientation = normalizeListingArtworkOrientation(data.listing.artworkOrientation);
  const animalName = normalize(data.listing.listingItem)
    || normalize(data.listing.localDirectoryName)
    || normalize(data.listing.title)
    || `Listing ${data.listing.id}`;
  const guide = await createHowToPrintGuide(animalName, orientation);
  if (!guide.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new Error('The generated How to Print guide is not a valid PDF file.');
  }

  const downloadsDirectory = path.join(listingPath, 'downloads');
  await mkdir(downloadsDirectory, { recursive: true });
  const guideMatches = data.listing.files.filter((file) => getPrintableDownloadRole(file) === 'guide');
  const existingGuide = guideMatches[0] ?? null;
  const listingToken = (data.listing.localDirectoryName ?? data.listing.title).replace(/\s+/g, '') || `Listing${data.listing.id}`;
  const guideLocalFileName = `${listingToken}_HowToPrintGuide.pdf`;
  const guidePath = path.join(downloadsDirectory, guideLocalFileName);

  await writeFile(guidePath, guide.buffer);
  await verifyFile(guidePath, guide.buffer);

  const duplicateFiles = guideMatches.slice(1);
  const obsoleteFiles = [
    ...duplicateFiles,
    ...(existingGuide?.localFileName && existingGuide.localFileName !== guideLocalFileName ? [existingGuide] : []),
  ];
  const obsoleteIds = [...new Set(duplicateFiles.map((file) => file.id))];
  const now = new Date();

  await prisma.$transaction(async (transaction) => {
    const guideData = {
      etsyListingFileId: null,
      localFileName: guideLocalFileName,
      originalFileName: guideLocalFileName,
      filename: guideLocalFileName,
      filesize: `${(guide.buffer.length / (1024 * 1024)).toFixed(2)} MB`,
      sizeBytes: guide.buffer.length,
      widthPixels: null,
      heightPixels: null,
      jpegQuality: null,
      filetype: 'pdf',
      rawJson: toRawJson({
        kind: 'generated_printable_download_guide',
        printableDownloadRole: 'guide',
        originalFileName: guideLocalFileName,
        orientation,
      }),
    };
    if (existingGuide) {
      await transaction.etsyListingFile.update({ where: { id: existingGuide.id }, data: guideData });
    } else {
      await transaction.etsyListingFile.create({ data: { listingId: data.listing.id, ...guideData } });
    }
    if (obsoleteIds.length > 0) {
      await transaction.etsyListingFile.deleteMany({ where: { listingId: data.listing.id, id: { in: obsoleteIds } } });
    }
    await transaction.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } });
    await transaction.etsyListing.update({
      where: { id: data.listing.id },
      data: {
        downloadsRevision: { increment: 1 },
        downloadsChanged: true,
        lastLocalChangeAt: now,
      },
    });
  });

  await Promise.all(obsoleteFiles.flatMap((file) => file.localFileName
    && file.localFileName !== guideLocalFileName
    ? [unlinkIfPresent(path.join(downloadsDirectory, file.localFileName))]
    : []));
  await removeListingZipFiles(listingPath, data.listing.zippedFiles);

  const refreshed = await refresh(context, []);
  const persistedGuide = refreshed.files.find((file) => (
    file.fileName === guideLocalFileName
    && file.originalFileName === guideLocalFileName
  ));
  if (!persistedGuide) {
    throw new Error('The How to Print guide was saved to S3 but could not be verified in the database.');
  }
  await verifyFile(guidePath, guide.buffer);
  return refreshed;
}

function generatedImageExtension(fileName: string) {
  const extension = path.extname(cleanFileName(fileName)).toLowerCase();
  if (!IMAGE_EXTENSIONS.has(extension)) throw new Error('The generated image must be a JPG, PNG, or WEBP file.');
  return extension === '.jpeg' ? '.jpg' : extension;
}

export async function replaceListingThumbnailFromBuffer(
  context: ListingEditorContext,
  contents: Buffer,
  originalFileName: string,
) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const extension = generatedImageExtension(originalFileName);
  const thumbnailDirectory = path.join(listingPath, 'thumbnail');
  const fileName = `thumbnail${extension}`;
  const targetPath = path.join(thumbnailDirectory, fileName);
  const previousFileName = data.listing.thumbnailFileName;

  const prepared = await normalizeListingThumbnail(contents, extension, 0);
  await mkdir(thumbnailDirectory, { recursive: true });
  await writeFile(targetPath, prepared.buffer);
  await prisma.etsyListing.update({
    where: { id: data.listing.id },
    data: {
      thumbnailFileName: fileName,
      thumbnailOriginalFileName: originalFileName,
      thumbnailUpdatedAt: new Date(),
      thumbnailWidthPixels: prepared.dimensions.targetWidth,
      thumbnailHeightPixels: prepared.dimensions.targetHeight,
      artworkOrientation: prepared.dimensions.orientation,
      lastLocalChangeAt: new Date(),
    },
  });
  await invalidateListingPrintCrops(data.listing.id);

  if (previousFileName && previousFileName !== fileName) {
    await unlink(path.join(thumbnailDirectory, previousFileName)).catch((error) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    });
  }

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The thumbnail was replaced, but the refreshed listing could not be loaded.');
  return refreshed;
}

export async function replaceListingImageAtPosition(
  context: ListingEditorContext,
  position: number,
  contents: Buffer,
  originalFileName: string,
) {
  if (!Number.isInteger(position) || position < 1 || position > LISTING_EDITOR_MAX_IMAGES) {
    throw new Error(`The image position must be between 1 and ${LISTING_EDITOR_MAX_IMAGES}.`);
  }
  const { data, listingPath } = await getListingAssetDirectory(context);
  const extension = generatedImageExtension(originalFileName);
  const fileName = `image_${position}${extension}`;
  const targetPath = path.join(listingPath, fileName);
  const orderedImages = data.listing.images.slice(0, LISTING_EDITOR_MAX_IMAGES);
  const imagesUseNumberedRanks = orderedImages.some((image) => (image.rank ?? 0) >= 1);
  const existing = orderedImages.find((image) => image.rank === position)
    ?? (!imagesUseNumberedRanks ? orderedImages[position - 1] : null)
    ?? null;
  const previousFileName = existing?.localFileName ?? null;
  let dimensions: { width?: number; height?: number } = {};
  try {
    dimensions = imageSize(contents);
  } catch {
    // ChatGPT output has already been validated as an image by its extension.
  }

  const previousTargetContents = await readFile(targetPath).catch((error) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  });
  try {
    await writeFile(targetPath, contents);
    const storedContents = await readFile(targetPath);
    if (!storedContents.equals(contents)) {
      throw new Error(`The generated image for position ${position} could not be verified in S3.`);
    }
  } catch (error) {
    if (previousTargetContents) await writeFile(targetPath, previousTargetContents);
    else await unlinkIfPresent(targetPath);
    throw error;
  }

  try {
    await prisma.$transaction(async (transaction) => {
      if (existing) {
        // Update the existing row so Etsy image IDs and download-image IDs remain attached.
        await transaction.etsyListingImage.update({
          where: { id: existing.id },
          data: {
            localFileName: fileName,
            originalFileName,
            rank: position,
            fullWidth: dimensions.width ?? existing.fullWidth,
            fullHeight: dimensions.height ?? existing.fullHeight,
          },
        });
      } else {
        await transaction.etsyListingImage.create({
          data: {
            listingId: data.listing.id,
            localFileName: fileName,
            originalFileName,
            rank: position,
            fullWidth: dimensions.width ?? null,
            fullHeight: dimensions.height ?? null,
          },
        });
      }
      await transaction.etsyListing.update({
        where: { id: data.listing.id },
        data: { imagesChanged: true, lastLocalChangeAt: new Date() },
      });
    });
  } catch (error) {
    if (previousTargetContents) await writeFile(targetPath, previousTargetContents);
    else await unlinkIfPresent(targetPath);
    throw error;
  }

  if (previousFileName && previousFileName !== fileName) {
    await unlink(path.join(listingPath, previousFileName)).catch((error) => {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    });
  }

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The listing image was replaced, but the refreshed listing could not be loaded.');
  const persistedImage = refreshed.images.find((image) => image.rank === position);
  if (!persistedImage || persistedImage.fileName !== fileName || persistedImage.originalFileName !== originalFileName) {
    throw new Error(`The generated image for position ${position} was saved to S3 but could not be verified in the database.`);
  }
  const verifiedContents = await readFile(targetPath);
  if (!verifiedContents.equals(contents)) {
    throw new Error(`The generated image for position ${position} is recorded in the database but could not be verified in S3.`);
  }
  return refreshed;
}

async function renameImageFilesSafely(
  listingPath: string,
  changes: Array<{ from: string; to: string }>
) {
  const requiredChanges = changes.filter((change) => change.from !== change.to);
  if (requiredChanges.length === 0) return;

  const sourceNames = new Set(requiredChanges.map((change) => change.from.toLocaleLowerCase()));
  for (const change of requiredChanges) {
    if (!sourceNames.has(change.to.toLocaleLowerCase()) && await fileExists(path.join(listingPath, change.to))) {
      throw new Error(`Cannot reorder images because "${change.to}" already exists.`);
    }
  }

  const temporaryChanges: Array<{ from: string; temporary: string; to: string }> = [];
  try {
    for (const change of requiredChanges) {
      const temporary = `.image-reorder-${randomUUID()}${path.extname(change.from)}`;
      await rename(path.join(listingPath, change.from), path.join(listingPath, temporary));
      temporaryChanges.push({ ...change, temporary });
    }
    for (const change of temporaryChanges) {
      await rename(path.join(listingPath, change.temporary), path.join(listingPath, change.to));
    }
  } catch (error) {
    const rollbackChanges: Array<{ temporary: string; original: string }> = [];
    for (const change of temporaryChanges) {
      const temporaryPath = path.join(listingPath, change.temporary);
      const finalPath = path.join(listingPath, change.to);
      const currentPath = await fileExists(temporaryPath) ? temporaryPath : finalPath;
      if (!await fileExists(currentPath)) continue;
      const rollbackTemporary = `.image-rollback-${randomUUID()}${path.extname(change.from)}`;
      await rename(currentPath, path.join(listingPath, rollbackTemporary));
      rollbackChanges.push({ temporary: rollbackTemporary, original: change.from });
    }
    for (const rollback of rollbackChanges) {
      await rename(path.join(listingPath, rollback.temporary), path.join(listingPath, rollback.original));
    }
    throw error;
  }
}

export async function reorderListingImages(context: ListingEditorContext, order: ImageOrderItem[]) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const requestedIds = order.map((item) => toInt(item.id, 'image id'));
  const activeImages = data.listing.images.slice(0, LISTING_EDITOR_MAX_IMAGES);
  const existingIds = activeImages.map((image) => image.id);

  if (requestedIds.length !== existingIds.length || new Set(requestedIds).size !== requestedIds.length) {
    throw new Error('The image order must contain every listing image exactly once.');
  }
  if (requestedIds.some((id) => !existingIds.includes(id))) {
    throw new Error('The image order contains an image that does not belong to this listing.');
  }

  const imagesById = new Map(activeImages.map((image) => [image.id, image]));
  const updates = requestedIds.map((id, index) => {
    const image = imagesById.get(id)!;
    const extension = image.localFileName ? path.extname(image.localFileName).toLowerCase() : '';
    const isPositionFileName = image.localFileName ? /^image_\d+\.[^.]+$/i.test(image.localFileName) : false;
    return {
      id,
      rank: index + 1,
      oldFileName: image.localFileName,
      newFileName: isPositionFileName ? `image_${index + 1}${extension}` : image.localFileName,
    };
  });
  const fileChanges = updates
    .filter((update): update is typeof update & { oldFileName: string; newFileName: string } =>
      update.oldFileName !== null && update.newFileName !== null && update.oldFileName !== update.newFileName
    )
    .map((update) => ({ from: update.oldFileName, to: update.newFileName }));

  await renameImageFilesSafely(listingPath, fileChanges);
  try {
    await prisma.$transaction([
      ...updates.map((update) => prisma.etsyListingImage.update({
        where: { id: update.id },
        data: { rank: update.rank, localFileName: update.newFileName },
      })),
      prisma.etsyListing.update({
        where: { id: data.listing.id },
        data: { lastLocalChangeAt: new Date(), imagesChanged: true },
      }),
    ]);
  } catch (error) {
    await renameImageFilesSafely(
      listingPath,
      fileChanges.map((change) => ({ from: change.to, to: change.from }))
    );
    throw error;
  }

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('Listing not found after reordering images.');
  return refreshed;
}

export async function getListingAssetFile(context: ListingEditorContext, kind: UploadKind, id: string, preview = false) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  let localFileName: string | null = null;

  if (kind === 'thumbnail') {
    localFileName = data.listing.thumbnailFileName;
  } else if (kind === 'image') {
    const numericId = toInt(id, 'asset id');
    localFileName = (await prisma.etsyListingImage.findFirst({
      where: { id: numericId, listingId: data.listing.id },
      select: { localFileName: true },
    }))?.localFileName ?? null;
  } else if (kind === 'file') {
    const numericId = toInt(id, 'asset id');
    localFileName = (await prisma.etsyListingFile.findFirst({
      where: { id: numericId, listingId: data.listing.id },
      select: { localFileName: true },
    }))?.localFileName ?? null;
  } else {
    const numericId = toInt(id, 'asset id');
    localFileName = (await prisma.etsyListingVideo.findFirst({
      where: { id: numericId, listingId: data.listing.id },
      select: { localFileName: true },
    }))?.localFileName ?? null;
  }

  if (!localFileName) throw new Error('Asset not found.');

  const extension = path.extname(localFileName).toLowerCase();
  const contentTypes: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.txt': 'text/plain; charset=utf-8',
  };

  const assetPath = path.join(
    listingPath,
    ...(kind === 'file' ? ['downloads'] : kind === 'thumbnail' ? ['thumbnail'] : []),
    localFileName
  );
  const usePreview = preview && IMAGE_EXTENSIONS.has(extension);
  return {
    contents: usePreview ? await readImagePreview(assetPath) : await readFile(assetPath),
    contentType: usePreview ? 'image/webp' : contentTypes[extension] ?? 'application/octet-stream',
  };
}

type DownloadZipAssignment = { fileId: string; zipNumber: number | null };

async function writeZipFile(targetPath: string, files: Array<{ path: string; name: string }>) {
  const archive = new ZipArchive({ zlib: { level: 9 } });
  const chunks: Buffer[] = [];
  const completed = new Promise<void>((resolve, reject) => {
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('end', resolve);
    archive.on('error', reject);
  });
  // A fixed entry timestamp keeps identical source sets byte-identical across
  // runs, so unchanged archives can retain their Etsy file mapping.
  const entryDate = new Date(Date.UTC(1980, 0, 1));
  for (const file of files) archive.append(await readFile(file.path), { name: file.name, date: entryDate });
  await archive.finalize();
  await completed;
  await writeFile(targetPath, Buffer.concat(chunks));
}

function listingZipBaseName(title: string) {
  const words = title.match(/[A-Za-z0-9]+/g) ?? [];
  const baseName = words.map((word) => `${word.charAt(0).toLocaleUpperCase()}${word.slice(1)}`).join('');
  return baseName || 'Listing';
}

async function removeListingZipFiles(listingPath: string, zippedFiles: Array<{ fileName: string }>) {
  const fileNames = new Set([
    ...zippedFiles.map((zip) => zip.fileName),
    ...Array.from({ length: ETSY_MAX_DOWNLOAD_FILES }, (_, index) => `zip_${index + 1}.zip`),
  ]);

  await Promise.all([...fileNames].map(async (fileName) => {
    try {
      await unlink(path.join(listingPath, 'zipped', fileName));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
  }));
}

const ordinaryZipLocks = new Map<number, Promise<void>>();

async function withOrdinaryZipLock<T>(listingId: number, action: () => Promise<T>) {
  const previous = ordinaryZipLocks.get(listingId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  const tail = previous.catch(() => undefined).then(() => current);
  ordinaryZipLocks.set(listingId, tail);
  await previous.catch(() => undefined);
  try {
    return await action();
  } finally {
    release();
    if (ordinaryZipLocks.get(listingId) === tail) ordinaryZipLocks.delete(listingId);
  }
}

function isMissingZipStorageError(error: unknown) {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

async function unlinkZipIfPresent(storagePath: string) {
  try {
    await unlink(storagePath);
  } catch (error) {
    if (!isMissingZipStorageError(error)) throw error;
  }
}

async function cleanupZipStoragePaths(storagePaths: Iterable<string>) {
  const failures: unknown[] = [];
  for (const storagePath of storagePaths) {
    try {
      await unlinkZipIfPresent(storagePath);
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

type OrdinaryZipBackup = {
  livePath: string;
  backupPath: string;
  sizeBytes: number;
};

async function rollbackOrdinaryZipInstall(livePaths: Set<string>, backups: OrdinaryZipBackup[]) {
  const failures = await cleanupZipStoragePaths(livePaths);
  for (const backup of backups) {
    try {
      await copyFile(backup.backupPath, backup.livePath);
      const restored = await stat(backup.livePath);
      if (!restored.isFile() || restored.size !== backup.sizeBytes) {
        throw new Error(`Failed to restore ${path.basename(backup.livePath)} to its previous size.`);
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new Error('The previous listing ZIP files could not be fully restored after a failed install.', {
      cause: failures[0],
    });
  }
}

async function createListingZipFilesUnlocked(context: ListingEditorContext, assignments: DownloadZipAssignment[]) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const assignmentMap = new Map(assignments.map((assignment) => [toInt(assignment.fileId, 'file id'), assignment.zipNumber]));
  const files = data.listing.files;

  if (files.length === 0) throw new Error('Upload at least one download file first.');
  if (assignmentMap.size !== files.length || files.some((file) => !assignmentMap.has(file.id))) {
    throw new Error('Every current download file must have one ZIP number.');
  }
  if (files.some((file) => file.sizeBytes === null)) throw new Error('Every download file must have a confirmed size.');
  const usedZipNumbers = [...new Set(assignmentMap.values())].sort((first, second) => first! - second!);
  if (usedZipNumbers.some((zipNumber) => !Number.isInteger(zipNumber) || zipNumber! < 1)
    || usedZipNumbers.some((zipNumber, index) => zipNumber !== index + 1)) {
    throw new Error('ZIP numbers must start at 1 and remain consecutive.');
  }
  if (usedZipNumbers.some((zipNumber) => zipNumber! > ETSY_MAX_DOWNLOAD_FILES)) {
    throw new Error('Etsy allows no more than 5 download ZIP files.');
  }
  for (const zipNumber of usedZipNumbers as number[]) {
    const sourceTotal = files
      .filter((file) => assignmentMap.get(file.id) === zipNumber)
      .reduce((total, file) => total + file.sizeBytes!, 0);
    if (sourceTotal > ETSY_MAX_FILE_SIZE_BYTES) {
      throw new Error(`ZIP ${zipNumber} exceeds Etsy's 20 MB file limit.`);
    }
  }

  const downloadsDirectory = path.join(listingPath, 'downloads');
  const zippedDirectory = path.join(listingPath, 'zipped');
  await mkdir(zippedDirectory, { recursive: true });
  const operationId = randomUUID();
  const failureRevisionMarker = -1 - Number.parseInt(operationId.slice(0, 7), 16);
  const generated: Array<{
    zipNumber: number;
    fileName: string;
    stagingPath: string;
    targetPath: string;
    sizeBytes: number;
    storageUnchanged: boolean;
  }> = [];
  const stagingPaths = new Set<string>();
  const backups: OrdinaryZipBackup[] = [];
  const backupPaths = new Set<string>();
  const livePaths = new Set<string>();
  let liveInstallStarted = false;
  let databaseCommitted = false;
  const zipBaseName = listingZipBaseName(data.listing.localDirectoryName ?? data.listing.title);

  try {
    for (const zipNumber of usedZipNumbers as number[]) {
      const groupedFiles = files.filter((file) => assignmentMap.get(file.id) === zipNumber && file.localFileName);
      const fileName = `${zipBaseName}_${zipNumber}.zip`;
      const targetPath = path.join(zippedDirectory, fileName);
      const stagingPath = path.join(zippedDirectory, `.${operationId}.${zipNumber}.staged`);
      stagingPaths.add(stagingPath);

      await writeZipFile(
        stagingPath,
        groupedFiles.map((file) => ({
          path: path.join(downloadsDirectory, file.localFileName!),
          name: file.originalFileName ?? file.localFileName!,
        })),
      );
      const zipStats = await stat(stagingPath);
      if (!zipStats.isFile() || zipStats.size <= 0) throw new Error(`Generated ZIP ${zipNumber} is empty or invalid.`);
      if (zipStats.size > ETSY_MAX_FILE_SIZE_BYTES) {
        throw new Error(`Generated ZIP ${zipNumber} exceeds Etsy's 20 MB file limit.`);
      }
      const stagedContents = await readFile(stagingPath);
      let storageUnchanged = false;
      try {
        const liveContents = await readFile(targetPath);
        storageUnchanged = liveContents.equals(stagedContents);
      } catch (error) {
        if (!isMissingZipStorageError(error)) throw error;
      }
      generated.push({
        zipNumber,
        fileName,
        stagingPath,
        targetPath,
        sizeBytes: zipStats.size,
        storageUnchanged,
      });
    }

    const currentListing = await prisma.etsyListing.findUnique({
      where: { id: data.listing.id },
      select: { downloadsRevision: true, zippedRevision: true },
    });
    if (currentListing?.downloadsRevision !== data.listing.downloadsRevision
      || currentListing.zippedRevision !== data.listing.zippedRevision) {
      throw new Error('The downloads or ZIP state changed while the archives were being prepared. Please try again.');
    }

    const existingZipNames = (await readdir(zippedDirectory))
      .filter((fileName) => fileName.toLocaleLowerCase().endsWith('.zip'));
    const unchangedStoragePaths = new Set(generated
      .filter((zip) => zip.storageUnchanged)
      .map((zip) => zip.targetPath.toLocaleLowerCase()));
    for (let index = 0; index < existingZipNames.length; index += 1) {
      const fileName = existingZipNames[index];
      const livePath = path.join(zippedDirectory, fileName);
      if (unchangedStoragePaths.has(livePath.toLocaleLowerCase())) continue;
      const liveStats = await stat(livePath);
      if (!liveStats.isFile()) continue;
      const backupPath = path.join(zippedDirectory, `.${operationId}.${index + 1}.backup`);
      backupPaths.add(backupPath);
      await copyFile(livePath, backupPath);
      const backupStats = await stat(backupPath);
      if (!backupStats.isFile() || backupStats.size !== liveStats.size) {
        throw new Error(`Unable to stage a rollback copy of ${fileName}.`);
      }
      backups.push({ livePath, backupPath, sizeBytes: liveStats.size });
      livePaths.add(livePath);
    }

    for (const zip of generated) {
      if (!zip.storageUnchanged) livePaths.add(zip.targetPath);
    }
    liveInstallStarted = livePaths.size > 0;
    for (const zip of generated) {
      if (!zip.storageUnchanged) await rename(zip.stagingPath, zip.targetPath);
    }

    const generatedFileNames = new Set(generated.map((zip) => zip.fileName.toLocaleLowerCase()));
    for (const existingName of existingZipNames) {
      if (!generatedFileNames.has(existingName.toLocaleLowerCase())) {
        await unlinkZipIfPresent(path.join(zippedDirectory, existingName));
      }
    }

    for (const zip of generated) {
      const installedStats = await stat(zip.targetPath);
      if (!installedStats.isFile() || installedStats.size !== zip.sizeBytes) {
        throw new Error(`Installed ZIP ${zip.zipNumber} did not match its staged archive.`);
      }
    }

    const existingZipByNumber = new Map(data.listing.zippedFiles.map((zip) => [zip.zipNumber, zip]));
    const generatedZipNumbers = new Set(generated.map((zip) => zip.zipNumber));
    const removedZipIds = data.listing.zippedFiles
      .filter((zip) => !generatedZipNumbers.has(zip.zipNumber))
      .map((zip) => zip.id);
    const zipSetChanged = removedZipIds.length > 0 || generated.some((zip) => {
      const existingZip = existingZipByNumber.get(zip.zipNumber);
      return !existingZip || existingZip.fileName !== zip.fileName || !zip.storageUnchanged;
    });

    await prisma.$transaction(async (tx) => {
      const revisionGuard = await tx.etsyListing.updateMany({
        where: {
          id: data.listing.id,
          downloadsRevision: data.listing.downloadsRevision,
          zippedRevision: data.listing.zippedRevision,
        },
        data: {
          hasEverZipped: true,
          zippedRevision: data.listing.downloadsRevision,
          ...(zipSetChanged ? { downloadsChanged: true, lastLocalChangeAt: new Date() } : {}),
        },
      });
      if (revisionGuard.count !== 1) {
        throw new Error('The downloads or ZIP state changed while the archives were being installed. Please try again.');
      }
      await Promise.all(files.map((file) => tx.etsyListingFile.update({
        where: { id: file.id },
        data: { zipNumber: assignmentMap.get(file.id)! },
      })));
      if (removedZipIds.length > 0) {
        await tx.etsyListingZip.deleteMany({ where: { id: { in: removedZipIds } } });
      }
      for (const zip of generated) {
        const existingZip = existingZipByNumber.get(zip.zipNumber);
        if (existingZip) {
          const preserveEtsyFileId = existingZip.fileName === zip.fileName && zip.storageUnchanged;
          await tx.etsyListingZip.update({
            where: { id: existingZip.id },
            data: {
              fileName: zip.fileName,
              sizeBytes: zip.sizeBytes,
              ...(!preserveEtsyFileId ? { etsyListingFileId: null } : {}),
            },
          });
        } else {
          await tx.etsyListingZip.create({
            data: {
              listingId: data.listing.id,
              zipNumber: zip.zipNumber,
              fileName: zip.fileName,
              sizeBytes: zip.sizeBytes,
            },
          });
        }
      }
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    databaseCommitted = true;

    const cleanupFailures = await cleanupZipStoragePaths([...stagingPaths, ...backupPaths]);
    if (cleanupFailures.length > 0) {
      console.warn('Listing ZIPs were installed, but one or more temporary rollback copies could not be removed.');
    }
  } catch (error) {
    let rollbackError: unknown = null;
    if (liveInstallStarted && !databaseCommitted) {
      try {
        await rollbackOrdinaryZipInstall(livePaths, backups);
      } catch (caughtRollbackError) {
        rollbackError = caughtRollbackError;
      }
    }
    await cleanupZipStoragePaths(stagingPaths);
    if (!rollbackError) await cleanupZipStoragePaths(backupPaths);
    if (rollbackError) {
      try {
        await prisma.etsyListing.updateMany({
          where: {
            id: data.listing.id,
            downloadsRevision: data.listing.downloadsRevision,
            zippedRevision: data.listing.downloadsRevision,
          },
          data: { zippedRevision: failureRevisionMarker },
        });
      } catch {
        // Preserve rollback copies when both storage recovery and invalidation fail.
      }
      throw new Error('ZIP creation failed and the previous ZIP files could not be fully restored.', {
        cause: rollbackError,
      });
    }
    throw error;
  }

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The ZIP files were created, but the refreshed listing could not be loaded.');
  return refreshed;
}

export async function createListingZipFiles(context: ListingEditorContext, assignments: DownloadZipAssignment[]) {
  const listingId = toInt(context.listingId, 'listing id');
  return withOrdinaryZipLock(listingId, () => createListingZipFilesUnlocked(context, assignments));
}

type InstalledDownloadReplacement = {
  targetPath: string;
  backupPath: string;
  previousContents: Buffer;
};

async function installDownloadReplacement(
  targetPath: string,
  previousContents: Buffer,
  replacementContents: Buffer,
): Promise<InstalledDownloadReplacement> {
  const directoryPath = path.dirname(targetPath);
  const operationId = randomUUID();
  const stagingPath = path.join(directoryPath, `.${operationId}.download-edit.staged`);
  const backupPath = path.join(directoryPath, `.${operationId}.download-edit.backup`);
  let installStarted = false;

  try {
    await writeFile(stagingPath, replacementContents);
    const stagedContents = await readFile(stagingPath);
    if (!stagedContents.equals(replacementContents) || stagedContents.length === 0) {
      throw new Error('The edited download could not be staged safely.');
    }

    await copyFile(targetPath, backupPath);
    const backupContents = await readFile(backupPath);
    if (!backupContents.equals(previousContents)) {
      throw new Error('The existing download could not be backed up safely.');
    }

    installStarted = true;
    await rename(stagingPath, targetPath);
    const installedContents = await readFile(targetPath);
    if (!installedContents.equals(replacementContents)) {
      throw new Error('The edited download did not persist correctly.');
    }

    return { targetPath, backupPath, previousContents };
  } catch (error) {
    let rollbackError: unknown = null;
    if (installStarted) {
      try {
        await unlinkZipIfPresent(targetPath);
        await copyFile(backupPath, targetPath);
        const restoredContents = await readFile(targetPath);
        if (!restoredContents.equals(previousContents)) {
          throw new Error('The previous download bytes could not be restored.');
        }
      } catch (caughtRollbackError) {
        rollbackError = caughtRollbackError;
      }
    }
    await cleanupZipStoragePaths([stagingPath]);
    if (!rollbackError) await cleanupZipStoragePaths([backupPath]);
    if (rollbackError) {
      throw new Error('The download edit failed and the previous file could not be restored.', {
        cause: rollbackError,
      });
    }
    throw error;
  }
}

async function commitDownloadReplacement(
  targetPath: string,
  previousContents: Buffer,
  replacementContents: Buffer,
  commitDatabaseChanges: () => Promise<unknown>,
) {
  const installed = await installDownloadReplacement(targetPath, previousContents, replacementContents);
  try {
    await commitDatabaseChanges();
  } catch (error) {
    try {
      await unlinkZipIfPresent(installed.targetPath);
      await copyFile(installed.backupPath, installed.targetPath);
      const restoredContents = await readFile(installed.targetPath);
      if (!restoredContents.equals(installed.previousContents)) {
        throw new Error('The previous download bytes could not be restored.');
      }
      await cleanupZipStoragePaths([installed.backupPath]);
    } catch (rollbackError) {
      throw new Error('The database rejected the download edit and the previous file could not be restored.', {
        cause: rollbackError,
      });
    }
    throw error;
  }

  const cleanupFailures = await cleanupZipStoragePaths([installed.backupPath]);
  if (cleanupFailures.length > 0) {
    console.warn('The download was updated, but its temporary rollback copy could not be removed.');
  }
}

export async function reduceListingDownload(context: ListingEditorContext, fileId: string) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const numericFileId = toInt(fileId, 'file id');
  const file = data.listing.files.find((item) => item.id === numericFileId);

  if (!file?.localFileName) throw new Error('Download file not found.');

  const target = getNextPrintSize(file.widthPixels, file.heightPixels);
  if (!target) throw new Error('This file is already at its smallest supported size or does not match a supported print size.');

  const filePath = path.join(listingPath, 'downloads', file.localFileName);
  const sourceBuffer = await readFile(filePath);
  const resizedBuffer = await sharp(sourceBuffer)
    .resize(target.width, target.height, { fit: 'inside', withoutEnlargement: true })
    .withMetadata({ density: 300 })
    .toBuffer();

  const metadata = await sharp(resizedBuffer).metadata();
  await commitDownloadReplacement(filePath, sourceBuffer, resizedBuffer, () => prisma.$transaction([
      prisma.etsyListingFile.update({
        where: { id: file.id },
        data: {
          etsyListingFileId: null,
          widthPixels: metadata.width ?? target.width,
          heightPixels: metadata.height ?? target.height,
          sizeBytes: resizedBuffer.length,
          filesize: `${(resizedBuffer.length / (1024 * 1024)).toFixed(2)} MB`,
          rawJson: toRawJson({
            localFileName: file.localFileName,
            originalFileName: file.originalFileName,
            sizeBytes: resizedBuffer.length,
            widthPixels: metadata.width ?? target.width,
            heightPixels: metadata.height ?? target.height,
            density: 300,
          }),
        },
      }),
      prisma.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } }),
      prisma.etsyListing.update({
        where: { id: data.listing.id },
        data: {
          downloadsRevision: { increment: 1 },
          downloadsChanged: true,
          lastLocalChangeAt: new Date(),
        },
      }),
    ]));

  await removeListingZipFiles(listingPath, data.listing.zippedFiles);

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The download was resized, but the refreshed listing could not be loaded.');
  return refreshed;
}

export async function reduceListingDownloadQuality(context: ListingEditorContext, fileId: string) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  const numericFileId = toInt(fileId, 'file id');
  const file = data.listing.files.find((item) => item.id === numericFileId);

  if (!file?.localFileName) throw new Error('Download file not found.');
  const extension = path.extname(file.originalFileName ?? file.localFileName).toLocaleLowerCase();
  if (extension !== '.jpg' && extension !== '.jpeg') throw new Error('The quality action is only available for JPEG files.');
  const currentQuality = file.jpegQuality ?? 100;
  const nextQuality = currentQuality - 10;
  if (nextQuality < 10) throw new Error('JPEG quality cannot be reduced below 10%.');

  const filePath = path.join(listingPath, 'downloads', file.localFileName);
  const sourceBuffer = await readFile(filePath);
  const sourceMetadata = await sharp(sourceBuffer).metadata();
  const recompressedBuffer = await sharp(sourceBuffer)
    .withMetadata({ density: 300 })
    .jpeg({ quality: nextQuality })
    .toBuffer();

  const metadata = await sharp(recompressedBuffer).metadata();
  await commitDownloadReplacement(filePath, sourceBuffer, recompressedBuffer, () => prisma.$transaction([
      prisma.etsyListingFile.update({
        where: { id: file.id },
        data: {
          etsyListingFileId: null,
          widthPixels: metadata.width ?? sourceMetadata.width ?? file.widthPixels,
          heightPixels: metadata.height ?? sourceMetadata.height ?? file.heightPixels,
          jpegQuality: nextQuality,
          sizeBytes: recompressedBuffer.length,
          filesize: `${(recompressedBuffer.length / (1024 * 1024)).toFixed(2)} MB`,
          rawJson: toRawJson({
            localFileName: file.localFileName,
            originalFileName: file.originalFileName,
            sizeBytes: recompressedBuffer.length,
            widthPixels: metadata.width ?? sourceMetadata.width ?? file.widthPixels,
            heightPixels: metadata.height ?? sourceMetadata.height ?? file.heightPixels,
            density: 300,
            jpegQuality: nextQuality,
          }),
        },
      }),
      prisma.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } }),
      prisma.etsyListing.update({
        where: { id: data.listing.id },
        data: {
          downloadsRevision: { increment: 1 },
          downloadsChanged: true,
          lastLocalChangeAt: new Date(),
        },
      }),
    ]));

  await removeListingZipFiles(listingPath, data.listing.zippedFiles);

  const refreshed = await getListingEditorData(context);
  if (!refreshed) throw new Error('The download was recompressed, but the refreshed listing could not be loaded.');
  return refreshed;
}

export async function deleteListingAsset(context: ListingEditorContext, kind: UploadKind, id: string) {
  const { data, listingPath } = await getListingAssetDirectory(context);
  let localFileName: string | null = null;

  if (kind === 'thumbnail') {
    localFileName = data.listing.thumbnailFileName;
    if (!localFileName) throw new Error('Thumbnail not found.');
    await prisma.etsyListing.update({
      where: { id: data.listing.id },
      data: {
        thumbnailFileName: null,
        thumbnailOriginalFileName: null,
        thumbnailUpdatedAt: null,
        thumbnailWidthPixels: null,
        thumbnailHeightPixels: null,
      },
    });
    await invalidateListingPrintCrops(data.listing.id);
  } else if (kind === 'image') {
    const numericId = toInt(id, 'asset id');
    const image = await prisma.etsyListingImage.findFirst({ where: { id: numericId, listingId: data.listing.id } });
    if (!image) throw new Error('Asset not found.');
    await prisma.etsyListingImage.delete({ where: { id: numericId } });
    localFileName = image.localFileName;
  } else if (kind === 'file') {
    const numericId = toInt(id, 'asset id');
    const file = await prisma.etsyListingFile.findFirst({ where: { id: numericId, listingId: data.listing.id } });
    if (!file) throw new Error('Asset not found.');
    await prisma.$transaction([
      prisma.etsyListingFile.delete({ where: { id: numericId } }),
      prisma.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } }),
      prisma.etsyListing.update({
        where: { id: data.listing.id },
        data: { downloadsRevision: { increment: 1 } },
      }),
    ]);
    localFileName = file.localFileName;
  } else {
    const numericId = toInt(id, 'asset id');
    const video = await prisma.etsyListingVideo.findFirst({ where: { id: numericId, listingId: data.listing.id } });
    if (!video) throw new Error('Asset not found.');
    await prisma.etsyListingVideo.delete({ where: { id: numericId } });
    localFileName = video.localFileName;
  }

  if (localFileName) {
    try {
      await unlink(path.join(
        listingPath,
        ...(kind === 'file' ? ['downloads'] : kind === 'thumbnail' ? ['thumbnail'] : []),
        localFileName
      ));
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
        throw error;
      }
    }
  }

  if (kind === 'file') {
    await removeListingZipFiles(listingPath, data.listing.zippedFiles);
  }

  return refresh(context, kind === 'thumbnail' ? [] : [kind === 'file' ? 'downloads' : 'images']);
}

export async function deleteAllListingDownloads(context: ListingEditorContext) {
  const { data, listingPath } = await getListingAssetDirectory(context);

  await prisma.$transaction([
    prisma.etsyListingZip.deleteMany({ where: { listingId: data.listing.id } }),
    prisma.etsyListingFile.deleteMany({ where: { listingId: data.listing.id } }),
    prisma.etsyListing.update({
      where: { id: data.listing.id },
      data: { downloadsRevision: { increment: 1 } },
    }),
  ]);

  await Promise.all([
    rm(path.join(listingPath, 'downloads'), { recursive: true, force: true }),
    rm(path.join(listingPath, 'zipped'), { recursive: true, force: true }),
  ]);

  return refresh(context, ['downloads']);
}
