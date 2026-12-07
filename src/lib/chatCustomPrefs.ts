export type ChatThemeId = 'default' | 'berry' | 'sunset' | 'ocean' | 'sage' | 'amber'

export type ChatWallpaperId =
  | 'none'
  | 'cybergrid'
  | 'aurora'
  | 'liquid'
  | 'doodles'
  | 'tokyo'
  | 'eclipse'
  | 'custom'

export type ChatThemeMeta = {
  id: ChatThemeId
  label: string
  swatch: string
}

export type ChatWallpaperMeta = {
  id: Exclude<ChatWallpaperId, 'none' | 'custom'>
  label: string
  src: string
  pairedTheme: ChatThemeId
}

export const CHAT_THEMES: readonly ChatThemeMeta[] = [
  { id: 'default', label: 'Default', swatch: 'linear-gradient(135deg, #6654f5, #8b6cff)' },
  { id: 'berry', label: 'Berry', swatch: 'linear-gradient(135deg, #7c3aed, #db2777)' },
  { id: 'sunset', label: 'Sunset', swatch: 'linear-gradient(135deg, #f97316, #e11d48)' },
  { id: 'ocean', label: 'Ocean', swatch: 'linear-gradient(135deg, #0284c7, #0d9488)' },
  { id: 'sage', label: 'Sage', swatch: 'linear-gradient(135deg, #059669, #10b981)' },
  { id: 'amber', label: 'Noir', swatch: 'linear-gradient(135deg, #334155, #0f172a)' },
] as const

export const CHAT_WALLPAPERS: readonly ChatWallpaperMeta[] = [
  { id: 'cybergrid', label: 'Neon Cyber', src: '/chat-bgs/cybergrid.webp', pairedTheme: 'berry' },
  { id: 'aurora', label: 'Cosmic Aurora', src: '/chat-bgs/aurora.webp', pairedTheme: 'ocean' },
  { id: 'liquid', label: 'Chrome Wave', src: '/chat-bgs/liquid.webp', pairedTheme: 'berry' },
  { id: 'doodles', label: 'Midnight Pop', src: '/chat-bgs/doodles.webp', pairedTheme: 'default' },
  { id: 'tokyo', label: 'Tokyo Rain', src: '/chat-bgs/tokyo.webp', pairedTheme: 'ocean' },
  { id: 'eclipse', label: 'Solar Eclipse', src: '/chat-bgs/eclipse.webp', pairedTheme: 'sunset' },
] as const

const VALID_THEMES = new Set<ChatThemeId>(['default', 'berry', 'sunset', 'ocean', 'sage', 'amber'])
const VALID_WALLPAPERS = new Set<ChatWallpaperId>([
  'none', 'cybergrid', 'aurora', 'liquid', 'doodles', 'tokyo', 'eclipse', 'custom',
])

export function normalizeThemeId(value?: unknown): ChatThemeId {
  return typeof value === 'string' && VALID_THEMES.has(value as ChatThemeId)
    ? (value as ChatThemeId)
    : 'default'
}

export function normalizeWallpaperId(value?: unknown): ChatWallpaperId {
  return typeof value === 'string' && VALID_WALLPAPERS.has(value as ChatWallpaperId)
    ? (value as ChatWallpaperId)
    : 'none'
}

export function normalizeNickname(value?: unknown): string {
  return typeof value === 'string' ? value.trim().slice(0, 36) : ''
}

export function resolvePresetWallpaperUrl(wallpaper: ChatWallpaperId): string | null {
  if (wallpaper === 'none' || wallpaper === 'custom') return null
  const hit = CHAT_WALLPAPERS.find(w => w.id === wallpaper)
  return hit ? hit.src : null
}

/** Prepare a compressed portrait/background File before uploading via db.uploadChatAttachment. */
export async function prepareWallpaperUploadFile(file: File): Promise<File> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please choose an image file.')
  }
  const objectUrl = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image()
      el.onload = () => resolve(el)
      el.onerror = () => reject(new Error('Could not read that image.'))
      el.src = objectUrl
    })
    const maxEdge = 1280
    const scale = Math.min(1, maxEdge / Math.max(img.naturalWidth || 1, img.naturalHeight || 1))
    const width = Math.max(1, Math.round((img.naturalWidth || maxEdge) * scale))
    const height = Math.max(1, Math.round((img.naturalHeight || maxEdge) * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) return file
    ctx.drawImage(img, 0, 0, width, height)

    const blob = await new Promise<Blob | null>(resolve =>
      canvas.toBlob(b => resolve(b), 'image/webp', 0.84),
    )
    if (!blob) return file
    return new File([blob], 'chat-wallpaper.webp', { type: 'image/webp' })
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}
