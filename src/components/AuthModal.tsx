import { useEffect, useState, type FormEvent } from 'react'
import { useBodyScrollLock } from '../lib/scrollLock'
import { ArrowLeft, Eye, EyeOff, MailCheck, X } from 'lucide-react'
import { useAuth } from '../lib/auth'

export type AuthMode = 'signin' | 'signup' | 'reset'

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

type PanelProps = {
  mode: AuthMode
  onModeChange: (mode: AuthMode) => void
  /** Compact inline mode used on the landing screen vs full modal copy. */
  variant?: 'modal' | 'landing'
}

/** Shared email/password form used by both WelcomeScreen and AuthModal. */
export function AuthPanel({ mode, onModeChange, variant = 'modal' }: PanelProps) {
  const { signIn, signUp, resetPassword, configured } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [confirmationSent, setConfirmationSent] = useState(false)

  // Clear stale errors if caller switches between Sign in / Sign up / Reset.
  useEffect(() => {
    setError(null)
  }, [mode])

  const submit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (busy) return
    setError(null)
    const trimmedEmail = email.trim()
    if (!EMAIL_RE.test(trimmedEmail)) {
      setError('Enter a valid email address.')
      return
    }
    if (mode === 'signup' && password.length < 8) {
      setError('Password must be at least 8 characters.')
      return
    }
    if (mode !== 'reset' && !password) {
      setError('Enter your password.')
      return
    }

    setBusy(true)
    try {
      if (mode === 'signin') {
        const message = await signIn(trimmedEmail, password)
        if (message) setError(message)
      } else if (mode === 'signup') {
        const result = await signUp(trimmedEmail, password)
        if (result.error) setError(result.error)
        else if (result.needsConfirmation) setConfirmationSent(true)
      } else {
        const message = await resetPassword(trimmedEmail)
        if (message) setError(message)
        else setConfirmationSent(true)
      }
    } finally {
      setBusy(false)
    }
  }

  if (confirmationSent) {
    return (
      <div className="auth-confirmation">
        <div className="auth-success-icon"><MailCheck size={24} /></div>
        <h2>Check your inbox</h2>
        <p className="auth-subtitle">
          {mode === 'reset'
            ? 'We sent a password reset link to your email.'
            : 'Confirm the link we sent to your email, then log in.'}
        </p>
        <button
          type="button"
          className="secondary-button full"
          onClick={() => { setConfirmationSent(false); onModeChange('signin') }}
        >
          <ArrowLeft size={16} /> Back to log in
        </button>
      </div>
    )
  }

  const heading =
    variant === 'landing'
      ? mode === 'signin'
        ? null
        : mode === 'signup'
          ? 'Create your account'
          : 'Reset password'
      : mode === 'signin'
        ? 'Log in to CAMPUS'
        : mode === 'signup'
          ? 'Create your account'
          : 'Reset password'

  return (
    <form className="auth-form" onSubmit={submit} noValidate>
      {heading && <h2 className="auth-heading">{heading}</h2>}
      {mode === 'reset' && (
        <p className="auth-subtitle">Enter your email and we will send a reset link.</p>
      )}

      <div className="auth-fields">
        <label className="auth-field-wrap">
          <span className="sr-only">Email address</span>
          <input
            type="email"
            inputMode="email"
            enterKeyHint={mode === 'reset' ? 'send' : 'next'}
            autoCapitalize="none"
            autoCorrect="off"
            value={email}
            autoComplete="email"
            onChange={event => setEmail(event.target.value)}
            placeholder="Email address"
          />
        </label>

        {mode !== 'reset' && (
          <label className="auth-field-wrap">
            <span className="sr-only">Password</span>
            <span className="input-with-action">
              <input
                type={showPassword ? 'text' : 'password'}
                enterKeyHint="go"
                value={password}
                autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                onChange={event => setPassword(event.target.value)}
                placeholder={mode === 'signup' ? 'Password (8+ characters)' : 'Password'}
              />
              <button
                type="button"
                className="icon-button input-action"
                onClick={() => setShowPassword(value => !value)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
              >
                {showPassword ? <EyeOff size={17} /> : <Eye size={17} />}
              </button>
            </span>
          </label>
        )}
      </div>

      {error && <p className="form-error" role="alert">{error}</p>}

      <button type="submit" className="primary-button full auth-submit" disabled={busy}>
        {busy
          ? 'Please wait…'
          : mode === 'signin'
            ? 'Log in'
            : mode === 'signup'
              ? 'Sign up'
              : 'Send reset link'}
      </button>

      {mode === 'signin' && (
        <button
          type="button"
          className="text-button auth-forgot"
          disabled={busy}
          onClick={() => { setError(null); onModeChange('reset') }}
        >
          Forgot password?
        </button>
      )}

      {mode === 'reset' && (
        <button
          type="button"
          className="text-button auth-forgot"
          disabled={busy}
          onClick={() => { setError(null); onModeChange('signin') }}
        >
          Back to log in
        </button>
      )}

      {!configured && (
        <p className="setup-note">Preview mode: configure Supabase in .env to enable accounts.</p>
      )}
    </form>
  )
}

type Props = {
  mode: AuthMode
  onModeChange: (mode: AuthMode) => void
  onClose: () => void
}

/** Email + password authentication modal, backed by Supabase Auth. */
export default function AuthModal({ mode, onModeChange, onClose }: Props) {
  useBodyScrollLock()
  const { status } = useAuth()

  useEffect(() => {
    if (status === 'onboarding' || status === 'member') onClose()
  }, [status, onClose])

  return (
    <div className="overlay" onMouseDown={event => { if (event.target === event.currentTarget) onClose() }}>
      <section className="auth-modal" role="dialog" aria-modal="true" aria-label="Account authentication">
        <button className="modal-close icon-button" onClick={onClose} aria-label="Close"><X size={20} /></button>
        <div className="auth-modal-brand">
          <span className="brand-mark large">C</span>
        </div>

        <AuthPanel mode={mode} onModeChange={onModeChange} variant="modal" />

        <div className="auth-switch">
          {mode === 'signin' ? (
            <span>
              Don&apos;t have an account?{' '}
              <button type="button" className="text-button" onClick={() => onModeChange('signup')}>
                Sign up
              </button>
            </span>
          ) : (
            <span>
              Have an account?{' '}
              <button type="button" className="text-button" onClick={() => onModeChange('signin')}>
                Log in
              </button>
            </span>
          )}
        </div>
      </section>
    </div>
  )
}
