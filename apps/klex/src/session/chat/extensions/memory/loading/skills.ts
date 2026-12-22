import { randomUUID } from 'node:crypto';

import type { ModuleLogger } from '@stagewise/logger';

import {
  createDataPart,
  isDataPartOf,
} from '@/session/chat/extensions/extension-api';
import type { ExtendedUIMessage } from '@/session/chat/message-types';
import type { Skill, SkillRegistry } from '@/skills';

import { formatOmittedSkills, omittedNames } from './render-skills';
import { lexical, type SnapshotMap } from './types';

const UNKNOWN_REFERENCE_HINT =
  'Omit reference to load the skill body. Use a name from available only for a reference file.';
const SKILL_BODY_ALIASES = new Set(['', '.', 'skill.md']);

/**
 * Stored reference name for a model-supplied reference, or undefined for the
 * skill body. Models address the body as `/`, `SKILL.md` or a path to it, and
 * references as `references/<name>.md`.
 */
export function resolveSkillReference(
  id: string,
  reference: string | null | undefined,
): string | undefined {
  if (reference == null) return undefined;
  let value = reference.trim().replaceAll('\\', '/');
  value = value.replace(/^(?:\.?\/)+/u, '').replace(/\/+$/u, '');
  for (const prefix of [`skills/${id}`, id])
    if (value === prefix || value.startsWith(`${prefix}/`)) {
      value = value.slice(prefix.length).replace(/^\/+/u, '');
      break;
    }
  if (SKILL_BODY_ALIASES.has(value.toLowerCase())) return undefined;
  return value.replace(/^references\//u, '').replace(/\.md$/iu, '');
}

/** A skill as the loader sees it; MCP skills carry their server as origin. */
export interface LoadingSkill extends Skill {
  origin?: string;
  /** From a server whose skills render as external data. */
  external?: boolean;
  /** Over its server's cap: loadable, but only named in the catalogue. */
  omitted?: boolean;
}
/** Skills of one namespace that failed validation; they never load. */
export interface RefusedSkills {
  origin: string;
  external: boolean;
  skills: readonly { name: string; reason: string }[];
}
export interface LoadingSkills
  extends Partial<Pick<SkillRegistry, 'readReference' | 'recordRead'>> {
  snapshot(): Promise<readonly LoadingSkill[]>;
  /** Fetches content that is not local yet; resolves to an error message on failure. */
  prepare?(
    id: string,
    reference: string | undefined,
    signal?: AbortSignal,
  ): Promise<string | undefined>;
  /** Body fetched by `prepare` after `snapshot()` was taken. */
  readBody?(id: string): string | undefined;
  refused?(namespace: string): RefusedSkills | undefined;
}
/** Bounds fetching remote bodies of active skills per preparation. */
const HYDRATE_TIMEOUT_MS = 5_000;
export interface SkillSubscriptions {
  version: 1;
  window?: string;
  skills: Record<string, string[]>;
  consumed?: Record<string, string>;
}
export interface SkillContext {
  initialize(history: readonly ExtendedUIMessage[]): void;
  fork(): SkillContext;
  load(
    skill: string,
    reference?: string | null,
    page?: number | null,
  ): Promise<Record<string, unknown> | string>;
  match(id: string, reference?: string): void;
  eligible(messageId: string, projection: string): boolean;
  observe(evidence: readonly { id: string; projection: string }[]): void;
  idle(): void;
  /** Fetches remote content of active skills before their snapshots render. */
  hydrate(signal?: AbortSignal): Promise<void>;
  parts(
    skills: readonly LoadingSkill[] | undefined,
    window?: string,
  ): ExtendedUIMessage['parts'];
  snapshots(skills: readonly LoadingSkill[], window?: string): SnapshotMap;
}
class SkillContextModule implements SkillContext {
  private initialized = false;
  private window: string = randomUUID();
  private readonly active = new Map<string, Set<string>>();
  private evidence: readonly { id: string; projection: string }[] = [];
  private readonly consumed = new Map<string, string>();
  constructor(
    private readonly registry: LoadingSkills,
    private readonly logger: ModuleLogger,
  ) {}
  fork(): SkillContext {
    const copy = new SkillContextModule(this.registry, this.logger);
    copy.initialized = this.initialized;
    copy.window = this.window;
    for (const [id, refs] of this.active) copy.active.set(id, new Set(refs));
    for (const [id, projection] of this.consumed)
      copy.consumed.set(id, projection);
    copy.evidence = this.evidence;
    return copy;
  }
  initialize(history: readonly ExtendedUIMessage[]): void {
    const header = history[0];
    let checkpointWindow: string | undefined;
    if (header?.parts.some((part) => isDataPartOf('context-summary', part))) {
      const carried = header.parts.find((part) =>
        isDataPartOf('activeSkills', part),
      );
      const window = (
        carried as unknown as { data?: SkillSubscriptions } | undefined
      )?.data?.window;
      if (typeof window === 'string') this.window = checkpointWindow = window;
    }
    if (this.initialized) return;
    this.initialized = true;
    for (const message of history)
      for (const part of message.parts) {
        if (!isDataPartOf('activeSkills', part)) continue;
        const data = (part as unknown as { data: SkillSubscriptions }).data;
        if (
          (checkpointWindow !== undefined &&
            data?.window !== checkpointWindow) ||
          data?.version !== 1 ||
          !data.skills ||
          typeof data.skills !== 'object'
        )
          continue;
        if (typeof data.window === 'string') this.window = data.window;
        this.active.clear();
        this.consumed.clear();
        for (const [id, projection] of Object.entries(data.consumed ?? {}))
          if (typeof projection === 'string') this.consumed.set(id, projection);
        for (const [id, refs] of Object.entries(data.skills)) {
          if (
            Array.isArray(refs) &&
            refs.every((ref) => typeof ref === 'string')
          )
            this.active.set(id, new Set(refs));
        }
      }
  }
  async load(
    id: string,
    requested?: string | null,
    page?: number | null,
  ): Promise<Record<string, unknown> | string> {
    const skills = await this.registry.snapshot();
    const skill = skills.find((item) => item.id === id);
    if (!skill)
      return (
        this.describeOmitted(skills, id, page ?? 1) ?? {
          error: 'Unknown skill',
          available: skills
            .filter((item) => !item.omitted)
            .map((item) => item.id),
        }
      );
    const reference = resolveSkillReference(id, requested);
    const unknownReference = {
      error: 'Unknown reference',
      skill: id,
      available: skill.references ?? [],
      hint: UNKNOWN_REFERENCE_HINT,
    };
    if (reference !== undefined && !skill.references?.includes(reference))
      return unknownReference;
    const failure = await this.registry.prepare?.(id, reference);
    if (failure) return { error: failure, skill: id };
    if (
      reference !== undefined &&
      this.registry.readReference?.(id, reference) == null
    )
      return unknownReference;
    this.match(id);
    if (reference !== undefined) this.active.get(id)!.add(reference);
    try {
      await this.registry.recordRead?.(id);
    } catch (error) {
      this.logger.debug({ skill: id, error }, 'Recording skill read failed');
    }
    return { loaded: id, ...(reference === undefined ? {} : { reference }) };
  }
  /** A page of the namespace `id`, or why the skill `id` was refused. */
  private describeOmitted(
    skills: readonly LoadingSkill[],
    id: string,
    page: number,
  ): Record<string, unknown> | string | undefined {
    // A refused skill may have no valid name, only a URI with more slashes.
    const [, namespace = '', name] = /^([^/]*)\/?(.*)$/su.exec(id) ?? [];
    const refused = this.registry.refused?.(namespace);
    if (name) {
      const match = refused?.skills.find((item) => item.name === name);
      return (
        refused &&
        match &&
        formatOmittedSkills([], { ...refused, skills: [match] }, 1)
      );
    }
    const omitted = skills.filter(
      (item) => item.omitted && item.namespace === namespace,
    );
    if (!omitted.length && !refused) return undefined;
    return formatOmittedSkills(omitted, refused, page);
  }
  match(id: string, reference?: string): void {
    if (!this.active.has(id)) this.active.set(id, new Set());
    if (reference !== undefined) this.active.get(id)!.add(reference);
  }
  eligible(messageId: string, projection: string): boolean {
    return this.consumed.get(messageId) !== projection;
  }
  observe(evidence: readonly { id: string; projection: string }[]): void {
    this.evidence = evidence;
    const retained = new Set(evidence.map((item) => item.id));
    for (const id of this.consumed.keys())
      if (!retained.has(id)) this.consumed.delete(id);
  }
  idle(): void {
    this.active.clear();
    for (const item of this.evidence)
      this.consumed.set(item.id, item.projection);
  }
  async hydrate(signal?: AbortSignal): Promise<void> {
    const prepare = this.registry.prepare?.bind(this.registry);
    if (!prepare || !this.active.size) return;
    const timeout = AbortSignal.timeout(HYDRATE_TIMEOUT_MS);
    const bounded = signal ? AbortSignal.any([signal, timeout]) : timeout;
    await Promise.all(
      [...this.active].flatMap(([id, refs]) =>
        [undefined, ...refs].map((reference) =>
          prepare(id, reference, bounded).catch(() => undefined),
        ),
      ),
    );
  }
  parts(
    skills: readonly LoadingSkill[] | undefined,
    window?: string,
  ): ExtendedUIMessage['parts'] {
    if (window !== undefined) this.window = window;
    if (skills !== undefined) {
      const known = new Set(skills.map((skill) => skill.id));
      for (const id of this.active.keys())
        if (!known.has(id)) this.active.delete(id);
    }
    return [
      ...(skills === undefined
        ? []
        : [
            createDataPart(
              'availableSkills',
              // Trusted MCP skills first in server order, then local, then
              // external, then the omitted ones as one entry per namespace.
              skills
                .filter((skill) => !skill.omitted)
                .map((skill) => ({
                  name: skill.id,
                  description: skill.description,
                  ...(skill.origin === undefined
                    ? {}
                    : { origin: skill.origin }),
                  ...(skill.external ? { external: true } : {}),
                }))
                .sort((a, b) => {
                  const rank = (item: typeof a) =>
                    item.origin === undefined ? 1 : item.external ? 2 : 0;
                  return (
                    rank(a) - rank(b) ||
                    (rank(a) === 1 ? lexical(a.name, b.name) : 0)
                  );
                })
                .concat(omittedNames(skills)),
            ),
          ]),
      createDataPart('activeSkills', {
        version: 1,
        window: window ?? this.window,
        consumed: Object.fromEntries(this.consumed),
        skills: Object.fromEntries(
          [...this.active]
            .sort(([a], [b]) => lexical(a, b))
            .map(([id, refs]) => [id, [...refs].sort(lexical)]),
        ),
      }),
    ] as unknown as ExtendedUIMessage['parts'];
  }
  snapshots(skills: readonly LoadingSkill[], window?: string): SnapshotMap {
    const loaded: SnapshotMap = Object.create(null);
    for (const skill of skills) {
      const refs = this.active.get(skill.id);
      const body = skill.body || this.registry.readBody?.(skill.id);
      // A remote body that could not be fetched yet renders on a later step.
      if (!refs || !body) continue;
      const origin = {
        ...(skill.origin === undefined ? {} : { origin: skill.origin }),
        ...(skill.external ? { external: true } : {}),
      };
      loaded[`skills/${skill.id}/SKILL.md`] = JSON.stringify({
        version: 1,
        kind: 'skill',
        window: window ?? this.window,
        title: skill.id,
        description: skill.description,
        sections: [],
        body,
        references: skill.references ?? [],
        ...origin,
      });
      for (const reference of [...refs].sort(lexical)) {
        const content = this.registry.readReference?.(skill.id, reference);
        if (content == null) {
          // A listed remote reference not fetched yet stays active.
          if (!skill.references?.includes(reference)) refs.delete(reference);
          continue;
        }
        loaded[`skills/${skill.id}/references/${reference}.md`] =
          JSON.stringify({
            version: 1,
            kind: 'skill-reference',
            window: window ?? this.window,
            title: skill.id,
            section: reference,
            sections: [],
            body: content,
            ...origin,
          });
      }
    }
    return loaded;
  }
}
export function createSkillContext(
  registry: LoadingSkills,
  logger: ModuleLogger,
): SkillContext {
  return new SkillContextModule(registry, logger);
}
