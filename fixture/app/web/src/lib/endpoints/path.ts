// planted: code.gateway-path-only (tie)
export const listBottles = (base: string) => fetch(`${base}/rest/v1/bottles?select=*`);
