import AvatarImage from '../../../components/AvatarImage'

export type AgentTone =
  | 'normal'
  | 'imposter'
  | 'crew'
  | 'eliminated'
  | 'celebrate'
  | 'speaking'

const CHARACTER_CAST = [
  { name: 'Cobalt', body: '#4f46e5', shade: '#312e81', rim: '#818cf8', skin: '#ffdbb8', prop: 'cap' as const },
  { name: 'Coral', body: '#f43f5e', shade: '#881337', rim: '#fda4af', skin: '#f5c396', prop: 'shades' as const },
  { name: 'Mint', body: '#10b981', shade: '#065f46', rim: '#6ee7b7', skin: '#ffe0c4', prop: 'headphones' as const },
  { name: 'Tangerine', body: '#f97316', shade: '#9a3412', rim: '#fdba74', skin: '#f1c27d', prop: 'hoodie' as const },
  { name: 'Bubblegum', body: '#ec4899', shade: '#831843', rim: '#f9a8d4', skin: '#ffdfc0', prop: 'beret' as const },
  { name: 'Sky', body: '#0ea5e9', shade: '#075985', rim: '#7dd3fc', skin: '#e0ac69', prop: 'glasses' as const },
  { name: 'Gold', body: '#eab308', shade: '#854d0e', rim: '#fde047', skin: '#ffdbac', prop: 'scarf' as const },
  { name: 'Grape', body: '#8b5cf6', shade: '#4c1d95', rim: '#c4b5fd', skin: '#c68642', prop: 'bowtie' as const },
  { name: 'Teal', body: '#14b8a6', shade: '#115e59', rim: '#5eead4', skin: '#f5cba7', prop: 'visor' as const },
  { name: 'Crimson', body: '#e11d48', shade: '#881337', rim: '#fb7185', skin: '#f7d5b2', prop: 'beanie' as const },
] as const

