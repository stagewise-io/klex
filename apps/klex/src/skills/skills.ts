import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { ModuleLogger } from '@stagewise/logger';

import {
  createRegistryFile,
  type RegistryFile,
  SKILLS_DIRECTORY,
  type StoredSkillUsage,
} from './registry-store';
import {
  createSkillDocumentStore,
  type SkillDocumentStore,
} from './skill-files';
import {
  formatSkillId,
  isValidSkillName,
  isValidSkillNamespace,
  parseSkillId,
  type SkillDocument,
  validateReference,
  validateSkill,
} from './skill-format';
import {
  ADMIN_WRITABLE_SKILL_NAMESPACES,
  MAX_METADATA_BYTES,
  MAX_REFERENCES_PER_SKILL,
  MCP_SKILL_NAMESPACE_PREFIX,
  RESERVED_SKILL_NAMESPACES,
  TEMPLATE_SKILL_NAMESPACE,
  USER_SKILL_NAMESPACE,
} from './skills-config';

/** Rejected skill input; the message is safe to show to callers. */
export class SkillValidationError extends Error {}

/** Core bookkeeping of one skill. Dates serve UIs; turns serve relevance. */
export interface SkillUsage {
  createdAt: string;
  /** Moves only when description or body change. */
  updatedAt: string;
  lastReadAt: string | null;
  readCount: number;
  /** Agent turn positions, see {@link SkillRegistry.currentTurn}. */
  createdTurn: number;
  updatedTurn: number;
  lastReadTurn: number | null;
  /** True after an admin content change; reset by a namespace content write. Grants no protection. */
  userEdited: boolean;
  /** Namespace-owned JSON object. */
  metadata: Record<string, unknown>;
}

export interface Skill extends SkillDocument, SkillUsage {
  /** Qualified id `namespace/name`. */
  id: string;
  /** Source of the skill: the namespace of its contributor. */
  namespace: string;
  /** Reference file names (`references/<name>.md`), sorted. */
  references: string[];
}

export interface SkillContent {
  description: string;
  body: string;
}

export type SkillPatch = Partial<SkillContent>;

/** Initial usage for imported skills; applied only when the skill is created. */
export interface SkillSeed {
  createdAt?: string;
  updatedAt?: string;
  lastReadAt?: string | null;
  readCount?: number;
  userEdited?: boolean;
}

export interface SkillPutOptions {
  /** Replaces the namespace-owned metadata when given. */
  metadata?: Record<string, unknown>;
  seed?: SkillSeed;
  /** Rejects when bookkeeping cannot be persisted; the document stays written. */
  durable?: boolean;
}

export interface SkillReplaceOptions {
  /** Complete reference set by name; references missing from it are deleted. */
  references?: Record<string, string>;
  /** Replaces the metadata; omitted means empty. */
  metadata?: Record<string, unknown>;
}

export interface SkillReplaceResult {
  skill: Skill;
  /** False when a skill of this id existed before. */
  created: boolean;
}

/** Read/write access to one namespace, handed to its owning extension. */
export interface SkillNamespaceHandle {
  readonly namespace: string;
  list(): readonly Skill[];
  get(name: string): Skill | null;
  /** Creates or replaces a skill. Identical content does not count as a change. */
  put(
    name: string,
    content: SkillContent,
    options?: SkillPutOptions,
  ): Promise<Skill>;
  /** Replaces metadata without touching content or `updated*`; null when unknown. */
  setMetadata(
    name: string,
    metadata: Record<string, unknown>,
  ): Promise<Skill | null>;
  delete(name: string): Promise<boolean>;
  /** Creates or replaces a reference file; counts as a content change. Null when the skill is unknown. */
  putReference(
    name: string,
    reference: string,
    content: string,
  ): Promise<Skill | null>;
  deleteReference(name: string, reference: string): Promise<boolean>;
  currentTurn(): number;
}

