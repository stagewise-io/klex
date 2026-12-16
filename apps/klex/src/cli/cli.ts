import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

import { createLogger } from '@stagewise/logger';

import { type Deployment, resolveDeployment } from '@/product-analytics';
import { KLEX_VERSION } from '@/release';
import {
  parseTelemetryLevel,
  resolveTelemetryEndpoint,
  resolveTelemetryMode,
  TELEMETRY_ALLOW_INSECURE_ENV,
  TELEMETRY_DEBUG_ENV,
  TELEMETRY_DISABLE_ENV,
  TELEMETRY_ENDPOINT_ENV,
  TELEMETRY_LEVEL_ENV,
  type TelemetryMode,
} from '@/telemetry-config';

export interface CliOptions {
  /** Explicit agent directory, or undefined in interactive discovery mode. */
  dataDirectory: string | undefined;
  /** Root containing discoverable agent directories. */
  agentRoot: string;
  /** Create a fresh agent instead of opening the picker. */
  createAgent: boolean;
  /** Local-only name, used only with --create-bot --no-cloud. */
  agentName: string | undefined;
  cloudEnabled: boolean;
  cloudBaseUrl: string;
  /** OTLP base URL. Undefined means telemetry is off. */
  telemetryEndpoint: string | undefined;
  /** Effective process-wide telemetry level. Never read from config. */
  telemetryLevel: TelemetryMode;
  /** Accept a plain-HTTP telemetry endpoint for any host. */
  telemetryAllowInsecure: boolean;
  /**
   * Aggregate-only product analytics. On by default; CLI/env only, never
   * configurable from the UI or config.json.
   */
  analyticsEnabled: boolean;
  /**
   * Deployment label reported in analytics. Resolved here so the reported
   * value is always the one the CLI/env precedence produced.
   */
  deployment: Deployment;
  cloudEnrollToken: string | undefined;
  headless: boolean;
  /**
   * Install updates automatically and restart once the agent is idle or the
   * drain deadline passed. Independent of `headless`.
   */
  autoUpdate: boolean;
  /**
   * Let the interactive app check GitHub for releases. Cannot be off while
   * `autoUpdate` is on. `DO_NOT_TRACK` does not affect it.
   */
  updateCheck: boolean;
  dangerousLocalAdminApiPort: number | undefined;
  healthPort: number | undefined;
  healthHost: string;
  allowDangerousUnsecureCloud: boolean;
  verbose: boolean;
  /**
   * Diagnostic: load every native dependency and exit. Used by the packaged
   * executable smoke test. Deliberately undocumented in --help.
   */
  verifyNative: boolean;
}

/**
 * Blank is not a path. An empty or whitespace-only value would otherwise pass
 * `??` and turn an absolute default into a cwd-relative one, which is exactly
 * the per-directory agent split this resolution exists to prevent.
 */
function pathOrUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed === '' ? undefined : trimmed;
}

