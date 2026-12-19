import pg from 'pg'
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { domainProof } from '../../src/lib/placement-domain.ts'

const pool=new pg.Pool({host:'127.0.0.1',port:5432,user:'postgres',password:'local-test-only',database:'placement_test',statement_timeout:5000})
after(()=>pool.end())
// One fixture row models a locked form, membership and separate approval.
// A real adapter must lock the authoritative membership and form records.
const scope={workspace:'band',form:'tee',placement:'footer',origin:'https://shop.example.invalid'}
await pool.query(`create table approval_lab (
  workspace text, form text, placement text, owner_id text, active boolean default true,
  pending jsonb, approved_origin text, approvals integer default 0,
  primary key(workspace,form,placement)
);
insert into approval_lab(workspace,form,placement,owner_id) values ('band','tee','footer','owner')`)
const where='where workspace=$1 and form=$2 and placement=$3 and owner_id=$4 and active'
const params=(p,actor)=>[p.workspace,p.form,p.placement,actor]
const store={
  async replaceIfOwner(p) {
    return (await pool.query('update approval_lab set pending=$5 '+where,[...params(p,p.actor),p])).rowCount===1
  },
  async currentIfOwner(p,actor) {
    return (await pool.query('select pending from approval_lab '+where,params(p,actor))).rows[0]?.pending
  },
  async consumeAndApproveIfOwner(p) {
    const result=await pool.query(`update approval_lab set pending=null, approved_origin=$6, approvals=approvals+1
      ${where} and pending=$5::jsonb and (pending->>'expires')::bigint>extract(epoch from clock_timestamp())*1000`,
      [...params(p,p.actor),p,p.origin])
    return result.rowCount===1
  },
}
test('eight verification requests reach DNS before competing for one approval',async()=>{
  let count=0
  const barrier=Promise.withResolvers()
  const api=domainProof(store,async()=>{
    if (++count===8) barrier.resolve()
    await barrier.promise
    return [[proof.value]]
  })
  const proof=await api.issue(scope,'owner')
  const outcomes=await Promise.all(Array.from({length:8},()=>api.verify(scope,'owner')))
  assert.equal(outcomes.filter(x=>x==='approved').length,1)
  assert.deepEqual((await pool.query('select approvals,approved_origin,pending from approval_lab')).rows,
    [{approvals:1,approved_origin:scope.origin,pending:null}])
})
test('a replacement or revocation while DNS is pending prevents approval',async()=>{
  for(const action of ['replace','revoke']){
    const api=domainProof(store,async()=>{
      if(action==='replace') await api.issue(scope,'owner')
      else await pool.query('update approval_lab set active=false')
      return [[proof.value]]
    })
    const proof=await api.issue({...scope,origin:'https://other.example.invalid'},'owner')
    assert.equal(await api.verify({...scope,origin:'https://other.example.invalid'},'owner'),'unavailable')
  }
  assert.equal((await pool.query('select approvals from approval_lab')).rows[0].approvals,1)
})
