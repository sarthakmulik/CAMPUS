import { Capacitor, registerPlugin } from '@capacitor/core'
import { isNativeApp } from './platform'

export type NativeCameraOptions = {
  mode?: 'chat' | 'post'
  peerName?: string
  initialMedia?: 'both' | 'photo' | 'video'
}

export type NativeCameraCapture = {
  file: File
  caption: string
  viewOnce: boolean
  attachOnly: boolean
  mediaKind: 'photo' | 'video'
}

type CampusCameraResult = {
  cancelled?: boolean
  filePath?: string
  mime?: string
  name?: string
  size?: number
  caption?: string
  viewOnce?: boolean
  attachOnly?: boolean
  mediaKind?: string
}

interface CampusCameraPlugin {
  open(options: NativeCameraOptions): Promise<CampusCameraResult>
}

const CampusCamera = registerPlugin<CampusCameraPlugin>('CampusCamera')

/** True when the Android native CameraX activity is available. */
export function hasNativeCamera(): boolean {
  return isNativeApp && Capacitor.getPlatform() === 'android'
}

let activeCameraPromise: Promise<NativeCameraCapture | null> | null = null

/** Launch native Android CameraX capture + review screen and return a Web File. */
export async function openNativeCamera(
  options: string | NativeCameraOptions = 'Chat',
): Promise<NativeCameraCapture | null> {
  if (!hasNativeCamera()) return null
  if (activeCameraPromise) return activeCameraPromise
  const opts: NativeCameraOptions = typeof options === 'string'
    ? { mode: 'chat', peerName: options || 'Chat', initialMedia: 'both' }
    : {
        mode: options.mode ?? 'chat',
        peerName: options.peerName ?? (options.mode === 'post' ? 'Campus' : 'Chat'),
        initialMedia: options.initialMedia ?? 'both',
      }

  const run = (async () => {
    const res = await CampusCamera.open(opts)
    if (!res || res.cancelled || !res.filePath) return null

    const srcUrl = Capacitor.convertFileSrc(res.filePath)
    const response = await fetch(srcUrl)
    if (!response.ok) {
      throw new Error('Could not read captured media from camera cache.')
    }
    const blob = await response.blob()
    const mime = res.mime || blob.type || (res.mediaKind === 'video' ? 'video/mp4' : 'image/jpeg')
    const isVideo = res.mediaKind === 'video' || mime.startsWith('video/')
    const fallbackExt = isVideo ? 'mp4' : 'jpg'
    const name = res.name || `campus-snap-${Date.now()}.${fallbackExt}`
    const file = new File([blob], name, { type: mime })

    return {
      file,
      caption: (res.caption ?? '').trim(),
      viewOnce: Boolean(res.viewOnce),
      attachOnly: Boolean(res.attachOnly),
      mediaKind: isVideo ? 'video' : 'photo',
    } as NativeCameraCapture
  })().finally(() => {
    activeCameraPromise = null
  })
  activeCameraPromise = run
  return run
}
