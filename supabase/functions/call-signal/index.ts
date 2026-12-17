// CAMPUS edge function: call-signal
// Authenticates call participants, pushes high-priority data-only FCM signals
// (`incoming_call`, `call_ended`, `call_accepted_elsewhere`), purges stale
// tokens, and writes idempotent `'call_log'` timeline cards upon termination.

import { createCallSignalHandler } from './handler.ts'

const handler = createCallSignalHandler({
  env: (key) => Deno.env.get(key),
})

Deno.serve(handler)