/** Agent-wide skills: documents under `skills/{namespace}/{name}/SKILL.md`. */
export interface SkillRegistry {
  start(): Promise<void>;
  /** Flushes the activity clock. */
  close(): Promise<void>;
  /** Coherent document and metadata read behind managed mutations. */
  snapshot(): Promise<readonly Skill[]>;
  /** All skills, sorted by id. */
  list(): readonly Skill[];
  get(id: string): Skill | null;
  /** Full `SKILL.md` content. */
  read(id: string): string | null;
  /** Content of one reference file. */
  readReference(id: string, reference: string): string | null;
  /** Admin reference write; sets `userEdited`. Null when the skill is unknown. */
  putReference(
    id: string,
    reference: string,
    content: string,
  ): Promise<Skill | null>;
  deleteReference(id: string, reference: string): Promise<boolean>;
  /** All skills with this bare name, sorted by id. */
  resolveName(name: string): readonly Skill[];
  /** Admin content change; sets `userEdited`. Null when unknown. */
  update(id: string, patch: SkillPatch): Promise<Skill | null>;
  /**
   * Admin create-or-replace of a whole skill in an
   * {@link ADMIN_WRITABLE_SKILL_NAMESPACES} namespace. Validates all input
   * before writing. Identical content keeps `updated*`. A content change marks
   * `user` skills user-edited and other namespaces' skills not.
   */
  put(
    id: string,
    content: SkillContent,
    options?: SkillReplaceOptions,
  ): Promise<SkillReplaceResult>;
  delete(id: string): Promise<boolean>;
  /** Checks run before any managed deletion, including template replacement. */
  addDeletionGuard(guard: (id: string) => void): () => void;
  /**
   * Makes the `templates` namespace hold exactly these skills: creates new,
   * rewrites changed and deletes missing ones. Validates all input before
   * writing. Unchanged skills keep their usage; rewrites clear `userEdited`.
   */
  replaceTemplateSkills(skills: readonly SkillDocument[]): Promise<Skill[]>;
  recordRead(id: string): Promise<void>;
  /** Advances the agent activity clock by one turn; persisted lazily. */
  tick(): void;
  currentTurn(): number;
  /** Throws for invalid, reserved, or foreign-owned namespaces; idempotent per owner. */
  claimNamespace(extensionIdentifier: string, namespace: string): void;
  /** Handle for a claimed namespace. */
  forNamespace(namespace: string): SkillNamespaceHandle;
}

export interface SkillRegistryOptions {
  dataDirectory: string;
  logger: ModuleLogger;
}

