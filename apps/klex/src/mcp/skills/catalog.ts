import { createHash } from 'node:crypto';

import type { Skill } from '@modelcontextprotocol/client/ext/skills';

import type { ModuleLogger } from '@stagewise/logger';

import type { McpSkillLimits, McpSkillsTrust } from '@/config';
import {
  MCP_SKILL_NAMESPACE_PREFIX,
  SKILL_NAME_PATTERN,
} from '@/skills/skills-config';

import type { McpSkillsClient } from '../connection';
import { safeDiagnosticError } from '../diagnostic-error';

const MIN_TTL_MS = 30_000;
/** Delay before retrying a failed listing. */
const RETRY_MS = MIN_TTL_MS;
const MAX_TTL_MS = 60 * 60_000;
const DEFAULT_TTL_MS = 10 * 60_000;
const SKILL_FILE = 'SKILL.md';
/** How long the first {@link McpSkillSource.ready} waits for trusted servers. */
const STARTUP_WAIT_MS = 5_000;

export type McpSkillTrust = Exclude<McpSkillsTrust, 'off'>;

/** One listed MCP skill, after validation and caps. */
export interface McpSkillEntry {
  /** `mcp-<server>/<name>`. */
  id: string;
  namespace: string;
  /** Configured server name: the skill's origin. */
  server: string;
  name: string;
  /** Whitespace-normalized and truncated to the configured length. */
  description: string;
  trust: McpSkillTrust;
  /** URI of the skill's `SKILL.md`. */
  uri: string;
  /** Supporting files, addressable as `loadSkill` references. */
  references: string[];
  /** Digest over the manifest; changes whenever any file changes. */
  version: string;
}

/** A skill the catalog refused or left out over a cap, reported instead of hidden. */
export interface McpSkillDrop {
  uri?: string;
  name?: string;
  reason: string;
}

/** One server's skills that failed validation and cannot be loaded. */
export interface McpSkillRefusals {
  server: string;
  trust: McpSkillTrust;
  drops: readonly McpSkillDrop[];
}

export interface McpSkillServerStatus {
  trust: McpSkillsTrust;
  /** The server declares the Skills extension. */
  supported: boolean;
  /** Listed skill names after caps. */
  skills: string[];
  dropped: McpSkillDrop[];
  /** Descriptions shortened to the configured length. */
  truncated: string[];
  lastError?: string;
  refreshedAt?: string;
}

export interface McpSkillSource {
  /**
   * Settles once every trusted server answered its first listing, or after a
   * short startup wait, so trusted skills that replaced pushed ones have no gap.
   */
  ready(): Promise<void>;
  /** Trusted servers first, then external; each in server config order, then name. */
  list(): readonly McpSkillEntry[];
  /** Skills over a cap, in the order of {@link list}: loadable, but not listed. */
  omitted(): readonly McpSkillEntry[];
  /** Refused skills of an enabled server, by its namespace. */
  refused(namespace: string): McpSkillRefusals | undefined;
  /** Fetches, verifies and caches `SKILL.md` and returns its body. */
  load(id: string, signal?: AbortSignal): Promise<string>;
  /** Fetches, verifies and caches one supporting file. */
  loadReference(
    id: string,
    reference: string,
    signal?: AbortSignal,
  ): Promise<string>;
  /** Verified body of the listed version, if loaded before. */
  cachedBody(id: string): string | undefined;
  cachedReference(id: string, reference: string): string | undefined;
  status(server: string): McpSkillServerStatus | undefined;
}

export interface McpSkillCatalogOptions {
  logger: ModuleLogger;
  limits(): McpSkillLimits;
  /** Configured servers in config order with their effective trust. */
  servers(): readonly { name: string; trust: McpSkillsTrust }[];
}

interface ValidEntry {
  raw: Skill;
  name: string;
  description: string;
  truncated: boolean;
  references: Map<string, string>;
  version: string;
}

interface ServerState {
  server: string;
  client?: McpSkillsClient;
  entries: ValidEntry[];
  dropped: McpSkillDrop[];
  supported: boolean;
  /** First listing answered, or the server has no Skills extension. */
  settled: boolean;
  lastError?: string;
  refreshedAt?: string;
  generation: number;
  refreshing?: Promise<void>;
  rerun: boolean;
  ttlTimer?: ReturnType<typeof setTimeout>;
  controller: AbortController;
}

