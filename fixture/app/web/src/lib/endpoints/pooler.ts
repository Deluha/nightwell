// planted: code.gateway-pooler-literal (tie)
export const databaseUrl = (region: string) =>
  `postgresql://postgres.your-project@aws-0-${region}.pooler.supabase.com:6543/postgres`;
