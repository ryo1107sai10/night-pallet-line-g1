import type { Pool, PoolClient, QueryResultRow } from 'pg'

// Only these side-effect-free, standalone lookups may be replayed. In particular,
// do not retry arbitrary SELECTs (functions can write), claims or whole sweeps.
const lookups = {
  schema: 'SELECT version FROM night.schema_migration WHERE version=ANY($1::text[])',
  appRole: `SELECT r.rolsuper OR r.rolbypassrls
    OR pg_has_role(current_user, c.relowner, 'MEMBER') AS privileged
    FROM pg_roles r JOIN pg_class c ON c.oid = to_regclass('night.tenant')
    WHERE r.rolname = current_user`,
  expiredRequests: `SELECT * FROM calendar_link_request_route
    WHERE expires_at<=clock_timestamp() OR attempt_expires_at<=clock_timestamp() LIMIT 50`,
  channels: 'SELECT * FROM channel_route ORDER BY id',
  dispatchRoute: 'SELECT * FROM channel_route WHERE id=$1 AND disconnected_at IS NULL',
  dispatchTenant: 'SELECT tenant_id FROM channel_route WHERE id=$1 AND store_id=$2',
} as const

function disconnect(error: unknown) {
  if (!(error instanceof Error)) return false
  const code = 'code' in error ? error.code : undefined
  if (code) return ['ECONNRESET','EPIPE','ECONNABORTED','08003','08006','57P01','57P02'].includes(String(code))
  return error.message === 'Connection terminated unexpectedly' ||
    error.message === 'Client has encountered a connection error and is not queryable' ||
    error.message === 'Client was closed and is not queryable'
}

// No extra round trip on healthy connections. pg.Pool.query evicts a failed
// client, and begin() explicitly discards its client before the second attempt.
async function onDisconnect<T>(phase: keyof typeof lookups | 'begin', attempt: () => Promise<T>) {
  try { return await attempt() }
  catch (error) {
    if (!disconnect(error)) throw error
    const start = performance.now()
    try {
      const result = await attempt()
      console.info(JSON.stringify({event:'db_reconnect_ok',phase,elapsed_ms:Math.round(performance.now()-start)}))
      return result
    } catch (retryError) {
      console.warn(JSON.stringify({severity:'WARNING',event:'db_reconnect_failed',phase}))
      throw retryError
    }
  }
}

export function poolLookup<Row extends QueryResultRow>(pool: Pool, key: keyof typeof lookups, values?: unknown[]) {
  return onDisconnect(key, () => pool.query<Row>(lookups[key], values))
}

async function begin(pool: Pool) {
  const db = await pool.connect()
  // pg removes its idle error listener at checkout. A socket can also fail
  // between queries while the caller is waiting for an external response.
  let lost: Error | undefined
  const onError = (error: Error) => { lost ??= error }
  db.on('error', onError)
  const release = (discard = false) => {
    db.off('error', onError)
    db.release(discard || !!lost)
  }
  const check = () => { if (lost) throw lost }
  try {
    await db.query('BEGIN')
    check()
    return {db, check, release}
  } catch (error) {
    release(true)
    throw error
  }
}

export async function tx<T>(pool: Pool, run: (db: PoolClient) => Promise<T>) {
  const {db, check, release} = await onDisconnect('begin', () => begin(pool))
  // Once run starts, even a lost COMMIT acknowledgement must never replay
  // application work (LINE, bookings, Google writes).
  let discard = false
  try {
    const result = await run(db)
    check()
    await db.query('COMMIT')
    return result
  } catch (error) {
    try {
      check()
      await db.query('ROLLBACK')
    } catch { discard = true }
    throw error
  } finally {
    release(discard)
  }
}