interface Listing {
  entries: McpSkillEntry[];
  omitted: McpSkillEntry[];
  refused: Map<string, McpSkillRefusals>;
  /** Listed and omitted skills. */
  byId: Map<string, { entry: McpSkillEntry; valid: ValidEntry }>;
  capped: Map<string, McpSkillDrop[]>;
}

export class McpSkillCatalog implements McpSkillSource {
  private readonly states = new Map<string, ServerState>();
  private readonly cache = new Map<string, string>();
  private readonly inflight = new Map<string, Promise<string>>();
  private listing: Listing | undefined;
  private signature = '';
  private closed = false;
  private startup: Promise<void> | undefined;
  private settleStartup: (() => void) | undefined;

  constructor(private readonly options: McpSkillCatalogOptions) {}

  /** Starts serving `server`'s skills over `client`, replacing any earlier client. */
  attach(server: string, client: McpSkillsClient | undefined): void {
    if (this.closed) return;
    const state = this.state(server);
    state.client = client;
    state.supported = client !== undefined;
    if (!client) {
      state.settled = true;
      this.clear(state);
      this.checkStartup();
      return;
    }
    void this.refresh(server);
  }

  /** The connection dropped: keep the last listing until a reconnect re-lists. */
  detach(server: string): void {
    const state = this.states.get(server);
    if (!state) return;
    state.client = undefined;
    state.controller.abort();
    state.controller = new AbortController();
    if (state.ttlTimer) clearTimeout(state.ttlTimer);
    state.ttlTimer = undefined;
  }

  remove(server: string): void {
    const state = this.states.get(server);
    if (!state) return;
    this.detach(server);
    this.states.delete(server);
    this.update();
  }

  /** Re-lists `server`; concurrent calls coalesce into one follow-up run. */
  refresh(server: string): Promise<void> {
    const state = this.states.get(server);
    if (!state?.client || this.trustOf(server) === 'off')
      return Promise.resolve();
    if (state.refreshing) {
      state.rerun = true;
      return state.refreshing;
    }
    const run = async () => {
      do {
        state.rerun = false;
        await this.fetch(state);
      } while (state.rerun && state.client && !this.closed);
    };
    state.refreshing = run().finally(() => {
      state.refreshing = undefined;
    });
    return state.refreshing;
  }

  /** Applies config changes to trust, order and limits without reconnecting. */
  reconfigure(): void {
    for (const state of this.states.values()) {
      if (this.trustOf(state.server) === 'off') {
        if (state.entries.length || state.dropped.length) this.clear(state);
      } else if (state.client && !state.refreshedAt && !state.refreshing) {
        void this.refresh(state.server);
      }
    }
    this.update();
  }

