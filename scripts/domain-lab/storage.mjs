import pg from 'pg'
import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
const pool=new pg.Pool({host:'127.0.0.1',port:5432,user:'postgres',password:'local-test-only',database:'placement_test'})
after(()=>pool.end())
const ws=crypto.randomUUID(),form=crypto.randomUUID(),actor=crypto.randomUUID()
await pool.query(`create role anon;create role authenticated;create role service_role;
create table public.widgets(id uuid primary key,workspace_id uuid);
create table public.workspace_users(id uuid primary key,workspace_id uuid,role text,is_active boolean);
insert into public.widgets values ('${form}','${ws}');
insert into public.workspace_users values ('${actor}','${ws}','owner',true);`)
await pool.query(await readFile('supabase/migrations/20261219001000_placement_approval.sql','utf8'))
const proof={workspace:ws,form,placement:form,actor,origin:'https://band.example.invalid',value:'veloce-site='+'a'.repeat(64),expires:Date.now()+900000}
async function call(op,p=proof,user=actor){
  return (await pool.query('select public.placement_action($1,$2,$3,$4,$5) as result',[op,ws,form,user,p])).rows[0].result
}
test('actual migration enforces owner, one-time consumption, renewal and revoke',async()=>{
  for(const role of ['anon','authenticated','service_role']){
    const result=await pool.query("select has_function_privilege($1,'public.placement_action(text,uuid,uuid,uuid,jsonb)','execute') as ok",[role])
    assert.equal(result.rows[0].ok,role==='service_role')
  }
  assert.equal(await call('issue',proof,crypto.randomUUID()),null)
  assert.equal(await call('issue'),true)
  assert.equal(await call('read'),null)
  await pool.query("update workspace_users set role='editor'")
  assert.equal(await call('approve'),null)
  await pool.query("update workspace_users set role='owner'")
  const outcomes=await Promise.all(Array.from({length:8},()=>call('approve')))
  assert.equal(outcomes.filter(Boolean).length,1)
  const approved={enabled:true,id:form,origin:proof.origin}
  assert.deepEqual(await call('read'),approved)
  const next={...proof,origin:'https://another.example.invalid',value:'veloce-site='+'b'.repeat(64)}
  assert.equal(await call('issue',next),true)
  assert.deepEqual(await call('read'),approved)
  assert.equal(await call('approve'),false)
  assert.deepEqual(await call('current'),next)
  assert.equal(await call('cancel',proof),false)
  assert.equal(await call('cancel',next),true)
  assert.equal(await call('current'),null)
  assert.deepEqual(await call('read'),approved)
  assert.equal(await call('approve',next),false)
  assert.equal(await call('issue',next),true)
  assert.equal(await call('revoke'),true)
  assert.equal(await call('approve',next),false)
  assert.equal(await call('read'),null)
})
