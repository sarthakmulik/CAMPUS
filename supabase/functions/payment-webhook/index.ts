import { createPaymentWebhookHandler } from './handler.ts'

const handler = createPaymentWebhookHandler({
  env: key => Deno.env.get(key),
})

Deno.serve(handler)
