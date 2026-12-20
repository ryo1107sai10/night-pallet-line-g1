import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import EmbeddedPostgres from 'embedded-postgres'
import { poolFor, tx } from '../dist/core.js'
import { poolLookup } from '../dist/db-session.js'
import { workOnce } from '../dist/jobs.js'
import { dispatchLineWork } from '../dist/line-dispatch.js'
import { assertSchemaCurrent, migrationVersions } from '../dist/schema.js'

const reset = () => Object.assign(new Error('socket reset'), {code:'ECONNRESET'})

test('定期処理中の再接続は失敗した参照だけを繰り返す', async () => {
  for (const failAt of [1,2,0]) {
    const calls = []
    await workOnce({query:async sql => {
      calls.push(sql.includes('calendar_link_request_route') ? 'calendar' : 'channels')
      if (calls.length === failAt) throw reset()
      return {rows:[]}
    }}, {}, {}, {})
    assert.deepEqual(calls, failAt === 1 ? ['calendar','calendar','channels'] :
      failAt === 2 ? ['calendar','channels','channels'] : ['calendar','channels'])
  }
})

test('即時配信の経路照会と稼働確認で切断時に同じ条件で復旧', async () => {
  const queries = []
  const pool = {query:async (sql,args) => {
    queries.push([sql,args])
    if (queries.length%2) throw new Error('Connection terminated unexpectedly')
    return {rows:sql.includes('schema_migration') ? migrationVersions.map(version=>({version})) : []}
  }}
  await dispatchLineWork(pool,{}, {}, {channel:'test',source:'webhook'}, {})
  await assertSchemaCurrent(pool)
  assert.equal(queries.length,4)
  assert.deepEqual(queries[0],queries[1])
  assert.deepEqual(queries[0][1],['test'])
  assert.deepEqual(queries[2],queries[3])
})

test('切断が続けば計2回で停止し、権限・競合・認証・タイムアウトは再試行しない', async () => {
  for (const [code,expected] of [['EPIPE',2],['08006',2],['ECONNRESET',2],['42501',1],['40P01',1],['28P01',1],['57014',1],['23505',1],['ETIMEDOUT',1]]) {
    let count=0
    const pool={query:async()=>{count++;throw Object.assign(new Error('fail '+count),{code})}}
    await assert.rejects(poolLookup(pool,'channels'),{code,message:'fail '+expected})
    assert.equal(count,expected)
  }
})

test('接続時の一時切断は1回まで。業務開始後の外部エラーはロールバックだけ行う', async () => {
  const db=new EventEmitter(), sql=[],released=[]
  db.query=async text=>{sql.push(text)}
  db.release=discard=>released.push(discard)
  let attempts=0,calls=0
  const pool={connect:async()=>{if(++attempts===1)throw reset();return db}}
  await assert.rejects(tx(pool,async()=>{calls++;throw reset()}),{code:'ECONNRESET'})
  assert.equal(attempts,2)
  assert.equal(calls,1)
  assert.deepEqual(sql,['BEGIN','ROLLBACK'])
  assert.deepEqual(released,[false])
  assert.equal(db.listenerCount('error'),0)
})

test('外部処理の応答待ちに切断しても処理を再実行せず破損した接続を破棄', async () => {
  const db=new EventEmitter(), sql=[],released=[]
  db.query=async text=>{sql.push(text)}
  db.release=discard=>released.push(discard)
  let calls=0
  await assert.rejects(tx({connect:async()=>db},async()=>{calls++;db.emit('error',reset())}),{code:'ECONNRESET'})
  assert.equal(calls,1)
  assert.deepEqual(sql,['BEGIN'])
  assert.deepEqual(released,[true])
  assert.equal(db.listenerCount('error'),0)
})

// A local-only TCP relay lets the real pg driver observe a dead pooled socket
// on first use, and separately hides the acknowledgement of a successful COMMIT.
test('実PostgreSQLで待機後の切断・BEGIN失敗・書き込み中断・確定応答喪失を検証', {timeout:45000}, async t => {
  const host='127.0.0.1'
  const probe=createServer().listen(0,host)
  await once(probe,'listening')
  const port=probe.address().port
  await new Promise(resolve=>probe.close(resolve))
  const dir=await mkdtemp(join(tmpdir(),'npl-reconnect-'))
  let pool,started=false
  t.after(async()=>{
    try {
      if(pool) await pool.end()
      if(relay.listening) await new Promise(resolve=>relay.close(resolve))
    } finally {
      if(started) await pg.stop()
      await rm(dir,{recursive:true,force:true})
    }
  })
  const pg=new EmbeddedPostgres({databaseDir:join(dir,'db'),user:'night_owner',password:'owner-test',port,persistent:true,
    authMethod:'scram-sha-256',initdbFlags:['--locale=C','--encoding=UTF8'],postgresFlags:['-h',host,'-c','unix_socket_directories='],onLog:()=>{}})
  let cut,connections=0
  const relay=createServer(socket=>{
    connections++
    const db=connect(port,host)
    const drop=()=>{cut=undefined;socket.resetAndDestroy();db.destroy()}
    socket.on('error',()=>db.destroy()).on('close',()=>db.destroy())
    db.on('error',()=>socket.destroy()).on('close',()=>socket.destroy())
    socket.on('data',data=>{if(cut==='request')drop();else db.write(data)})
    db.on('data',data=>{if(cut==='reply')drop();else socket.write(data)})
  })
  await pg.initialise()
  await pg.start()
  started=true
  relay.listen(0,host)
  await once(relay,'listening')
  pool=poolFor('postgresql://night_owner:owner-test@127.0.0.1:'+relay.address().port+'/postgres')
  await pool.query('CREATE SCHEMA night; CREATE TABLE night.channel_route(id integer); CREATE TABLE night.effects(n integer)')
  assert.equal(connections,1)
  cut='request'
  assert.deepEqual((await poolLookup(pool,'channels')).rows,[])
  assert.equal(connections,2)
  let calls=0
  cut='request'
  await tx(pool,async db=>{
    calls++
    const {rows:[settings]}=await db.query("SELECT current_setting('search_path') AS path,current_setting('timezone') AS tz")
    assert.deepEqual(settings,{path:'night, pg_catalog',tz:'UTC'})
    await db.query('INSERT INTO effects VALUES (1)')
  })
  assert.equal(connections,3)
  assert.equal(calls,1)
  await assert.rejects(tx(pool,async db=>{
    calls++
    await db.query('INSERT INTO effects VALUES (2)')
    cut='request'
    await db.query('SELECT 1')
  }),/terminated|reset|ECONNRESET/i)
  assert.equal(calls,2)
  await assert.rejects(tx(pool,async db=>{
    calls++
    await db.query('INSERT INTO effects VALUES (3)')
    cut='reply'
  }),/terminated|reset|ECONNRESET/i)
  assert.equal(calls,3)
  assert.deepEqual((await pool.query('SELECT n FROM effects ORDER BY n')).rows,[{n:1},{n:3}])
  assert.equal(pool.totalCount,1)
  assert.equal(pool.idleCount,1)
})
