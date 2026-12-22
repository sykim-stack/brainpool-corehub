import { getSupabase } from '@/lib/supabase'
import { resolveAuthSubjectFromBearer } from '@/lib/corehub/authHandoff.mjs'
import { unlinkIdentity } from '@/lib/corehub/unlinkIdentity.mjs'

export const dynamic = 'force-dynamic'

// DELETE /api/auth/unlink
// Authenticated (Supabase access_token or corehub_session Bearer) unlink:
// mapping rows deleted, sessions revoked, pending handoffs dropped.
// Owner records remain; re-login re-links (claim policy).
export async function DELETE(request) {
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

  const result = await unlinkIdentity(supabase, principal.authUserId)
  if (!result.ok) return Response.json({ _error: result.error, traceId }, { status: 503 })

  return Response.json(
    {
      data: {
        unlinked: true,
        deleted_mappings: result.deletedMappings,
        revoked_sessions: result.revokedSessions,
        dropped_handoffs: result.droppedHandoffs,
      },
      traceId,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  )
}
