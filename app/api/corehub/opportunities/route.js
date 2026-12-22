// CoreHub - Opportunities API (P4.3 Bearer scope)
// GET  → Opportunity 조회 (ownerKeys 스코프)
// PATCH → 소비 처리 (동일 스코프)
// SPEC: P4.3 Accepted 2026-11-03 · SHARED-OWNER-001

export const dynamic = 'force-dynamic'

import { resolveAuthSubjectFromBearer } from '@/lib/corehub/authHandoff.mjs'
import { resolveOwnerKeysFromBearer } from '@/lib/corehub/resolveOwnerKeysFromBearer.mjs'
import { expandOwnerAliases } from '@/lib/corehub/ownerLink.mjs'
import { errorPayload } from '@/lib/corehub/opportunities-contract.mjs'

const SCHEMA = 'corehub'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, PATCH, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-corehub-secret',
}

const OWNER_FIELD_KEYS = [
  'owner_key',
  'owner_id',
  'target_owner_key',
  'target_owner_id',
  'device_id',
]

function json(body, status, traceId) {
  const code = body?.error || body?._error
  const payload = { ...body, traceId }
  if (code) {
    Object.assign(payload, errorPayload(code))
  }
  return Response.json(payload, { status, headers: CORS_HEADERS })
}

function hasOwnerFieldClaims(url, body) {
  for (const k of OWNER_FIELD_KEYS) {
    if (url.searchParams.has(k)) return true
    if (body && Object.prototype.hasOwnProperty.call(body, k)) return true
  }
  return false
}


// 서버-서버 경로: 로그인 없는 owner_key 기반 조회/소비.
// x-corehub-secret이 공유 비밀과 일치할 때만 owner_key 스코프를 허용한다.
// 비밀 미설정 시 이 경로는 비활성(fail-closed). 비밀만으로는 부족하고
// owner_key도 함께 와야 하며, owner_key만으로는 절대 열리지 않는다.
// COREHUB_SERVER_SECRET은 소비자별 분리용 보조 비밀(예: HajunAI)이다.
async function serverSecretState(req) {
  const provided = (req.headers.get('x-corehub-secret') || '').trim()
  if (!provided) return 'absent'
  const expectedList = [process.env.COREHUB_FACTS_SECRET, process.env.COREHUB_SERVER_SECRET]
    .map((v) => (v || '').trim())
    .filter(Boolean)
  if (!expectedList.length) return 'invalid'
  const { timingSafeEqual } = await import('node:crypto')
  const a = Buffer.from(provided)
  for (const expected of expectedList) {
    const b = Buffer.from(expected)
    if (a.length === b.length && timingSafeEqual(a, b)) return 'valid'
  }
  return 'invalid'
}

function ownerKeyClaim(url, body) {
  const fromQuery = url.searchParams.get('owner_key')
  const fromBody = body && typeof body.owner_key === 'string' ? body.owner_key : ''
  return (fromQuery || fromBody || '').trim()
}

function hasOtherOwnerFieldClaims(url, body) {
  for (const k of OWNER_FIELD_KEYS) {
    if (k === 'owner_key') continue
    if (url.searchParams.has(k)) return true
    if (body && Object.prototype.hasOwnProperty.call(body, k)) return true
  }
  return false
}

function isHmacRequest(req) {
  const auth = req.headers.get('authorization') || ''
  if (/^CoreHub-HMAC\s+/i.test(auth)) return true
  if (req.headers.get('x-corehub-device-id')) return true
  if (req.headers.get('x-corehub-timestamp')) return true
  return false
}

function tokenFromRequest(req) {
  const header = req.headers.get('authorization') || ''
  const match = header.match(/^Bearer\s+(\S+)$/i)
  if (match) return { token: match[1], auth: 'bearer' }
  const cookie = (req.headers.get('cookie') || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith('corehub_session='))
  if (!cookie) return { token: '', auth: 'none' }
  try {
    return {
      token: decodeURIComponent(cookie.slice('corehub_session='.length)),
      auth: 'session',
    }
  } catch {
    return { token: '', auth: 'none' }
  }
}

