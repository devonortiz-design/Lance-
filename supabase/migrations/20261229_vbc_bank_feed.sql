-- Bank feed for VBC Books. Only the vbc-books function (service role) reaches these.
alter table public.vbc_transactions add column if not exists plaid_id text;
create unique index if not exists vbc_transactions_plaid_id_key on public.vbc_transactions (plaid_id);

create table if not exists public.vbc_bank_links (
  item_id text primary key,
  token_secret_id uuid not null,
  institution text not null default 'Bank',
  accounts jsonb not null default '[]'::jsonb,
  account_ids text[] not null default '{}',
  start_date date not null,
  cursor text,
  status text not null default 'choose' check (status in ('choose','active','error')),
  error_code text,
  sync_started_at timestamptz,
  last_synced_at timestamptz,
  bank_updated_at timestamptz,
  created_at timestamptz not null default now()
);
alter table public.vbc_bank_links enable row level security;
revoke all on public.vbc_bank_links from anon, authenticated;
grant all on public.vbc_bank_links to service_role;

-- Bank access tokens live encrypted in Supabase Vault, never in the table.
create or replace function public.vbc_bank_token_save(p_item text, p_token text) returns uuid
language sql security definer set search_path = '' as
$$ select vault.create_secret(p_token, 'vbc_plaid_' || p_item, 'VBC Books bank access token') $$;
create or replace function public.vbc_bank_token_read(p_id uuid) returns text
language sql security definer set search_path = '' as
$$ select s.decrypted_secret from vault.decrypted_secrets s
   where s.id = p_id and s.name like 'vbc\_plaid\_%' $$;
create or replace function public.vbc_bank_token_drop(p_id uuid) returns void
language sql security definer set search_path = '' as
$$ delete from vault.secrets where id = p_id and name like 'vbc\_plaid\_%' $$;
revoke all on function public.vbc_bank_token_save(text, text), public.vbc_bank_token_read(uuid), public.vbc_bank_token_drop(uuid) from public, anon, authenticated;
grant execute on function public.vbc_bank_token_save(text, text), public.vbc_bank_token_read(uuid), public.vbc_bank_token_drop(uuid) to service_role;
-- Also set up live, not stored here: app_secrets row 'books_cron_token' and the
-- cron job 'vbc-books-bank-sync' (every four hours, posts that token to vbc-books).
