import {
  ConnectionQuality,
  ConnectionState,
  type LocalTrackPublication,
  type LocalVideoTrack,
  type Participant,
  type RemoteParticipant,
  Room,
  RoomEvent,
  Track,
  VideoPresets,
} from 'livekit-client'
import {
  type CallMediaSnapshot,
  type CallRemoteMediaParticipant,
  createEmptyMediaSnapshot,
} from '../types'
export { createEmptyMediaSnapshot }

function mapConnectionQuality(q: ConnectionQuality | undefined): 'unknown' | 'poor' | 'good' | 'excellent' {
  if (q === ConnectionQuality.Excellent) return 'excellent'
  if (q === ConnectionQuality.Good) return 'good'
  if (q === ConnectionQuality.Poor || q === ConnectionQuality.Lost) return 'poor'
  return 'unknown'
}

function mapConnectionState(s: ConnectionState): CallMediaSnapshot['connectionState'] {
  if (s === ConnectionState.Connected) return 'connected'
  if (s === ConnectionState.Connecting) return 'connecting'
  if (s === ConnectionState.Reconnecting || s === ConnectionState.SignalReconnecting) return 'reconnecting'
  return 'disconnected'
}

function parseUserIdFromMetadata(metadata: string | undefined): string | null {
  if (!metadata) return null
  try {
    const parsed = JSON.parse(metadata) as { user_id?: unknown }
    return typeof parsed.user_id === 'string' ? parsed.user_id : null
  } catch {
    return null
  }
}

export type LiveKitEngineListener = (snapshot: CallMediaSnapshot) => void

export type LiveKitWebEngineDeps = {
  createRoom?: () => Room
  onDisconnected?: (reason?: string) => void
}

/**
 * Web & Android WebView media engine powered by `livekit-client`.
 * Encapsulates hardware permissions, adaptive simulcast, camera flipping,
 * audio-unlock recovery, and strict track teardown on disconnect.
 */
export class LiveKitWebEngine {
  private room: Room | null = null
  private listener: LiveKitEngineListener | null = null
  private snapshot: CallMediaSnapshot = createEmptyMediaSnapshot()
  private reconnectCount = 0
  private readonly createRoom: () => Room
  private readonly onDisconnectedCb?: (reason?: string) => void

  constructor(deps: LiveKitWebEngineDeps = {}) {
    this.createRoom = deps.createRoom ?? (() =>
      new Room({
        adaptiveStream: true,
        dynacast: true,
        stopLocalTrackOnUnpublish: true,
        videoCaptureDefaults: {
          resolution: VideoPresets.h720.resolution,
          facingMode: 'user',
        },
        publishDefaults: {
          simulcast: true,
          videoSimulcastLayers: [VideoPresets.h180, VideoPresets.h360],
        },
      }))
    this.onDisconnectedCb = deps.onDisconnected
  }

  subscribe(listener: LiveKitEngineListener): () => void {
    this.listener = listener
    listener(this.snapshot)
    return () => {
      if (this.listener === listener) this.listener = null
    }
  }

  getSnapshot(): CallMediaSnapshot {
    return this.snapshot
  }

  getReconnectCount(): number {
    return this.reconnectCount
  }

  private emit(partial?: Partial<CallMediaSnapshot>) {
    if (partial) {
      this.snapshot = { ...this.snapshot, ...partial }
    }
    this.listener?.(this.snapshot)
  }

  private rebuildParticipantsFromRoom() {
    const room = this.room
    if (!room) return

    const localPub = room.localParticipant.getTrackPublication(Track.Source.Camera)
    const localVideoTrack = localPub && !localPub.isMuted ? localPub.track ?? null : null
    const activeIds = new Set(room.activeSpeakers.map((p) => p.identity))

    const remotes: CallRemoteMediaParticipant[] = []
    for (const rp of room.remoteParticipants.values() as IterableIterator<RemoteParticipant>) {
      const camPub = rp.getTrackPublication(Track.Source.Camera)
      const micPub = rp.getTrackPublication(Track.Source.Microphone)
      const videoTrack = camPub?.isSubscribed && camPub.track && !camPub.isMuted ? camPub.track : null
      const audioTrack = micPub?.isSubscribed && micPub.track && !micPub.isMuted ? micPub.track : null

      remotes.push({
        identity: rp.identity,
        userId: parseUserIdFromMetadata(rp.metadata),
        name: rp.name || 'Student',
        isSpeaking: activeIds.has(rp.identity) || rp.isSpeaking,
        connectionQuality: mapConnectionQuality(rp.connectionQuality),
        isMicEnabled: rp.isMicrophoneEnabled,
        isCameraEnabled: rp.isCameraEnabled,
        videoTrack,
        audioTrack,
      })
    }

    this.emit({
      connectionState: mapConnectionState(room.state),
      localAudioEnabled: room.localParticipant.isMicrophoneEnabled,
      localVideoEnabled: room.localParticipant.isCameraEnabled,
      localVideoTrack,
      localQuality: mapConnectionQuality(room.localParticipant.connectionQuality),
      activeSpeakerIdentities: Array.from(activeIds),
      remoteParticipants: remotes,
      needsAudioUnlock: !room.canPlaybackAudio,
    })
  }

