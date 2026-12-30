export interface MatroskaStripStats {
  rawBytes: number;
  retainedBytes: number;
  strippedBytes: number;
  retainedBlocks: number;
  strippedBlocks: number;
  clustersEmitted: number;
  strippedTrackNumbers: number[];
}

export declare class MatroskaClusterStripper {
  constructor(keepTracks: Iterable<number>, windowLength?: number, preserveOffsets?: boolean);
  /** Check a filtered response against the original window and optional response Content-Length. */
  static verifyWindow(options: { keepTracks: Iterable<number>; windowLength: number; preserveOffsets?: boolean; encodedLength?: number }): {
    push(bytes: Uint8Array): void;
    finish(): void;
  };
  finish(): void;
  stats(): MatroskaStripStats;
  push(chunk: Uint8Array, emit: (slice: Uint8Array) => void): void;
}

export declare function vintWidth(firstByte: number): number;
export declare function concatUint8Arrays(parts: readonly Uint8Array[], totalLength: number): Uint8Array;
export interface MatroskaStripOptions {
  keepTracks: Iterable<number>;
  windowLength?: number;
  preserveOffsets?: boolean;
  onStats?: (stats: MatroskaStripStats) => void;
}
/** The relay only takes a default reader. Node and DOM streams disagree on
 * BYOB overloads and the presence of a value at EOF. Neither is required. */
export interface MediaByteSource {
  getReader(): {
    read(): Promise<{ done: false; value: Uint8Array } | { done: true }>;
    cancel(reason?: unknown): Promise<void>;
    releaseLock(): void;
  };
}
export declare function stripMatroskaBody(body: MediaByteSource, options: MatroskaStripOptions): ReadableStream<Uint8Array>;
export declare function createMatroskaStripStream(options: MatroskaStripOptions): {
  stream: TransformStream<Uint8Array, Uint8Array>;
  getStats: () => MatroskaStripStats;
};
/** Supply preserveOffsets (false for compact, true for sparse) to verify a single
 * indexed Cluster. Omit the layout for a sequential Matroska stream. */
export declare function stripMatroskaClusterBuffer(
  input: Uint8Array,
  keepTracks: Iterable<number>,
  options?: { preserveOffsets?: boolean },
): { output: Uint8Array; stats: MatroskaStripStats };

export type StreamStripTelemetryMode = 'server-proxy' | 'redirect-proxy' | 'client-proxy';

export interface ProxyWindow {
  start: number;
  end: number;
  method: 'GET' | 'HEAD';
  layout?: 'sparse';
  noRedirect?: true;
}

export interface ProxyTicketPayload {
  url: string;
  exp: number;
  sealedUrl?: string;
  profileGrant?: string;
  sealedHeaders?: string;
  keepTracks?: number[];
  mediaScope?: 'raw' | ProxyWindow;
  mode?: StreamStripTelemetryMode;
  origin?: string;
}

export declare function toBase64Url(bytes: Uint8Array): string;
export declare function fromBase64Url(text: string): Uint8Array<ArrayBuffer>;
export declare function sealUpstreamHeaders(headers: Record<string, string>, sealingSecret: string): Promise<string>;
export declare function unsealUpstreamHeaders(sealedBlob: string, sealingSecret: string): Promise<Record<string, string>>;
export declare function signProxyTicket(payload: ProxyTicketPayload, signingSecret: string): Promise<string>;
export declare function verifyProxyTicket(
  token: string,
  signingSecret: string,
  nowEpochSeconds?: number,
  sealingSecret?: string,
): Promise<ProxyTicketPayload>;
export declare function buildSignedProxyUrl(input: {
  proxyBaseUrl: string;
  upstreamUrl: string;
  signingSecret: string;
  sealingSecret?: string;
  upstreamHeaders?: Record<string, string>;
  sealUpstreamUrl?: boolean;
  profileGrant?: string;
  keepTracks?: number[];
  mediaScope?: 'raw' | ProxyWindow;
  ttlSeconds?: number;
  nowEpochSeconds?: number;
  mode?: StreamStripTelemetryMode;
  origin?: string;
}): Promise<string>;

export interface ProxyEnv {
  PROXY_SIGNING_SECRET: string;
  PROXY_SEALING_SECRET?: string;
  CLIENT_PROXY_PUBLIC_URL?: string;
  CLIENT_PROXY_PROFILES?: string;
  ALLOWED_ORIGINS?: string;
  ALLOW_PRIVATE_UPSTREAM?: string | boolean;
  upstreamFetch?: typeof fetch;
  nowEpochSeconds?: () => number;
}

export declare function isPrivateOrLoopbackHost(hostname: string): boolean;
export declare function parseKeepTracksParam(raw: string | null | undefined): number[] | undefined;
export declare function createProxyFetchHandler(): (request: Request, env: ProxyEnv) => Promise<Response>;

export declare function matchesMediaValidator(validator: string | null | undefined, headers: Headers): boolean;
export declare function confirmsEndOfMedia(requested: string | null | undefined, headers: Headers): boolean;
export declare function mediaModificationDate(value: unknown): string | undefined;
export declare function mediaRangeLength(requested: string | null | undefined, validator: string | null | undefined,
  headers: Headers, options?: { exact?: boolean; requireTotal?: boolean }): bigint | undefined;
export declare function exactMediaBody(body: MediaByteSource, length: bigint): ReadableStream<Uint8Array>;
/** Stop waiting on abort and cancel any response that arrives after the request ended. */
export declare function fetchForRequest(fetchImpl: typeof fetch, url: string | URL,
  init: RequestInit & { signal: AbortSignal }): Promise<Response>;
/** Release an unconsumed response without waiting for remote cleanup. */
export declare function discardResponse(response: Response): void;
/** Cancel a paused body on abort and stop a pending pull after fifteen seconds without data.
 * Supply a dedicated origin request controller to also abort the transport on cancellation or failure. */
export declare function mediaResponseBody(body: MediaByteSource, signal: AbortSignal, transport?: AbortController): ReadableStream<Uint8Array>;
export declare function hasMediaTransform(headers: Headers): boolean;
export declare function isAmbiguousMediaType(type: string | null | undefined): boolean;
export declare function isMediaErrorDocument(type: string | null | undefined): boolean;
