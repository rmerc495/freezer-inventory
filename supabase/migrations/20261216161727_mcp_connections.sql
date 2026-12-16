begin;

-- Personal remote-MCP sessions. The edge function encrypts refresh tokens before
-- they reach this table. Inventory rows are not touched. Browser roles have no
-- privileges here; only service_role may execute the helpers, and those helpers
-- never write inventory. Inventory RPCs still run as the signed-in user.

create table private.mcp_connections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  refresh_ciphertext text not null check (char_length(refresh_ciphertext) between 1 and 8000),
  access_ciphertext text not null check (char_length(access_ciphertext) between 1 and 8000),
  access_expires_at timestamptz not null,
  refresh_claimed_at timestamptz,
  created_at timestamptz not null default now(),
  last_used_at timestamptz not null default now(),
  revoked_at timestamptz
);
create index mcp_connections_user_idx on private.mcp_connections(user_id) where revoked_at is null;
alter table private.mcp_connections enable row level security;
revoke all on table private.mcp_connections from public, anon, authenticated, service_role;

create table private.mcp_sign_in_attempts (
  email_hash text primary key check (email_hash ~ '^[a-f0-9]{64}$'),
  attempts integer not null check (attempts between 1 and 1000),
  window_started_at timestamptz not null
);
alter table private.mcp_sign_in_attempts enable row level security;
revoke all on table private.mcp_sign_in_attempts from public, anon, authenticated, service_role;

create table private.mcp_tool_calls (
  user_id uuid not null references auth.users(id) on delete cascade,
  call_id text not null check (char_length(call_id) between 8 and 200),
  status text not null check (status in ('started', 'done')),
  result jsonb,
  created_at timestamptz not null default now(),
  primary key (user_id, call_id)
);
alter table private.mcp_tool_calls enable row level security;
revoke all on table private.mcp_tool_calls from public, anon, authenticated, service_role;

