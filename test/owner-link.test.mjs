import test from 'node:test'
import assert from 'node:assert/strict'
import {
  corehubSecretState,
  createLinkTicket,
  expandOwnerAliases,
  redeemLinkTicket,
} from '../lib/corehub/ownerLink.mjs'
import { hashOpaqueToken, redeemHandoff } from '../lib/corehub/authHandoff.mjs'

const PRIMARY = '11111111-1111-4111-8111-111111111111'
const CURRENT = '22222222-2222-4222-8222-222222222222'
const SIBLING = '33333333-3333-4333-8333-333333333333'
const OTHER = '44444444-4444-4444-8444-444444444444'

// In-memory fake of the Supabase query builder shapes ownerLink/authHandoff use.
function fakeSupabase({ handoffs = [], identities = [] } = {}) {
  const tables = {
    auth_handoffs: handoffs,
    auth_sessions: [],
    corenull_owner_identities: identities,
  }

  function likeToRegExp(pattern) {
    const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*')
    return new RegExp(`^${escaped}$`)
  }

  function builder(table) {
    const state = { op: 'select', filters: [], values: null, rows: null, upsertOpts: null, returning: false }
    const match = (row) =>
      state.filters.every(([kind, col, val]) => {
        if (kind === 'eq') return row[col] === val
        if (kind === 'in') return val.includes(row[col])
        if (kind === 'is') return (row[col] ?? null) === val
        if (kind === 'gt') return row[col] > val
        if (kind === 'like') return likeToRegExp(val).test(row[col] ?? '')
        if (kind === 'not-like') return !likeToRegExp(val).test(row[col] ?? '')
        return false
      })

    function execute(single) {
      const store = tables[table]
      if (state.op === 'insert') {
        const rows = Array.isArray(state.rows) ? state.rows : [state.rows]
        store.push(...rows.map((r) => ({ ...r })))
        return { data: state.returning ? rows : null, error: null }
      }
      if (state.op === 'upsert') {
        const rows = Array.isArray(state.rows) ? state.rows : [state.rows]
        const inserted = []
        for (const row of rows) {
          const conflict = store.some(
            (r) => r.provider === row.provider && r.provider_sub === row.provider_sub,
          )
          if (conflict && state.upsertOpts?.ignoreDuplicates) continue
          store.push({ ...row })
          inserted.push(row)
        }
        return { data: state.returning ? inserted : null, error: null }
      }
      const matched = store.filter(match)
      if (state.op === 'update') {
        for (const row of matched) Object.assign(row, state.values)
      }
      if (single) return { data: matched[0] ? { ...matched[0] } : null, error: null }
      return { data: matched.map((r) => ({ ...r })), error: null }
    }

    const chain = {
      select() { state.returning = true; return chain },
      insert(rows) { state.op = 'insert'; state.rows = rows; return chain },
      upsert(rows, opts) { state.op = 'upsert'; state.rows = rows; state.upsertOpts = opts; return chain },
      update(values) { state.op = 'update'; state.values = values; return chain },
      eq(col, val) { state.filters.push(['eq', col, val]); return chain },
      in(col, vals) { state.filters.push(['in', col, vals]); return chain },
      is(col, val) { state.filters.push(['is', col, val]); return chain },
      gt(col, val) { state.filters.push(['gt', col, val]); return chain },
      like(col, val) { state.filters.push(['like', col, val]); return chain },
      not(col, op, val) { state.filters.push([`not-${op}`, col, val]); return chain },
      maybeSingle() { return Promise.resolve(execute(true)) },
      then(resolve) { resolve(execute(false)) },
    }
    return chain
  }

  return {
    tables,
    from: (table) => builder(table),
    schema: () => ({ from: (table) => builder(table) }),
  }
}

