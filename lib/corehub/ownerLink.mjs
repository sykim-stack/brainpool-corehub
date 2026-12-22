// 로그인리스 owner 링크 (loginless owner link)
//
// 규칙:
// - 기존에 따로 존재하던 owner(기록이 쌓인 기기 owner 등)는 합쳐지거나
//   파괴되지 않는다. 기록은 각 owner_key 아래 그대로 남는다.
// - 링크는 public.corenull_owner_identities에
//   { provider: 'owner_alias', provider_sub: 기존 owner, owner_key: 주(primary) owner }
//   별칭(alias) 행 하나로만 표현한다.
// - 읽기(조회)는 별칭 집합 전체를 포함한다: expandOwnerAliases로 양방향 확장.
// - 쓰기는 주(primary) owner_key 하나로만 한다. 별칭 쪽에 새 기록을 만들지 않는다.
//
// 티켓은 기존 corehub.auth_handoffs를 재사용하되 auth_user_id를
// 'owner:' + owner_key로 저장해 Google 인증 핸드오프 티켓과 구분한다.
// 양쪽 교환 경로는 서로의 티켓을 소비하지 않는다.

import { randomBytes, timingSafeEqual } from 'node:crypto'
import { hashOpaqueToken, HANDOFF_TTL_MS } from './authHandoff.mjs'

export const LINK_AUDIENCES = new Set(['corenull', 'corering'])
export const LINK_TICKET_TTL_MS = HANDOFF_TTL_MS
export const OWNER_ALIAS_PROVIDER = 'owner_alias'
const OWNER_SUBJECT_PREFIX = 'owner:'

// brainpool-clean resolveOwnerFromAuthUserId의 OWNER_KEY_PATTERN과 동일.
const OWNER_KEY_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function isValidOwnerKey(value) {
  return typeof value === 'string' && OWNER_KEY_PATTERN.test(value.trim())
}

function normalizeOwnerKey(value) {
  return typeof value === 'string' ? value.trim() : ''
}

// 서버-서버 비밀 확인: COREHUB_FACTS_SECRET 또는 COREHUB_SERVER_SECRET 중
// 하나와 timing-safe하게 일치해야 한다. 둘 다 미설정이면 fail-closed로
// 'misconfigured'를 돌려준다 (설정 누락 시 경로를 열지 않는다).
export function corehubSecretState(provided, env = process.env) {
  const expectedList = [env.COREHUB_FACTS_SECRET, env.COREHUB_SERVER_SECRET]
    .map((v) => (v || '').trim())
    .filter(Boolean)
  if (!expectedList.length) return 'misconfigured'
  const given = typeof provided === 'string' ? provided.trim() : ''
  if (!given) return 'invalid'
  const a = Buffer.from(given)
  for (const expected of expectedList) {
    const b = Buffer.from(expected)
    if (a.length === b.length && timingSafeEqual(a, b)) return 'valid'
  }
  return 'invalid'
}

export async function createLinkTicket(
  supabase,
  { audience, ownerKey, now = new Date(), ttlMs = LINK_TICKET_TTL_MS } = {},
) {
  if (!LINK_AUDIENCES.has(audience)) return { ok: false, error: 'invalid_audience' }
  const owner = normalizeOwnerKey(ownerKey)
  if (!isValidOwnerKey(owner)) return { ok: false, error: 'invalid_owner_key' }

  const ticket = randomBytes(32).toString('base64url')
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString()
  try {
    const { error } = await supabase.schema('corehub').from('auth_handoffs').insert({
      ticket_hash: hashOpaqueToken(ticket),
      auth_user_id: OWNER_SUBJECT_PREFIX + owner,
      audience,
      expires_at: expiresAt,
    })
    if (error) {
      console.error('[ownerLink] link ticket store error', error.code, error.message)
      return { ok: false, error: 'handoff_store_unavailable' }
    }
    return { ok: true, ticket, audience, ownerKey: owner, expiresAt }
  } catch {
    return { ok: false, error: 'handoff_store_unavailable' }
  }
}

// 별칭 행 삽입. UNIQUE(provider, provider_sub) 충돌 시 기존 별칭이 이긴다
// (이미 다른 주 owner를 가리키면 덮어쓰지 않는다). 같은 쌍이 이미 있으면
// 링크된 것으로 본다.
export async function linkOwnerAlias(supabase, { currentOwnerKey, incomingOwnerKey } = {}) {
  const current = normalizeOwnerKey(currentOwnerKey)
  const incoming = normalizeOwnerKey(incomingOwnerKey)
  if (!isValidOwnerKey(current) || !isValidOwnerKey(incoming) || current === incoming) {
    return { ok: false, linked: false, error: 'invalid_owner_key' }
  }
  try {
    const { data, error } = await supabase
      .from('corenull_owner_identities')
      .upsert(
        { provider: OWNER_ALIAS_PROVIDER, provider_sub: current, owner_key: incoming },
        { onConflict: 'provider,provider_sub', ignoreDuplicates: true },
      )
      .select('owner_key')
    if (error) {
      console.error('[ownerLink] alias store error', error.code, error.message)
      return { ok: false, linked: false, error: 'alias_store_unavailable' }
    }
    if ((data || []).length > 0) return { ok: true, linked: true }

    // 충돌로 삽입되지 않음: 기존 별칭이 같은 주 owner를 가리킬 때만 링크로 본다.
    const { data: existing, error: lookupError } = await supabase
      .from('corenull_owner_identities')
      .select('owner_key')
      .eq('provider', OWNER_ALIAS_PROVIDER)
      .eq('provider_sub', current)
      .maybeSingle()
    if (lookupError) {
      console.error('[ownerLink] alias lookup error', lookupError.code, lookupError.message)
      return { ok: false, linked: false, error: 'alias_store_unavailable' }
    }
    return { ok: true, linked: existing?.owner_key === incoming }
  } catch {
    return { ok: false, linked: false, error: 'alias_store_unavailable' }
  }
}

