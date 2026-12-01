import { randomUUID } from 'node:crypto';

import { imageStorage } from '../config/imageStorage.js';
import { supabase } from '../config/supabaseClient.js';
import type { Product, ProductInput, ProductOption, ProductPricing } from '../types/product.js';

type AppliesTo = ProductPricing['appliesTo'];

interface ValueRow {
  id: string;
  value: string;
  sort_order: number;
}

interface OptionRow {
  id: string;
  name: string;
  required: boolean;
  sort_order: number;
  values: ValueRow[];
}

interface PricingRow {
  id: string;
  applies_to: AppliesTo;
  pricing_type: string;
  package_name: string | null;
  price: number | string;
  unit: string;
  sort_order: number;
}

interface ImageRow {
  id: string;
  storage_path: string;
  sort_order: number;
}

interface ProductRow {
  id: string;
  name: string;
  category: string;
  description: string;
  status: string;
  show_in_shop: boolean;
  made_to_order: boolean;
  custom_quotation: boolean;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
  options: OptionRow[];
  pricing: PricingRow[];
  images: ImageRow[];
}

const PRODUCT_SELECT = `
  id, name, category, description, status, show_in_shop, made_to_order, custom_quotation, deleted_at, created_at, updated_at,
  options:product_options ( id, name, required, sort_order,
    values:product_option_values ( id, value, sort_order ) ),
  pricing:product_pricing ( id, applies_to, pricing_type, package_name, price, unit, sort_order ),
  images:product_images ( id, storage_path, sort_order )
`;

