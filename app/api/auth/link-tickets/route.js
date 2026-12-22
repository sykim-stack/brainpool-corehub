import { getSupabase } from '@/lib/supabase'
import {
  corehubSecretState,
  createLinkTicket,
  LINK_AUDIENCES,
} from '@/lib/corehub/ownerLink.mjs'

export const dynamic = 'force-dynamic'

// POST /api/auth/link-tickets
// 서버-서버 전용: x-corehub-secret이 COREHUB_FACTS_SECRET 또는
// COREHUB_SERVER_SECRET과 일치할 때만 로그인리스 owner 링크 티켓을 발급한다.
// 비밀 미설정 시 fail-closed(503). 티켓은 1회용, 60초.
export async function POST(request) {
  const traceId = crypto.randomUUID()

  const secretState = corehubSecretState(request.headers.get('x-corehub-secret'))
  if (secretState === 'misconfigured') {
    return Response.json({ _error: 'server_misconfigured', traceId }, { status: 503 })
  }
  if (secretState !== 'valid') {
    return Response.json({ _error: 'unauthorized', traceId }, { status: 401 })
  }

  let body
  try {
    body = await request.json()
  } catch {
    return Response.json({ _error: 'invalid_json', traceId }, { status: 400 })
  }

  const audience = body?.audience
  if (!LINK_AUDIENCES.has(audience)) {
    return Response.json({ _error: 'invalid_audience', traceId }, { status: 400 })
  }

  const supabase = getSupabase()
  if (!supabase) return Response.json({ _error: 'supabase_init_failed', traceId }, { status: 503 })

  const link = await createLinkTicket(supabase, {
    audience,
    ownerKey: body?.owner_key,
  })
  if (!link.ok) {
    const status =
      link.error === 'invalid_audience' || link.error === 'invalid_owner_key' ? 400 : 503
    return Response.json({ _error: link.error, traceId }, { status })
  }

  return Response.json(
    {
      data: {
        ticket: link.ticket,
        audience: link.audience,
        expires_at: link.expiresAt,
      },
      traceId,
    },
    { status: 201, headers: { 'Cache-Control': 'no-store' } },
  )
}
