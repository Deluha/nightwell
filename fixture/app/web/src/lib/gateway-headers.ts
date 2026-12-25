// Requests to the gateway that name the address's shape, and a client known by its name alone.

// planted: code.gateway-apikey-header (tie)
export function listRacks(base: string, key: string) {
  return fetch(`${base}/rest/v1/racks`, { headers: { apikey: key } });
}

// planted: code.gateway-realtime-path (tie)
export function realtimeAddress(base: string) {
  return `${base}/realtime/v1`;
}

// planted: code.client-by-name (tie)
export function countRacks(supabase) {
  return supabase.from("racks").select("*", { count: "exact", head: true });
}
