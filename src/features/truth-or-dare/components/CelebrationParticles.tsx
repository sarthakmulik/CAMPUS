import { useMemo } from 'react'

type Props = {
  variant?: 'gold' | 'pink' | 'purple' | 'emerald'
}

const PALETTES: Record<NonNullable<Props['variant']>, string[]> = {
  gold: ['#fbbf24', '#f59e0b', '#fde68a', '#ec4899', '#10b981'],
  pink: ['#ec4899', '#f472b6', '#fbbf24', '#f8fafc'],
  purple: ['#8b5cf6', '#a78bfa', '#fbbf24', '#38bdf8'],
  emerald: ['#10b981', '#34d399', '#fbbf24', '#a78bfa'],
}

export default function CelebrationParticles({ variant = 'gold' }: Props) {
  const dots = useMemo(() => {
    const colors = PALETTES[variant]
    return Array.from({ length: 18 }, (_, i) => {
      const left = 6 + ((i * 53) % 88)
      const top = 8 + ((i * 37) % 78)
      const size = 4 + (i % 5) * 1.5
      const delay = (i % 7) * 0.22
      const duration = 2.4 + (i % 4) * 0.55
      return {
        id: i,
        left: `${left}%`,
        top: `${top}%`,
        size,
        color: colors[i % colors.length],
        delay: `${delay}s`,
        duration: `${duration}s`,
      }
    })
  }, [variant])

  return (
    <div className="td-particles" aria-hidden="true">
      {dots.map(dot => (
        <span
          key={dot.id}
          className="td-particle"
          style={{
            left: dot.left,
            top: dot.top,
            width: `${dot.size}px`,
            height: `${dot.size}px`,
            backgroundColor: dot.color,
            animationDelay: dot.delay,
            animationDuration: dot.duration,
          }}
        />
      ))}
    </div>
  )
}
