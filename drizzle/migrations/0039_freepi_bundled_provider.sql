-- Promote only an official Freepi BYOK parent before bundled provider seeding.
-- Keeping the id preserves account credentials, model catalogs and tenant settings.
-- A fresh install or an already bundled parent needs no change.
DO $$
DECLARE
  legacy providers%ROWTYPE;
BEGIN
  IF EXISTS (
    SELECT 1 FROM providers
    WHERE lower(btrim(id)) = 'freepi' AND id <> 'freepi'
  ) THEN
    RAISE EXCEPTION 'Cannot promote a case-variant Freepi provider ID'
      USING HINT = 'Rename the legacy provider to a non-reserved custom slug, preserving its accounts and models, then rerun migrations. The bundled ID is exactly freepi.';
  END IF;

  SELECT * INTO legacy FROM providers WHERE id = 'freepi' FOR UPDATE;
  IF NOT FOUND OR (legacy.base_url IS NULL AND legacy.tenant_id IS NULL) THEN
    RETURN;
  END IF;

  IF legacy.base_url IS NULL OR rtrim(legacy.base_url, '/') NOT IN (
    'https://inference.freepi.ai',
    'https://inference.freepi.ai/v1'
  ) THEN
    RAISE EXCEPTION 'Cannot promote Freepi without an official inference base URL'
      USING HINT = 'Rename the custom provider to a non-reserved slug to keep its endpoint, or confirm the official https://inference.freepi.ai base and rerun migrations.';
  END IF;

  -- Clearing the parent tenant must not turn inherited private rows global.
  IF legacy.tenant_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM provider_accounts WHERE provider_id = 'freepi' AND tenant_id IS NULL)
    OR EXISTS (SELECT 1 FROM provider_routing_settings WHERE provider_id = 'freepi' AND tenant_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Cannot promote Freepi while private child rows inherit the provider tenant'
      USING HINT = 'Set explicit tenant_id values on the affected provider_accounts and provider_routing_settings rows, or rename the provider to a non-reserved slug, then rerun migrations.';
  END IF;

  -- The adapter now owns the origin and versioned paths. Retire only the
  -- routing overrides that were relative to the old custom base.
  UPDATE providers
  SET tenant_id = NULL,
      base_url = NULL,
      wire_family_default = 'chat',
      requires_account = true,
      compatibility_profile = CASE
        WHEN jsonb_typeof(compatibility_profile) = 'object'
          THEN compatibility_profile - 'endpoint_paths_by_wire_family' - 'model_wire_families'
        ELSE compatibility_profile
      END
  WHERE id = 'freepi';
END;
$$;