export function characterIndexFromId(id: string): number {
  let h = 2166136261
  for (let i = 0; i < id.length; i += 1) {
    h ^= id.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return Math.abs(h) % CHARACTER_CAST.length
}

/** Expressive stylized 2D game character mascot (Asset #3). */
export function ImposterAgentCharacterSvg({
  seed,
  tone = 'normal',
  className = '',
}: {
  seed: string
  tone?: AgentTone
  className?: string
}) {
  const idx = characterIndexFromId(seed || 'campus')
  const char = CHARACTER_CAST[idx]
  const body =
    tone === 'imposter' ? '#e11d48' : tone === 'eliminated' ? '#475569' : char.body
  const shade =
    tone === 'imposter' ? '#881337' : tone === 'eliminated' ? '#1e293b' : char.shade
  const rim =
    tone === 'imposter' ? '#fda4af' : tone === 'crew' ? '#6ee7b7' : tone === 'celebrate' ? '#fde047' : char.rim
  const gradId = `imp-char-${idx}-${tone}`

  return (
    <svg
      viewBox="0 0 72 72"
      fill="none"
      aria-hidden="true"
      className={`imp-agent-svg tone-${tone} ${className}`}
    >
      <defs>
        <linearGradient id={gradId} x1="0" y1="0" x2="72" y2="72" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor={body} />
          <stop offset="100%" stopColor={shade} />
        </linearGradient>
      </defs>

      {/* Rounded Arcade Medallion Plate */}
      <rect width="72" height="72" rx="18" fill={`url(#${gradId})`} />
      <circle cx="36" cy="30" r="23" fill="rgba(255,255,255,0.12)" />

      {/* Character Torso / Varsity Jacket */}
      <path
        d="M14 72C15.5 53 24 47 36 47C48 47 56.5 53 58 72H14Z"
        fill={tone === 'eliminated' ? '#334155' : '#1e1b4b'}
      />
      <path
        d="M22 72C23 58 28 51 36 51C44 51 49 58 50 72"
        fill={tone === 'eliminated' ? '#475569' : body}
      />
      {/* Crisp collar highlight */}
      <path d="M27 49L36 59L45 49" stroke="#ffffff" strokeOpacity="0.7" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />

      {/* Head Silhouette */}
      <rect x="22" y="18" width="28" height="30" rx="14" fill={char.skin} />
      {/* Blush cheeks for lively personality */}
      {tone !== 'eliminated' && (
        <>
          <ellipse cx="26.5" cy="37.5" rx="3" ry="1.8" fill="#fb7185" fillOpacity="0.45" />
          <ellipse cx="45.5" cy="37.5" rx="3" ry="1.8" fill="#fb7185" fillOpacity="0.45" />
        </>
      )}

      {/* Expressive Face State */}
      {tone === 'eliminated' ? (
        <>
          <path d="M26 30L32 36M32 30L26 36" stroke="#1e293b" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M40 30L46 36M46 30L40 36" stroke="#1e293b" strokeWidth="2.4" strokeLinecap="round" />
          <path d="M31 42H41" stroke="#1e293b" strokeWidth="2.2" strokeLinecap="round" />
        </>
      ) : tone === 'imposter' ? (
        <>
          {/* Shifty determined brows + cheeky domino mask */}
          <path d="M23 28L33 31L49 28" stroke="#1e1b4b" strokeWidth="3.5" strokeLinecap="round" />
          <circle cx="29.5" cy="33" r="2.6" fill="#1e1b4b" />
          <circle cx="42.5" cy="33" r="2.6" fill="#1e1b4b" />
          <circle cx="30.2" cy="32.2" r="0.9" fill="#ffffff" />
          <circle cx="43.2" cy="32.2" r="0.9" fill="#ffffff" />
          <path d="M30 40C33 43 39 43 43 39" stroke="#881337" strokeWidth="2.2" strokeLinecap="round" />
        </>
      ) : (
        <>
          <circle cx="29.5" cy="32.5" r="2.7" fill="#1e1b4b" />
          <circle cx="42.5" cy="32.5" r="2.7" fill="#1e1b4b" />
          <circle cx="30.3" cy="31.5" r="1" fill="#ffffff" />
          <circle cx="43.3" cy="31.5" r="1" fill="#ffffff" />
          {tone === 'speaking' ? (
            <ellipse cx="36" cy="40.5" rx="4" ry="3" fill="#be123c" />
          ) : tone === 'celebrate' ? (
            <path d="M29 39C31.5 44 40.5 44 43 39Z" fill="#be123c" />
          ) : (
            <path d="M31 39.5C33.5 42 38.5 42 41 39.5" stroke="#1e1b4b" strokeWidth="2.2" strokeLinecap="round" />
          )}
        </>
      )}

      {/* Character Hats & Accessories */}
      {char.prop === 'cap' && (
        <>
          <path d="M21 24C21 13 51 13 51 24H21Z" fill={shade} />
          <path d="M21 24H55C55 26.5 51 27.5 47 26.5H21V24Z" fill={rim} />
        </>
      )}
      {char.prop === 'beanie' && (
        <>
          <path d="M22 25C22 14 50 14 50 25H22Z" fill={shade} />
          <rect x="20" y="22" width="32" height="5" rx="2.5" fill={rim} />
        </>
      )}
      {char.prop === 'beret' && (
        <>
          <ellipse cx="38" cy="18" rx="17" ry="6" transform="rotate(-10 38 18)" fill={shade} />
          <circle cx="36" cy="12" r="2.5" fill={rim} />
        </>
      )}
      {char.prop === 'headphones' && (
        <>
          <path d="M20 31C20 15 52 15 52 31" stroke="#fde047" strokeWidth="3" strokeLinecap="round" />
          <rect x="17" y="27" width="6" height="11" rx="3" fill="#fde047" stroke="#1e1b4b" strokeWidth="1.2" />
          <rect x="49" y="27" width="6" height="11" rx="3" fill="#fde047" stroke="#1e1b4b" strokeWidth="1.2" />
        </>
      )}
      {char.prop === 'shades' && tone !== 'eliminated' && (
        <g>
          <rect x="23" y="28.5" width="11.5" height="7" rx="3" fill="#0f172a" stroke="#ffffff" strokeWidth="1.2" />
          <rect x="37.5" y="28.5" width="11.5" height="7" rx="3" fill="#0f172a" stroke="#ffffff" strokeWidth="1.2" />
          <line x1="34.5" y1="31.5" x2="37.5" y2="31.5" stroke="#ffffff" strokeWidth="1.4" />
        </g>
      )}
      {char.prop === 'glasses' && tone !== 'eliminated' && (
        <g>
          <circle cx="29.5" cy="32.5" r="5.2" stroke="#1e1b4b" strokeWidth="1.8" />
          <circle cx="42.5" cy="32.5" r="5.2" stroke="#1e1b4b" strokeWidth="1.8" />
          <line x1="34.7" y1="32.5" x2="37.3" y2="32.5" stroke="#1e1b4b" strokeWidth="1.6" />
        </g>
      )}
      {(char.prop === 'hoodie' || char.prop === 'scarf' || char.prop === 'bowtie' || char.prop === 'visor') && (
        <path d="M24 23C27 16 45 16 48 23C43 20 29 20 24 23Z" fill="#1e1b4b" />
      )}
      {char.prop === 'bowtie' && (
        <path d="M29 52L36 55L43 52V58L36 55L29 58V52Z" fill="#fde047" />
      )}
      {char.prop === 'scarf' && (
        <rect x="24" y="46" width="24" height="6" rx="3" fill="#fde047" />
      )}
      {char.prop === 'visor' && tone !== 'eliminated' && (
        <rect x="23" y="28.5" width="26" height="6.5" rx="3.2" fill="rgba(45,212,191,0.45)" stroke="#ffffff" strokeWidth="1.3" />
      )}
    </svg>
  )
}

export function ImposterAgentPortrait({
  userId,
  displayName,
  avatarUrl,
  tone = 'normal',
  className = '',
}: {
  userId: string
  displayName: string
  avatarUrl?: string | null
  tone?: AgentTone
  className?: string
}) {
  const idx = characterIndexFromId(userId || displayName)
  const char = CHARACTER_CAST[idx]
  return (
    <div
      className={`imp-portrait-frame tone-${tone} ${className}`}
      style={{ '--imp-char-color': char.body, '--imp-char-rim': char.rim } as React.CSSProperties}
    >
      <AvatarImage
        src={avatarUrl}
        alt={displayName}
        className={`imp-portrait-img ${tone === 'eliminated' ? 'eliminated' : ''} ${className}`}
        fallback={<ImposterAgentCharacterSvg seed={userId || displayName} tone={tone} className={className} />}
      />
    </div>
  )
}

/** Main Expressive Party Game Logo (Asset #1). */
export function ImposterGameLogo({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`imp-game-logo ${compact ? 'compact' : ''}`}>
      <svg viewBox="0 0 80 80" fill="none" aria-hidden="true" className="imp-logo-mark">
        <defs>
          <linearGradient id="imp-party-grad" x1="8" y1="8" x2="72" y2="72" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor="#fbbf24" />
            <stop offset="50%" stopColor="#f43f5e" />
            <stop offset="100%" stopColor="#6366f1" />
          </linearGradient>
        </defs>
        <rect x="6" y="8" width="68" height="64" rx="22" fill="#231651" stroke="url(#imp-party-grad)" strokeWidth="3.5" />
        {/* Stylized Domino Trickster Mask */}
        <path
          d="M17 42C17 33 24 29 31.5 30.5C35 31.2 38 33.5 40 33.5C42 33.5 45 31.2 48.5 30.5C56 29 63 33 63 42C63 50 55 54 48 51.5C44.5 50.2 42 47.5 40 47.5C38 47.5 35.5 50.2 32 51.5C25 54 17 50 17 42Z"
          fill="#fbbf24"
          stroke="#ffffff"
          strokeWidth="2"
        />
        <ellipse cx="29" cy="41" rx="5.5" ry="4.5" fill="#1e1b4b" />
        <ellipse cx="51" cy="41" rx="5.5" ry="4.5" fill="#1e1b4b" />
        <circle cx="30.5" cy="39.5" r="1.6" fill="#6ee7b7" />
        <circle cx="52.5" cy="39.5" r="1.6" fill="#fda4af" />
        {/* Jaunty Detective Hat Silhouette */}
        <path d="M23 27L31 15H49L57 27H23Z" fill="#4f46e5" stroke="#ffffff" strokeWidth="1.8" strokeLinejoin="round" />
        <rect x="17" y="25" width="46" height="5" rx="2.5" fill="#f43f5e" />
      </svg>

      <div className="imp-logo-type">
        <span className="imp-logo-kicker">CAMPUS PARTY GAME</span>
        <strong className="imp-logo-title">IMPOSTER!</strong>
      </div>
    </div>
  )
}

