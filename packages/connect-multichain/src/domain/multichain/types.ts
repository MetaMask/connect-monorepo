import type {
  Session,
  SessionRequest,
} from '@metamask/mobile-wallet-protocol-core';
import type {
  SessionData,
  SessionProperties,
  Transport,
  TransportRequest,
  TransportResponse,
} from '@metamask/multichain-api-client';
import type { CaipAccountId } from '@metamask/utils';

import type { MultichainCore } from '.';
import type { BaseModalFactory } from '../../ui/ModalFactory';
import type { PlatformType } from '../platform';
import type { StoreClient } from '../store';
import type { RpcUrlsMap, Scope } from './api/types';

export type { SessionData };

/**
 * Configuration settings for the dapp using the SDK.
 *
 * This type allows for two variants of dapp configuration:
 * - Using a regular icon URL
 * - Using a base64-encoded icon
 */
export type DappSettings = {
  name: string;
  url?: string;
  /** The original non-http(s) URL before normalization on React Native platforms */
  nativeScheme?: string;
} & ({ iconUrl?: string } | { base64Icon?: string });

export type ConnectionRequest = {
  sessionRequest: SessionRequest;
  metadata: {
    dapp: DappSettings;
    sdk: { version: string; platform: PlatformType };
    analytics?: {
      // eslint-disable-next-line @typescript-eslint/naming-convention
      remote_session_id: string;
      // eslint-disable-next-line @typescript-eslint/naming-convention
      connection_session_id?: string;
    };
  };
};

/**
 * Package versions keyed by connect package name.
 * connect-multichain is always present; chain-specific packages
 * appear only when their client is instantiated.
 */
export type ConnectVersions = { 'connect-multichain': string } & Partial<
  Record<'connect-evm' | 'connect-solana', string>
>;

export type AnalyticsOptions = {
  /**
   * Whether to enable analytics tracking. Defaults to `true` when omitted.
   * Set to `false` to disable all analytics event collection.
   */
  enabled?: boolean;
  /**
   * Identifies the integration surface that instantiated the SDK (e.g. `'direct'`,
   * `'wagmi'`). Recorded as the `integration_types` global analytics property.
   * Defaults to `'direct'` when omitted or empty.
   */
  integrationType?: string;
};

/**
 * Constructor options for creating a Multichain SDK instance.
 *
 * This type defines all the configuration options available when
 * initializing the SDK, including dapp settings, API configuration,
 * analytics, storage, UI preferences, and transport options.
 */
export type MultichainOptions = {
  /** Dapp identification and branding settings */
  dapp: DappSettings;
  /** Optional API configuration for external services */
  api: {
    /** A map of `caipChainIds` -> RPC Urls for all networks supported by the app*/
    supportedNetworks: RpcUrlsMap;
  };
  /** Analytics configuration */
  analytics?: AnalyticsOptions;
  /** Storage client for persisting SDK data */
  storage: StoreClient;
  /** UI configuration options */
  ui: {
    factory: BaseModalFactory;
    headless?: boolean;
    preferExtension?: boolean;
    showInstallModal?: boolean;
  };
  mobile?: {
    preferredOpenLink?: (deeplink: string, target?: string) => void;
    /**
     * The `MetaMaskSDK` constructor option `useDeeplink: boolean` controls which type of link is used:
     * -   If `true`, the SDK will attempt to use the `metamask://` deeplink.
     * -   If `false` (the default for web), the SDK will use the `https://metamask.app.link` universal link.
     */
    useDeeplink?: boolean;
  };
  /** Optional transport configuration */
  transport?: {
    /** Extension ID for browser extension transport */
    extensionId?: string;
  };
  /** Enable debug logging */
  debug?: boolean;
  /** Package versions contributed by chain-specific clients (merged on each createMultichainClient call) */
  versions?: Partial<ConnectVersions>;
};

type MultiChainFNOptions = Omit<MultichainOptions, 'storage' | 'ui'> & {
  ui?: Omit<MultichainOptions['ui'], 'factory'>;
} & {
  storage?: StoreClient;
};

/**
 * Options that can be merged/overwritten when createMultichainClient is called
 * with an existing singleton.
 */
export type MergeableMultichainOptions = Omit<
  MultichainOptions,
  'dapp' | 'analytics' | 'storage' | 'api' | 'ui' | 'transport' | 'versions'
> & {
  analytics?: AnalyticsOptions;
  api?: MultichainOptions['api'];
  ui?: Pick<
    MultichainOptions['ui'],
    'headless' | 'preferExtension' | 'showInstallModal'
  >;
  transport?: Pick<NonNullable<MultichainOptions['transport']>, 'extensionId'>;
  debug?: boolean;
  versions?: Partial<ConnectVersions>;
};

/**
 * Complete options for Multichain SDK configuration.
 *
 * This type extends the base options with storage configuration,
 * providing all necessary options for SDK initialization.
 */
export type CreateMultichainFN = (
  options: MultiChainFNOptions,
) => Promise<MultichainCore>;

export type ExtendedTransport = Omit<Transport, 'connect'> & {
  init: () => Promise<void>;

  connect: (props?: {
    scopes: Scope[];
    caipAccountIds: CaipAccountId[];
    sessionProperties?: SessionProperties;
    forceRequest?: boolean;
  }) => Promise<void>;

  sendEip1193Message: <
    TRequest extends TransportRequest,
    TResponse extends TransportResponse,
  >(
    request: TRequest,
    options?: {
      timeout?: number;
    },
  ) => Promise<TResponse>;

  getActiveSession: () => Promise<Session | undefined>;

  getStoredPendingSessionRequest: () => Promise<SessionRequest | null>;

  /**
   * Reads the cached `wallet_getSession` result without issuing a live
   * request to the wallet. Resolves `undefined` when nothing is cached.
   * Optional: only transports that maintain a session cache implement it.
   */
  getCachedSession?: () => Promise<SessionData | undefined>;

  disconnect: (scopes: Scope[]) => Promise<void>;
};