  ready(): Promise<void> {
    if (!this.startup) {
      this.startup = new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, STARTUP_WAIT_MS);
        timer.unref?.();
        this.settleStartup = () => {
          clearTimeout(timer);
          this.settleStartup = undefined;
          resolve();
        };
      });
      this.checkStartup();
    }
    return this.startup;
  }

  close(): void {
    this.closed = true;
    this.settleStartup?.();
    for (const server of [...this.states.keys()]) this.detach(server);
  }

  list(): readonly McpSkillEntry[] {
    return this.compute().entries;
  }

  omitted(): readonly McpSkillEntry[] {
    return this.compute().omitted;
  }

  refused(namespace: string): McpSkillRefusals | undefined {
    return this.compute().refused.get(namespace);
  }

  async load(id: string, signal?: AbortSignal): Promise<string> {
    return this.read(id, undefined, signal);
  }

  async loadReference(
    id: string,
    reference: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return this.read(id, reference, signal);
  }

  cachedBody(id: string): string | undefined {
    const found = this.compute().byId.get(id);
    return found ? this.cache.get(cacheKey(found.valid)) : undefined;
  }

  cachedReference(id: string, reference: string): string | undefined {
    const found = this.compute().byId.get(id);
    const path = found?.valid.references.get(reference);
    return found && path !== undefined
      ? this.cache.get(cacheKey(found.valid, path))
      : undefined;
  }

  status(server: string): McpSkillServerStatus | undefined {
    const state = this.states.get(server);
    const trust = this.trustOf(server);
    if (!state) return undefined;
    const listing = this.compute();
    return {
      trust,
      supported: state.supported,
      skills: listing.entries
        .filter((entry) => entry.server === server)
        .map((entry) => entry.name),
      dropped: [...state.dropped, ...(listing.capped.get(server) ?? [])],
      truncated: state.entries
        .filter((entry) => entry.truncated)
        .map((entry) => entry.name),
      ...(state.lastError ? { lastError: state.lastError } : {}),
      ...(state.refreshedAt ? { refreshedAt: state.refreshedAt } : {}),
    };
  }

  private async read(
    id: string,
    reference: string | undefined,
    signal?: AbortSignal,
  ): Promise<string> {
    const found = this.compute().byId.get(id);
    if (!found) throw new Error(`Unknown MCP skill "${id}"`);
    const { entry, valid } = found;
    const path =
      reference === undefined ? undefined : valid.references.get(reference);
    if (reference !== undefined && path === undefined)
      throw new Error(`Unknown reference "${reference}" of ${id}`);
    const key = cacheKey(valid, path);
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;
    const pending = this.inflight.get(key);
    if (pending) return abortable(pending, signal);
    const state = this.states.get(entry.server);
    const client = state?.client;
    if (!state || !client)
      throw new Error(`MCP server "${entry.server}" is unavailable`);
    const limits = this.options.limits();
    const limit = path === undefined ? limits.bodyBytes : limits.skillBytes;
    // Shared by every caller, so only the server's lifetime may abort it.
    const work = (async () => {
      const file = await client.read(valid.raw, path, state.controller.signal);
      if (!file.verified)
        throw new Error(`${file.uri} has no digest to verify against`);
      if (file.bytes.byteLength > limit) {
        this.options.logger.warn(
          {
            server: entry.server,
            skill: entry.name,
            file: path ?? SKILL_FILE,
            bytes: file.bytes.byteLength,
            limit,
          },
          'MCP skill file exceeds the load limit and was not loaded',
        );
        throw new Error(
          `${path ?? SKILL_FILE} of ${id} exceeds ${limit} bytes`,
        );
      }
      const text =
        path === undefined
          ? (file.body ?? '')
          : (file.text ?? decodeText(file.bytes));
      if (text === undefined)
        throw new Error(`${path} of ${id} is not UTF-8 text`);
      const content = text.trim();
      if (path === undefined && !content)
        throw new Error(`${SKILL_FILE} of ${id} has no body`);
      // A refresh during the read may have replaced this version.
      if (this.compute().byId.get(id)?.valid.version === valid.version)
        this.cache.set(key, content);
      return content;
    })().finally(() => {
      this.inflight.delete(key);
    });
    this.inflight.set(key, work);
    return abortable(work, signal);
  }

  private async fetch(state: ServerState): Promise<void> {
    const client = state.client;
    if (!client) return;
    const generation = ++state.generation;
    const signal = state.controller.signal;
    let ttlMs = DEFAULT_TTL_MS;
    try {
      const listing = await client.list(signal);
      if (state.generation !== generation || state.client !== client) return;
      const { entries, dropped } = validate(
        listing.skills,
        this.options.limits(),
      );
      for (const invalid of listing.invalid)
        dropped.push({
          ...(invalid.uri ? { uri: invalid.uri } : {}),
          reason: `invalid entry: ${invalid.reason}`,
        });
      state.entries = entries;
      state.dropped = dropped;
      state.lastError = undefined;
      state.refreshedAt = new Date().toISOString();
      if (listing.ttlMs !== undefined) ttlMs = listing.ttlMs;
      if (dropped.length)
        this.options.logger.warn(
          { server: state.server, dropped },
          'MCP server skills were dropped',
        );
    } catch (error) {
      if (state.generation !== generation || signal.aborted) return;
      state.lastError = safeDiagnosticError(error).message;
      ttlMs = RETRY_MS;
      this.options.logger.warn(
        { server: state.server, error: state.lastError },
        'Listing MCP server skills failed; keeping the previous listing',
      );
    }
    if (state.client !== client || this.closed) return;
    state.settled = true;
    if (state.ttlTimer) clearTimeout(state.ttlTimer);
    state.ttlTimer = setTimeout(
      () => void this.refresh(state.server),
      Math.min(MAX_TTL_MS, Math.max(MIN_TTL_MS, ttlMs)),
    );
    state.ttlTimer.unref?.();
    this.update();
    this.checkStartup();
  }

  private checkStartup(): void {
    if (!this.settleStartup) return;
    const pending = this.options
      .servers()
      .some(
        (server) =>
          server.trust === 'trusted' && !this.states.get(server.name)?.settled,
      );
    if (!pending) this.settleStartup();
  }

  private state(server: string): ServerState {
    let state = this.states.get(server);
    if (!state) {
      state = {
        server,
        entries: [],
        dropped: [],
        supported: false,
        settled: false,
        generation: 0,
        rerun: false,
        controller: new AbortController(),
      };
      this.states.set(server, state);
    }
    return state;
  }

  private clear(state: ServerState): void {
    state.generation++;
    state.entries = [];
    state.dropped = [];
    state.refreshedAt = undefined;
    state.lastError = undefined;
    this.update();
  }

  private trustOf(server: string): McpSkillsTrust {
    return (
      this.options.servers().find((item) => item.name === server)?.trust ??
      'off'
    );
  }

  /** Recomputes the capped listing and logs when it changed. */
  private update(): void {
    this.listing = undefined;
    const listing = this.compute();
    const live = new Set<string>();
    for (const { valid } of listing.byId.values()) {
      live.add(cacheKey(valid));
      for (const path of valid.references.values())
        live.add(cacheKey(valid, path));
    }
    for (const key of this.cache.keys())
      if (!live.has(key)) this.cache.delete(key);
    const signature = JSON.stringify(
      listing.entries.map((entry) => [
        entry.id,
        entry.description,
        entry.trust,
        entry.version,
      ]),
    );
    if (signature === this.signature) return;
    const capped = [...listing.capped.values()].flat();
    if (capped.length)
      this.options.logger.warn(
        { dropped: capped },
        'MCP skills over the configured caps were left out of the catalogue',
      );
    this.signature = signature;
    this.options.logger.info(
      { skillCount: listing.entries.length },
      'MCP skill listing changed',
    );
  }

  private compute(): Listing {
    if (this.listing) return this.listing;
    const limits = this.options.limits();
    const servers = this.options.servers();
    const namespaces = namespacesFor(servers.map((server) => server.name));
    const entries = {
      trusted: { kept: [] as McpSkillEntry[], omitted: [] as McpSkillEntry[] },
      external: { kept: [] as McpSkillEntry[], omitted: [] as McpSkillEntry[] },
    };
    const refused: Listing['refused'] = new Map();
    const byId: Listing['byId'] = new Map();
    const capped: Listing['capped'] = new Map();
    let externalTotal = 0;
    for (const { name: server, trust } of servers) {
      const state = this.states.get(server);
      if (!state || trust === 'off') continue;
      const namespace = namespaces.get(server)!;
      const cap =
        trust === 'trusted'
          ? limits.trustedPerServer
          : Math.min(
              limits.externalPerServer,
              Math.max(0, limits.externalTotal - externalTotal),
            );
      if (state.dropped.length)
        refused.set(namespace, { server, trust, drops: state.dropped });
      const overflow = state.entries.slice(cap);
      if (overflow.length)
        capped.set(
          server,
          overflow.map((valid) => ({
            uri: valid.raw.uri,
            name: valid.name,
            reason:
              trust === 'trusted'
                ? `over the cap of ${limits.trustedPerServer} skills per trusted server`
                : `over the caps of ${limits.externalPerServer} skills per server and ${limits.externalTotal} across servers`,
          })),
        );
      if (trust === 'external')
        externalTotal += state.entries.length - overflow.length;
      for (const [index, valid] of state.entries.entries()) {
        const entry: McpSkillEntry = {
          id: `${namespace}/${valid.name}`,
          namespace,
          server,
          name: valid.name,
          description: valid.description,
          trust,
          uri: valid.raw.uri,
          references: [...valid.references.keys()],
          version: valid.version,
        };
        byId.set(entry.id, { entry, valid });
        entries[trust][index < cap ? 'kept' : 'omitted'].push(entry);
      }
    }
    const { trusted, external } = entries;
    this.listing = {
      entries: [...trusted.kept, ...external.kept],
      omitted: [...trusted.omitted, ...external.omitted],
      refused,
      byId,
      capped,
    };
    return this.listing;
  }
}

