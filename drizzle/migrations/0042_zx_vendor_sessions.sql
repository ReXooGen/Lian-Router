-- 12ZX dashboard login sessions and API-key ownership.
CREATE TABLE IF NOT EXISTS zx_vendor_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  username text NOT NULL,
  email text,
  access_ciphertext bytea NOT NULL,
  web_cookie_ciphertext bytea,
  web_user_id text,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS zx_vendor_sessions_tenant_username_uidx
  ON zx_vendor_sessions (tenant_id, username);

ALTER TABLE provider_accounts
  ADD COLUMN IF NOT EXISTS zx_vendor_session_id uuid
  REFERENCES zx_vendor_sessions(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS provider_accounts_zx_vendor_session_idx
  ON provider_accounts (zx_vendor_session_id)
  WHERE zx_vendor_session_id IS NOT NULL;
