// CAMPUS edge function: livekit-token
// Verifies authenticated, accepted call participants against authoritative
// `campus_calls` & `campus_call_participants` rows and mints short-lived,
// room-locked LiveKit AccessTokens without exposing secrets client-side.

import { createLiveKitTokenHandler } from './handler.ts'

const handler = createLiveKitTokenHandler({
  env: (key) => Deno.env.get(key),
})

Deno.serve(handler)
