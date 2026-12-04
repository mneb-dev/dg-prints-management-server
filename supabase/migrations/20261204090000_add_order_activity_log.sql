-- Per-order activity history, stored on the order itself (no separate table).
--
-- activity_log is an append-only JSON array of entries:
--   { "at": timestamptz, "by": uuid|null, "action": text,
--     "changes": [{ "field": text, "from": any, "to": any }]?, "note": text? }
-- "by" is only the user id — display names are resolved from users at read time.
-- upsert_order doesn't list this column, so full-order saves never touch it.
alter table orders
  add column if not exists activity_log jsonb not null default '[]'::jsonb;

-- Appends one entry to each given order in a single statement (atomic per row, so concurrent
-- saves can't drop each other's entries), keeping only the newest 200 entries per order.
-- p_only_if_empty: append only to orders that have no entries yet — used for the "created" entry
-- of online shop orders, whose completion can run more than once (webhook + return-page poll).
-- Returns the ids that got the entry.
create or replace function append_order_activity(
  p_order_ids uuid[],
  p_entry jsonb,
  p_only_if_empty boolean default false
)
returns setof uuid
language sql
as $$
  update orders o
  set activity_log = (
    select coalesce(jsonb_agg(e.value order by e.ordinality), '[]'::jsonb)
    from jsonb_array_elements(o.activity_log || jsonb_build_array(p_entry)) with ordinality as e(value, ordinality)
    where e.ordinality > jsonb_array_length(o.activity_log) + 1 - 200
  )
  where o.id = any(p_order_ids)
    and (not p_only_if_empty or jsonb_array_length(o.activity_log) = 0)
  returning o.id;
$$;

revoke execute on function append_order_activity(uuid[], jsonb, boolean) from public, anon, authenticated;
