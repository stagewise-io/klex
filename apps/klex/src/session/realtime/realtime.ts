import type { RootLogger } from '@stagewise/logger';
import type {
  LiveKitRoomTransportDescriptor,
  RealtimeMediaExtensionCapability,
} from '@stagewise/mcp-extension-realtime-media';

import type { ResolvedRealtimeProvider } from '@/config';
import type { Mcp } from '@/mcp';
import type { MediaTransportConnector } from '@/media-transport';
import {
  createLiveKitRoomMediaTransportConnector,
  type LiveKitRoomMediaTransportConnector,
  loadLiveKitSdk,
} from '@/media-transport/livekit-room';
import type {
  ConversationHost,
  InteractionModelMetadata,
  ToolActivityListener,
} from '@/session/interaction';

import {
  createGeminiLiveInteractionsProcessorFactory,
  createGeminiLiveProcessorFactory,
} from './gemini-live';
import { createGPTLiveProcessorFactory } from './gpt-live';
import type { RealtimeModelSessionFactory } from './model-session';
import { createOpenAIRealtimeProcessorFactory } from './openai-realtime';
import {
  createRealtimeSessionCoordinator,
  type RealtimeSessionCoordinator,
} from './session-coordinator';

export interface Realtime {
  start(): Promise<void>;
  close(): Promise<void>;
}

export interface RealtimeDependencies {
  logging: RootLogger;
  mcp: Mcp;
  /** Resolved for each new call; active calls retain their existing factory/session. */
  resolveProvider?: () => ResolvedRealtimeProvider | undefined;
  /** @deprecated Static provider compatibility for tests/callers. */
  provider?: ResolvedRealtimeProvider;
  /** Owner of canonical history, tools, and the generation lane. */
  conversationHost: ConversationHost;
  /** Default-session tool activity, rendered as call ambience. */
  onToolActivity?: (listener: ToolActivityListener) => () => void;
  /**
   * Transfers lifecycle ownership to the realtime module. The caller must not
   * close or reuse the connector after passing it to `createRealtime`.
   */
  ownedConnector: MediaTransportConnector<LiveKitRoomTransportDescriptor>;
  createCoordinator?: (
    connector: MediaTransportConnector<LiveKitRoomTransportDescriptor>,
    processorFactory: RealtimeModelSessionFactory,
  ) => RealtimeSessionCoordinator;
}

class RealtimeModule implements Realtime {
  private connector:
    | MediaTransportConnector<LiveKitRoomTransportDescriptor>
    | undefined;
  private coordinator: RealtimeSessionCoordinator | undefined;
  private startPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(private readonly deps: RealtimeDependencies) {}

  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    if (this.closePromise)
      return Promise.reject(new Error('Realtime module is closed'));
    this.startPromise = (async () => {
      const connector = this.deps.ownedConnector;
      this.connector = connector;
      const provider = this.resolveProvider();
      if (provider) this.createProviderFactory(provider);
      const processorFactory = this.createProcessorFactory();
      const coordinator =
        this.deps.createCoordinator?.(connector, processorFactory) ??
        createRealtimeSessionCoordinator({
          logging: this.deps.logging,
          mcp: this.deps.mcp,
          mediaTransportConnector: connector,
          processorFactory,
          conversationHost: this.deps.conversationHost,
          ...(this.deps.onToolActivity && {
            onToolActivity: this.deps.onToolActivity,
          }),
          resolveCallConfiguration: () => {
            const provider = this.resolveProvider();
            if (!provider)
              throw new Error('Realtime provider is no longer configured');
            return {
              model: provider.model as InteractionModelMetadata,
              processorFactory: this.createProviderFactory(provider),
            };
          },
        });
      this.coordinator = coordinator;
      try {
        await coordinator.start();
      } catch (error) {
        await coordinator.close().catch(() => undefined);
        await connector.close();
        this.connector = undefined;
        this.coordinator = undefined;
        throw error;
      }
    })();
    return this.startPromise;
  }

  private createProcessorFactory(): RealtimeModelSessionFactory {
    return {
      create: (options) => {
        const provider = this.resolveProvider();
        if (!provider)
          throw new Error('Realtime provider is no longer configured');
        return this.createProviderFactory(provider).create(options);
      },
    };
  }

  private resolveProvider(): ResolvedRealtimeProvider | undefined {
    return this.deps.resolveProvider?.() ?? this.deps.provider;
  }

  private createProviderFactory(
    provider: ResolvedRealtimeProvider,
  ): RealtimeModelSessionFactory {
    switch (provider.kind) {
      case 'openai-live':
        return createGPTLiveProcessorFactory({
          logging: this.deps.logging,
          config: provider.config,
          video: provider.model.inputCapabilities.image !== undefined,
        });
      case 'openai-realtime':
        return createOpenAIRealtimeProcessorFactory({
          logging: this.deps.logging,
          config: provider.config,
        });
      case 'gemini-live': {
        const options = {
          logging: this.deps.logging,
          config: provider.config,
          video: provider.model.inputCapabilities.image !== undefined,
        };
        return provider.config.api === 'live-interactions'
          ? createGeminiLiveInteractionsProcessorFactory(options)
          : createGeminiLiveProcessorFactory(options);
      }
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closePromise = (async () => {
      await this.startPromise?.catch(() => undefined);
      await this.coordinator?.close();
      await this.connector?.close();
      this.coordinator = undefined;
      this.connector = undefined;
    })();
    return this.closePromise;
  }
}

export function createRealtime(deps: RealtimeDependencies): Realtime {
  return new RealtimeModule(deps);
}

/**
 * Advertises video because the harness can consume it; each call still uses
 * it only when its model accepts image input.
 */
export const PRODUCTION_REALTIME_MEDIA_CAPABILITY = {
  transports: ['livekit-room'],
  media: ['audio', 'video'],
} as const satisfies RealtimeMediaExtensionCapability;

export function createProductionMediaTransportConnector(): LiveKitRoomMediaTransportConnector {
  return createLiveKitRoomMediaTransportConnector({ loadSdk: loadLiveKitSdk });
}
