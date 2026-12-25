import pg from 'pg'
import {test,after} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
const pool=new pg.Pool({host:'127.0.0.1',port:5432,user:'postgres',password:'local-test-only',database:'placement_test'})
after(()=>pool.end())
const tenant=crypto.randomUUID(),member=crypto.randomUUID()
await pool.query(`create role anon;create role authenticated;create role service_role;
create table public.organizations(id uuid primary key default gen_random_uuid(), name text);\ncreate table public.clients(id uuid primary key default gen_random_uuid(),name text,slug text unique,org_id uuid references public.organizations);\ncreate table public.workspace_users(id uuid primary key default gen_random_uuid(),workspace_id uuid,role text,is_active boolean,email text,totp_enabled boolean default false,password_hash text);`)
await pool.query('insert into workspace_users(id,workspace_id,role,is_active,email,totp_enabled) values ($1,$2,$3,true,$4,true)',[member,tenant,'owner','one@example.invalid'])
await pool.query(await readFile('supabase/migrations/20261219002000_wordpress_identity.sql','utf8'))
const payload={member,tenant,subject:'42',email:'One@example.invalid'}
async function run(op,data=payload){
  return (await pool.query('select public.wordpress_identity_action($1,$2) result',[op,data])).rows[0].result
}
test('server-only access and atomic attempt consumption',async()=>{
  for(const role of ['anon','authenticated','service_role']){
    const result=await pool.query("select has_function_privilege($1,'public.wordpress_identity_action(text,jsonb)','execute') as ok",[role])
    assert.equal(result.rows[0].ok,role==='service_role')
  }
  const key={digest:'a'.repeat(64)}
  assert.equal(await run('begin',key),true)
  assert.equal(await run('begin',key),false)
  assert.equal((await Promise.all(Array.from({length:8},()=>run('consume',key)))).filter(Boolean).length,1)
  await run('begin',key)
  await pool.query("update wordpress_private.attempts set expires=now()-interval '1 minute'")
  assert.equal(await run('consume',key),false)
})
test('scopes links, blocks replacement, observes MFA and deactivation',async()=>{
  assert.equal(await run('lookup'),true)
  assert.equal(await run('link',{...payload,tenant:crypto.randomUUID()}),false)
  assert.equal(await run('link',{...payload,email:'other@example.invalid'}),false)
  assert.equal(await run('status'),false)
  assert.equal(await run('link'),true)
  assert.equal(await run('status'),true)
  assert.equal(await run('status',{...payload,tenant:crypto.randomUUID()}),null)
  assert.equal(await run('link',{...payload,subject:'43'}),false)
  assert.equal((await run('lookup')).totp_enabled,true)
  assert.equal(await run('lookup',{...payload,email:'new@example.invalid'}),'unavailable')
  await pool.query('update workspace_users set is_active=false')
  assert.equal((await run('lookup')).is_active,false)
  assert.equal(await run('unlink'),false)
  await pool.query('update workspace_users set is_active=true')
  assert.equal(await run('unlink'),true)
  assert.equal(await run('lookup'),true)
})

test('one signup wins concurrent confirmations, no orphaned workspaces',async()=>{
  const data={subject:'900',email:'new@example.invalid',name:'Sample'}
  const a={...data,digest:'5'.repeat(64)}, b={...data,subject:'901',digest:'6'.repeat(64)}
  assert.equal(await run('signup',a),false)
  for(const entry of [a,b]) assert.equal(await run('begin',entry),true)
  const results=await Promise.all([run('signup',a),run('signup',b),run('signup',a)])
  assert.equal(results.filter(Boolean).length,1)
  for(const entry of [a,b]) assert.equal(await run('signup',entry),false)
  const conflict={...data,email:'ONE@example.invalid',subject:'902',digest:'7'.repeat(64)}
  await run('begin',conflict)
  assert.equal(await run('signup',conflict),false)
  for(const table of ['organizations','clients','wordpress_private.links'])
    assert.equal((await pool.query('select * from '+table)).rowCount,1)
  const user=(await pool.query("select * from workspace_users where email='new@example.invalid'")).rows[0]
  assert.equal(user.role,'owner')
  assert.equal(user.is_active,true)
})
