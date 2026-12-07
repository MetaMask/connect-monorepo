/* eslint-disable @typescript-eslint/no-misused-promises */
/* eslint-disable @typescript-eslint/naming-convention */
/* eslint-disable no-restricted-globals */
/* eslint-disable promise/always-return -- Event handlers */
/* eslint-disable no-async-promise-executor -- Async promise executor needed for complex flow */
import { analytics } from '@metamask/analytics';
import type { SessionRequest } from '@metamask/mobile-wallet-protocol-core';
import type { DappClient } from '@metamask/mobile-wallet-protocol-dapp-client';
import {
  type SessionProperties,
  getMultichainClient,
  type MultichainApiClient,
  type SessionData,
} from '@metamask/multichain-api-client';
import type { CaipAccountId, Json } from '@metamask/utils';
import { createDeferredPromise } from '@metamask/utils';
import * as uuid from 'uuid';

import {
  METAMASK_CONNECT_BASE_URL,
  METAMASK_DEEPLINK_BASE,
  MWP_RELAY_URL,
} from '../config';
import {
  getVersion,
  type InvokeMethodOptions,
  type MultichainOptions,
  type RPCAPI,
  type Scope,
  type StoreClient,
  TransportType,
} from '../domain';
import {
  extractErrorDiagnostics,
  getBaseAnalyticsProperties,
  isRejectionError,
} from './utils/analytics';
import {
  createLogger,
  enableDebug,
  isEnabled as isLoggerEnabled,
} from '../domain/logger';
import {
  type ConnectionRequest,
  type ExtendedTransport,
  MultichainCore,
  type ConnectionStatus,
} from '../domain/multichain';
import {
  getPlatformType,
  hasExtension,
  isSecure,
  PlatformType,
} from '../domain/platform';
import { RpcClient } from './rpc/handlers/rpcClient';
import { RequestRouter } from './rpc/requestRouter';
import { DefaultTransport } from './transports/default';
import { MultichainApiClientWrapperTransport } from './transports/multichainApiClientWrapper';
import {
  getDappId,
  getGlobalObject,
  mergeRequestedSessionWithExisting,
  openDeeplink,
  setupDappMetadata,
} from './utils';

export { getInfuraRpcUrls } from '../domain/multichain/api/infura';

// ENFORCE NAMESPACE THAT CAN BE DISABLED
const logger = createLogger('metamask-sdk:core');

const SINGLETON_KEY = '__METAMASK_CONNECT_MULTICHAIN_SINGLETON__';

type ReusableMultichainSingleton = {
  mergeOptions: (options: MultichainOptions) => void;
  options: MultichainOptions;
  storage: StoreClient;
  version?: string;
};

/**
 * Applies analytics defaults while preserving explicitly disabled analytics.
 *
 * @param analyticsOptions - Partial analytics options supplied by the consumer.
 * @returns Analytics options with defaults applied.
 */
function normalizeAnalyticsOptions(
  analyticsOptions: MultichainOptions['analytics'],
): Required<NonNullable<MultichainOptions['analytics']>> {
  return {
    ...(analyticsOptions ?? {}),
    enabled: analyticsOptions?.enabled ?? true,
    // eslint-disable-next-line @typescript-eslint/prefer-nullish-coalescing
    integrationType: analyticsOptions?.integrationType || 'direct',
  };
}

/**
 * Checks whether dapp-side analytics are enabled for the SDK instance.
 *
 * @param options - Current SDK options.
 * @returns Whether analytics events should be collected and sent.
 */
function isAnalyticsEnabled(options: MultichainOptions): boolean {
  return options.analytics?.enabled !== false;
}

/**
 * Wall-clock milliseconds since `startedAt`. Omitted when the clock is
 * unavailable or would be negative, so a bad clock never sends a duration.
 *
 * @param startedAt - `Date.now()` captured at the start of `connect()`.
 * @returns Non-negative duration, or undefined.
 */
function durationMs(startedAt: number | undefined): number | undefined {
  if (startedAt === undefined) {
    return undefined;
  }
  const duration = Date.now() - startedAt;
  return duration >= 0 ? duration : undefined;
}

/**
 * Sets up analytics globals using only APIs available on existing singleton
 * instances, including instances created by older bundled package copies.
 *
 * @param options - Current SDK options.
 * @param storage - Storage client for retrieving the anonymous ID.
 * @param setAnonId - Optional callback for updating the current instance anon ID.
 */
