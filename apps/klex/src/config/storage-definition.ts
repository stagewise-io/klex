import type { JsonStoreDefinition } from '@/local-data';
import { LOCAL_DATA_MIGRATIONS } from '@/local-data-migrations';

export const CONFIG_STORE_DEFINITION: JsonStoreDefinition = {
  kind: 'json',
  id: 'config',
  relativePath: 'config.json',
  required: true,
  schemaVersion: 20,
  // Schema 7 blocks older writers that still persist TTS/STT selections.
  // Schema 8 adds Codex `authMode`; the schema bump itself blocks older readers.
  // Schema 9 adds provider `displayName`, likewise blocked by the schema bump.
  // Schema 10 adds optional effort policy and blocks older strict readers.
  // Schema 11 adds MCP Events subscriptions after the released schema 10.
  // Schema 12 adds instinct fallback timers and lifts released defaults.
  compatibilityVersion: 8,
  // Schema 13 adds Langdock; older strict provider readers must not write it.
  // Schema 14 adds Klex Cloud, likewise blocked by the schema bump.
  // Schema 15 guards pending MCP servers against older readers.
  // Schema 16 adds the local diagnostics-access override, which an older
  // writer would drop, silently re-enabling access.
  // Schema 17 adds the Klex Cloud `google-generative` protocol and
  // `catalogType`, which older strict readers reject.
  // Schema 18 adds the opt-in aiDisclosure policy.
  // Schema 19 adds MCP skill trust and limits, which older strict readers reject.
  // Schema 20 adds the optional defaultContextSize guess, likewise rejected.
  minimumKlexVersion: '0.54.0',
  legacySchemaVersion: 1,
  versions: LOCAL_DATA_MIGRATIONS.config.versions,
  migrations: LOCAL_DATA_MIGRATIONS.config.migrations,
};