function portOrUndefined(
  value: string | undefined,
  name = 'local Admin API',
): number | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === '') return undefined;
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name} port: ${value}`);
  }

  const port = Number(trimmed);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`Invalid ${name} port: ${value}`);
  }
  return port;
}

const CLI_OPTIONS = {
  'data-dir': { type: 'string', short: 'd' },
  'create-bot': { type: 'boolean' },
  'bot-name': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  headless: { type: 'boolean', short: 'H' },
  'auto-update': { type: 'boolean' },
  'update-check': { type: 'boolean' },
  'cloud-base-url': { type: 'string' },
  'telemetry-endpoint': { type: 'string' },
  'telemetry-debug': { type: 'boolean' },
  'telemetry-level': { type: 'string' },
  'telemetry-allow-insecure': { type: 'boolean' },
  'disable-telemetry': { type: 'boolean' },
  analytics: { type: 'boolean' },
  deployment: { type: 'string' },
  cloud: { type: 'boolean' },
  'cloud-enroll-token': { type: 'string' },
  'dangerous-local-admin-api-port': { type: 'string' },
  'health-port': { type: 'string' },
  'allow-dangerous-unsecure-cloud': { type: 'boolean' },
  verbose: { type: 'boolean', short: 'v' },
  version: { type: 'boolean' },
  // Diagnostic flag, intentionally absent from printHelp().
  'verify-native': { type: 'boolean' },
} as const;

export function parseCliArgs(argv: string[]): CliOptions {
  const { values } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowNegative: true,
  });

  // Bare, parseable output on stdout. Deliberately not routed through the
  // logger: printHelp() uses a logger and therefore prefixes a timestamp and
  // level, which the installer cannot parse.
  if (values.version) {
    process.stdout.write(`${KLEX_VERSION}\n`);
    process.exit(0);
  }

  if (values.help) {
    printHelp();
    process.exit(0);
  }

  // The root is deterministic and CWD-independent. Interactive mode uses it
  // for first-level agent discovery; an explicit data directory bypasses it.
  const agentRoot = join(
    pathOrUndefined(process.env.KLEX_HOME) ?? join(homedir(), '.klex'),
    'agents',
  );
  const dataDirectory =
    pathOrUndefined(values['data-dir']) ??
    pathOrUndefined(process.env.KLEX_DATA_DIR);

  // CLI args take priority over env vars. --no-cloud sets values.cloud to false.
  const cloudEnabled =
    values.cloud !== undefined
      ? values.cloud
      : process.env.KLEX_NO_CLOUD !== '1';

  const cloudBaseUrl =
    values['cloud-base-url'] ??
    process.env.KLEX_CLOUD_BASE_URL ??
    'https://cloud.klex.bot';

  // Telemetry is opt-in: no default endpoint, and nothing is read from config.
  const telemetryDisabled =
    values['disable-telemetry'] ?? process.env[TELEMETRY_DISABLE_ENV] === '1';
  const telemetryDebug =
    values['telemetry-debug'] ?? process.env[TELEMETRY_DEBUG_ENV] === '1';
  const telemetryAllowInsecure =
    values['telemetry-allow-insecure'] ??
    process.env[TELEMETRY_ALLOW_INSECURE_ENV] === '1';
  const endpoint = resolveTelemetryEndpoint(
    values['telemetry-endpoint'] ?? process.env[TELEMETRY_ENDPOINT_ENV],
    { allowInsecure: telemetryAllowInsecure },
  );
  const telemetryLevel = resolveTelemetryMode({
    endpoint,
    debug: telemetryDebug,
    disabled: telemetryDisabled,
    level: parseTelemetryLevel(
      values['telemetry-level'] ?? process.env[TELEMETRY_LEVEL_ENV],
    ),
  });
  const telemetryEndpoint = telemetryLevel === 'no' ? undefined : endpoint;

  // CLI wins over env. --no-analytics sets values.analytics to false.
  const analyticsEnabled =
    values.analytics !== undefined
      ? values.analytics
      : process.env.KLEX_NO_ANALYTICS !== '1' &&
        process.env.DO_NOT_TRACK !== '1';

  // CLI wins over env, even when blank (blank resolves to self_hosted).
  const deployment = resolveDeployment(
    values.deployment ?? process.env.KLEX_DEPLOYMENT,
  );

  const cloudEnrollToken = pathOrUndefined(
    values['cloud-enroll-token'] ?? process.env.KLEX_CLOUD_ENROLLMENT_TOKEN,
  );
  const createAgent = values['create-bot'] ?? false;
  const agentName = pathOrUndefined(values['bot-name']);
  if (values['bot-name'] !== undefined && !createAgent) {
    throw new Error('--bot-name requires --create-bot');
  }
  if (createAgent) {
    if (dataDirectory !== undefined) {
      throw new Error(
        '--create-bot cannot be combined with --data-dir or KLEX_DATA_DIR',
      );
    }
    if (cloudEnabled) {
      if (values['bot-name'] !== undefined) {
        throw new Error(
          '--bot-name is only supported with --no-cloud; the cloud sets the name',
        );
      }
      if (!cloudEnrollToken) {
        throw new Error(
          '--create-bot requires --cloud-enroll-token or KLEX_CLOUD_ENROLLMENT_TOKEN when cloud is enabled',
        );
      }
    } else if (!agentName) {
      throw new Error('--create-bot --no-cloud requires --bot-name');
    }
  }

  // CLI wins over env. --no-headless sets values.headless to false.
  const headless = values.headless ?? process.env.KLEX_HEADLESS === '1';

  // CLI wins over env. --no-auto-update sets values['auto-update'] to false.
  const autoUpdate =
    values['auto-update'] ?? process.env.KLEX_AUTO_UPDATE === '1';

  // CLI wins over env. --no-update-check sets values['update-check'] to false.
  const updateCheck =
    values['update-check'] ?? process.env.KLEX_NO_UPDATE_CHECK !== '1';
  // Automatic updates need the check, and silently dropping either request
  // would surprise the operator.
  if (autoUpdate && !updateCheck) {
    throw new Error(
      '--auto-update or KLEX_AUTO_UPDATE cannot be combined with --no-update-check or KLEX_NO_UPDATE_CHECK',
    );
  }

  const dangerousLocalAdminApiPort = portOrUndefined(
    values['dangerous-local-admin-api-port'] ??
      process.env.KLEX_DANGEROUS_LOCAL_ADMIN_API_PORT,
  );

  const healthPort = portOrUndefined(
    values['health-port'] ?? process.env.KLEX_HEALTH_PORT,
    'health',
  );
  const healthHost = process.env.KLEX_HEALTH_HOST?.trim() || '0.0.0.0';

  const allowDangerousUnsecureCloud =
    values['allow-dangerous-unsecure-cloud'] !== undefined
      ? values['allow-dangerous-unsecure-cloud']
      : process.env.KLEX_ALLOW_UNSECURE_CLOUD === '1';

  const verbose = values.verbose ?? false;

  const verifyNative = values['verify-native'] ?? false;

  return {
    dataDirectory,
    agentRoot,
    createAgent,
    agentName,
    cloudEnabled,
    cloudBaseUrl,
    telemetryEndpoint,
    telemetryLevel,
    telemetryAllowInsecure,
    analyticsEnabled,
    deployment,
    cloudEnrollToken,
    headless,
    autoUpdate,
    updateCheck,
    dangerousLocalAdminApiPort,
    healthPort,
    healthHost,
    allowDangerousUnsecureCloud,
    verbose,
    verifyNative,
  };
}

/**
 * The interactive update banner's background check. Headless runs without
 * automatic updates never check; automatic updates own their own check.
 */
export function startsInteractiveUpdateCheck(
  options: Pick<CliOptions, 'headless' | 'autoUpdate' | 'updateCheck'>,
): boolean {
  return !options.headless && !options.autoUpdate && options.updateCheck;
}

/** Creation is a one-shot action; updates reopen the selected data directory. */
export function agentRestartArgs(argv: string[]): string[] {
  const { tokens } = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowNegative: true,
    tokens: true,
  });
  const removed = new Set<number>();
  for (const token of tokens) {
    if (
      token.kind !== 'option' ||
      !['create-bot', 'no-create-bot', 'bot-name'].includes(token.name)
    )
      continue;
    removed.add(token.index);
    if (token.value !== undefined && !token.inlineValue)
      removed.add(token.index + 1);
  }
  return argv.filter((_, index) => !removed.has(index));
}

function printHelp(): void {
  const logger = createLogger({
    name: 'klex',
    verbose: true,
    // process.exit() follows immediately; the async sink would race it.
    consoleSink: {
      write: (line) => {
        console.log(line);
        return true;
      },
      flush: async () => undefined,
    },
  });
  logger.info(
    `
