import { SkillVerificationError } from '@modelcontextprotocol/client/ext/skills';

import type { ModuleLogger } from '@stagewise/logger';

import type { McpSkillEntry, McpSkillSource } from '@/mcp/skills/catalog';
import { MCP_SKILL_NAMESPACE_PREFIX } from '@/skills/skills-config';

import type { LoadingSkill, LoadingSkills } from './skills';

/**
 * Adds MCP servers' skills to the loader's local skills. Bodies are fetched
 * and verified lazily; a skill appears with an empty body until then.
 */
export function withMcpSkills(
  local: LoadingSkills,
  mcpSource: () => McpSkillSource | undefined,
  logger: ModuleLogger,
): LoadingSkills {
  const isMcp = (id: string) => id.startsWith(MCP_SKILL_NAMESPACE_PREFIX);
  return {
    async snapshot() {
      const source = mcpSource();
      if (!source) return local.snapshot();
      const [skills] = await Promise.all([local.snapshot(), source.ready()]);
      return [
        ...skills,
        ...source.list().map((entry) => toSkill(entry, source)),
        ...source
          .omitted()
          .map((entry) => ({ ...toSkill(entry, source), omitted: true })),
      ];
    },
    refused(namespace) {
      const refusals = mcpSource()?.refused(namespace);
      if (!refusals) return local.refused?.(namespace);
      return {
        origin: refusals.server,
        external: refusals.trust === 'external',
        skills: refusals.drops.map(({ name, uri, reason }) => ({
          name: name ?? uri ?? '',
          reason,
        })),
      };
    },
    readBody(id) {
      return isMcp(id) ? mcpSource()?.cachedBody(id) : undefined;
    },
    readReference(id, reference) {
      if (isMcp(id)) return mcpSource()?.cachedReference(id, reference) ?? null;
      return local.readReference?.(id, reference) ?? null;
    },
    async recordRead(id) {
      if (!isMcp(id)) await local.recordRead?.(id);
    },
    async prepare(id, reference, signal) {
      if (!isMcp(id)) return local.prepare?.(id, reference, signal);
      const source = mcpSource();
      if (!source) return 'Skill is unavailable from its MCP server';
      try {
        await source.load(id, signal);
        if (reference !== undefined)
          await source.loadReference(id, reference, signal);
        return undefined;
      } catch (error) {
        logger.warn(
          {
            skill: id,
            reference,
            error: error instanceof Error ? error.message : String(error),
          },
          'Loading an MCP skill failed',
        );
        return error instanceof SkillVerificationError
          ? 'Skill content failed verification against its MCP server listing'
          : 'Skill is unavailable from its MCP server';
      }
    },
  };
}

function toSkill(entry: McpSkillEntry, source: McpSkillSource): LoadingSkill {
  return {
    id: entry.id,
    namespace: entry.namespace,
    name: entry.name,
    description: entry.description,
    body: source.cachedBody(entry.id) ?? '',
    references: entry.references,
    createdAt: '',
    updatedAt: '',
    lastReadAt: null,
    readCount: 0,
    createdTurn: 0,
    updatedTurn: 0,
    lastReadTurn: null,
    userEdited: false,
    metadata: {},
    origin: entry.server,
    ...(entry.trust === 'external' ? { external: true } : {}),
  };
}