async function setupAnalyticsGlobals(
  options: MultichainOptions,
  storage: StoreClient,
  setAnonId?: (anonId: string | undefined) => void,
): Promise<void> {
  if (!isAnalyticsEnabled(options)) {
    setAnonId?.(undefined);
    analytics.disable();
    return;
  }

  const platform = getPlatformType();
  const isBrowser =
    platform === PlatformType.MetaMaskMobileWebview ||
    platform === PlatformType.DesktopWeb ||
    platform === PlatformType.MobileWeb;

  const isReactNative = platform === PlatformType.ReactNative;

  if (!isBrowser && !isReactNative) {
    return;
  }

  const dappId = getDappId(options.dapp);
  const anonId = await storage.getAnonId();
  setAnonId?.(anonId);

  const { integrationType } = options.analytics ?? {
    integrationType: '',
  };
  analytics.setGlobalProperty('mmconnect_versions', options.versions ?? {});
  analytics.setGlobalProperty('dapp_id', dappId);
  analytics.setGlobalProperty('anon_id', anonId);
  analytics.setGlobalProperty('platform', platform);
  if (integrationType) {
    analytics.setGlobalProperty('integration_types', [integrationType]);
  }
  analytics.enable();
}

export class MetaMaskConnectMultichain extends MultichainCore {
  readonly #provider: MultichainApiClient<RPCAPI>;

  readonly #providerTransportWrapper: MultichainApiClientWrapperTransport;

  #transport: ExtendedTransport | undefined = undefined;

  #dappClient: DappClient | undefined = undefined;

  #beforeUnloadListener: (() => void) | undefined;

  #transportType?: TransportType;

  public _status: ConnectionStatus = 'pending';

  #listener: (() => void | Promise<void>) | undefined;

  #anonId: string | undefined;

  #connectionSessionId: string | undefined;

  #connectionStartedAt: number | undefined;

  get status(): ConnectionStatus {
    return this._status;
  }

  set status(value: ConnectionStatus) {
    if (this._status === value) {
      return;
    }
    this._status = value;
    this.emit('stateChanged', value);
  }

  get provider(): MultichainApiClient<RPCAPI> {
    return this.#provider;
  }