Klex Bot v${KLEX_VERSION}

Usage: klex [options]

Options:
  -d, --data-dir <path>        Directory for bot data (overrides KLEX_DATA_DIR; interactive mode otherwise discovers bots under KLEX_HOME)
  --create-bot               Create, enroll (cloud mode), and start a new bot without the picker
  --bot-name <name>          Required with --create-bot --no-cloud; cloud mode gets its name from the cloud
  -H, --headless               Run without the interactive CLI UI (overrides KLEX_HEADLESS)
  --no-headless                Run with the interactive CLI UI (overrides KLEX_HEADLESS)
  --auto-update                Install updates automatically and restart once the bot is idle, or after a 10-minute drain timeout (overrides KLEX_AUTO_UPDATE)
  --no-auto-update             Disable automatic updates (overrides KLEX_AUTO_UPDATE)
  --no-update-check            Do not check GitHub for updates in the interactive app; cannot be combined with automatic updates (overrides KLEX_NO_UPDATE_CHECK)
  --update-check               Check for updates even if KLEX_NO_UPDATE_CHECK is set
  -h, --help                   Show this help message
  --version                    Print the version and exit
  --cloud-base-url <url>       Klex Cloud API base URL (overrides KLEX_CLOUD_BASE_URL, default: https://cloud.klex.bot)
  --telemetry-endpoint <url>   Enable telemetry and export to this OTLP base URL (overrides KLEX_TELEMETRY_ENDPOINT; telemetry is off without it)
  --telemetry-debug            Also export chat content and PII for this process; requires an endpoint (overrides KLEX_TELEMETRY_DEBUG)
  --telemetry-level <level>    Telemetry level: basic, advanced or debug; requires an endpoint (overrides KLEX_TELEMETRY_LEVEL, default: advanced)
  --telemetry-allow-insecure   Allow a plain-HTTP telemetry endpoint on any host, for cluster-internal collectors (overrides KLEX_TELEMETRY_ALLOW_INSECURE)
  --disable-telemetry          Force telemetry off even if an endpoint is set (overrides KLEX_DISABLE_TELEMETRY)
  --no-analytics               Disable anonymous aggregate usage analytics (overrides KLEX_NO_ANALYTICS and DO_NOT_TRACK)
  --analytics                  Enable analytics even if KLEX_NO_ANALYTICS or DO_NOT_TRACK is set
  --deployment <name>          Deployment label for analytics: self_hosted or cloud (overrides KLEX_DEPLOYMENT)
  --no-cloud                   Disable Klex Cloud connectivity (overrides KLEX_NO_CLOUD)
  --cloud                      Enable Klex Cloud connectivity (overrides KLEX_NO_CLOUD)
  --cloud-enroll-token <code>  Enrollment token for cloud enrollment (overrides KLEX_CLOUD_ENROLLMENT_TOKEN)
  --health-port <port>         Enable GET /livez and /readyz (overrides KLEX_HEALTH_PORT; disabled by default)
  --dangerous-local-admin-api-port <port>  Expose the unauthenticated Admin API on 127.0.0.1 (overrides KLEX_DANGEROUS_LOCAL_ADMIN_API_PORT)
  --allow-dangerous-unsecure-cloud  Allow http cloud base URL and ws tunnel (overrides KLEX_ALLOW_UNSECURE_CLOUD, default: false)
  -v, --verbose                   Enable verbose (pretty) logging (default: compact)

Environment:
  KLEX_HEALTH_PORT             Opt-in HTTP probe port; exposes no Admin API
  KLEX_HEALTH_HOST             Probe bind address (default: 0.0.0.0)
  KLEX_HOME                    Root directory for all Klex data (default: ~/.klex)
  KLEX_AUTO_UPDATE             Install updates automatically when set to 1
  KLEX_NO_UPDATE_CHECK         Do not check GitHub for updates when set to 1; DO_NOT_TRACK does not affect it
  KLEX_TELEMETRY_ENDPOINT      Enable telemetry and export to this OTLP base URL
  KLEX_TELEMETRY_HEADERS       JSON object of extra OTLP request headers
  KLEX_TELEMETRY_DEBUG         Enable debug telemetry (chat content and PII) when set to 1; requires an endpoint
  KLEX_TELEMETRY_LEVEL         Telemetry level: basic (metrics and warnings only), advanced (default) or debug
  KLEX_TELEMETRY_ALLOW_INSECURE  Allow a plain-HTTP telemetry endpoint on any host when set to 1; headers are refused over HTTP
  KLEX_DISABLE_TELEMETRY       Force telemetry off when set to 1
  KLEX_NO_ANALYTICS            Disable anonymous usage analytics when set to 1. Analytics send one
                               start event, cloud enrollment outcomes, then aggregate counts every
                               2 h (sessions, turns, steps), OS and architecture, Node version, and
                               process CPU and memory; no prompts, content, names, paths or
                               persistent IDs
  DO_NOT_TRACK                 Same as KLEX_NO_ANALYTICS when set to 1
  KLEX_DEPLOYMENT              Deployment label reported in analytics: self_hosted (default) or cloud;
                               set by hosting launchers, other values are reported as other
  KLEX_SHUTDOWN_TIMEOUT_MS      Maximum graceful shutdown time in milliseconds (default: 15000)
  KLEX_DRAIN_TIMEOUT_MS        Headless only: on SIGTERM, wait up to this many milliseconds for current
                               work to finish before shutting down (default: 300000, 0 disables).
                               Set the orchestrator's grace period above this plus
                               KLEX_SHUTDOWN_TIMEOUT_MS. A second SIGTERM or SIGINT exits at once
`,
  );
}
