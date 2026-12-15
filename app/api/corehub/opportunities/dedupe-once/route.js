// One-time duplicate Opportunity cleanup (2026-12-15). Remove after use.
export const dynamic = 'force-dynamic'
const EXPECTED_HASH = 'e59fd6963a17418cdae946d6fec956628ab8e92e60730e989177c8b20590aa10'
export async function POST(req) {
  const provided = req.headers.get('x-dedupe-secret') || ''
  const { createHash, timingSafeEqual } = await import('node:crypto')
  const digest = createHash('sha256').update(provided).digest()
  const expected = Buffer.from(EXPECTED_HASH, 'hex')
  if (digest.length !== expected.length || !timingSafeEqual(digest, expected)) {
    return Response.json({ error: 'unauthorized' }, { status: 401 })
  }
  const { getSupabase } = await import('@/lib/supabase')
  const supabase = getSupabase()
  if (!supabase) return Response.json({ error: 'supabase_init_failed' }, { status: 500 })
  const now = new Date().toISOString()
  const { data, error } = await supabase
    .schema('corehub')
    .from('opportunities')
    .select('id, opportunity_type, target_owner_key, payload, created_at, expires_at')
    .eq('is_consumed', false)
    .or(`expires_at.is.null,expires_at.gt.${now}`)
    .order('created_at', { ascending: true })
    .limit(1000)
  if (error) return Response.json({ error: 'query_failed' }, { status: 500 })
  const groups = new Map()
  for (const row of data || []) {
    const p = row.payload || {}
    const target = p.room_id || p.house_id || p.message || ''
    const key = [row.target_owner_key || '', row.opportunity_type || '', target].join('|')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  let dupGroups = 0
  const toConsume = []
  for (const rows of groups.values()) {
    if (rows.length > 1) {
      dupGroups += 1
      // keep the latest, consume the rest
      toConsume.push(...rows.slice(0, -1).map((r) => r.id))
    }
  }
  let consumed = 0
  for (const id of toConsume) {
    const { data: updated, error: updateError } = await supabase
      .schema('corehub')
      .from('opportunities')
      .update({ is_consumed: true, consumed_at: now })
      .eq('id', id)
      .eq('is_consumed', false)
      .select('id')
    if (!updateError && updated && updated.length) consumed += updated.length
  }
  const { count: unconsumedTotal } = await supabase
    .schema('corehub')
    .from('opportunities')
    .select('id', { count: 'exact', head: true })
    .eq('is_consumed', false)
  return Response.json({
    unconsumed_total: unconsumedTotal,
    scanned: (data || []).length,
    duplicate_groups: dupGroups,
    consumed,
    kept: (data || []).length - consumed,
  })
}