test('issue + redeem returns primary owner, stored as owner: subject with hash only', async () => {
  const supabase = fakeSupabase()
  const issued = await createLinkTicket(supabase, { audience: 'corering', ownerKey: PRIMARY })
  assert.equal(issued.ok, true)
  assert.equal(issued.audience, 'corering')
  assert.ok(issued.ticket)
  assert.equal(supabase.tables.auth_handoffs.length, 1)
  const row = supabase.tables.auth_handoffs[0]
  assert.equal(row.auth_user_id, `owner:${PRIMARY}`)
  assert.equal(row.ticket_hash, hashOpaqueToken(issued.ticket))
  assert.notEqual(row.ticket_hash, issued.ticket)
  const ttlMs = new Date(row.expires_at).getTime() - Date.now()
  assert.ok(ttlMs > 50_000 && ttlMs <= 60_000)

  const redeemed = await redeemLinkTicket(supabase, { ticket: issued.ticket, audience: 'corering' })
  assert.deepEqual(redeemed, { ok: true, ownerKey: PRIMARY, audience: 'corering', linkedAlias: false })
})

test('replay is rejected', async () => {
  const supabase = fakeSupabase()
  const { ticket } = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY })
  assert.equal((await redeemLinkTicket(supabase, { ticket, audience: 'corenull' })).ok, true)
  assert.deepEqual(await redeemLinkTicket(supabase, { ticket, audience: 'corenull' }), {
    ok: false,
    error: 'invalid_or_expired_ticket',
  })
})

test('expired ticket is rejected', async () => {
  const supabase = fakeSupabase()
  const now = new Date('2026-12-22T00:00:00.000Z')
  const { ticket } = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY, now })
  const later = new Date(now.getTime() + 61_000)
  assert.deepEqual(await redeemLinkTicket(supabase, { ticket, audience: 'corenull', now: later }), {
    ok: false,
    error: 'invalid_or_expired_ticket',
  })
})

test('wrong audience is rejected and does not consume the ticket', async () => {
  const supabase = fakeSupabase()
  const { ticket } = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY })
  assert.deepEqual(await redeemLinkTicket(supabase, { ticket, audience: 'corering' }), {
    ok: false,
    error: 'invalid_or_expired_ticket',
  })
  assert.equal(supabase.tables.auth_handoffs[0].used_at ?? null, null)
  assert.equal((await redeemLinkTicket(supabase, { ticket, audience: 'corenull' })).ok, true)
})

test('different current owner inserts alias row and reports linked_alias', async () => {
  const supabase = fakeSupabase()
  const { ticket } = await createLinkTicket(supabase, { audience: 'corering', ownerKey: PRIMARY })
  const redeemed = await redeemLinkTicket(supabase, {
    ticket,
    audience: 'corering',
    currentOwnerKey: CURRENT,
  })
  assert.equal(redeemed.ok, true)
  assert.equal(redeemed.ownerKey, PRIMARY)
  assert.equal(redeemed.linkedAlias, true)
  assert.deepEqual(supabase.tables.corenull_owner_identities, [
    { provider: 'owner_alias', provider_sub: CURRENT, owner_key: PRIMARY },
  ])
})

test('same or invalid current owner inserts no alias', async () => {
  const supabase = fakeSupabase()
  const first = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY })
  const same = await redeemLinkTicket(supabase, {
    ticket: first.ticket,
    audience: 'corenull',
    currentOwnerKey: PRIMARY,
  })
  assert.equal(same.linkedAlias, false)

  const second = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY })
  const invalid = await redeemLinkTicket(supabase, {
    ticket: second.ticket,
    audience: 'corenull',
    currentOwnerKey: 'not-a-uuid',
  })
  assert.equal(invalid.ok, true)
  assert.equal(invalid.linkedAlias, false)
  assert.equal(supabase.tables.corenull_owner_identities.length, 0)
})

