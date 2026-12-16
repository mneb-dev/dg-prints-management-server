import { randomUUID } from 'node:crypto';

import { supabase } from '../config/supabaseClient.js';

export interface DailyBonusTier {
  id: string;
  threshold: number;
  amount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DailyBonusTierInput {
  threshold: number;
  amount: number;
}

interface DailyBonusTierRow {
  id: string;
  threshold: number | string;
  amount: number | string;
  created_at: string;
  updated_at: string;
}

const DAILY_BONUS_TIER_SELECT = 'id, threshold, amount, created_at, updated_at';

function mapRow(row: DailyBonusTierRow): DailyBonusTier {
  return {
    id: row.id,
    threshold: Number(row.threshold),
    amount: Number(row.amount),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** Thrown by create/update when the threshold collides with another tier -- the tier lookup
 * ("highest threshold met") would otherwise be ambiguous between two rows at the same value. */
export class DuplicateDailyBonusTierError extends Error {
  constructor(threshold: number) {
    super(`A tier at ₱${threshold.toLocaleString('en-PH')} already exists.`);
    this.name = 'DuplicateDailyBonusTierError';
  }
}

function isUniqueViolation(error: { code?: string }): boolean {
  return error.code === '23505';
}

export async function listDailyBonusTiers(): Promise<DailyBonusTier[]> {
  const { data, error } = await supabase
    .from('daily_bonus_tiers')
    .select(DAILY_BONUS_TIER_SELECT)
    .order('threshold', { ascending: true });
  if (error) throw new Error(error.message);
  return (data as unknown as DailyBonusTierRow[]).map(mapRow);
}

export async function createDailyBonusTier(input: DailyBonusTierInput): Promise<DailyBonusTier> {
  const { data, error } = await supabase
    .from('daily_bonus_tiers')
    .insert({ id: randomUUID(), threshold: input.threshold, amount: input.amount })
    .select(DAILY_BONUS_TIER_SELECT)
    .single();
  if (error) {
    if (isUniqueViolation(error)) throw new DuplicateDailyBonusTierError(input.threshold);
    throw new Error(error.message);
  }
  return mapRow(data as unknown as DailyBonusTierRow);
}

export async function updateDailyBonusTier(
  id: string,
  input: Partial<DailyBonusTierInput>
): Promise<DailyBonusTier | undefined> {
  const patch: Record<string, unknown> = {};
  if (input.threshold !== undefined) patch.threshold = input.threshold;
  if (input.amount !== undefined) patch.amount = input.amount;

  const { data, error } = await supabase
    .from('daily_bonus_tiers')
    .update(patch)
    .eq('id', id)
    .select(DAILY_BONUS_TIER_SELECT)
    .maybeSingle();
  if (error) {
    if (isUniqueViolation(error)) throw new DuplicateDailyBonusTierError(input.threshold ?? 0);
    throw new Error(error.message);
  }
  return data ? mapRow(data as unknown as DailyBonusTierRow) : undefined;
}

export async function countDailyBonusTiers(): Promise<number> {
  const { count, error } = await supabase
    .from('daily_bonus_tiers')
    .select('id', { count: 'exact', head: true });
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function deleteDailyBonusTier(id: string): Promise<boolean> {
  const { error, count } = await supabase.from('daily_bonus_tiers').delete({ count: 'exact' }).eq('id', id);
  if (error) throw new Error(error.message);
  return (count ?? 0) > 0;
}
