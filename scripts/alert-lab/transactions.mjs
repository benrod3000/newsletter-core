import { randomBytes, createHmac, timingSafeEqual } from 'node:crypto'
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
async function submit(id, input, failAt = '', context = null) {
  const db = await pool.connect()
  try {
    await db.query('begin')
    const binding = (await db.query('select config from alert_lab.binding where id=$1 for update',[id])).rows[0]?.config
    if (context || binding?.shop.endsWith('.myshopify.com')) {
      if (!context || !binding || context.shop!==binding.shop || context.product!==binding.product || context.form!==binding.form) {
        await db.query('rollback')
        return 'blocked'
      }
      const link = await db.query('select 1 from alert_lab.connection where shop=$1 and installation=$2 and workspace=$3 and active for share',
        [context.shop,binding.installation,binding.workspace])
      if (!link.rowCount) {
        await db.query('rollback')
        return 'blocked'
      }
    }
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

// Lab-only server context. The merchant session is an opaque fixture handle.
// Production must verify Shopify identity, access and Veloce membership.
async function grant(shop, installation, workspace='label', owner=true, seconds=60) {
  const token = crypto.randomUUID()
  await pool.query("insert into alert_lab.grant_fixture values ($1,$2,$3,$4,$5,now()+$6*interval '1 second',false)",
    [token,shop,installation,workspace,owner,seconds])
  return token
}
async function manage(session, action, client=pool) {
  if (!['link','disconnect'].includes(action)) return false
  const operation = action === 'link'
    ? 'insert into alert_lab.connection(shop,installation,workspace) select shop,installation,workspace from authorized on conflict do nothing'
    : 'update alert_lab.connection c set active=false from authorized a where c.shop=a.shop and c.installation=a.installation and c.workspace=a.workspace and c.active'
  const result = await client.query(
    'with authorized as (select * from alert_lab.grant_fixture where session_id=$1 and owner and not revoked and expires>clock_timestamp() for share) '+operation,
    [session])
  return result.rowCount===1
}

const secret = randomBytes(32)
function signature(params) {
  const message = [...new Set(params.keys())].filter(k=>k!=='signature')
    .map(k=>k+'='+params.getAll(k).join(',')).sort().join('')
  return createHmac('sha256',secret).update(message).digest()
}
function proxy(shop, timestamp=Math.floor(Date.now()/1000)) {
  const params = new URLSearchParams({ shop, timestamp:String(timestamp), path_prefix:'/apps/drops', logged_in_customer_id:'' })
  params.set('signature',signature(params).toString('hex'))
  return params
}
// Narrow synthetic proxy query. Signed shop context never grants admin access.
function verifiedShop(params) {
  const sig = params.get('signature') ?? ''
  const time = params.get('timestamp') ?? ''
  const shop = params.get('shop') ?? ''
  if (params.size!==5 || !['signature','shop','timestamp','path_prefix','logged_in_customer_id'].every(k=>params.has(k))
    || !/^[a-f0-9]{64}$/.test(sig) || !/^[0-9]{10}$/.test(time)
    || Math.abs(Date.now()/1000-Number(time))>120 || !/^[a-z0-9-]+\.myshopify\.com$/.test(shop)
    || !timingSafeEqual(signature(params),Buffer.from(sig,'hex'))) return null
  return shop
}
const store = 'westbound.myshopify.com'
const placement = { id:7, product:'tee', form:'form7' }
function storefront(params, selection=placement, payload=body) {
  const shop = verifiedShop(params)
  return shop ? submit(selection.id,payload,'',{shop,product:selection.product,form:selection.form}) : 'blocked'
}

test('invalid, expired, revoked and non-owner sessions cannot link',async()=>{
  assert.equal(await manage(crypto.randomUUID(),'link'),false)
  assert.equal(await manage(await grant(store,'one','label',false),'link'),false)
  assert.equal(await manage(await grant(store,'one','label',true,-60),'link'),false)
  const revoked = await grant(store,'one')
  await pool.query('update alert_lab.grant_fixture set revoked=true where session_id=$1',[revoked])
  assert.equal(await manage(revoked,'link'),false)
})
test('simultaneous competing workspace claims produce one active link',async()=>{
  const shop='other.myshopify.com'
  const a=await grant(shop,'one'), b=await grant(shop,'two','another')
  const results=await Promise.all([manage(a,'link'),manage(b,'link')])
  assert.equal(results.filter(Boolean).length,1)
  assert.equal(await manage(results[0]?b:a,'disconnect'),false)
})
test('only the signed shop and its linked product placement can save',async()=>{
  await seed(7,store)
  assert.equal(await storefront(proxy(store)),'blocked')
  const owner=await grant(store,'one')
  assert.equal(await manage(owner,'link'),true)
  const altered=proxy('other.myshopify.com')
  altered.set('shop',store)
  const repeated=proxy(store)
  repeated.append('shop',store)
  for(const params of [altered,repeated,proxy(store,1700000000),proxy('other.myshopify.com')]) {
    assert.equal(await storefront(params),'blocked')
  }
  for(const wrong of [{product:'vinyl'},{form:'form8'}]) {
    assert.equal(await storefront(proxy(store),{...placement,...wrong}),'blocked')
  }
  assert.deepEqual(await counts(7),{fans:0,attempts:0})
  assert.equal(await storefront(proxy(store)),'save')
  assert.equal(await manage(owner,'disconnect'),true)
  assert.equal(await storefront(proxy(store)),'blocked')
  assert.equal(await manage(owner,'link'),false)
  const next=await grant(store,'two')
  assert.equal(await manage(next,'link'),true)
  assert.equal(await manage(owner,'disconnect'),false)
  assert.equal(await storefront(proxy(store)),'blocked')
  await seed(8,store)
  await pool.query("update alert_lab.binding set config=jsonb_set(config,'{installation}',to_jsonb('two'::text)) where id=8")
  assert.equal(await storefront(proxy(store),{...placement,id:8,form:'form8'}),'save')
  assert.deepEqual(await counts(7),{fans:1,attempts:1})
})

// Synthetic callback context is resolved independently of webhook headers.
// A real adapter must establish the installation generation before revocation.
await pool.query(`create table alert_lab.inbox (
  delivery uuid primary key, shop text not null, installation text not null,
  topic text not null, digest text not null, outcome text not null,
  received_at timestamptz not null default now()
)`)
const webhookKey = randomBytes(32)
const hookShop = 'records.myshopify.com'
const route = { shop:hookShop, shopId:123, installation:'one' }
function event(topic, data, delivery=crypto.randomUUID()) {
  const raw = Buffer.from(JSON.stringify(data))
  return { topic, delivery, raw, mac:createHmac('sha256',webhookKey).update(raw).digest('base64') }
}
async function receive(context, message, inject=false) {
  const {raw,mac,topic,delivery} = message
  const digest = createHmac('sha256',webhookKey).update(raw).digest()
  if (typeof mac!=='string' || !/^[A-Za-z0-9+/]{43}=$/.test(mac) ||
      !timingSafeEqual(digest,Buffer.from(mac,'base64'))) return 'unauthorized'
  let data
  try { data=JSON.parse(raw.toString('utf8')) } catch { return 'invalid' }
  const uninstall = topic==='app/uninstalled'
  if (!uninstall && !['customers/data_request','customers/redact','shop/redact'].includes(topic)) return 'invalid'
  if (!data || (uninstall ? data.id : data.shop_id)!==context.shopId ||
      (uninstall ? data.myshopify_domain : data.shop_domain)!==context.shop) return 'invalid'
  if (topic.startsWith('customers/') && !Number.isSafeInteger(data.customer?.id)) return 'invalid'
  const db=await pool.connect()
  try {
    await db.query('begin')
    const values=[delivery,context.shop,context.installation,topic,digest.toString('hex')]
    const claim=await db.query("insert into alert_lab.inbox(delivery,shop,installation,topic,digest,outcome) values ($1,$2,$3,$4,$5,'review') on conflict do nothing",values)
    let outcome='review'
    if (!claim.rowCount) {
      const match=await db.query('select 1 from alert_lab.inbox where delivery=$1 and shop=$2 and installation=$3 and topic=$4 and digest=$5',values)
      outcome=match.rowCount?'duplicate':'conflict'
    } else if (uninstall) {
      const scope=[context.shop,context.installation]
      const retired=await db.query('update alert_lab.connection set active=false where shop=$1 and installation=$2 and active',scope)
      await db.query('update alert_lab.grant_fixture set revoked=true where shop=$1 and installation=$2',scope)
      outcome=retired.rowCount?'disconnected':'review'
      await db.query('update alert_lab.inbox set outcome=$2 where delivery=$1',[delivery,outcome])
    }
    if (inject) throw Error('injected webhook failure')
    await db.query('commit')
    return outcome
  } catch(error) {
    await db.query('rollback')
    throw error
  } finally { db.release() }
}
const uninstallData={id:123,myshopify_domain:hookShop}
test('invalid signatures, modified bytes and wrong shops leave no receipt',async()=>{
  const msg=event('app/uninstalled',uninstallData)
  assert.equal(await receive(route,{...msg,mac:''}),'unauthorized')
  assert.equal(await receive(route,{...msg,raw:Buffer.concat([msg.raw,Buffer.from(' ')])}),'unauthorized')
  assert.equal(await receive(route,event('app/uninstalled',{...uninstallData,id:456})),'invalid')
  assert.equal((await pool.query('select 1 from alert_lab.inbox')).rowCount,0)
})
test('uninstall rolls back on failure and duplicate deliveries retire one installation once',async()=>{
  await seed(9,hookShop)
  const token=await grant(hookShop,'one')
  assert.equal(await manage(token,'link'),true)
  const send=()=>storefront(proxy(hookShop),{id:9,product:'tee',form:'form9'})
  const msg=event('app/uninstalled',uninstallData)
  await assert.rejects(receive(route,msg,true),/injected/)
  assert.equal(await send(),'save')
  const statuses=await Promise.all(Array.from({length:8},()=>receive(route,msg)))
  assert.equal(statuses.filter(x=>x==='disconnected').length,1)
  assert.equal(statuses.filter(x=>x==='duplicate').length,7)
  assert.equal(await send(),'blocked')
  assert.equal((await pool.query('select revoked from alert_lab.grant_fixture where session_id=$1',[token])).rows[0].revoked,true)
  assert.equal(await receive(route,event('app/uninstalled',{...uninstallData,name:'changed'},msg.delivery)),'conflict')
  const next=await grant(hookShop,'two')
  assert.equal(await manage(next,'link'),true)
  assert.equal(await receive(route,event('app/uninstalled',uninstallData)),'review')
  assert.equal((await pool.query('select installation from alert_lab.connection where shop=$1 and active',[hookShop])).rows[0].installation,'two')
})
test('privacy topics queue review after uninstall without identity guesses or automatic deletion',async()=>{
  for(const topic of ['customers/data_request','customers/redact','shop/redact']) {
    const msg=event(topic,{shop_id:123,shop_domain:hookShop,...(topic.startsWith('customers/')?{customer:{id:45,email}}:{})})
    assert.equal(await receive(route,msg),'review')
    assert.equal(await receive(route,msg),'duplicate')
    const result=await pool.query('select * from alert_lab.inbox where delivery=$1',[msg.delivery])
    assert.equal(result.rowCount,1)
    assert.equal(JSON.stringify(result.rows).includes(email),false)
  }
  assert.deepEqual(await counts(9),{fans:1,attempts:1})
  assert.deepEqual(await counts(1),{fans:1,attempts:1})
})
