import { createServer } from 'node:http'
import { execFileSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import { build } from 'esbuild'
import { pathToFileURL } from 'node:url'
import { rejoinAction } from '../../src/lib/rejoin-action.ts'

const [, , container, deps] = process.argv
assert(process.env.GITHUB_ACTIONS === 'true' && /^supabase_db_[\w-]+$/.test(container))
const { chromium } = await import(pathToFileURL(deps + '/node_modules/playwright-core/index.mjs'))
const ws = "'f0000000-0000-4000-8000-000000000002'"
const address = 'after-rotation@example.invalid'
const inbox = []
const recipients = new Map()
function sql(query) {
  return execFileSync('docker', ['exec','-i',container,'psql','-XqAt','-U','postgres','-d','postgres','-v','ON_ERROR_STOP=1'],
    { input: 'SET ROLE service_role; ' + query, encoding:'utf8', timeout:10000 }).trim()
}
const blocked = () => assert.equal(sql("SELECT ci_optout.try_import(" + ws + ",'after-rotation@example.invalid');"), 'blocked')
const bundle = await build({ entryPoints:['scripts/rejoin/browser.jsx'], bundle:true, jsx:'automatic',
  outfile:'app.js', write:false, minify:true, define:{'process.env.NODE_ENV':'"production"'} })
const assets = new Map(bundle.outputFiles.map(file => ['/' + file.path.split('/').pop(), file.text]))
let origin
let throttle = false
const server = createServer(async (req,res) => {
  res.setHeader('Cache-Control','no-store')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('Content-Security-Policy',"default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'")
  if (req.url === '/') {
    res.setHeader('Content-Type','text/html; charset=utf-8')
    return res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Rejoin</title><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script></html>')
  }
  if (assets.has(req.url)) {
    res.setHeader('Content-Type',req.url.endsWith('.css')?'text/css':'application/javascript')
    return res.end(assets.get(req.url))
  }
  if (!['/request','/confirm'].includes(req.url)) return res.writeHead(404).end()
  let body = ''
  for await (const chunk of req) body += chunk
  const request = new Request(origin + req.url, {method:req.method, headers:req.headers, body:body || undefined})
  const result = await rejoinAction(request,req.url.slice(1),{
    origin, allow: async () => !throttle,
    async request(email) {
      // Allow only fixed synthetic addresses. No mail transport is loaded.
      assert([address,'unknown@example.invalid'].includes(email))
      const token = sql("SELECT ci_optout.request_email(" + ws + ",'" + email + "');")
      if (token) {
        recipients.set(token, email)
        inbox.push(origin + '/#' + token)
      }
    },
    async confirm(token) {
      assert(/^[0-9a-f-]{36}$/.test(token))
      const email = recipients.get(token)
      if (!email) return false
      return sql("SELECT ci_optout.confirm_email(" + ws + ",'" + email + "','" + token + "',true);") === 't'
    }
  })
  res.writeHead(result.status,Object.fromEntries(result.headers))
  res.end(await result.text())
})
await new Promise(resolve => server.listen(0,'127.0.0.1',resolve))
origin = 'http://127.0.0.1:' + server.address().port
const browser = await chromium.launch({executablePath:process.env.CHROME_BIN,args:['--no-sandbox']})
try {
  const page = await browser.newPage({viewport:{width:375,height:820}})
  page.setDefaultTimeout(5000)
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  const button = name => page.getByRole('button',{name,exact:true}).click()
  const heading = name => page.getByRole('heading',{name,exact:true}).waitFor()
  async function request(email) {
    await page.goto(origin)
    await page.getByLabel('Email address').fill(email)
    await button('Send confirmation link')
    await heading('Check your inbox')
    return page.locator('main').innerText()
  }
  async function open(link) {
    await page.goto('about:blank')
    await page.goto(link)
    await heading('Ready to rejoin?')
    assert.equal(new URL(page.url()).hash,'')
  }
  async function submit() {
    await page.getByRole('checkbox').check()
    await button('Confirm email subscription')
  }
  blocked()
  const neutral = await request('unknown@example.invalid')
  assert.equal(inbox.length,0)
  assert.equal(await request(address),neutral)
  assert.equal(inbox.length,1)
  await open(inbox[0])
  await button('Keep me unsubscribed')
  await heading('No changes made')
  blocked()
  await request(address)
  assert.equal(inbox.length,2)
  await open(inbox[0])
  await submit()
  await heading('This link no longer works')
  blocked()
  const proof = new URL(inbox[1]).hash.slice(1)
  const post = (from, accepted) => fetch(origin+'/confirm', {
    method:'POST',headers:{origin:from,'Content-Type':'application/json'},
    body:JSON.stringify({token:proof,accepted,version:'email-rejoin-v1'})
  })
  assert.equal((await fetch(origin+'/confirm')).status,405)
  assert.equal((await post('https://other.invalid',true)).status,403)
  assert.equal((await post(origin,false)).status,400)
  await open(inbox[1])
  blocked()
  throttle = true
  await submit()
  await page.getByRole('alert').waitFor()
  blocked()
  throttle = false
  await button('Confirm email subscription')
  await heading('You’re back on the list')
  await open(inbox[1])
  await submit()
  await heading('This link no longer works')
  assert.equal(sql("SELECT count(*) FROM public.subscribers WHERE workspace_id=" + ws +
    " AND email='after-rotation@example.invalid' AND confirmed AND NOT suppressed AND consent_email_marketing AND NOT consent_analytics_tracking AND sms_consent IS FALSE AND consent_version='email-rejoin-v1';"),'1')
  console.log('Browser to PostgreSQL rejoin passed: neutral response, cancel, rotation, throttle, confirmation and replay')
} finally {
  await browser.close()
  server.close()
}
