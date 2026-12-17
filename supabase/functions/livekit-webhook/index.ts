// CAMPUS edge function: livekit-webhook
// Receives signed LiveKit Cloud/server webhooks, validates JWT + raw body SHA-256
// digest, reconciles call/media lifecycle idempotently via
// `rpc_reconcile_livekit_webhook`, writes terminal `'call_log'` messages, and
// quiets any lingering incoming-call notifications.

import { createLiveKitWebhookHandler } from './handler.ts'

const handler = createLiveKitWebhookHandler({
  env: (key) => Deno.env.get(key),
})

Deno.serve(handler)
