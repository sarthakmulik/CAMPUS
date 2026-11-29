import { useState } from 'react'
import { AuthPanel, type AuthMode } from './AuthModal'

type Props = {
  onExplore: () => void
  onJoin?: () => void
  configured?: boolean
}

/** Minimal Instagram-style login and sign-up entry screen. */
export default function WelcomeScreen({ onExplore }: Props) {
  const [mode, setMode] = useState<AuthMode>('signin')

  return (
    <main className="welcome-screen">
      <div className="welcome-center">
        <section className="welcome-card" aria-label="Account access">
          <header className="welcome-brand">
            <span className="brand-mark large">C</span>
            <h1 className="welcome-wordmark">CAMPUS</h1>
          </header>

          <AuthPanel mode={mode} onModeChange={setMode} variant="landing" />

          <div className="welcome-divider" aria-hidden="true">
            <span>OR</span>
          </div>

          <button type="button" className="ghost-button full welcome-explore" onClick={onExplore}>
            Continue as guest
          </button>
        </section>

        <section className="welcome-switch-card" aria-label="Switch account mode">
          {mode === 'signin' ? (
            <span>
              Don&apos;t have an account?{' '}
              <button type="button" className="text-button" onClick={() => setMode('signup')}>
                Sign up
              </button>
            </span>
          ) : (
            <span>
              Have an account?{' '}
              <button type="button" className="text-button" onClick={() => setMode('signin')}>
                Log in
              </button>
            </span>
          )}
        </section>

        <footer className="welcome-footer">
          CAMPUS · Your college social network
        </footer>
      </div>
    </main>
  )
}
