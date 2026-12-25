// planted: code.client-superseded-helper (tie)
import { createClientComponentClient } from "@supabase/auth-helpers-nextjs";

export function createLegacyClient() {
  return createClientComponentClient();
}