/** Layered Animated Theatrical Game World Backdrop (Asset #2). */
export function ImposterWorldBackground() {
  return (
    <div className="imp-world-backdrop" aria-hidden="true">
      <svg viewBox="0 0 420 260" preserveAspectRatio="none" className="imp-world-svg">
        <defs>
          <linearGradient id="imp-cone-left" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="rgba(167,139,250,0.28)" />
            <stop offset="100%" stopColor="transparent" />
          </linearGradient>
          <linearGradient id="imp-cone-right" x1="1" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="rgba(251,191,36,0.18)" />
            <stop offset="100%" stopColor="transparent" />
          </linearGradient>
        </defs>
        {/* Warm theatrical stage beams */}
        <polygon points="40,0 130,0 240,260 0,260" fill="url(#imp-cone-left)" />
        <polygon points="290,0 390,0 420,260 190,260" fill="url(#imp-cone-right)" />
        {/* Twinkling party stars */}
        <circle cx="58" cy="34" r="2.2" fill="#fde047" opacity="0.7" />
        <circle cx="164" cy="24" r="1.6" fill="#6ee7b7" opacity="0.65" />
        <circle cx="272" cy="48" r="2.4" fill="#f9a8d4" opacity="0.7" />
        <circle cx="358" cy="26" r="1.8" fill="#7dd3fc" opacity="0.75" />
        <circle cx="110" cy="86" r="1.5" fill="#ffffff" opacity="0.4" />
        <circle cx="322" cy="96" r="1.6" fill="#fde047" opacity="0.5" />
      </svg>
    </div>
  )
}

