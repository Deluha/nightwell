import { createClient } from '@supabase/supabase-js'

export function useSupabase() {
  const config = useRuntimeConfig()
  // planted: code.nuxt-composable-client (tie)
  return createClient(config.public.supabaseUrl, config.public.supabasePublishableKey)
}
