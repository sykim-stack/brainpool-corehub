/**
 * Map authenticated subject → owner_keys in scope.
 * Client-supplied owner_key is never trusted.
 *
 * Looks up public.corenull_owner_identities, the table CoreNull identity
 * sync actually writes: provider='supabase' (legacy 'auth') with
 * provider_sub = Supabase Auth user id → owner_key.
 * (Previously read corehub.auth_owner_links, which nothing writes.)
 * Empty list is valid (principal has no linked owners yet).
 */
export async function resolveOwnerKeysFromBearer(supabase, principal) {
  const authUserId = principal?.id || principal?.authUserId
  if (typeof authUserId !== 'string' || !authUserId.trim()) {
    return { ok: false, error: 'invalid_user' }
  }

  try {
    const { data, error } = await supabase
      .from('corenull_owner_identities')
      .select('owner_key')
      .in('provider', ['supabase', 'auth'])
      .eq('provider_sub', authUserId)

    if (error) {
      // Table missing or RLS — treat as mapping unavailable
      return { ok: false, error: 'principal_mapping_unavailable' }
    }

    const ownerKeys = (data || [])
      .map((row) => row.owner_key)
      .filter((k) => typeof k === 'string' && k.trim())

    return {
      ok: true,
      ownerKeys: [...new Set(ownerKeys)],
      owner_linked: ownerKeys.length > 0,
    }
  } catch {
    return { ok: false, error: 'principal_mapping_unavailable' }
  }
}