/** Per-entry checks; survivors are sorted by name for a stable fill order. */
function validate(
  skills: readonly Skill[],
  limits: McpSkillLimits,
): { entries: ValidEntry[]; dropped: McpSkillDrop[] } {
  const dropped: McpSkillDrop[] = [];
  const entries: ValidEntry[] = [];
  const names = new Set<string>();
  for (const raw of [...skills].sort((a, b) => compare(a.uri, b.uri))) {
    const name = String(raw.frontmatter.name);
    const drop = (reason: string) =>
      dropped.push({ uri: raw.uri, name: name.slice(0, 64), reason });
    if (name.length > limits.nameLength) {
      drop(`name longer than ${limits.nameLength} characters`);
      continue;
    }
    if (!SKILL_NAME_PATTERN.test(name)) {
      drop('name is not a lowercase slug');
      continue;
    }
    if (raw.resources === 'dynamic') {
      drop('dynamic skills have no digest manifest to verify');
      continue;
    }
    if (names.has(name)) {
      drop('another skill of this server has the same name');
      continue;
    }
    const root = raw.uri.slice(0, raw.uri.length - SKILL_FILE.length);
    const manifest = raw.resources.find((file) => file.uri === raw.uri);
    if (!raw.uri.endsWith(`/${SKILL_FILE}`) || !manifest) {
      drop(`the manifest does not list its ${SKILL_FILE}`);
      continue;
    }
    if (manifest.size > limits.bodyBytes) {
      drop(`${SKILL_FILE} is larger than ${limits.bodyBytes} bytes`);
      continue;
    }
    const total = raw.resources.reduce((sum, file) => sum + file.size, 0);
    if (total > limits.skillBytes) {
      drop(`files total more than ${limits.skillBytes} bytes`);
      continue;
    }
    const description = String(raw.frontmatter.description)
      .replace(/\s+/g, ' ')
      .trim();
    if (!description) {
      drop('empty description');
      continue;
    }
    const references = new Map<string, string>();
    for (const file of raw.resources) {
      if (file.uri === raw.uri || !file.uri.startsWith(root)) continue;
      const path = file.uri.slice(root.length);
      const reference = referenceName(path);
      if (!references.has(reference)) references.set(reference, path);
    }
    names.add(name);
    const truncated = description.length > limits.descriptionLength;
    entries.push({
      raw,
      name,
      description: truncated
        ? `${description.slice(0, limits.descriptionLength - 1)}…`
        : description,
      truncated,
      references: new Map([...references].sort(([a], [b]) => compare(a, b))),
      version: createHash('sha256')
        .update(
          JSON.stringify(
            raw.resources
              .map((file) => [file.uri, file.digest, file.size])
              .sort(),
          ),
        )
        .digest('hex'),
    });
  }
  entries.sort((a, b) => compare(a.name, b.name));
  return { entries, dropped };
}

