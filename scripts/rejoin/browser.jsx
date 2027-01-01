import { createRoot } from 'react-dom/client'
import RejoinEmail from './RejoinEmail'

// CI only. Pinned component and stylesheet from newsletter@828ab03.
const token = location.hash.slice(1)
history.replaceState(null, '', '/')
async function post(action, payload) {
  const res = await fetch('/' + action, {
    method: 'POST', headers: {'Content-Type':'application/json'},
    body: JSON.stringify(payload), credentials: 'omit', redirect: 'error'
  })
  const {result} = await res.json()
  if (res.ok || (action === 'confirm' && res.status === 400)) return result
  throw new Error('Request unavailable')
}
createRoot(document.getElementById('root')).render(
  <RejoinEmail sender="Los Angeles Record Club" review={Boolean(token)}
    requestLink={email => post('request', {email})}
    confirmEmail={choice => post('confirm', {...choice, token})} />
)
