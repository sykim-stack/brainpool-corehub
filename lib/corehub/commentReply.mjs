// 댓글 Fact(space.comment.created)와 부모 글 Fact 사이의
// message.comment.reply Connection 탐지.
//
// 정방향: 댓글 Fact가 도착하면 payload.relations.parent_id로 부모 Fact를 찾는다.
// 역방향: 부모가 될 수 있는 Fact(payload.message_id 보유)가 도착하면,
//         먼저 도착해 부모를 못 찾았던 댓글 Fact들을 relations.parent_id로
//         역조회해 연결한다. 이게 없으면 댓글→부모 순서로 도착한 경우
//         Connection이 영영 유실된다.
//
// owner 범위: 기존 정방향과 동일하게 부모 조회에 owner 필터를 걸지 않고,
// Connection의 owner_key는 댓글 Fact의 owner_key를 쓴다.

export const COMMENT_FACT_TYPE = 'space.comment.created'
export const COMMENT_CONNECTION_TYPE = 'message.comment.reply'

// 같은 connection_type + 같은 fact_ids 집합의 Connection이 이미 있으면 중복 생성하지 않는다.
export const connectionExists = async (supabase, schema, connectionType, factIds) => {
  const wanted = [...factIds].sort().join(',')
  const { data: existing } = await supabase
    .schema(schema)
    .from('connections')
    .select('id, fact_ids')
    .eq('connection_type', connectionType)
    .contains('fact_ids', factIds)
    .limit(20)
  return (existing || []).some(
    (c) => [...(c.fact_ids || [])].sort().join(',') === wanted
  )
}

export const createConnection = async (
  supabase,
  schema,
  { connection_type, fact_ids, owner_key, house_id }
) => {
  if (await connectionExists(supabase, schema, connection_type, fact_ids)) {
    console.log(`[corehub/connection] duplicate skipped type=${connection_type}`)
    return null
  }
  const { data: connection, error } = await supabase
    .schema(schema)
    .from('connections')
    .insert({ connection_type, fact_ids, owner_key, house_id: house_id || null })
    .select()
    .single()
  if (error) {
    console.error('[corehub/connection] insert failed', error.message)
    return null
  }
  return connection
}

const createCommentReplyConnection = async (supabase, schema, parentFact, commentFact) => {
  const connection = await createConnection(supabase, schema, {
    connection_type: COMMENT_CONNECTION_TYPE,
    fact_ids: [parentFact.id, commentFact.id],
    owner_key: commentFact.owner_key,
    house_id: commentFact.house_id || parentFact.house_id || null,
  })
  if (connection) {
    console.log('[corehub/connection] type=message.comment.reply')
  }
  return connection
}

// 정방향: 댓글 Fact의 relations.parent_id를 실제 연결 조건으로 사용한다.
// 부모 Fact를 payload.message_id로 찾고, 없으면 만들지 않고 로그만 남긴다.
// (부모가 나중에 도착하면 역방향 탐지가 연결을 만든다.)
export const detectCommentReply = async (supabase, schema, newFact) => {
  if (newFact.fact_type !== COMMENT_FACT_TYPE) return null
  const parentId = newFact.payload?.relations?.parent_id
  if (!parentId) {
    console.log('[corehub/connection] comment fact without parent_id, skipped')
    return null
  }
  const { data: parentFact } = await supabase
    .schema(schema)
    .from('facts')
    .select('id, owner_key, house_id')
    .contains('payload', { message_id: parentId })
    .order('occurred_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  if (!parentFact || parentFact.id === newFact.id) {
    console.log(`[corehub/connection] parent fact not found parent_id=${parentId}`)
    return null
  }
  return createCommentReplyConnection(supabase, schema, parentFact, newFact)
}

// 역방향: 부모가 될 수 있는 Fact가 도착하면, 먼저 저장된 댓글 Fact 중
// relations.parent_id가 이 Fact의 payload.message_id와 같은 것들을 찾아
// 각각 Connection을 만든다. 중복은 createConnection의 가드가 막는다.
export const detectOrphanCommentReplies = async (supabase, schema, parentFact) => {
  const messageId = parentFact.payload?.message_id
  if (!messageId) return 0
  const { data: commentFacts, error } = await supabase
    .schema(schema)
    .from('facts')
    .select('id, owner_key, house_id')
    .eq('fact_type', COMMENT_FACT_TYPE)
    .contains('payload', { relations: { parent_id: messageId } })
    .neq('id', parentFact.id)
    .order('occurred_at', { ascending: true })
    .limit(200)
  if (error) {
    console.error('[corehub/connection] orphan comment lookup failed', error.message)
    return 0
  }
  let created = 0
  for (const commentFact of commentFacts || []) {
    const connection = await createCommentReplyConnection(
      supabase,
      schema,
      parentFact,
      commentFact
    )
    if (connection) created += 1
  }
  if (created > 0) {
    console.log(
      `[corehub/connection] reverse lookup created=${created} message_id=${messageId}`
    )
  }
  return created
}