/**
 * Reference name of a supporting file, shaped so `loadSkill`'s normalization
 * (`references/` prefix and `.md` suffix optional) maps it back.
 */
export function referenceName(path: string): string {
  return path.replace(/^references\//u, '').replace(/\.md$/iu, '');
}

/**
 * `mcp-<slug>` per server. A name that is not already its own slug, or whose
 * slug another server shares, gets a short hash so namespaces stay stable
 * across config order changes.
 */
export function namespacesFor(servers: readonly string[]): Map<string, string> {
  const slugs = new Map(servers.map((server) => [server, slug(server)]));
  const counts = new Map<string, number>();
  for (const value of slugs.values())
    counts.set(value, (counts.get(value) ?? 0) + 1);
  const result = new Map<string, string>();
  for (const [server, value] of slugs) {
    const plain =
      value === server &&
      counts.get(value) === 1 &&
      value.length <= 64 - MCP_SKILL_NAMESPACE_PREFIX.length;
    const suffix = plain
      ? ''
      : `-${createHash('sha256').update(server).digest('hex').slice(0, 6)}`;
    const base = (value || 'server').slice(
      0,
      64 - MCP_SKILL_NAMESPACE_PREFIX.length - suffix.length,
    );
    result.set(
      server,
      `${MCP_SKILL_NAMESPACE_PREFIX}${base.replace(/-+$/u, '')}${suffix}`,
    );
  }
  return result;
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
}

function cacheKey(valid: ValidEntry, path = SKILL_FILE): string {
  return `${valid.raw.uri}\u0000${valid.version}\u0000${path}`;
}

function decodeText(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function abortable<T>(work: Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}