test('existing alias wins over a new link to a different primary', async () => {
  const supabase = fakeSupabase({
    identities: [{ provider: 'owner_alias', provider_sub: CURRENT, owner_key: OTHER }],
  })
  const { ticket } = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY })
  const redeemed = await redeemLinkTicket(supabase, {
    ticket,
    audience: 'corenull',
    currentOwnerKey: CURRENT,
  })
  assert.equal(redeemed.ok, true)
  assert.equal(redeemed.linkedAlias, false)
  assert.deepEqual(supabase.tables.corenull_owner_identities, [
    { provider: 'owner_alias', provider_sub: CURRENT, owner_key: OTHER },
  ])
})

test('expandOwnerAliases follows aliases in both directions, including siblings', async () => {
  const supabase = fakeSupabase({
    identities: [
      { provider: 'owner_alias', provider_sub: CURRENT, owner_key: PRIMARY },
      { provider: 'owner_alias', provider_sub: SIBLING, owner_key: PRIMARY },
      { provider: 'supabase', provider_sub: 'auth-user-1', owner_key: OTHER },
    ],
  })
  assert.deepEqual(new Set(await expandOwnerAliases(supabase, [CURRENT])), new Set([CURRENT, PRIMARY, SIBLING]))
  assert.deepEqual(new Set(await expandOwnerAliases(supabase, [PRIMARY])), new Set([PRIMARY, CURRENT, SIBLING]))
  assert.deepEqual(await expandOwnerAliases(supabase, [OTHER]), [OTHER])
  assert.deepEqual(await expandOwnerAliases(supabase, []), [])
})

test('issue rejects invalid audience and non-UUID owner_key', async () => {
  const supabase = fakeSupabase()
  assert.deepEqual(await createLinkTicket(supabase, { audience: 'hajunai', ownerKey: PRIMARY }), {
    ok: false,
    error: 'invalid_audience',
  })
  assert.deepEqual(await createLinkTicket(supabase, { audience: 'corenull', ownerKey: 'owner-a' }), {
    ok: false,
    error: 'invalid_owner_key',
  })
  assert.equal(supabase.tables.auth_handoffs.length, 0)
})

test('auth handoff redeem does not consume link tickets, and vice versa', async () => {
  const supabase = fakeSupabase()
  const { ticket } = await createLinkTicket(supabase, { audience: 'corenull', ownerKey: PRIMARY })
  assert.deepEqual(await redeemHandoff(supabase, { ticket, audience: 'corenull' }), {
    ok: false,
    error: 'invalid_or_expired_ticket',
  })
  assert.equal((await redeemLinkTicket(supabase, { ticket, audience: 'corenull' })).ok, true)

  // Google auth handoff ticket must survive a link-exchange attempt.
  const authTicket = 'auth-ticket-value'
  supabase.tables.auth_handoffs.push({
    ticket_hash: hashOpaqueToken(authTicket),
    auth_user_id: 'auth-user-1',
    audience: 'corenull',
    expires_at: new Date(Date.now() + 60_000).toISOString(),
    used_at: null,
  })
  assert.deepEqual(await redeemLinkTicket(supabase, { ticket: authTicket, audience: 'corenull' }), {
    ok: false,
    error: 'invalid_or_expired_ticket',
  })
  const authRedeemed = await redeemHandoff(supabase, { ticket: authTicket, audience: 'corenull' })
  assert.equal(authRedeemed.ok, true)
  assert.equal(authRedeemed.authUserId, 'auth-user-1')
})

test('corehubSecretState is fail-closed and accepts either secret', () => {
  assert.equal(corehubSecretState('anything', {}), 'misconfigured')
  assert.equal(corehubSecretState('', { COREHUB_FACTS_SECRET: 's1' }), 'invalid')
  assert.equal(corehubSecretState('wrong', { COREHUB_FACTS_SECRET: 's1' }), 'invalid')
  assert.equal(corehubSecretState('s1', { COREHUB_FACTS_SECRET: 's1' }), 'valid')
  assert.equal(
    corehubSecretState('s2', { COREHUB_FACTS_SECRET: 's1', COREHUB_SERVER_SECRET: 's2' }),
    'valid',
  )
})
