-- Promote the canonical custom Xingchi row in place before bundled seeding.
-- Only presentation-only icon metadata can cross the tenant/global boundary.
-- Account ownership, discovered catalogs, prompts, health and routing stay put.
DO $$
BEGIN
  LOCK TABLE providers, provider_accounts, provider_routing_settings IN SHARE ROW EXCLUSIVE MODE;

  IF EXISTS (
    SELECT 1 FROM providers
    WHERE lower(btrim(id)) = 'xingchi' AND id <> 'xingchi'
  ) THEN
    RAISE EXCEPTION 'Cannot promote a case-variant Xingchi provider ID'
      USING HINT = 'Rename the legacy provider to a non-reserved custom slug, preserving its dependent rows, then rerun migrations. The bundled ID is exactly xingchi.';
  END IF;

  IF EXISTS (
    SELECT 1 FROM providers
    WHERE id = 'xingchi' AND (
      (base_url IS NOT NULL AND base_url <> 'https://api.xingchiapi.com/v1')
      OR (wire_family_default IS NOT NULL AND wire_family_default <> 'responses')
      OR (compatibility_profile IS NOT NULL AND CASE
        WHEN jsonb_typeof(compatibility_profile) <> 'object' THEN true
        ELSE compatibility_profile - 'iconUrl' <> '{}'::jsonb
          OR (compatibility_profile ? 'iconUrl' AND NOT (
            jsonb_typeof(compatibility_profile->'iconUrl') = 'string'
            AND (
              (compatibility_profile->>'iconUrl' LIKE 'https://%'
                AND length(compatibility_profile->>'iconUrl') <= 2048)
              OR (compatibility_profile->>'iconUrl' ~ '^data:image/(png|webp|gif|jpeg);base64,[A-Za-z0-9+/=]+$'
                AND length(compatibility_profile->>'iconUrl') <= 400000)
            )
          ))
        END)
    )
  ) THEN
    RAISE EXCEPTION 'Cannot safely promote the legacy Xingchi provider configuration'
      USING HINT = 'Rename the legacy provider to a non-reserved custom slug, preserving its dependent rows, or explicitly reconcile it to https://api.xingchiapi.com/v1, Responses, and an iconUrl-only compatibility profile; then rerun migrations. Custom headers, query parameters and endpoints cannot become global.';
  END IF;

  -- A NULL child scope inherits a private provider's tenant today. Clearing
  -- that parent would silently turn the same credential or prompt global.
  IF EXISTS (
    SELECT 1 FROM providers
    WHERE id = 'xingchi' AND tenant_id IS NOT NULL
      AND (
        EXISTS (SELECT 1 FROM provider_accounts WHERE provider_id = 'xingchi' AND tenant_id IS NULL)
        OR EXISTS (SELECT 1 FROM provider_routing_settings WHERE provider_id = 'xingchi' AND tenant_id IS NULL)
      )
  ) THEN
    RAISE EXCEPTION 'Cannot promote Xingchi while private child rows inherit the provider tenant'
      USING HINT = 'Before rerunning migrations, reconcile inherited NULL tenant_id rows in provider_accounts and provider_routing_settings to the legacy provider tenant, preserving IDs and explicit tenant overrides; or rename the provider to a non-reserved custom slug. Already-global providers need no scope change.';
  END IF;

  UPDATE providers
  SET base_url = NULL,
      tenant_id = NULL,
      wire_family_default = 'responses',
      requires_account = true
  WHERE id = 'xingchi'
    AND (base_url IS NULL OR base_url = 'https://api.xingchiapi.com/v1');
END;
$$;
