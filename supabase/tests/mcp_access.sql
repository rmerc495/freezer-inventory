-- Run with: npx supabase db query --linked --file supabase/tests/mcp_access.sql
-- Connection-token helpers only. Does not read or write inventory. Rolls back.
begin;
do $$
declare fn regprocedure; found integer := 0;
begin
  if not exists (
    select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'private' and c.relname = 'mcp_connections' and c.relrowsecurity
  ) then raise exception 'mcp_connections is missing row level security'; end if;
  for fn in
    select p.oid::regprocedure from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname like 'mcp\_%' escape '\'
  loop
    if has_function_privilege('anon', fn, 'execute') or has_function_privilege('authenticated', fn, 'execute') then
      raise exception 'browser role can execute %', fn;
    end if;
    if not has_function_privilege('service_role', fn, 'execute') then
      raise exception 'service_role cannot execute %', fn;
    end if;
    found := found + 1;
  end loop;
  if found <> 7 then raise exception 'expected 7 MCP helpers, found %', found; end if;
end $$;
set local role service_role;
do $$
begin
  if public.mcp_note_sign_in(repeat('cd', 32)) is not true then
    raise exception 'first connection sign-in attempt was rejected';
  end if;
end $$;
set local role authenticated;
do $$
begin
  begin
    perform public.mcp_note_sign_in(repeat('ab', 32));
    raise exception 'authenticated executed mcp_note_sign_in';
  exception when insufficient_privilege then null;
  end;
  begin
    perform 1 from private.mcp_connections;
    raise exception 'authenticated read connection tokens';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;
