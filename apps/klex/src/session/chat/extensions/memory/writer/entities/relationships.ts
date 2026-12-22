import { z } from 'zod';

import type { JsonStoreDefinition } from '@/local-data';

export const relationshipNameSchema = z
  .string()
  .min(2)
  .max(64)
  .regex(/^[a-z][a-zA-Z0-9]*$/)
  .refine(
    (name) => name !== 'prototype' && !Object.hasOwn(Object.prototype, name),
    'Reserved relationship name',
  );
export const relationshipDefinitionSchema = z
  .object({
    name: relationshipNameSchema,
    description: z.string().trim().min(1).max(500),
    inverse: relationshipNameSchema,
    inverseDescription: z.string().trim().min(1).max(500),
  })
  .passthrough()
  .superRefine((value, context) => {
    if (
      value.name === value.inverse &&
      value.description !== value.inverseDescription
    )
      context.addIssue({
        code: 'custom',
        message: 'Symmetric relationships require identical descriptions',
      });
  });
export type RelationshipDefinition = z.infer<
  typeof relationshipDefinitionSchema
>;
export const relationshipRegistrySchema = z
  .object({ definitions: z.array(relationshipDefinitionSchema).max(500) })
  .passthrough()
  .superRefine(({ definitions }, context) => {
    const names = new Set<string>();
    for (const definition of definitions) {
      for (const name of new Set([definition.name, definition.inverse])) {
        const key = name.toLowerCase();
        if (names.has(key))
          context.addIssue({
            code: 'custom',
            message: `Duplicate relationship ${JSON.stringify(name)}`,
          });
        names.add(key);
      }
    }
  });
export const MEMORY_RELATIONSHIPS_STORE_DEFINITION: JsonStoreDefinition = {
  kind: 'json',
  id: 'memory-relationships',
  relativePath: 'extensions/io.stagewise/memory/relationships.json',
  required: false,
  schemaVersion: 1,
  compatibilityVersion: 1,
  minimumKlexVersion: '0.42.0',
  versions: [{ version: 1, schema: relationshipRegistrySchema }],
  migrations: [],
};