export async function redeemLinkTicket(
  supabase,
  { ticket, audience, currentOwnerKey, now = new Date() } = {},
) {
  // 재사용/만료/잘못된 audience/인증 핸드오프 티켓은 모두 같은 오류로
  // 돌려주고, 어느 경우에도 다른 종류의 티켓을 소비하지 않는다.
  if (!ticket || typeof ticket !== 'string' || !LINK_AUDIENCES.has(audience)) {
    return { ok: false, error: 'invalid_or_expired_ticket' }
  }

  const redeemedAt = now.toISOString()
  let claim
  try {
    claim = await supabase
      .schema('corehub')
      .from('auth_handoffs')
      .update({ used_at: redeemedAt })
      .eq('ticket_hash', hashOpaqueToken(ticket))
      .eq('audience', audience)
      .like('auth_user_id', `${OWNER_SUBJECT_PREFIX}%`)
      .is('used_at', null)
      .gt('expires_at', redeemedAt)
      .select('auth_user_id')
      .maybeSingle()
  } catch {
    return { ok: false, error: 'handoff_store_unavailable' }
  }

  if (claim?.error) {
    console.error('[ownerLink] redeem error', claim.error.code, claim.error.message)
    return { ok: false, error: 'handoff_store_unavailable' }
  }
  const subject = claim?.data?.auth_user_id
  const incomingOwnerKey =
    typeof subject === 'string' && subject.startsWith(OWNER_SUBJECT_PREFIX)
      ? subject.slice(OWNER_SUBJECT_PREFIX.length)
      : ''
  if (!isValidOwnerKey(incomingOwnerKey)) {
    return { ok: false, error: 'invalid_or_expired_ticket' }
  }

  // 받는 쪽 기기에 이미 다른 owner가 있으면 그 owner를 별칭으로 남긴다.
  // 기존 owner의 기록은 합치거나 지우지 않고, 읽기에서 별칭 집합으로 함께 본다.
  let linkedAlias = false
  const current = normalizeOwnerKey(currentOwnerKey)
  if (isValidOwnerKey(current) && current !== incomingOwnerKey) {
    const alias = await linkOwnerAlias(supabase, {
      currentOwnerKey: current,
      incomingOwnerKey,
    })
    // 티켓은 이미 소비됐으므로 별칭 실패로 교환 자체를 실패시키지 않는다.
    // linked_alias=false로 알리고, 주 owner는 그대로 돌려준다.
    linkedAlias = alias.ok && alias.linked
  }

  return { ok: true, ownerKey: incomingOwnerKey, audience, linkedAlias }
}

// 별칭 집합 확장: provider='owner_alias' 행을 양방향(provider_sub 쪽과
// owner_key 쪽)으로 2라운드까지 따라간다. 예) A→P, B→P이면 A에서 시작해도
// {A, P, B}가 되고, P에서 시작해도 같다. 조회 실패 시에는 원래 집합만
// 돌려준다 (범위가 좁아질 뿐, 다른 owner로 넓어지지 않는다).
export async function expandOwnerAliases(supabase, ownerKeys) {
  const known = []
  const seen = new Set()
  for (const key of ownerKeys || []) {
    if (typeof key === 'string' && key.trim() && !seen.has(key)) {
      seen.add(key)
      known.push(key)
    }
  }
  if (!known.length) return known

  let frontier = [...known]
  for (let round = 0; round < 2 && frontier.length; round += 1) {
    let rows
    try {
      const [asAlias, asPrimary] = await Promise.all([
        supabase
          .from('corenull_owner_identities')
          .select('provider_sub, owner_key')
          .eq('provider', OWNER_ALIAS_PROVIDER)
          .in('provider_sub', frontier),
        supabase
          .from('corenull_owner_identities')
          .select('provider_sub, owner_key')
          .eq('provider', OWNER_ALIAS_PROVIDER)
          .in('owner_key', frontier),
      ])
      if (asAlias.error || asPrimary.error) {
        const error = asAlias.error || asPrimary.error
        console.error('[ownerLink] alias expand error', error.code, error.message)
        return known
      }
      rows = [...(asAlias.data || []), ...(asPrimary.data || [])]
    } catch {
      return known
    }

    const next = []
    for (const row of rows) {
      for (const key of [row.provider_sub, row.owner_key]) {
        if (typeof key === 'string' && key && !seen.has(key)) {
          seen.add(key)
          known.push(key)
          next.push(key)
        }
      }
    }
    frontier = next
  }
  return known
}
