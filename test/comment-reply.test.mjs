import test from 'node:test'
import assert from 'node:assert/strict'
import {
  detectCommentReply,
  detectOrphanCommentReplies,
} from '../lib/corehub/commentReply.mjs'

// Supabase 쿼리 빌더의 최소 흉내: eq/contains/neq/order/limit/maybeSingle/insert만 지원한다.
const containsMatch = (value, pattern) => {
  if (Array.isArray(pattern)) {
    return Array.isArray(value) && pattern.every((item) => value.includes(item))
  }
  if (pattern && typeof pattern === 'object') {
    if (!value || typeof value !== 'object') return false
    return Object.entries(pattern).every(([key, sub]) => containsMatch(value[key], sub))
  }
  return value === pattern
}

class FakeQuery {
  constructor(db, table) {
    this.db = db
    this.table = table
    this.filters = []
    this.limitCount = null
    this.inserted = null
  }
  select() {
    return this
  }
  eq(column, value) {
    this.filters.push((row) => row[column] === value)
    return this
  }
  neq(column, value) {
    this.filters.push((row) => row[column] !== value)
    return this
  }
  contains(column, pattern) {
    this.filters.push((row) => containsMatch(row[column], pattern))
    return this
  }
  order() {
    return this
  }
  limit(count) {
    this.limitCount = count
    return this
  }
  rows() {
    let rows = this.db[this.table].filter((row) =>
      this.filters.every((filter) => filter(row))
    )
    if (this.limitCount !== null) rows = rows.slice(0, this.limitCount)
    return rows
  }
  async maybeSingle() {
    return { data: this.rows()[0] || null, error: null }
  }
  insert(values) {
    this.inserted = values
    return this
  }
  async single() {
    const row = { id: `conn-${this.db.connections.length + 1}`, ...this.inserted }
    this.db[this.table].push(row)
    return { data: row, error: null }
  }
  then(resolve, reject) {
    return Promise.resolve({ data: this.rows(), error: null }).then(resolve, reject)
  }
}

const fakeSupabase = (db) => ({
  schema: () => ({
    from: (table) => new FakeQuery(db, table),
  }),
})

const commentFact = (id, parentId, ownerKey = 'owner-commenter') => ({
  id,
  fact_type: 'space.comment.created',
  owner_key: ownerKey,
  house_id: 'house-1',
  occurred_at: '2026-12-20T00:00:00.000Z',
  payload: { message_id: `msg-${id}`, relations: { parent_id: parentId } },
})

const parentFact = {
  id: 'fact-parent',
  fact_type: 'space.message.created',
  owner_key: 'owner-author',
  house_id: 'house-1',
  occurred_at: '2026-12-20T00:01:00.000Z',
  payload: { message_id: 'msg-parent' },
}

test('역조회: 부모보다 먼저 도착한 댓글 여러 개를 부모 도착 시 연결한다', async () => {
  const db = {
    facts: [
      commentFact('fact-c1', 'msg-parent'),
      commentFact('fact-c2', 'msg-parent', 'owner-other'),
      commentFact('fact-c3', 'msg-elsewhere'),
      parentFact,
    ],
    connections: [],
  }
  const created = await detectOrphanCommentReplies(fakeSupabase(db), 'corehub', parentFact)
  assert.equal(created, 2)
  assert.deepEqual(
    db.connections.map((c) => c.fact_ids),
    [
      ['fact-parent', 'fact-c1'],
      ['fact-parent', 'fact-c2'],
    ]
  )
  // Connection owner는 정방향과 동일하게 댓글 작성자 owner_key를 쓴다.
  assert.deepEqual(
    db.connections.map((c) => c.owner_key),
    ['owner-commenter', 'owner-other']
  )
  assert.ok(db.connections.every((c) => c.connection_type === 'message.comment.reply'))
})

test('역조회: 다시 실행해도 중복 Connection을 만들지 않는다', async () => {
  const db = {
    facts: [commentFact('fact-c1', 'msg-parent'), parentFact],
    connections: [],
  }
  const supabase = fakeSupabase(db)
  assert.equal(await detectOrphanCommentReplies(supabase, 'corehub', parentFact), 1)
  assert.equal(await detectOrphanCommentReplies(supabase, 'corehub', parentFact), 0)
  assert.equal(db.connections.length, 1)
})

test('역조회: payload.message_id가 없는 Fact는 아무것도 하지 않는다', async () => {
  const db = { facts: [commentFact('fact-c1', 'msg-parent')], connections: [] }
  const created = await detectOrphanCommentReplies(fakeSupabase(db), 'corehub', {
    id: 'fact-x',
    fact_type: 'space.seed.created',
    owner_key: 'owner-a',
    payload: {},
  })
  assert.equal(created, 0)
  assert.equal(db.connections.length, 0)
})

test('정방향: 부모가 이미 있으면 댓글 도착 시 연결한다 (기존 동작 유지)', async () => {
  const comment = commentFact('fact-c1', 'msg-parent')
  const db = { facts: [parentFact, comment], connections: [] }
  const connection = await detectCommentReply(fakeSupabase(db), 'corehub', comment)
  assert.ok(connection)
  assert.deepEqual(db.connections[0].fact_ids, ['fact-parent', 'fact-c1'])
})

test('정방향: 부모가 아직 없으면 연결을 만들지 않는다 (역조회가 나중에 만든다)', async () => {
  const comment = commentFact('fact-c1', 'msg-parent')
  const db = { facts: [comment], connections: [] }
  const connection = await detectCommentReply(fakeSupabase(db), 'corehub', comment)
  assert.equal(connection, null)
  assert.equal(db.connections.length, 0)
})
