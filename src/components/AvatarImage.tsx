import { useState, type ReactNode } from 'react'
import { useSignedMediaUrl } from '../lib/signedMedia'

type AvatarImageProps = {
  src?: string | null
  fallback: ReactNode
  alt?: string
  className?: string
  loading?: 'lazy' | 'eager'
}

/**
 * Renders a user/entity avatar photo with automatic signed-URL resolution and
 * automatic graceful fallback to initials/icon whenever the source is missing
 * or fails to load.
 */
export default function AvatarImage({
  src,
  fallback,
  alt = '',
  className,
  loading = 'lazy',
}: AvatarImageProps) {
  const normalized = src?.trim() || null
  const media = useSignedMediaUrl(normalized)
  const [failedUrl, setFailedUrl] = useState<string | null>(null)

  const resolvedUrl = media.ready ? media.url : null
  if (!resolvedUrl || failedUrl === resolvedUrl) {
    return <>{fallback}</>
  }

  return (
    <img
      src={resolvedUrl}
      alt={alt}
      loading={loading}
      decoding="async"
      className={className}
      onError={() => setFailedUrl(resolvedUrl)}
    />
  )
}
