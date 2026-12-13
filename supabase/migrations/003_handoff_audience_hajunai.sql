-- handoff audience에 hajunai 추가 (2026-12-14)
-- 기존 DB의 CHECK 제약이 ('corenull','corering')만 허용해
-- audience='hajunai' ticket 발급 insert가 거부되고 있었다.
-- Supabase SQL Editor에서 실행할 것. 재실행 안전.
DO $$
DECLARE
  cname TEXT;
BEGIN
  SELECT conname INTO cname
  FROM pg_constraint
  WHERE conrelid = 'corehub.auth_handoffs'::regclass
    AND contype = 'c'
    AND pg_get_constraintdef(oid) LIKE '%audience%';
  IF cname IS NOT NULL THEN
    EXECUTE format('ALTER TABLE corehub.auth_handoffs DROP CONSTRAINT %I', cname);
  END IF;
END $$;

ALTER TABLE corehub.auth_handoffs
  ADD CONSTRAINT auth_handoffs_audience_check
  CHECK (audience IN ('corenull', 'corering', 'hajunai'));