export const ImposterOperationBackground = ImposterWorldBackground

/** Crewmate Mascot & Secret Word Illustration (Asset #4). */
export function ImposterCrewIllustration() {
  return (
    <svg viewBox="0 0 180 112" fill="none" aria-hidden="true" className="imp-role-artwork crew">
      <ellipse cx="90" cy="60" rx="76" ry="44" fill="rgba(16,185,129,0.22)" />
      {/* Floating sparkling stars */}
      <path d="M26 30L29 37L36 40L29 43L26 50L23 43L16 40L23 37Z" fill="#fde047" />
      <path d="M150 22L152 27L157 29L152 31L150 36L148 31L143 29L148 27Z" fill="#6ee7b7" />
      {/* Cheerful Crew Mascot */}
      <rect x="44" y="20" width="44" height="46" rx="22" fill="#ffdbac" stroke="#065f46" strokeWidth="2.5" />
      <path d="M42 32C42 15 90 15 90 32H42Z" fill="#10b981" stroke="#ffffff" strokeWidth="2" />
      <circle cx="59" cy="42" r="3.5" fill="#1e1b4b" />
      <circle cx="75" cy="42" r="3.5" fill="#1e1b4b" />
      <path d="M60 52C64 56 70 56 74 52" stroke="#065f46" strokeWidth="2.6" strokeLinecap="round" />
      <path d="M35 94C38 72 48 64 66 64C84 64 94 72 97 94H35Z" fill="#059669" stroke="#ffffff" strokeWidth="2.2" />
      {/* Shining Golden Secret Word Playing Card */}
      <g transform="rotate(7 125 60)">
        <rect x="98" y="26" width="52" height="68" rx="12" fill="#fffdf7" stroke="#fbbf24" strokeWidth="3.5" />
        <path d="M114 48H134M114 58H138M114 68H126" stroke="#1e1b4b" strokeWidth="3" strokeLinecap="round" />
        <circle cx="124" cy="37" r="4.5" fill="#10b981" />
      </g>
    </svg>
  )
}

/** Dramatic Imposter Villain Illustration (Asset #5). */
export function ImposterVillainIllustration() {
  return (
    <svg viewBox="0 0 180 112" fill="none" aria-hidden="true" className="imp-role-artwork imposter">
      <ellipse cx="90" cy="60" rx="76" ry="44" fill="rgba(244,63,94,0.28)" />
      {/* Dramatic velvet curtain scallops */}
      <path d="M12 10H168V26C148 34 130 20 110 26C90 32 70 20 50 26C30 32 12 20 12 20V10Z" fill="#881337" />
      {/* Mischievous Trickster Mascot */}
      <path d="M48 98C51 73 65 64 90 64C115 64 129 73 132 98H48Z" fill="#4c0519" stroke="#fda4af" strokeWidth="2.2" />
      <rect x="64" y="22" width="52" height="50" rx="24" fill="#ffe0c4" stroke="#881337" strokeWidth="2.5" />
      {/* Sharp domino mask + glowing cheeky grin */}
      <path
        d="M59 42C60 34 71 32 79 34C85 35.5 88 37 90 37C92 37 95 35.5 101 34C109 32 120 34 121 42C120 50 109 52 101 49C96 47.5 93 45 90 45C87 45 84 47.5 79 49C71 52 60 50 59 42Z"
        fill="#1e1b4b"
        stroke="#fb7185"
        strokeWidth="2"
      />
      <circle cx="77" cy="41.5" r="3" fill="#fda4af" />
      <circle cx="103" cy="41.5" r="3" fill="#fda4af" />
      <path d="M80 57C86 61 95 61 101 56" stroke="#881337" strokeWidth="2.8" strokeLinecap="round" />
      {/* Hush finger up */}
      <rect x="87" y="54" width="6.5" height="22" rx="3.2" fill="#ffe0c4" stroke="#881337" strokeWidth="1.8" />
    </svg>
  )
}

