import { Capacitor, registerPlugin } from '@capacitor/core'
import { isNativeApp } from './platform'

export type NativeCameraCapture = {
  file: File
  caption: string
  viewOnce: boolean
  attachOnly: boolean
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
}

interface CampusCameraPlugin {
  open(options: { peerName: string }): Promise<CampusCameraResult>
}

const CampusCamera = registerPlugin<CampusCameraPlugin>('CampusCamera')

/** True when the Android native CameraX activity is available. */
export function hasNativeCamera(): boolean {
  return isNativeApp && Capacitor.getPlatform() === 'android'
}

/** Launch native Android CameraX capture + review screen and return a Web File. */
export async function openNativeCamera(peerName: string): Promise<NativeCameraCapture | null> {
  if (!hasNativeCamera()) return null
  const res = await CampusCamera.open({ peerName: peerName || 'Chat' })
  if (!res || res.cancelled || !res.filePath) return null

  const srcUrl = Capacitor.convertFileSrc(res.filePath)
  const response = await fetch(srcUrl)
  if (!response.ok) {
    throw new Error('Could not read captured media from camera cache.')
  }
  const blob = await response.blob()
  const mime = res.mime || blob.type || 'image/jpeg'
  const fallbackExt = mime.startsWith('video/') ? 'mp4' : 'jpg'
  const name = res.name || `campus-snap-${Date.now()}.${fallbackExt}`
  const file = new File([blob], name, { type: mime })

  return {
    file,
    caption: (res.caption ?? '').trim(),
    viewOnce: Boolean(res.viewOnce),
    attachOnly: Boolean(res.attachOnly),
  }
}
