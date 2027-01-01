import { useRef, useState } from 'react'
import './RejoinEmail.css'

// Mount per sender and confirmation attempt. The host owns the challenge.
// No credential, address or permission is loaded from browser storage.
export default function RejoinEmail({ sender, review = false, requestLink, confirmEmail }) {
  const [step, setStep] = useState(review ? 'review' : 'request')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const heading = useRef(null)

  function show(next) {
    setError('')
    setStep(next)
    requestAnimationFrame(() => heading.current?.focus())
  }

  async function submit(event) {
    event.preventDefault()
    if (lock.current) return
    const data = new FormData(event.currentTarget)
    const isReview = step === 'review'
    if (isReview && data.get('agree') !== 'yes') return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      if (!isReview) {
        const result = await requestLink(String(data.get('email')).trim())
        if (result !== 'accepted') throw new Error()
        show('inbox')
      } else {
        const result = await confirmEmail({ accepted: true, version: 'email-rejoin-v1' })
        if (result === 'invalid') show('invalid')
        else if (result === 'confirmed') show('done')
        else throw new Error()
      }
    } catch {
      setError(isReview ? 'We couldn’t verify the result. Try again or request a new link.' : 'We couldn’t request a link. Please try again.')
    } finally {
      lock.current = false
      setBusy(false)
    }
  }

  const title = {
    request: 'Get emails again',
    inbox: 'Check your inbox',
    review: 'Ready to rejoin?',
    invalid: 'This link no longer works',
    done: 'You’re back on the list',
    cancel: 'No changes made',
  }[step]
  return <main className="rejoin">
    <div className="rejoin-sender">{sender}</div>
    <h1 tabIndex={-1} ref={heading}>{title}</h1>
    {step === 'request' && <p>Request a link to get emails from {sender} again. You’ll confirm your choice before anything changes.</p>}
    {step === 'review' && <p>This only changes email from {sender}. Text messages and analytics permissions stay as they are.</p>}
    {(step === 'request' || step === 'review') && <form key={step} onSubmit={submit} aria-busy={busy} method="post">
      {step === 'request' ? <label>Email address
        <input type="email" name="email" required autoComplete="email" maxLength={254} readOnly={busy} />
      </label> : <label className="rejoin-check">
        <input type="checkbox" name="agree" value="yes" required disabled={busy} />
        I want to receive marketing emails from this sender again.
      </label>}
      {error && <p role="alert">{error}</p>}
      <button disabled={busy}>{busy ? 'Please wait…' : step === 'review' ? 'Confirm email subscription' : 'Send confirmation link'}</button>
      {step === 'review' && <button type="button" className="secondary" disabled={busy} onClick={() => show(error ? 'request' : 'cancel')}>
        {error ? 'Request a new link' : 'Keep me unsubscribed'}
      </button>}
    </form>}
    {step === 'inbox' && <p>If this address can rejoin, a link will arrive shortly. It expires in 15 minutes. Use the newest link.</p>}
    {step === 'invalid' && <p>The link may have expired, been replaced or already been used. If you still want to rejoin, request a fresh link.</p>}
    {step === 'done' && <p>You’ll receive emails from {sender} again. You can unsubscribe from any email.</p>}
    {step === 'cancel' && <p>You can close this page.</p>}
    {['inbox','invalid'].includes(step) && <button type="button" className="secondary" onClick={() => show('request')}>
      {step === 'inbox' ? 'Try another address' : 'Request a new link'}
    </button>}
  </main>
}