export function ImposterRoleArtwork({ role }: { role: 'crew' | 'imposter' | 'unknown' }) {
  if (role === 'imposter') return <ImposterVillainIllustration />
  return <ImposterCrewIllustration />
}

/** Round-Start Spotlight Mic Illustration (Asset #6). */
export function ImposterRoundStartIllustration() {
  return (
    <svg viewBox="0 0 88 58" fill="none" aria-hidden="true" className="imp-scene-svg">
      <circle cx="44" cy="29" r="24" fill="rgba(251,191,36,0.2)" />
      <path d="M24 32L56 17V41L24 32Z" fill="#fbbf24" stroke="#ffffff" strokeWidth="2" strokeLinejoin="round" />
      <rect x="20" y="28" width="8" height="16" rx="4" fill="#4f46e5" stroke="#ffffff" strokeWidth="1.6" />
      <path d="M62 21L70 17M64 29H74M62 37L70 41" stroke="#6ee7b7" strokeWidth="2.5" strokeLinecap="round" />
    </svg>
  )
}

/** Secret Ballot Box Illustration (Asset #7). */
export function ImposterVotingIllustration() {
  return (
    <svg viewBox="0 0 88 58" fill="none" aria-hidden="true" className="imp-scene-svg">
      <rect x="20" y="20" width="48" height="32" rx="9" fill="#312e81" stroke="#fbbf24" strokeWidth="2.4" />
      <rect x="30" y="25" width="28" height="5" rx="2.5" fill="#0f172a" />
      <path d="M37 8H55L52 27H34L37 8Z" fill="#fffdf7" stroke="#f43f5e" strokeWidth="2.2" strokeLinejoin="round" />
      <path d="M40 16L43 19L49 13" stroke="#10b981" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

/** Victory Trophy + Stars Illustration (Asset #9). */
export function ImposterVictoryIllustration() {
  return (
    <svg viewBox="0 0 132 82" fill="none" aria-hidden="true" className="imp-scene-svg trophy">
      <ellipse cx="66" cy="42" rx="58" ry="34" fill="rgba(16,185,129,0.22)" />
      <path d="M42 18H90V36C90 50 79 59 66 59C53 59 42 50 42 36V18Z" fill="#fbbf24" stroke="#ffffff" strokeWidth="2.4" />
      <path d="M42 24H31C31 35 35 42 42 43M90 24H101C101 35 97 42 90 43" stroke="#fde047" strokeWidth="3" strokeLinecap="round" />
      <rect x="61" y="58" width="10" height="10" fill="#f59e0b" />
      <rect x="49" y="67" width="34" height="7" rx="3.5" fill="#10b981" stroke="#ffffff" strokeWidth="1.6" />
      <circle cx="25" cy="20" r="3" fill="#6ee7b7" />
      <circle cx="108" cy="22" r="3.5" fill="#f9a8d4" />
      <circle cx="102" cy="56" r="2.5" fill="#fde047" />
    </svg>
  )
}

/** Defeat Trickster Escape Illustration (Asset #10). */
export function ImposterDefeatIllustration() {
  return (
    <svg viewBox="0 0 132 82" fill="none" aria-hidden="true" className="imp-scene-svg">
      <ellipse cx="66" cy="42" rx="58" ry="34" fill="rgba(244,63,94,0.24)" />
      <polygon points="66,10 99,27 99,57 66,74 33,57 33,27" fill="#4c0519" stroke="#fb7185" strokeWidth="2.5" />
      <path d="M48 35L60 40L50 45Z" fill="#fda4af" />
      <path d="M84 35L72 40L82 45Z" fill="#fda4af" />
      <path d="M52 54C59 60 73 60 80 54" stroke="#fde047" strokeWidth="2.8" strokeLinecap="round" />
    </svg>
  )
}

/** XP Coin Star Crest (Asset #11). */
export function ImposterXpRewardBadge({ xp }: { xp: number }) {
  return (
    <span className="imp-xp-crest">
      <svg viewBox="0 0 28 28" fill="none" aria-hidden="true" className="imp-xp-coin">
        <circle cx="14" cy="14" r="12" fill="#fbbf24" stroke="#ffffff" strokeWidth="1.8" />
        <path
          d="M14 6.5L16.3 11.2L21.4 11.9L17.7 15.5L18.6 20.6L14 18.2L9.4 20.6L10.3 15.5L6.6 11.9L11.7 11.2Z"
          fill="#fffbeb"
        />
      </svg>
      <strong>+{xp} CAMPUS XP</strong>
    </span>
  )
}

/** Empty Party Stage Illustration (Asset #12). */
export function ImposterEmptyLobbyIllustration() {
  return (
    <svg viewBox="0 0 140 68" fill="none" aria-hidden="true" className="imp-empty-stage-svg">
      <ellipse cx="70" cy="56" rx="56" ry="8" fill="rgba(129,140,248,0.18)" />
      <rect x="26" y="34" width="22" height="18" rx="6" fill="#312e81" stroke="#818cf8" strokeWidth="1.8" />
      <rect x="59" y="28" width="22" height="24" rx="6" fill="#4338ca" stroke="#fbbf24" strokeWidth="1.8" />
      <rect x="92" y="34" width="22" height="18" rx="6" fill="#312e81" stroke="#818cf8" strokeWidth="1.8" />
      <path d="M52 8L88 8L79 28H61L52 8Z" fill="rgba(251,191,36,0.18)" />
    </svg>
  )
}

/** Elimination / Breach / Results Scene Wrapper (Asset #8 + wrapper). */
export function ImposterSceneArtwork({
  scene,
}: {
  scene: 'tribunal-caught' | 'tribunal-miss' | 'tribunal-tie' | 'breach' | 'victory' | 'defeat' | 'aborted'
}) {
  if (scene === 'victory') return <ImposterVictoryIllustration />
  if (scene === 'defeat') return <ImposterDefeatIllustration />
  if (scene === 'breach') {
    return (
      <svg viewBox="0 0 120 72" fill="none" aria-hidden="true" className="imp-scene-svg">
        <rect x="24" y="10" width="72" height="52" rx="14" fill="#3b0764" stroke="#fbbf24" strokeWidth="2.4" />
        <path d="M40 28H80M40 39H62" stroke="#fde68a" strokeWidth="2.8" strokeLinecap="round" />
        <circle cx="80" cy="45" r="10" fill="#e11d48" stroke="#ffffff" strokeWidth="1.8" />
        <path d="M80 41V45L83 47" stroke="#ffffff" strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    )
  }
  if (scene === 'tribunal-caught') {
    return (
      <svg viewBox="0 0 112 68" fill="none" aria-hidden="true" className="imp-scene-svg">
        <circle cx="56" cy="34" r="28" fill="rgba(16,185,129,0.22)" stroke="#10b981" strokeWidth="2.6" />
        <path d="M43 34L52 43L71 24" stroke="#6ee7b7" strokeWidth="4" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    )
  }
  if (scene === 'tribunal-miss') {
    return (
      <svg viewBox="0 0 112 68" fill="none" aria-hidden="true" className="imp-scene-svg">
        <circle cx="56" cy="34" r="28" fill="rgba(244,63,94,0.22)" stroke="#fb7185" strokeWidth="2.6" />
        <path d="M45 23L67 45M67 23L45 45" stroke="#fda4af" strokeWidth="4" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg viewBox="0 0 112 68" fill="none" aria-hidden="true" className="imp-scene-svg">
      <polygon points="56,8 90,56 22,56" fill="rgba(251,191,36,0.2)" stroke="#fbbf24" strokeWidth="2.6" strokeLinejoin="round" />
      <path d="M56 25V40M56 47V49" stroke="#fffbeb" strokeWidth="3.2" strokeLinecap="round" />
    </svg>
  )
}
