/**
 * Limits of the core skill registry. Code constants on purpose so changes
 * need no config migration.
 */

export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 300;
export const MAX_BODY_LENGTH = 4_000;
/** Reference files per skill, flat under `references/<name>.md`. */
export const MAX_REFERENCES_PER_SKILL = 5;
export const MAX_REFERENCE_LENGTH = 8_000;
/** Cap of the skill list in the main-session system prompt. */
export const MAX_PROMPT_LIST_CHARACTERS = 6_000;
/** Cap of the serialized namespace-owned metadata of one skill. */
export const MAX_METADATA_BYTES = 4_096;

/** Skill names and namespaces share the Agent Skills name syntax. */
export const SKILL_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** Core-owned namespace of template skills; written only through the admin API. */
export const TEMPLATE_SKILL_NAMESPACE = 'templates';

/** Core-owned namespace of user-managed skills; written only through the admin API. */
export const USER_SKILL_NAMESPACE = 'user';

/**
 * Namespaces no extension may claim. `user` is kept for
 * {@link USER_SKILL_NAMESPACE}, `templates` for {@link TEMPLATE_SKILL_NAMESPACE}.
 */
export const RESERVED_SKILL_NAMESPACES: readonly string[] = [
  USER_SKILL_NAMESPACE,
  TEMPLATE_SKILL_NAMESPACE,
];

/** Namespaces of MCP servers' skills, which live outside the registry. */
export const MCP_SKILL_NAMESPACE_PREFIX = 'mcp-';

/**
 * Namespaces whose single skills the admin API may create or replace.
 * `learning` belongs to the learning extension; admin-created learnings are
 * treated like its own.
 */
export const ADMIN_WRITABLE_SKILL_NAMESPACES: readonly string[] = [
  USER_SKILL_NAMESPACE,
  'learning',
];
