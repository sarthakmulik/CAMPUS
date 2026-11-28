// CAMPUS edge function: get-b2-upload-url
// Mints short-lived (5 min) S3-compatible presigned PUT URLs for the single
// private Backblaze B2 bucket. Enforces auth, MIME, size, and user-scoped keys.

import { createGetB2UploadUrlHandler } from './handler.ts'

const handler = createGetB2UploadUrlHandler({
  env: key => Deno.env.get(key),
})

Deno.serve(handler)
