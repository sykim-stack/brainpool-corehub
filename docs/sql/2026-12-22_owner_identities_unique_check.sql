-- corenull_owner_identities unique(provider, provider_sub) 실DB 확인/적용
-- Supabase SQL Editor에서 순서대로 실행한다. 1, 2는 조회만 한다.

-- 1) 제약이 이미 있는지 확인 (행이 나오면 있음)
select conname, pg_get_constraintdef(oid) as definition
from pg_constraint
where conrelid = 'public.corenull_owner_identities'::regclass
  and contype = 'u';

-- 2) 중복 행 확인 (행이 나오면 3을 실행하기 전에 중복부터 정리해야 한다)
select provider, provider_sub, count(*) as rows, array_agg(owner_key) as owner_keys
from public.corenull_owner_identities
group by provider, provider_sub
having count(*) > 1;

-- 3) 제약이 없고 중복도 없을 때만 실행 (있으면 건너뜀)
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.corenull_owner_identities'::regclass
      and conname = 'corenull_owner_identities_provider_provider_sub_key'
  ) then
    alter table public.corenull_owner_identities
      add constraint corenull_owner_identities_provider_provider_sub_key
      unique (provider, provider_sub);
  end if;
end $$;

-- 4) 적용 후 1을 다시 실행해 확인
