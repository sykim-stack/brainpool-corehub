import { getSupabase } from '@/lib/supabase'
import {
  createSession,
  resolveAuthSubjectFromBearer,
} from '@/lib/corehub/authHandoff.mjs'

export const dynamic = 'force-dynamic'

// POST /api/auth/sessions
// Supabase access_token(Bearer)을 검증해 corehub_session 토큰을 발급한다.
// Google 로그인 직후 CoreNull이 호출해 handoff 발급 자격(corehub_session 쿠키)을 심는 용도.
export async function POST(request) {
  const traceId = crypto.randomUUID()

  const authorization = request.headers.get('authorization') || ''
  const match = authorization.match(/^Bearer\s+(\S+)$/i)
  const token = match ? match[1] : ''
  if (!token) return Response.json({ _error: 'auth_required', traceId }, { status: 401 })

  const supabase = getSupabase()
  if (!supabase) return Response.json({ _error: 'supabase_init_failed', traceId }, { status: 503 })

  const principal = await resolveAuthSubjectFromBearer(supabase, token)
  if (!principal.ok) {
    const status = principal.error === 'invalid_bearer' || principal.error === 'auth_required' ? 401 : 503
    return Response.json({ _error: principal.error, traceId }, { status })
  }

  const session = await createSession(supabase, { authUserId: principal.authUserId })
  if (!session.ok) {
    return Response.json({ _error: session.error, traceId }, { status: 503 })
  }

  return Response.json({
    data: {
      auth_user_id: session.authUserId,
      session_token: session.sessionToken,
      expires_at: session.sessionExpiresAt,
    },
    traceId,
  }, { status: 201, headers: { 'Cache-Control': 'no-store' } })
}
