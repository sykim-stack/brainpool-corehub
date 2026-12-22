import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveOwnerKeysFromBearer } from '../lib/corehub/resolveOwnerKeysFromBearer.mjs'

// Minimal fake of the Supabase query builder used by the resolver.
function fakeSupabase(rows, { error = null } = {}) {
  const calls = []
  return {
    calls,
    from(table) {
      calls.push(['from', table])
      const filters = []
      const query = {
        select() { return query },
        in(column, values) {
          calls.push(['in', column, values])
          filters.push((row) => values.includes(row[column]))
          return query
        },
        eq(column, value) {
          calls.push(['eq', column, value])
          filters.push((row) => row[column] === value)
          return query
        },
        then(resolve) {
          const data = error ? null : rows.filter((row) => filters.every((f) => f(row)))
          resolve({ data, error })
        },
      }
      return query
    },
  }
}

const rows = [
  { provider: 'supabase', provider_sub: 'user-1', owner_key: 'owner-a' },
  { provider: 'auth', provider_sub: 'user-1', owner_key: 'owner-a' },
  { provider: 'google', provider_sub: 'user-1', owner_key: 'owner-google' },
  { provider: 'supabase', provider_sub: 'user-2', owner_key: 'owner-b' },
]

test('reads corenull_owner_identities supabase/auth rows for the auth user', async () => {
  const supabase = fakeSupabase(rows)
  const result = await resolveOwnerKeysFromBearer(supabase, { id: 'user-1' })
  assert.deepEqual(supabase.calls[0], ['from', 'corenull_owner_identities'])
  assert.equal(result.ok, true)
  assert.deepEqual(result.ownerKeys, ['owner-a'])
  assert.equal(result.owner_linked, true)
})

test('no linked owner is an empty scope, not an error', async () => {
  const result = await resolveOwnerKeysFromBearer(fakeSupabase(rows), { id: 'nobody' })
  assert.deepEqual(result, { ok: true, ownerKeys: [], owner_linked: false })
})

test('missing principal id is invalid_user', async () => {
  const result = await resolveOwnerKeysFromBearer(fakeSupabase(rows), {})
  assert.deepEqual(result, { ok: false, error: 'invalid_user' })
})

test('query error is principal_mapping_unavailable', async () => {
  const result = await resolveOwnerKeysFromBearer(
    fakeSupabase(rows, { error: { message: 'boom' } }),
    { id: 'user-1' }
  )
  assert.deepEqual(result, { ok: false, error: 'principal_mapping_unavailable' })
})