create function public.mcp_note_sign_in(p_email_hash text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare v_attempts integer;
begin
  if p_email_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'Bad request' using errcode = '22023';
  end if;
  insert into private.mcp_sign_in_attempts(email_hash, attempts, window_started_at)
    values (p_email_hash, 1, now())
    on conflict (email_hash) do update set
      attempts = case
        when private.mcp_sign_in_attempts.window_started_at < now() - interval '15 minutes' then 1
        else private.mcp_sign_in_attempts.attempts + 1 end,
      window_started_at = case
        when private.mcp_sign_in_attempts.window_started_at < now() - interval '15 minutes' then now()
        else private.mcp_sign_in_attempts.window_started_at end
    returning attempts into v_attempts;
  return v_attempts <= 8;
end;
$$;
revoke all on function public.mcp_note_sign_in(text) from public, anon, authenticated;
grant execute on function public.mcp_note_sign_in(text) to service_role;

create function public.mcp_save_connection(
  p_token_hash text, p_user_id uuid, p_refresh_ciphertext text, p_access_ciphertext text,
  p_access_expires_at timestamptz, p_revoke_others boolean
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if p_token_hash !~ '^[a-f0-9]{64}$' or p_user_id is null
    or p_access_expires_at is null or p_access_expires_at > now() + interval '8 days'
    or char_length(p_refresh_ciphertext) not between 1 and 8000
    or char_length(p_access_ciphertext) not between 1 and 8000 then
    raise exception 'Bad request' using errcode = '22023';
  end if;
  insert into private.mcp_connections(user_id, token_hash, refresh_ciphertext, access_ciphertext, access_expires_at)
    values (p_user_id, p_token_hash, p_refresh_ciphertext, p_access_ciphertext, p_access_expires_at)
    returning id into v_id;
  if coalesce(p_revoke_others, false) then
    update private.mcp_connections set revoked_at = now()
      where user_id = p_user_id and token_hash <> p_token_hash and revoked_at is null;
  end if;
  return v_id;
end;
$$;
revoke all on function public.mcp_save_connection(text, uuid, text, text, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.mcp_save_connection(text, uuid, text, text, timestamptz, boolean) to service_role;

create function public.mcp_begin_use(p_token_hash text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v private.mcp_connections;
begin
  if p_token_hash !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('status', 'missing');
  end if;
  select * into v from private.mcp_connections where token_hash = p_token_hash and revoked_at is null for update;
  if not found then return jsonb_build_object('status', 'missing'); end if;
  update private.mcp_connections set last_used_at = now() where id = v.id;
  if v.access_expires_at > now() + interval '60 seconds' then
    return jsonb_build_object('status', 'ready', 'user_id', v.user_id, 'access_ciphertext', v.access_ciphertext);
  end if;
  if v.refresh_claimed_at is not null and v.refresh_claimed_at > now() - interval '20 seconds' then
    return jsonb_build_object('status', 'busy');
  end if;
  update private.mcp_connections set refresh_claimed_at = now() where id = v.id;
  return jsonb_build_object('status', 'refresh', 'user_id', v.user_id, 'refresh_ciphertext', v.refresh_ciphertext);
end;
$$;
revoke all on function public.mcp_begin_use(text) from public, anon, authenticated;
grant execute on function public.mcp_begin_use(text) to service_role;

create function public.mcp_store_tokens(
  p_token_hash text, p_refresh_ciphertext text, p_access_ciphertext text, p_access_expires_at timestamptz
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_token_hash !~ '^[a-f0-9]{64}$' or p_access_expires_at is null
    or p_access_expires_at > now() + interval '8 days'
    or char_length(p_refresh_ciphertext) not between 1 and 8000
    or char_length(p_access_ciphertext) not between 1 and 8000 then
    raise exception 'Bad request' using errcode = '22023';
  end if;
  update private.mcp_connections set
    refresh_ciphertext = p_refresh_ciphertext,
    access_ciphertext = p_access_ciphertext,
    access_expires_at = p_access_expires_at,
    refresh_claimed_at = null,
    last_used_at = now()
    where token_hash = p_token_hash and revoked_at is null and refresh_claimed_at is not null;
  if not found then raise exception 'Connection refresh was interrupted' using errcode = '40001'; end if;
end;
$$;
revoke all on function public.mcp_store_tokens(text, text, text, timestamptz) from public, anon, authenticated;
grant execute on function public.mcp_store_tokens(text, text, text, timestamptz) to service_role;

create function public.mcp_release_refresh(p_token_hash text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_token_hash !~ '^[a-f0-9]{64}$' then return; end if;
  update private.mcp_connections set refresh_claimed_at = null
    where token_hash = p_token_hash and revoked_at is null;
end;
$$;
revoke all on function public.mcp_release_refresh(text) from public, anon, authenticated;
grant execute on function public.mcp_release_refresh(text) to service_role;

create function public.mcp_claim_tool_call(p_user_id uuid, p_call_id text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v private.mcp_tool_calls;
begin
  if p_user_id is null or p_call_id is null or p_call_id !~ '^[A-Za-z0-9._:-]{8,200}$' then
    return jsonb_build_object('status', 'skip');
  end if;
  delete from private.mcp_tool_calls where user_id = p_user_id and created_at < now() - interval '2 days';
  insert into private.mcp_tool_calls(user_id, call_id, status)
    values (p_user_id, p_call_id, 'started')
    on conflict (user_id, call_id) do nothing;
  if found then return jsonb_build_object('status', 'run'); end if;
  select * into v from private.mcp_tool_calls where user_id = p_user_id and call_id = p_call_id for update;
  if v.status = 'done' then return jsonb_build_object('status', 'done', 'result', v.result); end if;
  if v.created_at < now() - interval '45 seconds' then
    update private.mcp_tool_calls set status = 'started', result = null, created_at = now()
      where user_id = p_user_id and call_id = p_call_id;
    return jsonb_build_object('status', 'run');
  end if;
  return jsonb_build_object('status', 'busy');
end;
$$;
revoke all on function public.mcp_claim_tool_call(uuid, text) from public, anon, authenticated;
grant execute on function public.mcp_claim_tool_call(uuid, text) to service_role;

create function public.mcp_finish_tool_call(p_user_id uuid, p_call_id text, p_result jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_user_id is null or p_call_id !~ '^[A-Za-z0-9._:-]{8,200}$' or p_result is null
    or pg_column_size(p_result) > 100000 then
    raise exception 'Bad request' using errcode = '22023';
  end if;
  update private.mcp_tool_calls set status = 'done', result = p_result
    where user_id = p_user_id and call_id = p_call_id;
end;
$$;
revoke all on function public.mcp_finish_tool_call(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.mcp_finish_tool_call(uuid, text, jsonb) to service_role;

notify pgrst, 'reload schema';
commit;