  async connect(
    url: string,
    token: string,
    options: { cameraEnabled?: boolean; micEnabled?: boolean } = {},
  ): Promise<void> {
    await this.disconnect()

    this.reconnectCount = 0
    this.snapshot = {
      ...createEmptyMediaSnapshot(),
      connectionState: 'connecting',
      localAudioEnabled: options.micEnabled ?? true,
      localVideoEnabled: options.cameraEnabled ?? true,
    }
    this.emit()

    const room = this.createRoom()
    this.room = room

    const sync = () => {
      if (this.room === room) this.rebuildParticipantsFromRoom()
    }

    room
      .on(RoomEvent.ConnectionStateChanged, sync)
      .on(RoomEvent.Connected, sync)
      .on(RoomEvent.Reconnecting, () => {
        this.reconnectCount += 1
        sync()
      })
      .on(RoomEvent.Reconnected, sync)
      .on(RoomEvent.ParticipantConnected, sync)
      .on(RoomEvent.ParticipantDisconnected, sync)
      .on(RoomEvent.TrackSubscribed, sync)
      .on(RoomEvent.TrackUnsubscribed, sync)
      .on(RoomEvent.TrackMuted, sync)
      .on(RoomEvent.TrackUnmuted, sync)
      .on(RoomEvent.LocalTrackPublished, sync)
      .on(RoomEvent.LocalTrackUnpublished, sync)
      .on(RoomEvent.ActiveSpeakersChanged, sync)
      .on(RoomEvent.ConnectionQualityChanged, (_q: ConnectionQuality, _p: Participant) => sync())
      .on(RoomEvent.AudioPlaybackStatusChanged, sync)
      .on(RoomEvent.Disconnected, (reason) => {
        if (this.room !== room) return
        this.stopAllLocalTracks(room)
        this.room = null
        this.snapshot = createEmptyMediaSnapshot()
        this.emit()
        this.onDisconnectedCb?.(reason !== undefined ? String(reason) : undefined)
      })

    await room.connect(url, token, { autoSubscribe: true })

    // Enable mic & camera independently so camera failure never prevents voice connectivity
    const wantMic = options.micEnabled ?? true
    const wantCam = options.cameraEnabled ?? true

    try {
      await room.localParticipant.setMicrophoneEnabled(wantMic)
      this.emit({ audioError: null })
    } catch (err) {
      this.emit({
        localAudioEnabled: false,
        audioError: err instanceof Error ? err.message : 'Microphone access unavailable',
      })
    }

    if (wantCam) {
      try {
        await room.localParticipant.setCameraEnabled(true, {
          facingMode: this.snapshot.facingMode,
          resolution: VideoPresets.h720.resolution,
        })
        this.emit({ videoError: null })
      } catch (err) {
        this.emit({
          localVideoEnabled: false,
          videoError: err instanceof Error ? err.message : 'Camera access unavailable',
        })
      }
    }

    sync()
  }

  async setMicEnabled(enabled: boolean): Promise<boolean> {
    if (!this.room) return false
    try {
      await this.room.localParticipant.setMicrophoneEnabled(enabled)
      this.emit({ audioError: null })
      this.rebuildParticipantsFromRoom()
      return this.room.localParticipant.isMicrophoneEnabled
    } catch (err) {
      this.emit({ audioError: err instanceof Error ? err.message : 'Could not change microphone state' })
      return this.snapshot.localAudioEnabled
    }
  }

  async setCameraEnabled(enabled: boolean): Promise<boolean> {
    if (!this.room) return false
    try {
      await this.room.localParticipant.setCameraEnabled(
        enabled,
        enabled ? { facingMode: this.snapshot.facingMode, resolution: VideoPresets.h720.resolution } : undefined,
      )
      this.emit({ videoError: null })
      this.rebuildParticipantsFromRoom()
      return this.room.localParticipant.isCameraEnabled
    } catch (err) {
      this.emit({ videoError: err instanceof Error ? err.message : 'Could not toggle camera' })
      return this.snapshot.localVideoEnabled
    }
  }

  async flipCamera(): Promise<'user' | 'environment'> {
    const nextMode: 'user' | 'environment' = this.snapshot.facingMode === 'user' ? 'environment' : 'user'
    this.emit({ facingMode: nextMode })
    if (!this.room || !this.snapshot.localVideoEnabled) return nextMode

    const pub = this.room.localParticipant.getTrackPublication(Track.Source.Camera) as LocalTrackPublication | undefined
    const track = pub?.track as LocalVideoTrack | undefined
    if (track && typeof track.restartTrack === 'function') {
      try {
        await track.restartTrack({
          facingMode: nextMode,
          resolution: VideoPresets.h720.resolution,
        })
        this.emit({ videoError: null })
        this.rebuildParticipantsFromRoom()
      } catch (err) {
        this.emit({ videoError: err instanceof Error ? err.message : 'Unable to switch camera' })
      }
    }
    return nextMode
  }

  async unlockAudio(): Promise<void> {
    if (!this.room) return
    try {
      await this.room.startAudio()
      this.rebuildParticipantsFromRoom()
    } catch {
      // Browser still requires another user gesture
    }
  }

  private stopAllLocalTracks(room: Room) {
    try {
      for (const pub of room.localParticipant.trackPublications.values()) {
        pub.track?.stop()
      }
    } catch {
      // Best-effort cleanup
    }
  }

  async disconnect(): Promise<void> {
    const room = this.room
    if (!room) {
      this.snapshot = createEmptyMediaSnapshot()
      this.emit()
      return
    }
    this.room = null
    this.stopAllLocalTracks(room)
    try {
      await room.disconnect(true)
    } catch {
      // Ignore disconnect errors if already closed
    }
    this.snapshot = createEmptyMediaSnapshot()
    this.emit()
  }
}