function mapRowToProduct(row: ProductRow): Product {
  const options = [...row.options]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((option) => ({
      id: option.id,
      name: option.name,
      required: option.required,
      values: [...option.values]
        .sort((a, b) => a.sort_order - b.sort_order)
        .map((value) => value.value),
    }));

  const pricing = [...row.pricing]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((entry) => ({
      id: entry.id,
      appliesTo: entry.applies_to,
      pricingType: entry.pricing_type,
      packageName: entry.package_name ?? undefined,
      price: Number(entry.price),
      unit: entry.unit,
    }));

  const images = [...(row.images ?? [])]
    .sort((a, b) => a.sort_order - b.sort_order)
    .map((image) => ({ id: image.id, url: imageStorage.publicUrl(image.storage_path) }));

  return {
    id: row.id,
    name: row.name,
    category: row.category,
    description: row.description,
    status: row.status,
    showInShop: row.show_in_shop ?? false,
    madeToOrder: row.made_to_order ?? false,
    customQuotation: row.custom_quotation ?? false,
    deletedAt: row.deleted_at ?? null,
    options,
    pricing,
    images,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toRpcPayload(product: Product) {
  return {
    id: product.id,
    name: product.name,
    category: product.category,
    description: product.description,
    status: product.status,
    show_in_shop: product.showInShop,
    made_to_order: product.madeToOrder,
    custom_quotation: product.customQuotation,
    options: product.options.map((option, index) => ({
      id: option.id,
      name: option.name,
      required: option.required,
      sort_order: index,
      values: option.values.map((value, valueIndex) => ({ value, sort_order: valueIndex })),
    })),
    pricing: product.pricing.map((entry, index) => ({
      id: entry.id,
      applies_to: entry.appliesTo,
      pricing_type: entry.pricingType,
      package_name: entry.packageName ?? null,
      price: entry.price,
      unit: entry.unit,
      sort_order: index,
    })),
  };
}

function normalizeOptions(
  options: ProductInput['options'],
  forceNewIds = false
): { options: ProductOption[]; idMap: Map<string, string> } {
  const idMap = new Map<string, string>();
  const normalized = (options ?? []).map((option) => {
    const id = forceNewIds ? randomUUID() : option.id ?? randomUUID();
    if (option.id) idMap.set(option.id, id);
    return {
      id,
      name: option.name ?? '',
      required: option.required ?? false,
      values: option.values ?? [],
    };
  });
  return { options: normalized, idMap };
}

// `normalizeOptions` mints fresh option ids on create (and can on update, for
// brand-new options), so any `appliesTo` condition referencing the id the
// client sent must be rewritten to the id actually stored — otherwise
// pricing rows are silently orphaned from their options.
function remapAppliesTo(appliesTo: AppliesTo | undefined, idMap: Map<string, string>): AppliesTo {
  if (!appliesTo || appliesTo === 'All') return appliesTo ?? 'All';
  return appliesTo.map((condition) => ({
    ...condition,
    optionId: idMap.get(condition.optionId) ?? condition.optionId,
  }));
}

function normalizePricing(
  pricing: ProductInput['pricing'],
  idMap: Map<string, string>,
  forceNewIds = false
): ProductPricing[] {
  return (pricing ?? []).map((entry) => ({
    id: forceNewIds ? randomUUID() : entry.id ?? randomUUID(),
    appliesTo: remapAppliesTo(entry.appliesTo, idMap),
    pricingType: entry.pricingType ?? 'Package',
    packageName: entry.packageName,
    price: entry.price ?? 0,
    unit: entry.unit ?? 'Package',
  }));
}

export interface ListProductsParams {
  page: number;
  pageSize: number | null;
  search?: string;
  category?: string;
  status?: string;
  pricingType?: string;
  showInShop?: boolean;
  sortBy: string;
  sortDir: 'asc' | 'desc';
}

export interface ListProductsResult {
  items: Product[];
  total: number;
  page: number;
  pageSize: number | null;
}

export async function listProducts(params: ListProductsParams): Promise<ListProductsResult> {
  const { page, pageSize, search, category, status, pricingType, showInShop, sortBy, sortDir } = params;
  const { data, error } = await supabase.rpc('list_products', {
    p_search: search || null,
    p_category: category || null,
    p_status: status || null,
    p_pricing_type: pricingType || null,
    p_limit: pageSize,
    p_offset: pageSize === null ? 0 : (page - 1) * pageSize,
    p_sort_by: sortBy,
    p_sort_dir: sortDir,
    p_show_in_shop: showInShop ?? null,
  });
  if (error) throw new Error(error.message);
  const payload = data as unknown as { rows: ProductRow[]; total: number };
  return {
    items: payload.rows.map(mapRowToProduct),
    total: payload.total,
    page,
    pageSize,
  };
}

/** Just enough of each product to check it can be ordered (name, status, deleted flag), in one
 * query — instead of loading every product's options, pricing and images to read three fields. */
export async function getProductStatuses(
  ids: string[]
): Promise<Map<string, { name: string; status: string; deletedAt: string | null }>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const { data, error } = await supabase
    .from('products')
    .select('id, name, status, deleted_at')
    .in('id', unique);
  if (error) throw new Error(error.message);
  return new Map(
    (data ?? []).map((row) => [
      row.id as string,
      { name: row.name as string, status: row.status as string, deletedAt: (row.deleted_at as string | null) ?? null },
    ])
  );
}

export async function getProduct(id: string): Promise<Product | undefined> {
  const { data, error } = await supabase
    .from('products')
    .select(PRODUCT_SELECT)
    .eq('id', id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data ? mapRowToProduct(data as unknown as ProductRow) : undefined;
}

export async function createProduct(input: ProductInput): Promise<Product> {
  const now = new Date().toISOString();
  const { options, idMap } = normalizeOptions(input.options, true);
  const product: Product = {
    id: randomUUID(),
    name: input.name ?? '',
    category: input.category ?? '',
    description: input.description ?? '',
    status: input.status ?? 'Active',
    showInShop: input.showInShop ?? false,
    madeToOrder: input.madeToOrder ?? false,
    customQuotation: input.customQuotation ?? false,
    deletedAt: null,
    options,
    pricing: normalizePricing(input.pricing, idMap, true),
    images: [],
    createdAt: now,
    updatedAt: now,
  };

  const { error } = await supabase.rpc('upsert_product', { payload: toRpcPayload(product) });
  if (error) throw new Error(error.message);

  // upsert_product writes exactly this payload, so returning it directly skips a redundant
  // getProduct() re-fetch. Only difference: updated_at reflects this JS timestamp rather than
  // the DB trigger's own now() (a few ms apart, no functional difference).
  return product;
}

export async function updateProduct(
  id: string,
  input: ProductInput
): Promise<Product | undefined> {
  const existing = await getProduct(id);
  if (!existing) return undefined;

  const { options, idMap } = input.options
    ? normalizeOptions(input.options)
    : { options: existing.options, idMap: new Map<string, string>() };

  const updated: Product = {
    ...existing,
    ...input,
    images: existing.images,
    options,
    pricing: input.pricing ? normalizePricing(input.pricing, idMap) : existing.pricing,
    id: existing.id,
    createdAt: existing.createdAt,
    updatedAt: new Date().toISOString(),
  };

  const { error } = await supabase.rpc('upsert_product', { payload: toRpcPayload(updated) });
  if (error) throw new Error(error.message);

  // Same reasoning as createProduct: upsert_product writes exactly `updated`, so return it
  // directly instead of re-fetching.
  return updated;
}

export async function deleteProduct(id: string): Promise<boolean> {
  const { count, error: countError } = await supabase
    .from('order_items')
    .select('id', { count: 'exact', head: true })
    .eq('product_id', id);
  if (countError) throw new Error(countError.message);

  if ((count ?? 0) === 0) {
    // Image rows cascade away with the product, so grab their files' paths first.
    const { data: imageRows, error: imageError } = await supabase
      .from('product_images')
      .select('storage_path')
      .eq('product_id', id);
    if (imageError) throw new Error(imageError.message);

    const { data, error } = await supabase.from('products').delete().eq('id', id).select('id');
    if (error) throw new Error(error.message);
    const deleted = (data?.length ?? 0) > 0;
    if (deleted && imageRows.length > 0) {
      try {
        await imageStorage.remove(imageRows.map((row) => row.storage_path as string));
      } catch (err) {
        console.error('Failed to remove product images from storage', err);
      }
    }
    return deleted;
  }

  const { data, error } = await supabase
    .from('products')
    .update({ deleted_at: new Date().toISOString() })
    .eq('id', id)
    .is('deleted_at', null)
    .select('id');
  if (error) throw new Error(error.message);
  return (data?.length ?? 0) > 0;
}