async function handler(req) {
  const traceId = crypto.randomUUID()

  if (req.method === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS })
  }

  if (req.method !== 'GET' && req.method !== 'PATCH') {
    return json({ error: 'method_not_allowed' }, 405, traceId)
  }

  const url = new URL(req.url)

  let body = null
  if (req.method === 'PATCH') {
    try {
      const text = await req.text()
      body = text ? JSON.parse(text) : {}
    } catch {
      return json({ error: 'invalid_json' }, 400, traceId)
    }
  }

  const secretState = await serverSecretState(req)
  if (secretState === 'invalid') {
    return json({ error: 'unauthorized' }, 401, traceId)
  }
  const serverSecretAuth = secretState === 'valid'

  if (serverSecretAuth) {
    if (hasOtherOwnerFieldClaims(url, body)) {
      return json({ error: 'owner_fields_not_accepted' }, 400, traceId)
    }
  } else if (hasOwnerFieldClaims(url, body)) {
    return json({ error: 'owner_fields_not_accepted' }, 400, traceId)
  }

  // L3: HMAC present → do not fall through to Bearer
  if (isHmacRequest(req)) {
    return json({ error: 'hmac_not_implemented' }, 501, traceId)
  }

  const { getSupabase } = await import('@/lib/supabase')
  const supabase = getSupabase()
  if (!supabase) {
    return json({ error: 'supabase_init_failed' }, 500, traceId)
  }

  let ownerKeys
  let meta
  if (serverSecretAuth) {
    const ownerKey = ownerKeyClaim(url, body)
    if (!ownerKey) {
      return json({ error: 'owner_key_required' }, 400, traceId)
    }
    ownerKeys = [ownerKey]
    meta = { owner_linked: true, auth: 'server_secret' }
  } else {
    const credential = tokenFromRequest(req)
    const principal = await resolveAuthSubjectFromBearer(supabase, credential.token)
    if (!principal.ok) {
      const status =
        principal.error === 'auth_required' || principal.error === 'invalid_bearer' ? 401 : 503
      return json({ error: principal.error }, status, traceId)
    }

    const resolved = await resolveOwnerKeysFromBearer(supabase, { id: principal.authUserId })
    if (!resolved.ok) {
      if (resolved.error === 'invalid_user') {
        return json({ error: 'auth_required' }, 401, traceId)
      }
      return json({ error: 'principal_mapping_unavailable' }, 503, traceId)
    }

    ownerKeys = resolved.ownerKeys
    meta = { owner_linked: resolved.owner_linked, auth: credential.auth }
  }

  // 로그인리스 링크 별칭 집합까지 읽기 범위를 넓힌다 (서버 비밀/Bearer 공통).
  // 기존 owner 기록은 합치지 않으므로, 조회·소비 모두 별칭 전체를 대상으로 한다.
  ownerKeys = await expandOwnerAliases(supabase, ownerKeys)

  if (req.method === 'GET') {
    return handleGet(supabase, url, ownerKeys, meta, traceId)
  }
  return handlePatch(supabase, url, body || {}, ownerKeys, meta, traceId)
}

async function handleGet(supabase, url, ownerKeys, meta, traceId) {
  const id = url.searchParams.get('id')

  if (!ownerKeys.length) {
    if (id) return json({ error: 'opportunity_not_found' }, 404, traceId)
    return json({ data: [], meta }, 200, traceId)
  }

  if (id) {
    const { data, error } = await supabase
      .schema(SCHEMA)
      .from('opportunities')
      .select('*')
      .eq('id', id)
      .in('target_owner_key', ownerKeys)
      .maybeSingle()

    if (error) return json({ error: error.message || 'query_failed' }, 500, traceId)
    if (!data) return json({ error: 'opportunity_not_found' }, 404, traceId)
    return json({ data, meta }, 200, traceId)
  }

  const now = new Date().toISOString()
  const { data, error } = await supabase
    .schema(SCHEMA)
    .from('opportunities')
    .select('*')
    .in('target_owner_key', ownerKeys)
    .eq('is_consumed', false)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .order('created_at', { ascending: false })
    .limit(50)

  if (error) return json({ error: error.message || 'query_failed' }, 500, traceId)
  // priority는 텍스트라 DB 정렬하면 medium > low > high 순이 된다.
  // 의미 순서(high → medium → low)로 여기서 다시 정렬한다.
  const rank = { high: 0, medium: 1, low: 2 }
  const sorted = [...(data || [])].sort((a, b) => {
    const ra = rank[a.priority] ?? 3
    const rb = rank[b.priority] ?? 3
    if (ra !== rb) return ra - rb
    return new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
  })
  return json({ data: sorted, meta }, 200, traceId)
}

async function handlePatch(supabase, url, body, ownerKeys, meta, traceId) {
  const targetId = body.opportunity_id || url.searchParams.get('id')
  if (!targetId) {
    return json({ error: 'id_required' }, 400, traceId)
  }

  if (!ownerKeys.length) {
    return json({ error: 'opportunity_not_found' }, 404, traceId)
  }

  const now = new Date().toISOString()
  const { data, error } = await supabase
    .schema(SCHEMA)
    .from('opportunities')
    .update({ is_consumed: true, consumed_at: now })
    .eq('id', targetId)
    .in('target_owner_key', ownerKeys)
    .eq('is_consumed', false)
    .select()
    .maybeSingle()

  if (error) return json({ error: error.message || 'query_failed' }, 500, traceId)
  if (!data) return json({ error: 'opportunity_not_found' }, 404, traceId)

  if (body.outcome != null && body.outcome !== '') {
    await supabase.schema(SCHEMA).from('learning_logs').insert({
      opportunity_id: targetId,
      outcome: body.outcome,
    })
  }

  console.log(`[corehub/opportunities] consumed id=${targetId} outcome=${body.outcome || ''}`)
  return json({ data, meta }, 200, traceId)
}

export { handler as GET, handler as PATCH, handler as OPTIONS }
