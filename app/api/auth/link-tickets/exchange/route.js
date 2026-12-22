import { getSupabase } from '@/lib/supabase'
import { redeemLinkTicket } from '@/lib/corehub/ownerLink.mjs'

export const dynamic = 'force-dynamic'

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS })
}

// POST /api/auth/link-tickets/exchange
// 1회용 링크 티켓을 주(primary) owner_key로 교환한다. 받는 쪽에 이미 다른
// owner(current_owner_key)가 있으면 별칭으로 남기고, 기존 기록은 합치거나
// 지우지 않는다 (읽기에서 별칭 집합으로 함께 본다).
export async function POST(request) {
  const traceId = crypto.randomUUID()

  let body
  try {
    body = await request.json()
  } catch {
    return Response.json(
      { _error: 'invalid_json', traceId },
      { status: 400, headers: CORS_HEADERS },
    )
  }

  const supabase = getSupabase()
  if (!supabase) {
    return Response.json(
      { _error: 'supabase_init_failed', traceId },
      { status: 503, headers: CORS_HEADERS },
    )
  }

  const result = await redeemLinkTicket(supabase, {
    ticket: typeof body?.ticket === 'string' ? body.ticket : '',
    audience: body?.audience,
    currentOwnerKey: body?.current_owner_key,
  })
  if (!result.ok) {
    const status = result.error === 'invalid_or_expired_ticket' ? 401 : 503
    return Response.json(
      { _error: result.error, traceId },
      { status, headers: CORS_HEADERS },
    )
  }

  return Response.json(
    {
      data: {
        owner_key: result.ownerKey,
        audience: result.audience,
        linked_alias: result.linkedAlias,
      },
      traceId,
    },
    { status: 200, headers: { ...CORS_HEADERS, 'Cache-Control': 'no-store' } },
  )
}