class SkillRegistryModule implements SkillRegistry {
  private readonly root: string;
  private readonly file: RegistryFile;
  private readonly namespaces = new Map<string, SkillDocumentStore>();
  private readonly claims = new Map<string, string>();
  private readonly handles = new Map<string, SkillNamespaceHandle>();
  private readonly deletionGuards = new Set<(id: string) => void>();
  private records: Record<string, StoredSkillUsage> = {};
  /**
   * Read-only stand-ins for documents without persisted bookkeeping. Never
   * persisted, so a later put can still apply its seed; any mutation
   * materializes them.
   */
  private readonly synthesized = new Set<string>();
  private unknownFields: Record<string, unknown> = {};
  private turn = 0;
  private turnDirty = false;
  private startPromise: Promise<void> | undefined;
  private work: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: SkillRegistryOptions) {
    this.root = join(options.dataDirectory, SKILLS_DIRECTORY);
    this.file = createRegistryFile(options.dataDirectory);
  }

  start(): Promise<void> {
    this.startPromise ??= this.load();
    return this.startPromise;
  }

  async close(): Promise<void> {
    if (!this.startPromise) return;
    await this.enqueue(async () => {
      if (this.turnDirty) await this.persist();
    });
  }

  snapshot(): Promise<readonly Skill[]> {
    return this.enqueue(async () => structuredClone(this.list()));
  }

  list(): readonly Skill[] {
    const skills: Skill[] = [];
    for (const namespace of [...this.namespaces.keys()].sort()) {
      skills.push(...this.listNamespace(namespace));
    }
    return skills;
  }

  get(id: string): Skill | null {
    const parsed = parseSkillId(id);
    if (!parsed) return null;
    return this.getSkill(parsed.namespace, parsed.name);
  }

  read(id: string): string | null {
    const parsed = parseSkillId(id);
    if (!parsed) return null;
    return this.namespaces.get(parsed.namespace)?.read(parsed.name) ?? null;
  }

  readReference(id: string, reference: string): string | null {
    const parsed = parseSkillId(id);
    if (!parsed) return null;
    return (
      this.namespaces
        .get(parsed.namespace)
        ?.readReference(parsed.name, reference) ?? null
    );
  }

  putReference(
    id: string,
    reference: string,
    content: string,
  ): Promise<Skill | null> {
    return this.enqueue(async () => {
      const parsed = parseSkillId(id);
      if (!parsed) return null;
      return this.putSkillReference(
        parsed.namespace,
        parsed.name,
        reference,
        content,
        true,
      );
    });
  }

  deleteReference(id: string, reference: string): Promise<boolean> {
    return this.enqueue(async () => {
      const parsed = parseSkillId(id);
      if (!parsed) return false;
      return this.deleteSkillReference(
        parsed.namespace,
        parsed.name,
        reference,
        true,
      );
    });
  }

  resolveName(name: string): readonly Skill[] {
    if (!isValidSkillName(name)) return [];
    return [...this.namespaces.keys()]
      .sort()
      .map((namespace) => this.getSkill(namespace, name))
      .filter((skill): skill is Skill => skill !== null);
  }

  update(id: string, patch: SkillPatch): Promise<Skill | null> {
    return this.enqueue(async () => {
      const parsed = parseSkillId(id);
      if (!parsed) return null;
      const store = this.namespaces.get(parsed.namespace);
      const existing = store?.get(parsed.name);
      if (!store || !existing) return null;
      const next = normalize({
        name: existing.name,
        description: patch.description ?? existing.description,
        body: patch.body ?? existing.body,
      });
      const changed = !sameContent(existing, next);
      if (!changed) return this.getSkill(parsed.namespace, parsed.name);
      await store.write(next);
      const record = this.materialize(id);
      record.updatedAt = new Date().toISOString();
      record.updatedTurn = this.turn;
      record.userEdited = true;
      await this.persistSafely();
      return this.getSkill(parsed.namespace, parsed.name);
    });
  }

  put(
    id: string,
    content: SkillContent,
    options: SkillReplaceOptions = {},
  ): Promise<SkillReplaceResult> {
    return this.enqueue(async () => {
      const parsed = parseSkillId(id);
      if (!parsed) throw new SkillValidationError(`invalid skill id "${id}"`);
      const { namespace, name } = parsed;
      if (!ADMIN_WRITABLE_SKILL_NAMESPACES.includes(namespace)) {
        throw new SkillValidationError(
          `Skill namespace "${namespace}" is not writable`,
        );
      }
      // Reject the entire skill before changing any file.
      const next = normalize({ name, ...content });
      const metadata = normalizeMetadata(options.metadata ?? {});
      const references = new Map<string, string>();
      for (const [reference, text] of Object.entries(
        options.references ?? {},
      )) {
        const normalized = text.trim();
        const problem = validateReference(reference, normalized);
        if (problem) throw new SkillValidationError(problem);
        references.set(reference, normalized);
      }
      if (references.size > MAX_REFERENCES_PER_SKILL) {
        throw new SkillValidationError(
          `A skill holds at most ${MAX_REFERENCES_PER_SKILL} references`,
        );
      }

      const store = await this.storeFor(namespace);
      const existing = store.get(name);
      let changed = !existing || !sameContent(existing, next);
      if (changed) await store.write(next);
      // Deleting first keeps the reference count within the limit.
      for (const reference of store.listReferences(name)) {
        if (references.has(reference)) continue;
        await store.deleteReference(name, reference);
        changed = true;
      }
      for (const [reference, text] of references) {
        if (store.readReference(name, reference) === text) continue;
        await store.writeReference(name, reference, text);
        changed = true;
      }

      const seeded =
        !existing ||
        !Object.hasOwn(this.records, id) ||
        this.synthesized.has(id);
      const userEdited = namespace === USER_SKILL_NAMESPACE;
      const record = seeded
        ? this.createRecord(id, new Date().toISOString(), { userEdited })
        : this.materialize(id);
      let dirty = seeded;
      if (!seeded && changed) {
        record.updatedAt = new Date().toISOString();
        record.updatedTurn = this.turn;
        record.userEdited = userEdited;
        dirty = true;
      }
      if (!sameJson(record.metadata, metadata)) {
        record.metadata = metadata;
        dirty = true;
      }
      if (dirty) await this.persistSafely();
      return {
        skill: this.getSkill(namespace, name) as Skill,
        created: !existing,
      };
    });
  }

  delete(id: string): Promise<boolean> {
    return this.enqueue(async () => {
      const parsed = parseSkillId(id);
      if (!parsed) return false;
      return this.deleteSkill(parsed.namespace, parsed.name);
    });
  }

  addDeletionGuard(guard: (id: string) => void): () => void {
    this.deletionGuards.add(guard);
    return () => {
      this.deletionGuards.delete(guard);
    };
  }

  replaceTemplateSkills(skills: readonly SkillDocument[]): Promise<Skill[]> {
    return this.enqueue(async () => {
      const namespace = TEMPLATE_SKILL_NAMESPACE;
      const next = new Map<string, SkillDocument>();
      for (const skill of skills) {
        if (next.has(skill.name)) {
          throw new SkillValidationError(
            `Duplicate skill name "${skill.name}"`,
          );
        }
        next.set(skill.name, normalize(skill));
      }
      // Reject the entire replacement before changing any document.
      for (const existing of this.listNamespace(namespace)) {
        if (!next.has(existing.name)) this.checkDeletion(existing.id);
      }
      for (const { name, description, body } of next.values()) {
        await this.putSkill(namespace, name, { description, body });
      }
      for (const existing of this.listNamespace(namespace)) {
        if (!next.has(existing.name)) {
          await this.deleteSkill(namespace, existing.name);
        }
      }
      return this.listNamespace(namespace);
    });
  }

  recordRead(id: string): Promise<void> {
    return this.enqueue(async () => {
      if (!this.get(id)) return;
      const record = this.materialize(id);
      record.lastReadAt = new Date().toISOString();
      record.lastReadTurn = this.turn;
      record.readCount += 1;
      await this.persistSafely();
    });
  }

  tick(): void {
    this.turn += 1;
    this.turnDirty = true;
  }

  currentTurn(): number {
    return this.turn;
  }

  claimNamespace(extensionIdentifier: string, namespace: string): void {
    assertNamespace(namespace);
    const owner = this.claims.get(namespace);
    if (owner !== undefined && owner !== extensionIdentifier) {
      throw new Error(
        `Skill namespace "${namespace}" is already claimed by "${owner}"`,
      );
    }
    this.claims.set(namespace, extensionIdentifier);
  }

  forNamespace(namespace: string): SkillNamespaceHandle {
    if (!this.claims.has(namespace)) {
      throw new Error(`Skill namespace "${namespace}" is not claimed`);
    }
    let handle = this.handles.get(namespace);
    if (!handle) {
      handle = this.createHandle(namespace);
      this.handles.set(namespace, handle);
    }
    return handle;
  }

  private createHandle(namespace: string): SkillNamespaceHandle {
    return {
      namespace,
      list: () => this.listNamespace(namespace),
      get: (name) => this.getSkill(namespace, name),
      put: (name, content, options) =>
        this.enqueue(() => this.putSkill(namespace, name, content, options)),
      setMetadata: (name, metadata) =>
        this.enqueue(() => this.setSkillMetadata(namespace, name, metadata)),
      delete: (name) => this.enqueue(() => this.deleteSkill(namespace, name)),
      putReference: (name, reference, content) =>
        this.enqueue(() =>
          this.putSkillReference(namespace, name, reference, content, false),
        ),
      deleteReference: (name, reference) =>
        this.enqueue(() =>
          this.deleteSkillReference(namespace, name, reference, false),
        ),
      currentTurn: () => this.turn,
    };
  }

  private async putSkill(
    namespace: string,
    name: string,
    content: SkillContent,
    options: SkillPutOptions = {},
  ): Promise<Skill> {
    const next = normalize({ name, ...content });
    const metadata =
      options.metadata === undefined
        ? undefined
        : normalizeMetadata(options.metadata);
    const store = await this.storeFor(namespace);
    const existing = store.get(name);
    const id = formatSkillId(namespace, name);
    const changed = !existing || !sameContent(existing, next);
    if (changed) await store.write(next);

    // A document without persisted bookkeeping counts as new, so a re-run
    // after a crash between document and bookkeeping write keeps its seed.
    const seeded =
      !existing || !Object.hasOwn(this.records, id) || this.synthesized.has(id);
    const at = new Date().toISOString();
    const record = seeded
      ? this.createRecord(id, at, options.seed)
      : this.materialize(id);
    let dirty = seeded;
    if (existing && changed) {
      record.updatedAt = at;
      record.updatedTurn = this.turn;
      record.userEdited = false;
      dirty = true;
    }
    if (metadata !== undefined && !sameJson(record.metadata, metadata)) {
      record.metadata = metadata;
      dirty = true;
    }
    if (options.durable) await this.persist();
    else if (dirty) await this.persistSafely();
    return this.getSkill(namespace, name) as Skill;
  }

  private async setSkillMetadata(
    namespace: string,
    name: string,
    metadata: Record<string, unknown>,
  ): Promise<Skill | null> {
    if (!this.namespaces.get(namespace)?.get(name)) return null;
    const normalized = normalizeMetadata(metadata);
    const id = formatSkillId(namespace, name);
    const record = this.ensureRecord(id);
    if (!sameJson(record.metadata, normalized)) {
      this.synthesized.delete(id);
      record.metadata = normalized;
      await this.persistSafely();
    }
    return this.getSkill(namespace, name);
  }

  private async putSkillReference(
    namespace: string,
    name: string,
    reference: string,
    content: string,
    userEdited: boolean,
  ): Promise<Skill | null> {
    const store = this.namespaces.get(namespace);
    if (!store?.get(name)) return null;
    const problem = validateReference(reference, content.trim());
    if (problem) throw new SkillValidationError(problem);
    const existing = store.readReference(name, reference);
    if (
      existing === null &&
      store.listReferences(name).length >= MAX_REFERENCES_PER_SKILL
    )
      throw new SkillValidationError(
        `A skill holds at most ${MAX_REFERENCES_PER_SKILL} references`,
      );
    if (existing !== content.trim()) {
      await store.writeReference(name, reference, content);
      await this.touch(formatSkillId(namespace, name), userEdited);
    }
    return this.getSkill(namespace, name);
  }

  private async deleteSkillReference(
    namespace: string,
    name: string,
    reference: string,
    userEdited: boolean,
  ): Promise<boolean> {
    const store = this.namespaces.get(namespace);
    if (!store?.get(name)) return false;
    if (!(await store.deleteReference(name, reference))) return false;
    await this.touch(formatSkillId(namespace, name), userEdited);
    return true;
  }

  private async touch(id: string, userEdited: boolean): Promise<void> {
    const record = this.materialize(id);
    record.updatedAt = new Date().toISOString();
    record.updatedTurn = this.turn;
    record.userEdited = userEdited;
    await this.persistSafely();
  }

  private async deleteSkill(namespace: string, name: string): Promise<boolean> {
    const store = this.namespaces.get(namespace);
    if (!store?.get(name)) return false;
    const id = formatSkillId(namespace, name);
    this.checkDeletion(id);
    await store.delete(name);
    delete this.records[id];
    this.synthesized.delete(id);
    await this.persistSafely();
    return true;
  }

  private checkDeletion(id: string): void {
    for (const guard of this.deletionGuards) {
      try {
        guard(id);
      } catch (error) {
        throw new SkillValidationError(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private listNamespace(namespace: string): Skill[] {
    const store = this.namespaces.get(namespace);
    if (!store) return [];
    return store.list().map((document) => this.toSkill(namespace, document));
  }

  private getSkill(namespace: string, name: string): Skill | null {
    const document = this.namespaces.get(namespace)?.get(name);
    return document ? this.toSkill(namespace, document) : null;
  }

  private toSkill(namespace: string, document: SkillDocument): Skill {
    const id = formatSkillId(namespace, document.name);
    const record = this.ensureRecord(id);
    return {
      id,
      namespace,
      name: document.name,
      description: document.description,
      body: document.body,
      references: [
        ...(this.namespaces.get(namespace)?.listReferences(document.name) ??
          []),
      ],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastReadAt: record.lastReadAt,
      readCount: record.readCount,
      createdTurn: record.createdTurn,
      updatedTurn: record.updatedTurn,
      lastReadTurn: record.lastReadTurn,
      userEdited: record.userEdited,
      metadata: structuredClone(record.metadata),
    };
  }

  /** Bookkeeping for an existing document, created lazily when missing. */
  private ensureRecord(id: string): StoredSkillUsage {
    const existing = Object.hasOwn(this.records, id)
      ? this.records[id]
      : undefined;
    if (existing) return existing;
    const record = this.createRecord(id, new Date().toISOString());
    this.synthesized.add(id);
    return record;
  }

  /** Bookkeeping that is about to change and must be persisted from now on. */
  private materialize(id: string): StoredSkillUsage {
    const record = this.ensureRecord(id);
    this.synthesized.delete(id);
    return record;
  }

  private createRecord(
    id: string,
    at: string,
    seed: SkillSeed = {},
  ): StoredSkillUsage {
    const createdAt = seed.createdAt ?? at;
    const record: StoredSkillUsage = {
      createdAt,
      updatedAt: seed.updatedAt ?? createdAt,
      lastReadAt: seed.lastReadAt ?? null,
      readCount: seed.readCount ?? 0,
      createdTurn: this.turn,
      updatedTurn: this.turn,
      lastReadTurn: seed.lastReadAt ? this.turn : null,
      userEdited: seed.userEdited ?? false,
      metadata: {},
    };
    this.records[id] = record;
    this.synthesized.delete(id);
    return record;
  }

  private async storeFor(namespace: string): Promise<SkillDocumentStore> {
    let store = this.namespaces.get(namespace);
    if (!store) {
      store = this.createStore(namespace);
      this.namespaces.set(namespace, store);
    }
    await store.start();
    return store;
  }

  private createStore(namespace: string): SkillDocumentStore {
    return createSkillDocumentStore(
      join(this.root, namespace),
      this.options.logger,
    );
  }

  private async load(): Promise<void> {
    const document = await this.file.load();
    if (document) {
      const { turn, skills, ...unknownFields } = document;
      this.turn = turn;
      this.records = { ...skills };
      this.unknownFields = unknownFields;
    }
    const entries = await readdir(this.root, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (
        !isValidSkillNamespace(entry.name) ||
        entry.name.startsWith(MCP_SKILL_NAMESPACE_PREFIX)
      ) {
        this.options.logger.warn(
          { namespace: entry.name },
          'Skipping skill folder with an invalid namespace',
        );
        continue;
      }
      const store = this.createStore(entry.name);
      await store.start();
      this.namespaces.set(entry.name, store);
    }
  }

  /** Files are the source of truth: bookkeeping failures are logged only. */
  private async persistSafely(): Promise<void> {
    try {
      await this.persist();
    } catch (error) {
      this.options.logger.warn({ error }, 'Writing skill bookkeeping failed');
    }
  }

  private async persist(): Promise<void> {
    const records: Record<string, StoredSkillUsage> = {};
    const skills: Record<string, StoredSkillUsage> = {};
    for (const [id, record] of Object.entries(this.records)) {
      const parsed = parseSkillId(id);
      if (!parsed || !this.namespaces.get(parsed.namespace)?.get(parsed.name)) {
        this.synthesized.delete(id);
        continue;
      }
      records[id] = record;
      if (!this.synthesized.has(id)) skills[id] = record;
    }
    this.records = records;
    const turn = this.turn;
    await this.file.save({ ...this.unknownFields, turn, skills });
    if (this.turn === turn) this.turnDirty = false;
  }

  private enqueue<T>(action: () => Promise<T>): Promise<T> {
    const previous = this.work;
    const result = this.start().then(() => previous.then(action, action));
    this.work = result.catch(() => undefined);
    return result;
  }
}

function normalize(document: SkillDocument): SkillDocument {
  const next = {
    name: document.name,
    description: document.description.trim(),
    body: document.body.trim(),
  };
  const reason = validateSkill(next);
  if (reason) throw new SkillValidationError(reason);
  return next;
}

function sameContent(left: SkillDocument, right: SkillDocument): boolean {
  return left.description === right.description && left.body === right.body;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertNamespace(namespace: string): void {
  if (!isValidSkillNamespace(namespace)) {
    throw new Error(`Invalid skill namespace "${namespace}"`);
  }
  if (
    RESERVED_SKILL_NAMESPACES.includes(namespace) ||
    namespace.startsWith(MCP_SKILL_NAMESPACE_PREFIX)
  ) {
    throw new Error(`Skill namespace "${namespace}" is reserved`);
  }
}

/** Validates metadata and returns its JSON round-tripped copy. */
function normalizeMetadata(
  metadata: Record<string, unknown>,
): Record<string, unknown> {
  if (
    typeof metadata !== 'object' ||
    metadata === null ||
    Array.isArray(metadata)
  ) {
    throw new SkillValidationError('metadata must be a JSON object');
  }
  let serialized: string;
  try {
    serialized = JSON.stringify(metadata);
  } catch {
    throw new SkillValidationError('metadata is not JSON-serializable');
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_METADATA_BYTES) {
    throw new SkillValidationError('metadata too large');
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

export function createSkillRegistry(
  options: SkillRegistryOptions,
): SkillRegistry {
  return new SkillRegistryModule(options);
}
