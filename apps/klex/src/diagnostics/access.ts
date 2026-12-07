import { join } from 'node:path';

import { z } from 'zod';

import {
  type JsonStoreDefinition,
  readCurrentJsonStore,
  writeJsonStoreDocument,
} from '@/local-data';
import { KLEX_VERSION } from '@/release';

import type { DiagnosticsAccessGrant, DiagnosticsAccessState } from './types';

const isoDateTime = z.iso.datetime({ offset: true });

const accessGrantSchema = z
  .object({
    enabled: z.boolean(),
    expiresAt: isoDateTime.nullable(),
    updatedAt: isoDateTime,
  })
  .passthrough();

export const DIAGNOSTICS_ACCESS_STORE_DEFINITION: JsonStoreDefinition = {
  kind: 'json',
  id: 'diagnostics-access',
  relativePath: 'diagnostics/access.json',
  required: false,
  schemaVersion: 1,
  compatibilityVersion: 1,
  minimumKlexVersion: '0.47.0',
  versions: [{ version: 1, schema: accessGrantSchema }],
  migrations: [],
};

export async function readAccessGrant(
  dataDirectory: string,
): Promise<DiagnosticsAccessGrant | null> {
  const stored = await readCurrentJsonStore<z.infer<typeof accessGrantSchema>>(
    join(dataDirectory, DIAGNOSTICS_ACCESS_STORE_DEFINITION.relativePath),
    DIAGNOSTICS_ACCESS_STORE_DEFINITION,
    dataDirectory,
  );
  return stored?.payload ?? null;
}

export async function writeAccessGrant(
  dataDirectory: string,
  grant: DiagnosticsAccessGrant,
): Promise<void> {
  const path = join(
    dataDirectory,
    DIAGNOSTICS_ACCESS_STORE_DEFINITION.relativePath,
  );
  const previous = await readCurrentJsonStore<
    z.infer<typeof accessGrantSchema>
  >(path, DIAGNOSTICS_ACCESS_STORE_DEFINITION, dataDirectory);
  await writeJsonStoreDocument(
    path,
    DIAGNOSTICS_ACCESS_STORE_DEFINITION,
    { ...previous?.payload, ...grant },
    KLEX_VERSION,
    previous?.metadata,
  );
}

/**
 * The local override wins over everything; then Cloud's latest grant, which
 * is off once its expiry passes; then the deployment default.
 */
export function resolveAccess(input: {
  grant: DiagnosticsAccessGrant | null;
  managed: boolean;
  disabledLocally: boolean;
  now: Date;
}): DiagnosticsAccessState {
  const { grant, managed, disabledLocally, now } = input;
  const base = {
    grant,
    deploymentDefault: managed,
    disabledLocally,
  };
  if (disabledLocally) {
    return {
      ...base,
      enabled: false,
      mode: 'off',
      expiresAt: null,
      source: 'local_override',
    };
  }
  if (!grant) {
    return {
      ...base,
      enabled: managed,
      mode: managed ? 'permanent' : 'off',
      expiresAt: null,
      source: 'default',
    };
  }
  const active =
    grant.enabled &&
    (grant.expiresAt === null || Date.parse(grant.expiresAt) > now.getTime());
  return {
    ...base,
    enabled: active,
    mode: !active ? 'off' : grant.expiresAt ? 'time_boxed' : 'permanent',
    expiresAt: active ? grant.expiresAt : null,
    source: 'cloud',
  };
}
