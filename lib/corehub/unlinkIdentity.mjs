// Unlink identity (approved policy 2026-12-22):
// delete mapping rows + revoke sessions/handoffs. Records (owner_key data)
// are never deleted; loginless local use is unaffected. Re-login re-links.

export async function unlinkIdentity(supabase, authUserId, now = new Date()) {
  if (typeof authUserId !== 'string' || !authUserId.trim()) {
    return { ok: false, error: 'invalid_subject' }
  }
  const subject = authUserId.trim()
  try {
    const { data: mappings, error: lookupError } = await supabase
      .from('corenull_owner_identities')
      .select('owner_key')
      .in('provider', ['supabase', 'auth'])
      .eq('provider_sub', subject)
    if (lookupError) return { ok: false, error: 'mapping_unavailable' }
    const ownerKeys = [...new Set((mappings || []).map((r) => r.owner_key).filter(Boolean))]

    // Google mapping rows for the same owners, matched by the account's
    // Google identity subs so unrelated owners are never touched.
    let googleSubs = []
    try {
      const { data } = await supabase.auth.admin.getUserById(subject)
      googleSubs = (data?.user?.identities || [])
        .filter((i) => i.provider === 'google')
        .flatMap((i) => [i.identity_data?.sub, i.id])
        .filter((v) => typeof v === 'string' && v)
    } catch { /* google rows then remain; supabase mapping still removed */ }

    let deletedMappings = 0
    const { data: deleted, error: deleteError } = await supabase
      .from('corenull_owner_identities')
      .delete()
      .in('provider', ['supabase', 'auth'])
      .eq('provider_sub', subject)
      .select('owner_key')
    if (deleteError) return { ok: false, error: 'mapping_delete_failed' }
    deletedMappings += (deleted || []).length

    if (googleSubs.length && ownerKeys.length) {
      const { data: deletedGoogle } = await supabase
        .from('corenull_owner_identities')
        .delete()
        .eq('provider', 'google')
        .in('provider_sub', [...new Set(googleSubs)])
        .in('owner_key', ownerKeys)
        .select('owner_key')
      deletedMappings += (deletedGoogle || []).length
    }

    const { data: revoked } = await supabase
      .schema('corehub')
      .from('auth_sessions')
      .update({ revoked_at: now.toISOString() })
      .eq('auth_user_id', subject)
      .is('revoked_at', null)
      .select('auth_user_id')

    const { data: droppedHandoffs } = await supabase
      .schema('corehub')
      .from('auth_handoffs')
      .delete()
      .eq('auth_user_id', subject)
      .is('used_at', null)
      .select('auth_user_id')

    return {
      ok: true,
      ownerKeys,
      deletedMappings,
      revokedSessions: (revoked || []).length,
      droppedHandoffs: (droppedHandoffs || []).length,
    }
  } catch {
    return { ok: false, error: 'unlink_unavailable' }
  }
}
