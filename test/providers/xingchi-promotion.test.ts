import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { drizzle } from "drizzle-orm/node-postgres";
import type { PoolClient } from "pg";
import { dbDescribe } from "../helpers/db-gate";
import { fullSchema, getPool } from "../../src/persistence/postgres";
import { seedBundledProviders } from "../../src/providers/operations/provider-catalog-service";

const migration = () => readFile(new URL("../../drizzle/migrations/0033_xingchi_bundled_provider.sql", import.meta.url), "utf8");

/** Temporary tables shadow the isolated test database's catalog; rollback removes every fixture. */
async function withCatalog(run: (client: PoolClient) => Promise<void>): Promise<void> {
  const client = await getPool().connect();
  try {
    await client.query("BEGIN");
    await client.query("CREATE TEMP TABLE providers (LIKE public.providers INCLUDING ALL) ON COMMIT DROP");
    await client.query(`CREATE TEMP TABLE provider_accounts (
      id text PRIMARY KEY, provider_id text REFERENCES providers(id) ON DELETE CASCADE,
      tenant_id uuid, credential_ciphertext bytea, credential_fingerprint text, status text,
      model_catalog jsonb, system_prompt text
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE models (
      id text PRIMARY KEY, provider_id text REFERENCES providers(id) ON DELETE CASCADE,
      source text, endpoint_path text, enabled boolean
    ) ON COMMIT DROP`);
    await client.query(`CREATE TEMP TABLE provider_routing_settings (
      id text PRIMARY KEY, provider_id text REFERENCES providers(id) ON DELETE CASCADE,
      tenant_id uuid, system_prompt text
    ) ON COMMIT DROP`);
    await run(client);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
}

async function insertProvider(client: PoolClient, id = "xingchi", baseUrl = "https://api.xingchiapi.com/v1", profile: unknown = { iconUrl: "https://example.test/icon.png" }): Promise<void> {
  await client.query(`INSERT INTO providers (id, tenant_id, base_url, wire_family_default, compatibility_profile, enabled)
    VALUES ($1, '10000000-0000-0000-0000-000000000001', $2, 'responses', $3, false)`, [id, baseUrl, JSON.stringify(profile)]);
}

dbDescribe("Xingchi migration and bundled seeding (isolated PostgreSQL only)", () => {
  test("fresh catalog and repeated seed produce one global account-required Responses row", async () => {
    await withCatalog(async (client) => {
      await client.query(await migration());
      const db = drizzle(client, { schema: fullSchema });
      await seedBundledProviders(db);
      await seedBundledProviders(db);
      const { rows } = await client.query("SELECT id, tenant_id, base_url, wire_family_default, requires_account FROM providers WHERE id = 'xingchi'");
      expect(rows).toEqual([{ id: "xingchi", tenant_id: null, base_url: null, wire_family_default: "responses", requires_account: true }]);
    });
  });

  test("promotion and repeated seed preserve all tenant-scoped child records and safe icon metadata", async () => {
    await withCatalog(async (client) => {
      await insertProvider(client);
      await client.query(`INSERT INTO provider_accounts VALUES
        ('account-a', 'xingchi', '10000000-0000-0000-0000-000000000001', decode('010203', 'hex'), 'synthetic-a', 'cooldown', '[{"modelId":"gpt-6.1-sol","endpointPath":"/responses","wireFamily":"responses"}]', 'account prompt'),
        ('account-b', 'xingchi', '10000000-0000-0000-0000-000000000002', decode('040506', 'hex'), 'synthetic-b', 'active', '[]', NULL)`);
      await client.query("INSERT INTO models SELECT 'model-' || n, 'xingchi', 'discovered', '/responses', n <> 1 FROM generate_series(1, 17) n");
      await client.query("INSERT INTO provider_routing_settings VALUES ('routing-a', 'xingchi', '10000000-0000-0000-0000-000000000002', 'routing prompt')");
      // Compare inside PostgreSQL so even synthetic credential bytes never leave the database.
      await client.query("CREATE TEMP TABLE before_accounts ON COMMIT DROP AS TABLE provider_accounts");
      await client.query("CREATE TEMP TABLE before_models ON COMMIT DROP AS TABLE models");
      await client.query("CREATE TEMP TABLE before_routing ON COMMIT DROP AS TABLE provider_routing_settings");
      await client.query(await migration());
      await client.query(await migration());
      const db = drizzle(client, { schema: fullSchema });
      await seedBundledProviders(db);
      await seedBundledProviders(db);
      for (const [current, before] of [["provider_accounts", "before_accounts"], ["models", "before_models"], ["provider_routing_settings", "before_routing"]]) {
        const { rows } = await client.query(`SELECT NOT EXISTS ((TABLE ${current} EXCEPT TABLE ${before}) UNION ALL (TABLE ${before} EXCEPT TABLE ${current})) AS unchanged`);
        expect(rows).toEqual([{ unchanged: true }]);
      }
      const { rows } = await client.query("SELECT id, tenant_id, base_url, compatibility_profile, enabled FROM providers WHERE id = 'xingchi'");
      expect(rows).toEqual([{ id: "xingchi", tenant_id: null, base_url: null, compatibility_profile: { iconUrl: "https://example.test/icon.png" }, enabled: false }]);
    });
  });

  for (const child of ["provider_accounts", "provider_routing_settings"] as const) {
    test(`rejects a tenant-owned provider with inherited NULL scope in ${child} before changing any row`, async () => {
      await withCatalog(async (client) => {
        await insertProvider(client);
        await client.query(`INSERT INTO ${child} (id, provider_id, tenant_id, system_prompt) VALUES ('inherited', 'xingchi', NULL, 'private prompt')`);
        await client.query("CREATE TEMP TABLE before_provider ON COMMIT DROP AS TABLE providers");
        await client.query(`CREATE TEMP TABLE before_child ON COMMIT DROP AS TABLE ${child}`);
        await client.query("SAVEPOINT promotion_attempt");
        await expect(client.query(await migration())).rejects.toMatchObject({ code: "P0001", hint: expect.stringContaining("inherited NULL tenant_id") });
        await client.query("ROLLBACK TO SAVEPOINT promotion_attempt");
        for (const [current, before] of [["providers", "before_provider"], [child, "before_child"]]) {
          const { rows } = await client.query(`SELECT NOT EXISTS ((TABLE ${current} EXCEPT TABLE ${before}) UNION ALL (TABLE ${before} EXCEPT TABLE ${current})) AS unchanged`);
          expect(rows).toEqual([{ unchanged: true }]);
        }
      });
    });
  }

  test("an already-global provider retains intentionally global accounts and routing", async () => {
    await withCatalog(async (client) => {
      await insertProvider(client);
      await client.query("UPDATE providers SET tenant_id = NULL WHERE id = 'xingchi'");
      await client.query("INSERT INTO provider_accounts (id, provider_id, tenant_id) VALUES ('global-account', 'xingchi', NULL)");
      await client.query("INSERT INTO provider_routing_settings VALUES ('global-routing', 'xingchi', NULL, 'global prompt')");
      await client.query(await migration());
      expect((await client.query("SELECT tenant_id FROM provider_accounts")).rows).toEqual([{ tenant_id: null }]);
      expect((await client.query("SELECT tenant_id, system_prompt FROM provider_routing_settings")).rows).toEqual([{ tenant_id: null, system_prompt: "global prompt" }]);
    });
  });

  for (const fixture of [
    { label: "case-variant ID", id: "XingChi" },
    { label: "alternate origin", base: "https://alternate.example/v1" },
    { label: "non-exact canonical root", base: "https://api.xingchiapi.com/v1/" },
    { label: "extra headers", profile: { extra_headers: { "x-custom": "synthetic" } } },
    { label: "query parameters", profile: { extra_query_params: { group: "private" } } },
    { label: "alternate endpoint", profile: { endpoint_paths_by_wire_family: { responses: "/custom" } } },
    { label: "unsafe icon", profile: { iconUrl: "javascript:alert(1)" } },
    { label: "null icon", profile: { iconUrl: null } },
    { label: "scalar profile", profile: "not-an-object" },
    { label: "array profile", profile: [] },
    { label: "incompatible wire default", wire: "messages" },
  ]) {
    test(`rejects ${fixture.label} with actionable instructions before promotion`, async () => {
      await withCatalog(async (client) => {
        await insertProvider(client, fixture.id, fixture.base, fixture.profile);
        if ("wire" in fixture) await client.query("UPDATE providers SET wire_family_default = $1", [fixture.wire]);
        await expect(client.query(await migration())).rejects.toMatchObject({ code: "P0001", hint: expect.stringContaining("Rename the legacy provider") });
      });
    });
  }
});