  #transportOrThrow(): ExtendedTransport {
    if (!this.#transport) {
      throw new Error('Transport not initialized, establish connection first');
    }
    return this.#transport;
  }

  get dappClient(): DappClient {
    if (!this.#dappClient) {
      throw new Error('DappClient not initialized, establish connection first');
    }
    return this.#dappClient;
  }

  get transportType(): TransportType {
    return this.#transportType ?? TransportType.UNKNOWN;
  }

  get storage(): StoreClient {
    return this.options.storage;
  }

  get version(): string {
    return getVersion();
  }

  readonly #sdkInfo = `Sdk/Javascript SdkVersion/${getVersion()} Platform/${getPlatformType()} dApp/${this.options.dapp.url ?? this.options.dapp.name} dAppTitle/${this.options.dapp.name}`;

  constructor(options: MultichainOptions) {
    const withDappMetadata = setupDappMetadata(options);
    const allOptions = {
      ...withDappMetadata,
      ui: {
        ...withDappMetadata.ui,
        preferExtension: withDappMetadata.ui.preferExtension ?? true,
        showInstallModal: withDappMetadata.ui.showInstallModal ?? false,
        headless: withDappMetadata.ui.headless ?? false,
      },
      analytics: normalizeAnalyticsOptions(options.analytics),
      versions: {
        'connect-multichain': getVersion(),
        ...(options.versions ?? {}),
      },
    };

    super(allOptions);

    this.#providerTransportWrapper = new MultichainApiClientWrapperTransport(
      this,
      () => this.#transport,
    );
    this.#provider = getMultichainClient({
      transport: this.#providerTransportWrapper,
    });
  }

  // Creates a singleton instance of MetaMaskConnectMultichain.
  // If the singleton already exists, it merges the incoming options with the
  // existing singleton options for the following keys: `api.supportedNetworks`,
  // `analytics`, `versions`, `ui.*`, `mobile.*`, `transport.extensionId`,
  // `debug`. Take note that the value for `dapp` is not merged as it does not
  // make sense for subsequent calls to `createMultichainClient` to have a
  // different `dapp` value.
  static async create(
    options: MultichainOptions,
  ): Promise<MetaMaskConnectMultichain> {
    const globalObject = getGlobalObject();
    const existing = globalObject[SINGLETON_KEY] as
      | Promise<MetaMaskConnectMultichain | ReusableMultichainSingleton>
      | undefined;
    if (existing) {
      const instance = await existing;

      if (instance.version !== getVersion()) {
        console.warn(
          `MetaMask Connect does not support using multiple versions of @metamask/connect-multichain. ` +
            `Attempted to create a new instance with version ${getVersion()}, but an existing ${instance.version} singleton was already initialized. ` +
            `Using the existing ${instance.version} singleton. This is NOT supported and may lead to unexpected behavior. ` +
            `Please ensure there is only one version of @metamask/connect-multichain package resolved in your application.`,
        );
      }

      instance.mergeOptions(options);
      if (instance instanceof MetaMaskConnectMultichain) {
        await instance.#setupAnalytics();
      } else {
        await setupAnalyticsGlobals(instance.options, instance.storage);
      }
      if (options.debug) {
        enableDebug('metamask-sdk:*');
      }
      return instance as MetaMaskConnectMultichain;
    }

    const instancePromise = (async (): Promise<MetaMaskConnectMultichain> => {
      const instance = new MetaMaskConnectMultichain(options);
      const isEnabled = await isLoggerEnabled(
        'metamask-sdk:core',
        instance.options.storage,
      );
      if (isEnabled) {
        enableDebug('metamask-sdk:core');
      }
      await instance.#init();
      return instance;
    })().catch((error) => {
      globalObject[SINGLETON_KEY] = undefined;
      console.error('Error initializing MetaMaskConnectMultichain', error);
      throw error;
    });

    globalObject[SINGLETON_KEY] = instancePromise;

    return instancePromise;
  }

  /**
   * Sets up analytics globals for the current SDK options.
   */
  async #setupAnalytics(): Promise<void> {
    await setupAnalyticsGlobals(this.options, this.storage, (anonId) => {
      this.#anonId = anonId;
    });
  }

  /**
   * Restores a connection session id persisted by an earlier `connect()`.
   * A resume does not create an id and does not start the duration clock.
   */
  async #loadConnectionSession(): Promise<void> {
    try {
      this.#connectionSessionId =
        (await this.storage.getConnectionSessionId()) ?? undefined;
    } catch (error) {
      logger('Error reading connection session id', error);
    }
  }

  /**
   * Starts a new connection attempt. The id is kept in memory even when
   * persisting it fails, so this attempt's events can still be joined.
   */
  async #beginConnectionSession(): Promise<void> {
    this.#connectionSessionId = uuid.v4();
    this.#connectionStartedAt = Date.now();
    try {
      await this.storage.setConnectionSessionId(this.#connectionSessionId);
    } catch (error) {
      logger('Error persisting connection session id', error);
    }
  }

  /**
   * Drops the connection session id after disconnect, rejection, or failure.
   * The next `connect()` creates a new one.
   */
  async #forgetConnectionSession(): Promise<void> {
    this.#connectionSessionId = undefined;
    this.#connectionStartedAt = undefined;
    try {
      await this.storage.removeConnectionSessionId();
    } catch (error) {
      logger('Error clearing connection session id', error);
    }
  }

  #connectionSessionProps(includeDuration = false): {
    connection_session_id?: string;
    duration_ms?: number;
  } {
    const duration = includeDuration
      ? durationMs(this.#connectionStartedAt)
      : undefined;
    return {
      ...(this.#connectionSessionId
        ? { connection_session_id: this.#connectionSessionId }
        : {}),
      ...(duration === undefined ? {} : { duration_ms: duration }),
    };
  }

  async #onTransportNotification(payload: any): Promise<void> {
    if (
      typeof payload === 'object' &&
      payload !== null &&
      'method' in payload
    ) {
      if (payload.method === 'wallet_sessionChanged') {
        const sessionScopes =
          (payload.params as SessionData | undefined)?.sessionScopes ?? {};
        const hasScopes = Object.keys(sessionScopes).length > 0;
        // During passive init, status is already 'loaded' — don't downgrade to 'disconnected'
        // just because the extension has no active session yet.
        if (this.status === 'loaded' && !hasScopes) {
          return;
        }
        this.status = hasScopes ? 'connected' : 'disconnected';
      }

      this.emit(payload.method as string, payload.params ?? payload.result);
    }
  }

  async #getStoredTransport(): Promise<ExtendedTransport | undefined> {
    const transportType = await this.storage.getTransportType();
    const hasExtensionInstalled = await hasExtension();
    if (transportType) {
      if (transportType === TransportType.Browser) {
        if (hasExtensionInstalled) {
          const apiTransport = new DefaultTransport();
          this.#transport = apiTransport;
          this.#transportType = TransportType.Browser;
          this.#providerTransportWrapper.setupTransportNotificationListener();
          this.#listener = apiTransport.onNotification(
            this.#onTransportNotification.bind(this),
          );
          return apiTransport;
        }
      } else if (transportType === TransportType.MWP) {
        const { adapter: kvstore } = this.options.storage;
        const dappClient = await this.#createDappClient();
        const { MWPTransport } = await import('./transports/mwp');
        const apiTransport = new MWPTransport(dappClient, kvstore);
        this.#dappClient = dappClient;
        this.#transport = apiTransport;
        this.#transportType = TransportType.MWP;
        this.#providerTransportWrapper.setupTransportNotificationListener();
        this.#listener = apiTransport.onNotification(
          this.#onTransportNotification.bind(this),
        );
        return apiTransport;
      }

      await this.storage.removeTransportType();
    }

    return undefined;
  }

  async #setupTransport(): Promise<void> {
    const transport = await this.#getStoredTransport();
    if (transport) {
      if (!transport.isConnected()) {
        this.status = 'connecting';
        await transport.connect();
      }
      this.status = 'connected';
      if (this.#transportType === TransportType.MWP) {
        await this.storage.setTransportType(TransportType.MWP);
      } else {
        await this.storage.setTransportType(TransportType.Browser);
      }
    } else {
      this.status = 'loaded';
      const hasExtensionInstalled = await hasExtension();
      const preferExtension = this.options.ui.preferExtension ?? true;
      // Setup passive listening for extension wallet_sessionChanged events
      if (hasExtensionInstalled && preferExtension) {
        await this.#setupDefaultTransport({ persist: false });
        // Normally calling DefaultTransport.connect() ensures that the transport is initialized
        // and that wallet_sessionChanged (faked) is emitted. But because we are not
        // calling transport.connect(), we need to initialize DefaultTransport manually.
        try {
          await this.#transportOrThrow().init();
        } catch (error) {
          console.error('Passive init failed:', error);
        }
      }
    }
  }

  #buildConnectionMetadata(): ConnectionRequest['metadata'] {
    const metadata: ConnectionRequest['metadata'] = {
      dapp: this.options.dapp,
      sdk: { version: getVersion(), platform: getPlatformType() },
    };
    if (isAnalyticsEnabled(this.options) && this.#anonId) {
      metadata.analytics = {
        remote_session_id: this.#anonId,
        ...(this.#connectionSessionId
          ? { connection_session_id: this.#connectionSessionId }
          : {}),
      };
    }
    return metadata;
  }

  async #init(): Promise<void> {
    try {
      await this.#setupAnalytics();
      await this.#loadConnectionSession();
      await this.#setupTransport();
    } catch (error) {
      await this.storage.removeTransportType();
      this.status = 'pending';
      logger('MetaMaskSDK error during initialization', error);
    }
  }

  async #createDappClient(): Promise<DappClient> {
    const [mwpCore, { DappClient: DappClientClass }, { createKeyManager }] =
      await Promise.all([
        import('@metamask/mobile-wallet-protocol-core'),
        import('@metamask/mobile-wallet-protocol-dapp-client'),
        import('./transports/mwp/KeyManager'),
      ]);
    const keymanager = await createKeyManager();

    const { adapter: kvstore } = this.options.storage;
    const sessionstore = await mwpCore.SessionStore.create(kvstore);
    const websocket =
      // eslint-disable-next-line no-negated-condition
      typeof window !== 'undefined'
        ? WebSocket
        : (await import('ws')).WebSocket;
    const transport = await mwpCore.WebSocketTransport.create({
      url: MWP_RELAY_URL,
      kvstore,
      websocket,
    });
    const dappClient = new DappClientClass({
      transport,
      sessionstore,
      keymanager,
    });
    return dappClient;
  }

  async #setupMWP(): Promise<void> {
    if (this.#transportType === TransportType.MWP) {
      return;
    }
    const { adapter: kvstore } = this.options.storage;
    const dappClient = await this.#createDappClient();
    this.#dappClient = dappClient;
    const { MWPTransport } = await import('./transports/mwp');
    const apiTransport = new MWPTransport(dappClient, kvstore);
    this.#transport = apiTransport;
    this.#transportType = TransportType.MWP;
    this.#providerTransportWrapper.setupTransportNotificationListener();
    this.#listener = apiTransport.onNotification(
      this.#onTransportNotification.bind(this),
    );
    await this.storage.setTransportType(TransportType.MWP);
  }

  async #onBeforeUnload(): Promise<void> {
    // Fixes glitch with "connecting" state when modal is still visible and we close screen or refresh
    if (this.options.ui.factory.modal?.isMounted) {
      await this.storage.removeTransportType();
    }
  }

  #createBeforeUnloadListener(): () => void {
    const handler = this.#onBeforeUnload.bind(this);

    if (
      typeof window !== 'undefined' &&
      typeof window.addEventListener !== 'undefined'
    ) {
      window.addEventListener('beforeunload', handler);
    }
    return () => {
      if (
        typeof window !== 'undefined' &&
        typeof window.removeEventListener !== 'undefined'
      ) {
        window.removeEventListener('beforeunload', handler);
      }
    };
  }

  async #renderInstallModalAsync(
    desktopPreferred: boolean,
    scopes: Scope[],
    caipAccountIds: CaipAccountId[],
    sessionProperties?: SessionProperties,
  ): Promise<void> {
    const completion = createDeferredPromise();

    const createConnectionRequest = async (): Promise<ConnectionRequest> => {
      if (
        this.dappClient.state === 'CONNECTED' ||
        this.dappClient.state === 'CONNECTING'
      ) {
        await this.dappClient.disconnect();
      }

      // The session_request event carries the pending request needed to build
      // the deeplink / QR code. We resolve this deferred when it fires.
      const sessionRequestDeferred = createDeferredPromise<ConnectionRequest>();
      this.dappClient.on(
        'session_request',
        (sessionRequest: SessionRequest) => {
          sessionRequestDeferred.resolve({
            sessionRequest,
            metadata: this.#buildConnectionMetadata(),
          });
        },
      );

      // Start the connection flow in the background — it will eventually emit
      // session_request (resolving sessionRequestDeferred) and then either
      // succeed (handled by the successCallback below) or fail (rejecting
      // the outer completion deferred).
      this.#transportOrThrow()
        .connect({ scopes, caipAccountIds, sessionProperties })
        .then(async () => {
          await this.options.ui.factory.unload();
          this.options.ui.factory.modal?.unmount();
          this.status = 'connected';
          await this.storage.setTransportType(TransportType.MWP);
        })
        .catch(async (error) => {
          const { ProtocolError, ErrorCode } = await import(
            '@metamask/mobile-wallet-protocol-core'
          );
          if (error instanceof ProtocolError) {
            if (error.code !== ErrorCode.REQUEST_EXPIRED) {
              this.status = 'disconnected';
              await this.options.ui.factory.unload(error);
              completion.reject(error);
            }
            // If the request is expired the QR code is automatically regenerated — ignore this case
          } else {
            this.status = 'disconnected';
            const normalizedError =
              error instanceof Error ? error : new Error(String(error));
            await this.options.ui.factory.unload(normalizedError);
            completion.reject(normalizedError);
          }
        });

      return sessionRequestDeferred.promise;
    };

    this.options.ui.factory
      .renderInstallModal(
        desktopPreferred,
        createConnectionRequest,
        async (error?: Error) => {
          if (error) {
            await this.storage.removeTransportType();
            completion.reject(error);
          } else {
            await this.storage.setTransportType(TransportType.MWP);
            completion.resolve();
          }
        },
        (uri: string) => {
          this.emit('display_uri', uri);
        },
      )
      .catch((error) => {
        completion.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      });

    return completion.promise;
  }

  async #showInstallModal(
    desktopPreferred: boolean,
    scopes: Scope[],
    caipAccountIds: CaipAccountId[],
    sessionProperties?: SessionProperties,
  ): Promise<void> {
    // create the listener only once to avoid memory leaks
    this.#beforeUnloadListener ??= this.#createBeforeUnloadListener();

    // In headless mode, don't render UI but still emit display_uri events
    if (this.options.ui.headless) {
      await this.#headlessConnect(scopes, caipAccountIds, sessionProperties);
    } else {
      await this.#renderInstallModalAsync(
        desktopPreferred,
        scopes,
        caipAccountIds,
        sessionProperties,
      );
    }
  }

  /**
   * Handles connection in headless mode without rendering any UI.
   * Emits display_uri events to allow consumers to build custom QR code UI.
   *
   * @param scopes - The requested permission scopes
   * @param caipAccountIds - The requested account IDs
   * @param sessionProperties - Optional session properties
   */
  async #headlessConnect(
    scopes: Scope[],
    caipAccountIds: CaipAccountId[],
    sessionProperties?: SessionProperties,
  ): Promise<void> {
    if (
      this.dappClient.state === 'CONNECTED' ||
      this.dappClient.state === 'CONNECTING'
    ) {
      await this.dappClient.disconnect().catch(() => undefined);
    }

    // Listen for session_request to generate and emit the QR code link.
    // Captured as a named ref so the listener can be removed when the
    // connection settles — otherwise each #headlessConnect() call would leak
    // a listener that re-emits `display_uri` for every future session_request.
    const onSessionRequest = (sessionRequest: SessionRequest): void => {
      const connectionRequest: ConnectionRequest = {
        sessionRequest,
        metadata: this.#buildConnectionMetadata(),
      };
      const deeplink =
        this.options.ui.factory.createConnectionDeeplink(connectionRequest);
      this.emit('display_uri', deeplink);
    };
    this.dappClient.on('session_request', onSessionRequest);

    try {
      await this.#transportOrThrow().connect({
        scopes,
        caipAccountIds,
        sessionProperties,
      });
      this.status = 'connected';
      await this.storage.setTransportType(TransportType.MWP);
    } catch (error) {
      const { ProtocolError } = await import(
        '@metamask/mobile-wallet-protocol-core'
      );
      this.status = 'disconnected';
      await this.storage.removeTransportType();
      // In headless mode, we don't auto-regenerate QR codes since there's no modal to display them
      if (error instanceof ProtocolError || error instanceof Error) {
        throw error;
      }
      throw new Error(String(error));
    } finally {
      this.dappClient.off('session_request', onSessionRequest);
    }
  }

  async #setupDefaultTransport(
    options: { persist?: boolean } = { persist: true },
  ): Promise<DefaultTransport> {
    if (this.#transportType === TransportType.Browser) {
      return this.#transport as DefaultTransport;
    }

    if (options?.persist) {
      await this.storage.setTransportType(TransportType.Browser);
    }
    const transport = new DefaultTransport();
    this.#listener = transport.onNotification(
      this.#onTransportNotification.bind(this),
    );
    this.#transport = transport;
    this.#transportType = TransportType.Browser;
    this.#providerTransportWrapper.setupTransportNotificationListener();
    return transport;
  }

  async #deeplinkConnect(
    scopes: Scope[],
    caipAccountIds: CaipAccountId[],
    sessionProperties?: SessionProperties,
  ): Promise<void> {
    return new Promise<void>(async (resolve, reject) => {
      // Handle the response to the initial wallet_createSession request
      const dappClientMessageHandler = (payload: unknown): void => {
        if (
          typeof payload !== 'object' ||
          payload === null ||
          !('data' in payload)
        ) {
          return;
        }
        const data = payload.data as { result?: SessionData; error?: unknown };
        if (typeof data === 'object' && data !== null) {
          // optimistically assume any error is due to the initial wallet_createSession request failure
          if (data.error) {
            this.dappClient.off('message', dappClientMessageHandler);
            reject(data.error as Error);
          }
          // if sessionScopes is set in the result, then this is a response to wallet_createSession
          if (data?.result?.sessionScopes) {
            this.dappClient.off('message', dappClientMessageHandler);
            // unsure if we need to call resolve here like we do above for reject()
          }
        }
      };
      this.dappClient.on('message', dappClientMessageHandler);

      let timeout: NodeJS.Timeout | undefined;

      if (this.#transportOrThrow().isConnected()) {
        timeout = setTimeout(() => {
          this.openSimpleDeeplinkIfNeeded();
        }, 250);
      } else {
        this.dappClient.once(
          'session_request',
          (sessionRequest: SessionRequest) => {
            const connectionRequest = {
              sessionRequest,
              metadata: this.#buildConnectionMetadata(),
            };
            const deeplink =
              this.options.ui.factory.createConnectionDeeplink(
                connectionRequest,
              );
            const universalLink =
              this.options.ui.factory.createConnectionUniversalLink(
                connectionRequest,
              );

            // Emit display_uri event for deeplink connections
            this.emit('display_uri', deeplink);

            if (this.options.mobile?.preferredOpenLink) {
              this.options.mobile.preferredOpenLink(deeplink, '_self');
            } else {
              openDeeplink(this.options, deeplink, universalLink);
            }
          },
        );
      }

      return this.#transportOrThrow()
        .connect({ scopes, caipAccountIds, sessionProperties })
        .then(resolve)
        .catch(async (error) => {
          await this.storage.removeTransportType();
          this.dappClient.off('message', dappClientMessageHandler);
          reject(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          if (timeout) {
            clearTimeout(timeout);
          }
        });
    });
  }

  async #handleConnection(
    promise: Promise<void>,
    scopes: Scope[],
    transportType: TransportType,
  ): Promise<void> {
    this.status = 'connecting';
    return promise
      .then(async () => {
        this.status = 'connected';
        if (isAnalyticsEnabled(this.options)) {
          try {
            const baseProps = await getBaseAnalyticsProperties(
              this.options,
              this.storage,
            );

            analytics.track('mmconnect_connection_established', {
              ...baseProps,
              transport_type: transportType,
              user_permissioned_chains: scopes,
              ...this.#connectionSessionProps(true),
            });
          } catch (error) {
            logger('Error tracking connection_established event', error);
          }
        }
        return undefined; // explicitly return `undefined` to avoid eslintpromise/always-return
      })
      .catch(async (error) => {
        this.status = 'disconnected';
        if (isAnalyticsEnabled(this.options)) {
          try {
            const baseProps = await getBaseAnalyticsProperties(
              this.options,
              this.storage,
            );
            const isRejection = isRejectionError(error);

            if (isRejection) {
              analytics.track('mmconnect_connection_rejected', {
                ...baseProps,
                transport_type: transportType,
                ...this.#connectionSessionProps(true),
              });
            } else {
              analytics.track('mmconnect_connection_failed', {
                ...baseProps,
                transport_type: transportType,
                ...extractErrorDiagnostics(error),
                ...this.#connectionSessionProps(true),
              });
            }
          } catch {
            logger('Error tracking connection failed/rejected event', error);
          }
        }
        await this.#forgetConnectionSession();
        throw error;
      });
  }

  // TODO: make this into param object
  async connect(
    scopes: Scope[],
    caipAccountIds: CaipAccountId[],
    sessionProperties?: SessionProperties,
    forceRequest?: boolean,
  ): Promise<void> {
    if (
      this.status === 'connecting' &&
      this.#transportType === TransportType.MWP
    ) {
      await this.#openConnectDeeplinkIfNeeded();
      throw new Error(
        'Existing connection is pending. Please check your MetaMask Mobile app to continue.',
      );
    }
    await this.#beginConnectionSession();
    try {
      return await this.#connect(
        scopes,
        caipAccountIds,
        sessionProperties,
        forceRequest,
      );
    } catch (error) {
      await this.#forgetConnectionSession();
      throw error;
    }
  }

  async #connect(
    scopes: Scope[],
    caipAccountIds: CaipAccountId[],
    sessionProperties?: SessionProperties,
    forceRequest?: boolean,
  ): Promise<void> {
    const { ui } = this.options;
    const platformType = getPlatformType();
    const isWeb =
      platformType === PlatformType.MetaMaskMobileWebview ||
      platformType === PlatformType.DesktopWeb;
    const { preferExtension = true, showInstallModal = false } = ui;
    const secure = isSecure();
    const hasExtensionInstalled = await hasExtension();

    let transportType;
    if (
      platformType === PlatformType.MetaMaskMobileWebview ||
      (isWeb && hasExtensionInstalled && preferExtension)
    ) {
      transportType = TransportType.Browser;
    } else {
      transportType = TransportType.MWP;
    }

    if (isAnalyticsEnabled(this.options)) {
      try {
        const baseProps = await getBaseAnalyticsProperties(
          this.options,
          this.storage,
        );
        const dappConfiguredChains = Object.keys(
          this.options.api.supportedNetworks,
        );

        analytics.track('mmconnect_connection_initiated', {
          ...baseProps,
          transport_type: transportType,
          dapp_configured_chains: dappConfiguredChains,
          dapp_requested_chains: scopes,
          ...this.#connectionSessionProps(),
        });
      } catch (error) {
        logger('Error tracking connection_initiated event', error);
      }
    }

    const sessionData = await this.#getCaipSession();

    const { mergedScopes, mergedCaipAccountIds, mergedSessionProperties } =
      mergeRequestedSessionWithExisting(
        sessionData,
        scopes,
        caipAccountIds,
        sessionProperties,
      );

    // Needed because empty object will cause wallet_createSession to return an error
    const nonEmptySessionProperties =
      Object.keys(mergedSessionProperties ?? {}).length > 0
        ? mergedSessionProperties
        : undefined;

    if (this.#transport?.isConnected() && !secure) {
      return this.#handleConnection(
        this.#transport
          .connect({
            scopes: mergedScopes,
            caipAccountIds: mergedCaipAccountIds,
            sessionProperties: nonEmptySessionProperties,
            forceRequest,
          })
          .then(async () => {
            if (this.#transportType === TransportType.MWP) {
              return this.storage.setTransportType(TransportType.MWP);
            }
            return this.storage.setTransportType(TransportType.Browser);
          }),
        scopes,
        transportType,
      );
    }

    // In MetaMask Mobile In App Browser, window.ethereum is available directly
    if (platformType === PlatformType.MetaMaskMobileWebview) {
      const defaultTransport = await this.#setupDefaultTransport();
      return this.#handleConnection(
        defaultTransport.connect({
          scopes: mergedScopes,
          caipAccountIds: mergedCaipAccountIds,
          sessionProperties: nonEmptySessionProperties,
          forceRequest,
        }),
        scopes,
        transportType,
      );
    }

    if (isWeb && hasExtensionInstalled && preferExtension) {
      // If metamask extension is available, connect to it
      const defaultTransport = await this.#setupDefaultTransport();
      // Web transport has no initial payload
      return this.#handleConnection(
        defaultTransport.connect({
          scopes: mergedScopes,
          caipAccountIds: mergedCaipAccountIds,
          sessionProperties: nonEmptySessionProperties,
          forceRequest,
        }),
        scopes,
        transportType,
      );
    }

    // Connection will now be InstallModal + QRCodes or Deeplinks, both require mwp
    await this.#setupMWP();

    // Determine preferred option for install modal
    const shouldShowInstallModal = hasExtensionInstalled
      ? showInstallModal
      : !preferExtension || showInstallModal;

    if (secure && !shouldShowInstallModal) {
      // Desktop is not preferred option, so we use deeplinks (mobile web)
      return this.#handleConnection(
        this.#deeplinkConnect(
          mergedScopes,
          mergedCaipAccountIds,
          nonEmptySessionProperties,
        ),
        scopes,
        transportType,
      );
    }

    // Show install modal for RN, Web + Node
    return this.#handleConnection(
      this.#showInstallModal(
        shouldShowInstallModal,
        mergedScopes,
        mergedCaipAccountIds,
        nonEmptySessionProperties,
      ),
      scopes,
      transportType,
    );
  }

  async #getCaipSession(): Promise<SessionData> {
    let sessionData: SessionData = {
      sessionScopes: {},
      sessionProperties: {},
    };
    if (this.#transport?.isConnected()) {
      try {
        const response = await this.#transport.request({
          method: 'wallet_getSession',
        });
        if (response.result) {
          sessionData = response.result as SessionData;
        }
      } catch {
        // If session retrieval fails, return empty session
      }
    }
    return sessionData;
  }

  async disconnect(scopes: Scope[] = []): Promise<void> {
    const sessionData = await this.#getCaipSession();

    const remainingScopes =
      scopes.length === 0
        ? []
        : Object.keys(sessionData.sessionScopes).filter(
            (scope) => !scopes.includes(scope as Scope),
          );

    await this.#transport?.disconnect(scopes);

    if (remainingScopes.length === 0) {
      await this.storage.removeTransportType();
      await this.#forgetConnectionSession();

      // We want to leave the DefaultTransport instance connected so that we can
      // still listen for wallet_sessionChanged events.
      if (this.#transportType !== TransportType.Browser) {
        await this.#listener?.();
        this.#beforeUnloadListener?.();
        this.#listener = undefined;
        this.#beforeUnloadListener = undefined;
        this.#transport = undefined;
        this.#transportType = undefined;
        this.#providerTransportWrapper.clearTransportNotificationListener();
        this.#dappClient = undefined;
      }

      this.status = 'disconnected';
    }
  }

  async invokeMethod(request: InvokeMethodOptions): Promise<Json> {
    const transport = this.#transportOrThrow();
    const { options } = this;

    const rpcClient = new RpcClient(options, this.#sdkInfo);
    const requestRouter = new RequestRouter(
      transport,
      rpcClient,
      options,
      this.#transportType ?? TransportType.UNKNOWN,
      this.#connectionSessionId,
    );
    // TODO: need read only method support for solana
    return requestRouter.invokeMethod(request);
  }

  // DRY THIS WITH REQUEST ROUTER
  openSimpleDeeplinkIfNeeded(): void {
    const { ui, mobile } = this.options;
    const { showInstallModal = false } = ui ?? {};
    const secure = isSecure();
    const shouldOpenDeeplink = secure && !showInstallModal;

    if (shouldOpenDeeplink) {
      setTimeout(async () => {
        const session = await this.#transportOrThrow().getActiveSession();
        if (!session) {
          throw new Error('No active session found');
        }

        const url = `${METAMASK_DEEPLINK_BASE}/mwp?id=${encodeURIComponent(session.id)}`;
        if (mobile?.preferredOpenLink) {
          mobile.preferredOpenLink(url, '_self');
        } else {
          openDeeplink(this.options, url, METAMASK_CONNECT_BASE_URL);
        }
      }, 10); // small delay to ensure the message encryption and dispatch completes
    }
  }

  async #openConnectDeeplinkIfNeeded(): Promise<void> {
    const { ui } = this.options;
    const { showInstallModal = false } = ui ?? {};
    const secure = isSecure();
    const shouldOpenDeeplink = secure && !showInstallModal;

    if (!shouldOpenDeeplink) {
      return;
    }

    const storedSessionRequest =
      await this.#transport?.getStoredPendingSessionRequest();
    if (!storedSessionRequest) {
      return;
    }

    const connectionRequest = {
      sessionRequest: storedSessionRequest,
      metadata: this.#buildConnectionMetadata(),
    };
    const deeplink =
      this.options.ui.factory.createConnectionDeeplink(connectionRequest);

    const universalLink =
      this.options.ui.factory.createConnectionUniversalLink(connectionRequest);

    if (this.options.mobile?.preferredOpenLink) {
      this.options.mobile.preferredOpenLink(deeplink, '_self');
    } else {
      openDeeplink(this.options, deeplink, universalLink);
    }
  }

  // Provides a way for ecosystem clients (EVM, Solana, etc.) to get the current CAIP session data
  // when instantiating themselves (as they would have already missed any initial sessionChanged events emitted by ConnectMultichain)
  // without having to concern themselves with the current transport connection status.
  async emitSessionChanged(): Promise<void> {
    const emptySession: SessionData = { sessionScopes: {} };

    if (!this.#transport?.isConnected()) {
      // If we aren't connected or connecting, there definitely is no active CAIP session
      // so we optimistically emit an empty session to signify that to the ecosystem client consumers (EVM, Solana, etc.)
      this.emit('wallet_sessionChanged', emptySession);
      return;
    }

    // Otherwise, we need to fetch the current CAIP session from the wallet
    const response = await this.#transport.request({
      method: 'wallet_getSession',
    });

    // And then simulate a sessionChanged event with the current CAIP session data
    this.emit(
      'wallet_sessionChanged',
      (response.result as SessionData | undefined) ?? emptySession,
    );
  }
}
