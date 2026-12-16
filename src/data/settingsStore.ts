import { supabase } from '../config/supabaseClient.js';
import type { AppSettings, AppSettingsInput, SpxExportDefaults } from '../types/settings.js';

const SETTINGS_SELECT =
  'shipping_fee, shipping_fee_luzon, shipping_fee_visayas, shipping_fee_mindanao, messenger_url, ' +
  'convenience_fee_percent, shop_payment_methods, spx_export_defaults, daily_bonus_payment_days, updated_at';

const DEFAULT_SPX_EXPORT: SpxExportDefaults = {
  weightKg: 0.5,
  lengthCm: 20,
  widthCm: 15,
  heightCm: 5,
  itemType: 'General merchandise',
};

interface AppSettingsRow {
  shipping_fee: number;
  shipping_fee_luzon: number | string;
  shipping_fee_visayas: number | string;
  shipping_fee_mindanao: number | string;
  messenger_url: string | null;
  convenience_fee_percent: number | string;
  shop_payment_methods: string[] | null;
  spx_export_defaults: Partial<SpxExportDefaults> | null;
  daily_bonus_payment_days: number;
  updated_at: string;
}

function mapRowToSettings(row: AppSettingsRow): AppSettings {
  return {
    shippingFee: Number(row.shipping_fee),
    shippingRates: {
      luzon: Number(row.shipping_fee_luzon),
      visayas: Number(row.shipping_fee_visayas),
      mindanao: Number(row.shipping_fee_mindanao),
    },
    messengerUrl: row.messenger_url ?? '',
    convenienceFeePercent: Number(row.convenience_fee_percent ?? 0),
    shopPaymentMethods: row.shop_payment_methods ?? ['gcash'],
    spxExportDefaults: { ...DEFAULT_SPX_EXPORT, ...(row.spx_export_defaults ?? {}) },
    dailyBonusPaymentDays: row.daily_bonus_payment_days,
    updatedAt: row.updated_at,
  };
}

export async function getSettings(): Promise<AppSettings> {
  const { data, error } = await supabase
    .from('app_settings')
    .select(SETTINGS_SELECT)
    .eq('id', 'default')
    .single();
  if (error) throw new Error(error.message);
  return mapRowToSettings(data as unknown as AppSettingsRow);
}

// Short cache for the public shop's read-only routes, which read settings on every request. Each
// server instance keeps its own copy: this instance's own updateSettings clears it, others pick up a
// change within SETTINGS_CACHE_MS. Anything that charges money (checkout) uses getSettings() instead.
const SETTINGS_CACHE_MS = 30_000;
let settingsCache: { value: AppSettings; expiresAt: number } | null = null;

export async function getSettingsCached(): Promise<AppSettings> {
  const now = Date.now();
  if (settingsCache && settingsCache.expiresAt > now) return settingsCache.value;
  const value = await getSettings();
  settingsCache = { value, expiresAt: now + SETTINGS_CACHE_MS };
  return value;
}

export async function updateSettings(input: AppSettingsInput): Promise<AppSettings> {
  settingsCache = null;
  const patch: Record<string, unknown> = {};
  if (input.shippingFee !== undefined) patch.shipping_fee = input.shippingFee;
  if (input.shippingRates !== undefined) {
    patch.shipping_fee_luzon = input.shippingRates.luzon;
    patch.shipping_fee_visayas = input.shippingRates.visayas;
    patch.shipping_fee_mindanao = input.shippingRates.mindanao;
  }
  if (input.messengerUrl !== undefined) patch.messenger_url = input.messengerUrl;
  if (input.convenienceFeePercent !== undefined) patch.convenience_fee_percent = input.convenienceFeePercent;
  if (input.shopPaymentMethods !== undefined) patch.shop_payment_methods = input.shopPaymentMethods;
  if (input.spxExportDefaults !== undefined) patch.spx_export_defaults = input.spxExportDefaults;
  if (input.dailyBonusPaymentDays !== undefined) patch.daily_bonus_payment_days = input.dailyBonusPaymentDays;
  const { data, error } = await supabase
    .from('app_settings')
    .update(patch)
    .eq('id', 'default')
    .select(SETTINGS_SELECT)
    .single();
  if (error) throw new Error(error.message);
  return mapRowToSettings(data as unknown as AppSettingsRow);
}
