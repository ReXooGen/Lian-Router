-- Promote the official 12ZX provider to the bundled, tenant-independent provider.
-- Keep existing accounts/model history and normalize endpoint rows to the
-- origin-based adapter's canonical /v1/responses path.
DO $$
DECLARE
  legacy providers%ROWTYPE;
BEGIN
  IF EXISTS (SELECT 1 FROM providers WHERE lower(btrim(id)) = 'zx' AND id <> 'zx') THEN
    RAISE EXCEPTION 'Cannot promote a case-variant 12ZX provider ID';
  END IF;

  SELECT * INTO legacy FROM providers WHERE id = 'zx' FOR UPDATE;
  IF NOT FOUND OR (legacy.base_url IS NULL AND legacy.tenant_id IS NULL) THEN
    RETURN;
  END IF;

  IF legacy.base_url IS NULL OR rtrim(legacy.base_url, '/') NOT IN (
    'https://api.12zx.net', 'https://api.12zx.net/v1'
  ) THEN
    RAISE EXCEPTION 'Cannot promote 12ZX without its official API base URL'
      USING HINT = 'Rename the custom provider to a non-reserved slug to keep its endpoint, or confirm https://api.12zx.net and rerun migrations.';
  END IF;

  IF legacy.tenant_id IS NOT NULL AND (
    EXISTS (SELECT 1 FROM provider_accounts WHERE provider_id = 'zx' AND tenant_id IS NULL)
    OR EXISTS (SELECT 1 FROM provider_routing_settings WHERE provider_id = 'zx' AND tenant_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Cannot promote 12ZX while private child rows inherit the provider tenant';
  END IF;

  UPDATE providers
  SET tenant_id = NULL,
      base_url = NULL,
      wire_family_default = 'responses',
      requires_account = true,
      compatibility_profile = CASE
        WHEN jsonb_typeof(compatibility_profile) = 'object'
          THEN compatibility_profile - 'endpoint_paths_by_wire_family' - 'model_wire_families'
        ELSE compatibility_profile
      END
  WHERE id = 'zx';
END;
$$;

-- The old BYOK base included /v1, so its rows used /responses. The bundled
-- provider base is the origin and must dispatch the full path.
DELETE FROM models old
USING models canonical
WHERE old.provider_id = 'zx'
  AND old.endpoint_path = '/responses'
  AND canonical.provider_id = old.provider_id
  AND canonical.model_id = old.model_id
  AND canonical.endpoint_path = '/v1/responses';
UPDATE models SET endpoint_path = '/v1/responses'
WHERE provider_id = 'zx' AND endpoint_path = '/responses';
DELETE FROM tenant_disabled_models old
USING tenant_disabled_models canonical
WHERE old.provider_id = 'zx'
  AND old.endpoint_path = '/responses'
  AND canonical.tenant_id = old.tenant_id
  AND canonical.provider_id = old.provider_id
  AND canonical.model_id = old.model_id
  AND canonical.endpoint_path = '/v1/responses';
UPDATE tenant_disabled_models SET endpoint_path = '/v1/responses'
WHERE provider_id = 'zx' AND endpoint_path = '/responses';
