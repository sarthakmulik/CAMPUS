// CAMPUS edge function: get-media-url
// Verifies authenticated members (via GoTrue) or public-feed anon callers (via
// SUPABASE_ANON_KEY) against Postgres post visibility, blocks, mutes, and
// college scoping, then mints short-lived ImageKit or single-private-bucket B2
// signed delivery URLs. Uniform 404 deny prevents existence leaks.

import { createGetMediaUrlHandler } from './handler.ts'

const handler = createGetMediaUrlHandler({
  env: key => Deno.env.get(key),
})

Deno.serve((req, info) => {
  const remoteAddr = (info as { remoteAddr?: { transport?: string; hostname?: string } } | undefined)?.remoteAddr
  const verifiedRemoteIp = remoteAddr?.transport === 'tcp' && typeof remoteAddr.hostname === 'string'
    ? remoteAddr.hostname
    : null
  return handler(req, { remoteIp: verifiedRemoteIp })
})
