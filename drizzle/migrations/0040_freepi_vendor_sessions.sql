-- Freepi dashboard sessions: the Clerk cookie bundle behind one linked identity.
-- Separate from xingchi_vendor_sessions: Freepi stores a cookie jar, not an
-- OAuth token pair. The bundle is encrypted at rest.
CREATE TABLE IF NOT EXISTS freepi_vendor_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email text NOT NULL,
  cookies_ciphertext bytea NOT NULL,
  referral_code text,
  last_read_at timestamptz,
  connected_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS freepi_vendor_sessions_tenant_email_uidx
  ON freepi_vendor_sessions (tenant_id, email);
