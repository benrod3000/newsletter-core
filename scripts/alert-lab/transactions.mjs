import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { planAlert } from '../../src/lib/storefront-alert.ts'

// Fixed loopback target. No linked database credentials or runtime imports.
const pool = new pg.Pool({ host:'127.0.0.1', port:5432, user:'postgres',
  database:'alert_lab_test', password:'local-test-only', max:16, statement_timeout:10000 })
after(() => pool.end())
await pool.query(await readFile(new URL('fixture.sql', import.meta.url), 'utf8'))
const config = { workspace:'label', shop:'west', installation:'one', product:'tee',
  form:'drop', active:true, cities:['LA','SD'], version:'v1', notice:'Email me about tee drops in my selected cities.' }
const body = { email:' Fan@example.invalid ', attempt:crypto.randomUUID(), cities:['LA'], version:'v1', localAlerts:true }
const email = 'fan@example.invalid'
async function seed(id, shop = 'west') {
  await pool.query('insert into alert_lab.binding values ($1,$2)', [id,{...config,shop,form:'form'+id}])
  await pool.query("insert into alert_lab.permission values ('label',$1,'tee',$2,'clear') on conflict do nothing",[shop,email])
}
async function counts(id) {
  return (await pool.query('select (select count(*)::int from alert_lab.preference where binding=$1) as fans, (select count(*)::int from alert_lab.receipt where binding=$1) as attempts',[id])).rows[0]
}

// Serialize per binding for this experiment. Only synthetic data may use
// plaintext keys. The preliminary decision derives keys and never writes.
async function submit(id, input, failAt = '') {
  const db = await pool.connect()
  try {
    await db.query('begin')
    const binding = (await db.query('select config from alert_lab.binding where id=$1 for update',[id])).rows[0]?.config
    const empty = { alerts:new Map(), attempts:new Map() }
    const probe = planAlert(binding,input,empty,()=>'clear',new Date())
    if (probe.status !== 'save') {
      await db.query('rollback')
      return probe.status
    }
    const { workspace,shop,product,email } = probe.alert
    const permission = await db.query('select state from alert_lab.permission where workspace=$1 and shop=$2 and product=$3 and email=$4 for share',[workspace,shop,product,email])
    const prior = await db.query('select fingerprint from alert_lab.receipt where binding=$1 and attempt=$2',[id,input.attempt])
    const existing = await db.query('select evidence from alert_lab.preference where binding=$1 and email=$2',[id,email])
    if (prior.rowCount) empty.attempts.set(probe.attemptKey,prior.rows[0].fingerprint)
    if (existing.rowCount) empty.alerts.set(probe.subjectKey,existing.rows[0].evidence)
    const result = planAlert(binding,input,empty,()=>permission.rows[0]?.state ?? 'unknown',new Date())
    if (result.status === 'save') {
      await db.query('insert into alert_lab.preference values ($1,$2,$3)',[id,email,result.alert])
      if (failAt === 'preference') throw Error('injected')
    }
    if (['save','duplicate'].includes(result.status)) {
      await db.query('insert into alert_lab.receipt values ($1,$2,$3,$4)',[id,input.attempt,email,result.fingerprint])
      if (failAt === 'receipt') throw Error('injected')
    }
    await db.query('commit')
    return result.status
  } catch (error) {
    await db.query('rollback')
    throw error
  } finally { db.release() }
}

test('twelve parallel requests replay one committed receipt', async () => {
  await seed(1)
  const results = await Promise.all(Array.from({length:12},()=>submit(1,body)))
  assert.equal(results.filter(x=>x==='save').length,1)
  assert.equal(results.filter(x=>x==='replay').length,11)
  assert.deepEqual(await counts(1),{fans:1,attempts:1})
})
test('twelve different attempts share a single preference', async () => {
  await seed(2)
  const results = await Promise.all(Array.from({length:12},()=>submit(2,{...body,attempt:crypto.randomUUID()})))
  assert.equal(results.filter(x=>x==='duplicate').length,11)
  assert.deepEqual(await counts(2),{fans:1,attempts:12})
})
test('conflicting simultaneous city choices cannot overwrite the winner', async () => {
  await seed(3)
  const results = await Promise.all([submit(3,body),submit(3,{...body,cities:['SD']})])
  assert.deepEqual(results.sort(),['conflict','save'])
  assert.deepEqual(await counts(3),{fans:1,attempts:1})
})
for (const [id,stage] of [[4,'preference'],[5,'receipt']]) {
  test('rollback after '+stage+' allows one clean retry',async()=>{
    await seed(id)
    await assert.rejects(submit(id,body,stage),/injected/)
    assert.deepEqual(await counts(id),{fans:0,attempts:0})
    assert.equal(await submit(id,body),'save')
    assert.equal(await submit(id,body),'replay')
  })
}
test('withdrawal committed during signup blocks retries and leaves another shop intact',async()=>{
  await seed(6,'south')
  assert.equal(await submit(6,body),'save')
  const writer = await pool.connect()
  try {
    await writer.query('begin')
    await writer.query("update alert_lab.permission set state='withdrawn' where shop='south'")
    const pending = submit(6,body)
    let waiting = false
    for (let i=0; i<100 && !waiting; i++) {
      waiting = (await writer.query('select exists(select 1 from pg_stat_activity where pg_backend_pid() = any(pg_blocking_pids(pid))) as waiting')).rows[0].waiting
      if (!waiting) await new Promise(resolve=>setTimeout(resolve,10))
    }
    await writer.query('commit')
    assert.equal(waiting,true)
    assert.equal(await pending,'blocked')
  } finally { writer.release(true) }
  assert.equal(await submit(6,{...body,attempt:crypto.randomUUID()}),'blocked')
  assert.equal(await submit(1,body),'replay')
  assert.deepEqual(await counts(6),{fans:1,attempts:1})
})
