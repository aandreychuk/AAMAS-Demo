/**
 * Product catalog. A pallet stores exactly one product; the index is the stable
 * identity used everywhere in the simulator and in the protocol.
 */
export type ProductCode = string;

export type Product = {
  readonly code: ProductCode;
  readonly color: string;
  readonly name: string;
};

export const DEFAULT_PRODUCT_COUNT = 8;
export const MAX_PRODUCT_COUNT = 32;

export function validateProductCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < DEFAULT_PRODUCT_COUNT || value > MAX_PRODUCT_COUNT) {
    throw new RangeError('Catalog size must be an integer from ' + DEFAULT_PRODUCT_COUNT + ' to ' + MAX_PRODUCT_COUNT + '.');
  }
  return value;
}

/** Spreadsheet-style IDs; adding SKUs never changes the IDs or colors of older ones. */
function skuCode(index: number): ProductCode {
  let code = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    code = String.fromCharCode(65 + (n - 1) % 26) + code;
  }
  return code;
}

function skuColor(index: number): string {
  const hue = ((index * 137.507764 + 43) % 360) / 60;
  const light = [0.47, 0.63, 0.55][index % 3];
  const chroma = (1 - Math.abs(2 * light - 1)) * 0.68;
  const secondary = chroma * (1 - Math.abs(hue % 2 - 1));
  const channels = [[chroma, secondary, 0], [secondary, chroma, 0], [0, chroma, secondary],
    [0, secondary, chroma], [secondary, 0, chroma], [chroma, 0, secondary]][Math.floor(hue)];
  return '#' + channels.map(channel => Math.round(255 * (channel + light - chroma / 2)).toString(16).padStart(2, '0')).join('');
}

export const PRODUCTS: readonly Product[] = [
  { code: 'A', color: '#e5484d', name: 'Red' },
  { code: 'B', color: '#3e8bff', name: 'Blue' },
  { code: 'C', color: '#46c26a', name: 'Green' },
  { code: 'D', color: '#f2c230', name: 'Yellow' },
  { code: 'E', color: '#b57bff', name: 'Purple' },
  { code: 'F', color: '#ff8a3d', name: 'Orange' },
  { code: 'G', color: '#2fd4c7', name: 'Teal' },
  { code: 'H', color: '#f07fb0', name: 'Pink' },
  ...Array.from({ length: MAX_PRODUCT_COUNT - DEFAULT_PRODUCT_COUNT }, (_, i) => {
    const index = i + DEFAULT_PRODUCT_COUNT;
    const code = skuCode(index);
    return { code, color: skuColor(index), name: 'SKU ' + code };
  }),
];

export type ProductIndex = number;

const CODE_INDEX = new Map(PRODUCTS.map((product, index) => [product.code, index] as const));

export function activeProducts(count = DEFAULT_PRODUCT_COUNT): readonly Product[] {
  return PRODUCTS.slice(0, validateProductCount(count));
}

export function findProductIndex(code: unknown): ProductIndex {
  return typeof code === 'string' ? CODE_INDEX.get(code) ?? -1 : -1;
}

export function productCount(): number {
  return PRODUCTS.length;
}

export function productCode(index: ProductIndex): ProductCode {
  return PRODUCTS[index].code;
}

export function productIndex(code: ProductCode): ProductIndex {
  const index = findProductIndex(code);
  if (index < 0) throw new Error(`Unknown product code: ${code}`);
  return index;
}
