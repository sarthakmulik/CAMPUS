// CAMPUS edge function: get-imagekit-auth
// Issues short-lived, cryptographically bound ImageKit Upload API v2 JWTs.
// IMAGEKIT_PRIVATE_KEY stays strictly server-side in Supabase Edge Function secrets.

import { createGetImageKitAuthHandler } from './handler.ts'

const handler = createGetImageKitAuthHandler({
  env: key => Deno.env.get(key),
})

Deno.serve(handler)
