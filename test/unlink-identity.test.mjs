import { test } from 'node:test'
import assert from 'node:assert/strict'
import { unlinkIdentity } from '../lib/corehub/unlinkIdentity.mjs'

// Minimal chainable fake for the supabase query builder shapes used here.
function fakeSupabase({ mappings = [], googleSubs = [] } = {}) {
  const calls = []
  function builder(table) {
    const state = { table, op: 'select', filters: [] }
    const chain = {
      select() { if (state.op === 'select') state.op = 'select'; return chain },
      delete() { state.op = 'delete'; return chain },
      update(v) { state.op = 'update'; state.values = v; return chain },
      in(col, vals) { state.filters.push(['in', col, vals]); return chain },
      eq(col, val) { state.filters.push(['eq', col, val]); return chain },
      is(col, val) { state.filters.push(['is', col, val]); return chain },
      then(resolve) {
        calls.push(state)
        if (table === 'corenull_owner_identities' && state.op === 'select') {
          return resolve({ data: mappings, error: null })
        }
        if (state.op === 'delete' || state.op === 'update') {
          return resolve({ data: [{ owner_key: 'o1' }], error: null })
        }
        return resolve({ data: [], error: null })
      },
    }
    return chain
  }
  return {
    calls,
    from: (t) => builder(t),
    schema: () => ({ from: (t) => builder(t) }),
    auth: { admin: { getUserById: async () => ({ data: { user: { identities: googleSubs.map((sub) => ({ provider: 'google', identity_data: { sub } })) } } }) } },
  }
}

test('unlink deletes mapping and revokes sessions', async () => {
  const supabase = fakeSupabase({ mappings: [{ owner_key: 'o1' }], googleSubs: ['g1'] })
  const result = await unlinkIdentity(supabase, 'user-1')
  assert.equal(result.ok, true)
  assert.deepEqual(result.ownerKeys, ['o1'])
  assert.ok(result.deletedMappings >= 1)
  assert.equal(result.revokedSessions, 1)
  const ops = supabase.calls.map((c) => `${c.table}:${c.op}`)
  assert.ok(ops.includes('auth_sessions:update'))
  assert.ok(ops.includes('auth_handoffs:delete'))
})

test('unlink rejects empty subject without touching tables', async () => {
  const supabase = fakeSupabase()
  const result = await unlinkIdentity(supabase, '')
  assert.equal(result.ok, false)
  assert.equal(supabase.calls.length, 0)
})
