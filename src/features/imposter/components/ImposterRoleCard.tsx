import { useState } from 'react'
import { Eye, EyeOff, Lock, ShieldAlert, ShieldCheck, Skull, Sparkles } from 'lucide-react'
import type { ImpMySecret, ImpPlayer } from '../types'
import { formatImpCategory } from '../utils/imposterRules'
import { ImposterCrewIllustration, ImposterVillainIllustration } from './ImposterAgentArtwork'

type Props = {
  secret: ImpMySecret | null
  me: ImpPlayer | null
  revealMode: 'cinematic' | 'compact'
  wordCategoryFallback: string | null
  categoryAllowedForImposter: boolean
}

export default function ImposterRoleCard({
  secret,
  me,
  revealMode,
  wordCategoryFallback,
  categoryAllowedForImposter,
}: Props) {
  const [hidden, setHidden] = useState(false)
  const role = secret?.myRole ?? null
  const isImposter = role === 'imposter'
  const categoryText =
    secret?.wordCategory ?? (categoryAllowedForImposter || !isImposter ? wordCategoryFallback : null)

  if (revealMode === 'cinematic') {
    return (
      <section
        className={`imp-reveal-stage ${
          hidden ? 'masked' : isImposter ? 'imposter' : role === 'crew' ? 'crew' : 'syncing'
        }`}
        aria-label="Secret Role Reveal"
      >
        <div className="imp-folder-tab-row">
          <span className="imp-folder-tab">
            {hidden
              ? 'CARD FLIPPED FACE-DOWN'
              : isImposter
                ? 'SECRET ROLE // IMPOSTER'
                : role === 'crew'
                  ? 'CREWMATE BRIEFING'
                  : 'DEALING ROLE CARDS…'}
          </span>
          <button
            type="button"
            className="imp-peek-toggle"
            onClick={() => setHidden(v => !v)}
          >
            {hidden ? <Eye size={14} /> : <EyeOff size={14} />}
            <span>{hidden ? 'Flip Card Up' : 'Hide Card'}</span>
          </button>
        </div>

        <div className="imp-reveal-body">
          {hidden ? (
            <button
              type="button"
              className="imp-card-back-interactive"
              onClick={() => setHidden(false)}
            >
              <div className="imp-shield-icon-ring">
                <Lock size={28} />
              </div>
              <strong>Card Shielded</strong>
              <small>Tap anywhere on this card to peek at your word.</small>
            </button>
          ) : isImposter ? (
            <>
              <ImposterVillainIllustration />
              <div className="imp-role-banner imposter">SHHH! SECRET VILLAIN</div>
              <h2 className="imp-role-heading imposter">YOU ARE THE IMPOSTER</h2>
              <div className="imp-trickster-card">
                <strong>NO SECRET WORD — BLEND IN!</strong>
                <span>Listen closely to the clues and act like you already know it.</span>
              </div>
              <div className="imp-dossier-chips">
                {categoryText ? (
                  <span className="imp-intel-chip">
                    <Sparkles size={11} /> Category Hint: {formatImpCategory(categoryText)}
                  </span>
                ) : (
                  <span className="imp-intel-chip">No Category Hint</span>
                )}
                {secret?.teammates && secret.teammates.length > 0 && (
                  <span className="imp-intel-chip danger">
                    Partner in Crime: {secret.teammates.map(t => t.displayName).join(', ')}
                  </span>
                )}
              </div>
            </>
          ) : role === 'crew' ? (
            <>
              <ImposterCrewIllustration />
              <div className="imp-role-banner crew">YOU ARE ON THE CREW</div>
              <div className="imp-playing-card crew" onClick={() => setHidden(true)} role="button" tabIndex={0}>
                <span className="imp-playing-card-cat">{formatImpCategory(categoryText)}</span>
                <strong className="imp-secret-word-hero">
                  {secret?.secretWord ? secret.secretWord.toUpperCase() : 'SYNCING…'}
                </strong>
                <small>Tap card to flip face-down anytime</small>
              </div>
              <p className="imp-role-sub">
                Drop a clever clue that proves you hold the word — without giving it away to the Imposter!
              </p>
            </>
          ) : (
            <p className="imp-role-sub">Shuffling deck and dealing secret role cards…</p>
          )}
        </div>
      </section>
    )
  }

  return (
    <section
      className={`imp-intel-ticket ${
        hidden ? 'masked' : isImposter ? 'imposter' : role === 'crew' ? 'crew' : 'syncing'
      }`}
      aria-label="Your Role Card"
    >
      <div className="imp-intel-tab-strip">
        <span className="imp-intel-tab-label">
          {hidden ? (
            <>
              <Lock size={11} /> MY CARD · HIDDEN
            </>
          ) : isImposter ? (
            <>
              <ShieldAlert size={11} /> YOU ARE THE IMPOSTER
            </>
          ) : (
            <>
              <ShieldCheck size={11} /> SECRET WORD · {formatImpCategory(categoryText).toUpperCase()}
            </>
          )}
        </span>
        <div className="imp-briefing-right">
          {me?.isEliminated && (
            <span className="imp-eliminated-chip" title="You are eliminated">
              <Skull size={11} /> OUT
            </span>
          )}
          <button
            type="button"
            className="imp-peek-toggle compact"
            onClick={() => setHidden(v => !v)}
            aria-label={hidden ? 'Reveal role card' : 'Hide role card'}
          >
            {hidden ? <Eye size={13} /> : <EyeOff size={13} />}
            <span>{hidden ? 'Peek' : 'Hide'}</span>
          </button>
        </div>
      </div>

      <div className="imp-intel-main">
        {hidden ? (
          <span className="imp-intel-masked-text">Tap Peek to view your secret card</span>
        ) : isImposter ? (
          <div className="imp-intel-imposter-row">
            <strong>No secret word — fake it till they vote!</strong>
            <span>
              {categoryText ? `Hint: ${formatImpCategory(categoryText)}` : 'Infer theme from clues'}
              {secret?.teammates && secret.teammates.length > 0
                ? ` · Partner: ${secret.teammates.map(t => t.displayName).join(', ')}`
                : ''}
            </span>
          </div>
        ) : role === 'crew' ? (
          <strong className="imp-secret-word-compact">
            {secret?.secretWord ? secret.secretWord.toUpperCase() : 'SYNCING…'}
          </strong>
        ) : (
          <span className="imp-intel-masked-text">Dealing your card…</span>
        )}
      </div>
    </section>
  )
}
