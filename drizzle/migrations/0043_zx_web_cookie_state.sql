-- Track whether each stored 12ZX web session still authenticates.
--
-- The cookie is a NextAuth session on www.12zx.net. It expires on its own, and
-- before this column the dashboard showed "Web linked" forever because the only
-- signal was "ciphertext is present". `unknown` means it has never been checked;
-- the balance route and the cookie-health worker move it to valid or expired.
ALTER TABLE zx_vendor_sessions
  ADD COLUMN IF NOT EXISTS web_cookie_state text NOT NULL DEFAULT 'unknown';

ALTER TABLE zx_vendor_sessions
  ADD COLUMN IF NOT EXISTS web_cookie_checked_at timestamptz;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'zx_vendor_sessions_web_cookie_state_check'
  ) THEN
    ALTER TABLE zx_vendor_sessions
      ADD CONSTRAINT zx_vendor_sessions_web_cookie_state_check
      CHECK (web_cookie_state IN ('unknown', 'valid', 'expired'));
  END IF;
END $$;
