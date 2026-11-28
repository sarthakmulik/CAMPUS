import { createClient } from '@supabase/supabase-js'

const viteEnv = (import.meta as { env?: Record<string, string | undefined> }).env ?? {}

export const supabaseUrl = viteEnv.VITE_SUPABASE_URL ?? ''
export const supabaseAnonKey = viteEnv.VITE_SUPABASE_ANON_KEY ?? ''

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey && !supabaseUrl.includes('YOUR_PROJECT'))
export const supabase = isSupabaseConfigured
  ? createClient(supabaseUrl, supabaseAnonKey)
  : null
