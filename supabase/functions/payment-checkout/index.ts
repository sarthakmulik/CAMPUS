import { createPaymentCheckoutHandler } from './handler.ts'

const handler = createPaymentCheckoutHandler({
  env: key => Deno.env.get(key),
})

Deno.serve(handler)
