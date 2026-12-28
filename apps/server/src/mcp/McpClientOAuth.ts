// oxlint-disable effecttsgo/node-builtin-import -- OAuth loopback callback listener uses node:http.
// T3 Code signs agents' MCP servers in itself and keeps the tokens in its secret store.
// Only the MCP gateway reads them, to add them to the upstream request; they never reach
// provider config, logs, transcripts or tool output.
import * as NodeHttp from "node:http";

import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@t3tools/shared/KeyedLock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { transportErrorCode, UNTRUSTED_CERTIFICATE_CODES } from "../httpClientErrors.ts";
import { renderMcpClientOAuthCallbackPage } from "./mcpClientOAuthHtml.ts";
import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** T3 refused where the server sends its sign-in; no other client may sign it in either. */
    untrusted: Schema.optional(Schema.Boolean),
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
  },
) {}

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    /** Epoch milliseconds. */
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    /** Only a secret the server issued at registration; a registered client's stays in settings. */
    issuedClientSecret: Schema.optional(Schema.String),
    /** The client came from settings, so its secret is read from there and only for this client. */
    configuredClient: Schema.optional(Schema.Boolean),
    /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
    issuer: Schema.String,
    /** The token endpoint takes the client secret only as HTTP Basic. */
    basicAuth: Schema.optional(Schema.Boolean),
    resource: Schema.String,
    /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
    url: Schema.String,
  }),
);
type StoredToken = typeof StoredToken.Type;
const decodeStored = Schema.decodeUnknownOption(StoredToken);
const encodeStored = Schema.encodeEffect(StoredToken);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface Discovery {
  readonly issuer: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  readonly scopes: ReadonlyArray<string>;
  readonly basicAuthOnly: boolean;
}

interface LoopbackCallbackRequest {
  readonly callbackUrl: string;
  readonly response: NodeHttp.ServerResponse;
}

interface LoopbackListener {
  readonly port: number;
  readonly requests: Queue.Queue<LoopbackCallbackRequest>;
  readonly close: () => void;
}

interface PendingSignIn {
  readonly startedAt: number;
  readonly configuredClient: boolean;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly issuedClientSecret: string | undefined;
  readonly discovery: Discovery;
  readonly url: string;
  readonly listener: LoopbackListener | undefined;
  claimed: boolean;
}

export type McpClientOAuthChange =
  | {
      readonly type: "signedIn";
      readonly server: string;
      readonly url: string;
      readonly via: "loopback" | "manual";
      readonly signedInAt: string;
    }
  | {
      readonly type: "signedOut";
      readonly server: string;
      readonly url: string;
    };

const REFRESH_MARGIN_MS = 5 * 60_000;
/** The background refresh waits at least this long, so a short-lived or unrefreshable token never spins. */
const BACKGROUND_RETRY_MS = 60_000;
const PENDING_TTL_MS = 10 * 60_000;
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const DISCOVERY_TTL_MS = 10 * 60_000;
/** Metadata and token responses are small JSON; a larger body is not one T3 will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "15 seconds";

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** A pasted address may lack its scheme. */
function parsePasted(text: string): URL | undefined {
  for (const candidate of [text.trim(), `http://${text.trim()}`]) {
    if (URL.canParse(candidate)) return new URL(candidate);
  }
  return undefined;
}

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (configuredSecret(server) === undefined || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (configuredSecret(server) === undefined) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

function discoveryFrom(
  issuer: string,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
): Discovery | null {
  // The metadata must name the issuer it was fetched for, or another server's endpoints could
  // stand in for it (RFC 8414 §3.3).
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return null;
  // Codes, verifiers, client secrets and refresh tokens go to these, so each must pass the
  // same policy as the server itself; a discovery document can name any address.
  const endpoint = (value: unknown) => {
    const text = stringOf(value);
    return text === undefined ? undefined : parseCredentialDestination(text)?.toString();
  };
  const authorizationEndpoint = endpoint(authServer?.authorization_endpoint);
  const tokenEndpoint = endpoint(authServer?.token_endpoint);
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return null;
  const scopes = protectedResource?.scopes_supported;
  const methods = authServer?.token_endpoint_auth_methods_supported;
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    // Like the token endpoint, wherever the issuer's verified metadata puts it: registration
    // sends no secret, and any secret it issues is the issuer's own.
    registrationEndpoint: endpoint(authServer?.registration_endpoint),
    scopes: Array.isArray(scopes)
      ? scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
    basicAuthOnly:
      methods === undefined ||
      (Array.isArray(methods) &&
        methods.includes("client_secret_basic") &&
        !methods.includes("client_secret_post")),
  };
}

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /** The page to approve on. Listens on its loopback redirect when possible; pasting it back also works. */
    readonly start: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<{ readonly authorizationUrl: string }, McpClientOAuthError>;
    readonly complete: (
      server: ResolvedMcpServer,
      callbackUrl: string,
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * `noSignIn`: it answers but offers no OAuth sign-in; `unreachable`: nothing answered.
     * Undefined for a server with no address, which runs as a command.
     */
    readonly status: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<
      "signedIn" | "signedOut" | "noSignIn" | "unreachable" | "untrustedCertificate" | undefined
    >;
    /** A fresh access token; undefined when T3 holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Forgets T3's sign-in to the server, and any sign-in still waiting for its address. */
    readonly signOut: (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
    /** Emits when a sign-in completes (via loopback or manual paste) or signs out. */
    readonly subscribeChanges: Effect.Effect<
      Stream.Stream<McpClientOAuthChange>,
      never,
      Scope.Scope
    >;
  }
>()("t3/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const pending = new Map<string, PendingSignIn>();
  const discovered = new Map<string, { readonly at: number; readonly value: Discovery | null }>();
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  // Serializes loopback and manual completions per server so a single-use code is never exchanged twice.
  const completeLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /** Sign-outs per server, so a start that began before one never publishes its attempt. */
  const signOuts = new Map<string, number>();
  /**
   * The grant each background refresh waits on and the latest config to refresh it with. A read
   * that finds the grant unusable under newer settings removes it, so none goes out stale.
   */
  const backgroundGrants = new Map<
    string,
    { readonly server: ResolvedMcpServer; readonly expiresAt: number }
  >();
  const backgroundRefreshes = yield* FiberMap.make<string>();
  const pendingFibers = yield* FiberMap.make<string>();
  const changes = yield* PubSub.unbounded<McpClientOAuthChange>();

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const attempt of pending.values()) attempt.listener?.close();
      pending.clear();
    }),
  );

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyOf = (server: ResolvedMcpServer) =>
    digest
      .digestHex(
        Digest.sha256,
        new TextEncoder().encode(`${server.name}\u0000${urlOf(server) ?? ""}`),
      )
      .pipe(Effect.map((hex) => `mcp-client-oauth-${hex.slice(0, 32)}`));
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  const refuseTrust = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.`,
      untrusted: true,
    });
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  /**
   * A server may name its resource metadata only in the challenge to an unauthenticated request
   * (MCP authorization, RFC 9728 §5.1). Only an address on the server's own origin is followed.
   */
  const challengedMetadata = (resource: URL) =>
    http.execute(HttpClientRequest.get(resource.toString())).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url = named === undefined ? undefined : parseCredentialDestination(named);
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : metadata(url.toString()))),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

  /** RFC 9728 resource metadata, then RFC 8414 server metadata; null when it takes no OAuth. */
  const discover = Effect.fn("McpClientOAuth.discover")(function* (url: string) {
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(url);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const resource = parseCredentialDestination(url);
    if (resource === undefined) return null;
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    const protectedResource =
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource${resourcePath}`)) ??
      (yield* metadata(`${resource.origin}/.well-known/oauth-protected-resource`)) ??
      (yield* challengedMetadata(resource));
    // A resource document naming another resource describes some other server (RFC 9728 §3.3).
    const named = stringOf(protectedResource?.resource);
    if (named !== undefined && !sameIdentifier(named, url)) {
      discovered.set(url, { at: now, value: null });
      return null;
    }
    const servers = protectedResource?.authorization_servers;
    const issuerText =
      Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : resource.origin;
    const issuer = parseCredentialDestination(issuerText);
    if (issuer === undefined) return null;
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      // OpenID Connect Discovery appends to an issuer's path instead.
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`));
    const value = discoveryFrom(issuer.toString(), protectedResource, authServer);
    discovered.set(url, { at: now, value });
    return value;
  });

  const readStored = Effect.fn("McpClientOAuth.readStored")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const held = unsaved.get(key);
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(
            yield* store.get(key).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
            (value) => decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(
      Option.filter((token) => token.url === urlOf(server) && grantMatches(server, token)),
    );
  });
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    keyOf(server).pipe(
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(HttpClientRequest.bodyUrlParams(request, fields)).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  const register = Effect.fn("McpClientOAuth.register")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    redirectUri: string,
  ) {
    const body = yield* encodeRegistration({
      client_name: "T3 Code",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }).pipe(Effect.orDie);
    const response = yield* send(
      HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyText(body, "application/json")),
    ).pipe(Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)));
    const clientId = stringOf(response.body?.client_id);
    if (clientId === undefined) {
      return yield* fail(server, `${server.name} didn't register T3 Code as a client.`);
    }
    return { clientId, issuedClientSecret: stringOf(response.body?.client_secret) };
  });

  // Untraced: helper inside traced `start`.
  const startLoopbackListener = Effect.fnUntraced(function* () {
    const requests = yield* Queue.bounded<LoopbackCallbackRequest>(16);
    return yield* Effect.callback<LoopbackListener | undefined>((resume) => {
      let port = 0;
      let closed = false;
      const server = NodeHttp.createServer((request, response) => {
        const incoming = URL.parse(request.url ?? "/", "http://127.0.0.1");
        if (incoming === null || incoming.pathname !== "/callback") {
          response.writeHead(404, { connection: "close" }).end();
          return;
        }
        if (request.method !== "GET") {
          response.writeHead(405, { allow: "GET", connection: "close" }).end();
          return;
        }
        const callbackUrl = `http://127.0.0.1:${port}/callback${incoming.search}`;
        if (!Queue.offerUnsafe(requests, { callbackUrl, response })) {
          response.writeHead(429, { connection: "close" }).end();
        }
      });
      const close = () => {
        if (closed) return;
        closed = true;
        server.closeAllConnections();
        server.close();
      };
      const onBindError = () => {
        close();
        resume(Effect.undefined);
      };
      server.once("error", onBindError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onBindError);
        server.on("error", close);
        const address = server.address();
        if (address === null || typeof address === "string") {
          close();
          resume(Effect.undefined);
          return;
        }
        port = address.port;
        server.unref();
        resume(Effect.succeed({ port, requests, close }));
      });
      return Effect.sync(close);
    });
  });

  const writeCallbackResponse = (
    response: NodeHttp.ServerResponse,
    status: number,
    html: string,
    nonce: string,
  ) =>
    Effect.callback<void>((resume) => {
      if (response.destroyed || response.writableEnded) {
        resume(Effect.void);
        return;
      }
      response.writeHead(status, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
        "x-frame-options": "DENY",
        "cache-control": "no-store",
        pragma: "no-cache",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
        connection: "close",
      });
      response.end(html, () => resume(Effect.void));
    });

  // Untraced: lasts for the pending sign-in window rather than a single RPC call.
  const runPendingAttempt = Effect.fnUntraced(function* (
    key: string,
    server: ResolvedMcpServer,
    attempt: PendingSignIn,
  ) {
    const expire = Effect.sleep(Duration.millis(PENDING_TTL_MS)).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          // Do not cut off an in-flight token exchange that already claimed this attempt.
          if (attempt.claimed) return Effect.never;
          if (pending.get(key) === attempt) pending.delete(key);
          attempt.listener?.close();
          return Effect.void;
        }),
      ),
    );
    const listener = attempt.listener;
    if (listener === undefined) {
      yield* expire;
      return;
    }
    const serve = Effect.gen(function* () {
      for (;;) {
        const incoming = yield* Queue.take(listener.requests);
        const nonce = yield* randomText(16);
        const outcome = yield* completeAttempt(server, incoming.callbackUrl, {
          via: "loopback",
          expectedAttempt: attempt,
        }).pipe(Effect.result);
        if (outcome._tag === "Success") {
          yield* writeCallbackResponse(
            incoming.response,
            200,
            renderMcpClientOAuthCallbackPage({ ok: true, server: server.name, nonce }),
            nonce,
          );
          listener.close();
          return;
        }
        yield* writeCallbackResponse(
          incoming.response,
          400,
          renderMcpClientOAuthCallbackPage({
            ok: false,
            server: server.name,
            detail: outcome.failure.detail,
            nonce,
          }),
          nonce,
        );
        if (pending.get(key) !== attempt || attempt.claimed) {
          listener.close();
          return;
        }
      }
    });
    yield* Effect.raceFirst(serve, expire).pipe(
      Effect.ensuring(Effect.sync(() => listener.close())),
    );
  });

  const start = Effect.fn("McpClientOAuth.start")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const signOutsAtStart = signOuts.get(key) ?? 0;
    const url = urlOf(server);
    if (url === undefined) {
      return yield* fail(server, `${server.name} runs locally; it has no sign-in.`);
    }
    const discovery = yield* discover(url);
    if (discovery === null) {
      return yield* fail(server, `${server.name} doesn't offer an OAuth sign-in.`);
    }
    if (!tokenEndpointTrusted(server, discovery.issuer, discovery.tokenEndpoint)) {
      return yield* refuseTrust(server);
    }
    const registered =
      server.transport.type === "http" ? server.transport.oauth?.clientId : undefined;
    if (registered !== undefined) {
      if (!configuredIssuerAllowed(server, discovery.issuer)) return yield* refuseTrust(server);
    } else if (discovery.registrationEndpoint === undefined) {
      return yield* fail(
        server,
        `${server.name} needs a client you register with it. Add its client ID (and secret) to the server.`,
      );
    }
    // Listen on loopback so local browsers finish sign-in directly; if binding is unavailable
    // (or the browser is remote), the user can still paste back the redirect address.
    const listener = yield* startLoopbackListener();
    let published = false;
    return yield* Effect.gen(function* () {
      let port: number;
      if (listener !== undefined) {
        port = listener.port;
      } else {
        yield* Effect.logWarning("mcp-client-oauth.loopback-bind-failed", { server: server.name });
        port = yield* random.intBetween(20_000, 60_000);
      }
      const redirectUri = `http://127.0.0.1:${port}/callback`;
      const client =
        registered !== undefined
          ? { clientId: registered, issuedClientSecret: undefined }
          : yield* register(server, discovery.registrationEndpoint!, redirectUri);
      const verifier = yield* randomText(32);
      const state = yield* randomText(16);
      const challenge = Base64Url.encode(
        yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
      );
      const authorization = new URL(discovery.authorizationEndpoint);
      const params = authorization.searchParams;
      params.set("response_type", "code");
      params.set("client_id", client.clientId);
      params.set("redirect_uri", redirectUri);
      params.set("state", state);
      params.set("code_challenge", challenge);
      params.set("code_challenge_method", "S256");
      params.set("resource", url);
      if (discovery.scopes.length > 0) params.set("scope", discovery.scopes.join(" "));
      // Google issues a refresh token only when asked for offline access.
      if (authorization.hostname.endsWith("google.com")) {
        params.set("access_type", "offline");
        params.set("prompt", "consent");
      }
      const startedAt = yield* Clock.currentTimeMillis;
      // Checked and published with nothing in between, so a sign-out can't land between the two.
      if ((signOuts.get(key) ?? 0) !== signOutsAtStart) {
        return yield* fail(server, `Start the sign-in to ${server.name} again.`);
      }
      const previous = pending.get(key);
      const attempt: PendingSignIn = {
        startedAt,
        configuredClient: registered !== undefined,
        state,
        verifier,
        redirectUri,
        clientId: client.clientId,
        issuedClientSecret: client.issuedClientSecret,
        discovery,
        url,
        listener,
        claimed: false,
      };
      pending.set(key, attempt);
      published = true;
      previous?.listener?.close();
      yield* FiberMap.run(pendingFibers, key, runPendingAttempt(key, server, attempt));
      return { authorizationUrl: authorization.toString() };
    }).pipe(Effect.onExit(() => (published ? Effect.void : Effect.sync(() => listener?.close()))));
  });

  const completeAttempt = Effect.fn("McpClientOAuth.complete")(function* (
    server: ResolvedMcpServer,
    callbackUrl: string,
    options: {
      readonly via: "loopback" | "manual";
      readonly expectedAttempt?: PendingSignIn;
    },
  ) {
    const key = yield* keyOf(server);
    return yield* completeLock.withLock(
      key,
      Effect.gen(function* () {
        const attempt = pending.get(key);
        const now = yield* Clock.currentTimeMillis;
        // The attempt must still be fresh, unclaimed, for the same URL, client and trusted issuer.
        if (
          attempt === undefined ||
          (options.expectedAttempt !== undefined && attempt !== options.expectedAttempt) ||
          attempt.claimed ||
          now - attempt.startedAt > PENDING_TTL_MS ||
          attempt.url !== urlOf(server) ||
          !grantMatches(server, {
            configuredClient: attempt.configuredClient,
            clientId: attempt.clientId,
            issuer: attempt.discovery.issuer,
            tokenEndpoint: attempt.discovery.tokenEndpoint,
          })
        ) {
          // A newer attempt stored meanwhile stays: only this one is stale.
          if (
            attempt !== undefined &&
            options.expectedAttempt === undefined &&
            !attempt.claimed &&
            pending.get(key) === attempt
          ) {
            pending.delete(key);
            attempt.listener?.close();
            if (options.via === "manual") yield* FiberMap.remove(pendingFibers, key);
          }
          return yield* fail(server, `Start the sign-in to ${server.name} again.`);
        }
        const callback = parsePasted(callbackUrl);
        if (callback === undefined) {
          return yield* fail(
            server,
            "That isn't an address. Paste the whole address from your browser.",
          );
        }
        if (
          `${callback.origin}${callback.pathname}` !== attempt.redirectUri ||
          callback.searchParams.get("state") !== attempt.state
        ) {
          return yield* fail(
            server,
            "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
          );
        }
        const code = callback.searchParams.get("code");
        if (code === null) {
          return yield* fail(
            server,
            callback.searchParams.get("error") === "access_denied"
              ? `The sign-in to ${server.name} was declined.`
              : `${server.name} didn't finish the sign-in. Start again.`,
          );
        }
        attempt.claimed = true;
        const granted = yield* tokenRequest(
          server,
          attempt.discovery.tokenEndpoint,
          {
            grant_type: "authorization_code",
            code,
            redirect_uri: attempt.redirectUri,
            code_verifier: attempt.verifier,
            resource: attempt.url,
          },
          {
            id: attempt.clientId,
            secret:
              attempt.issuedClientSecret ??
              (attempt.configuredClient ? configuredSecret(server) : undefined),
          },
          attempt.discovery.basicAuthOnly,
        ).pipe(
          Effect.onError(() =>
            Effect.gen(function* () {
              if (pending.get(key) === attempt) pending.delete(key);
              if (options.via === "manual") {
                attempt.listener?.close();
                yield* FiberMap.remove(pendingFibers, key);
              }
            }),
          ),
        );
        const grant: StoredToken = {
          ...granted,
          tokenEndpoint: attempt.discovery.tokenEndpoint,
          clientId: attempt.clientId,
          issuer: attempt.discovery.issuer,
          ...(attempt.configuredClient ? { configuredClient: true } : {}),
          ...(attempt.discovery.basicAuthOnly ? { basicAuth: true } : {}),
          ...(attempt.issuedClientSecret === undefined
            ? {}
            : { issuedClientSecret: attempt.issuedClientSecret }),
          resource: attempt.url,
          url: attempt.url,
        };
        const signedInAt = DateTime.formatIso(yield* DateTime.now);
        // Under the refresh lock: a refresh already running must not overwrite the new grant. The
        // attempt must still be the current one, or a sign-out or a newer sign-in came meanwhile.
        yield* refreshLock.withLock(
          key,
          Effect.gen(function* () {
            if (pending.get(key) !== attempt) {
              return yield* fail(server, `Start the sign-in to ${server.name} again.`);
            }
            yield* writeStored(server, grant).pipe(
              Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
            );
            unsaved.delete(key);
            // A newer sign-in may have started while this one saved; leave its attempt alone.
            if (pending.get(key) === attempt) pending.delete(key);
            if (options.via === "manual") {
              attempt.listener?.close();
              yield* FiberMap.remove(pendingFibers, key);
            }
            yield* keepFresh(key, server, grant);
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                if (pending.get(key) === attempt) pending.delete(key);
                if (options.via === "manual") {
                  attempt.listener?.close();
                  yield* FiberMap.remove(pendingFibers, key);
                }
              }),
            ),
            Effect.uninterruptible,
          ),
        );
        yield* PubSub.publish(changes, {
          type: "signedIn",
          server: server.name,
          url: attempt.url,
          via: options.via,
          signedInAt,
        });
      }),
    );
  });

  const complete = (server: ResolvedMcpServer, callbackUrl: string) =>
    completeAttempt(server, callbackUrl, { via: "manual" });

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (
    server: ResolvedMcpServer,
    refused?: string,
  ): Effect.Effect<StoredToken | undefined> =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock.withLock(
          key,
          Effect.gen(function* () {
            const stored = yield* readStored(server);
            if (Option.isNone(stored)) return undefined;
            const token = stored.value;
            if (unsaved.has(key)) {
              yield* writeStored(server, token).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.ignore,
              );
            }
            const now = yield* Clock.currentTimeMillis;
            const rejected = refused !== undefined && refused === token.accessToken;
            if (
              !rejected &&
              (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
            ) {
              return token;
            }
            if (token.refreshToken === undefined) {
              // A token that still works lasts until it expires; then the user signs in again.
              if (!rejected && token.expiresAt !== undefined && token.expiresAt > now) return token;
              yield* forget(server);
              return undefined;
            }
            const refreshed = yield* tokenRequest(
              server,
              token.tokenEndpoint,
              {
                grant_type: "refresh_token",
                refresh_token: token.refreshToken,
                resource: token.resource,
              },
              { id: token.clientId, secret: clientSecretOf(server, token) },
              token.basicAuth === true,
            ).pipe(Effect.result);
            if (refreshed._tag === "Failure") {
              // The request took time: the old token must still be good now, not when it began.
              const after = yield* Clock.currentTimeMillis;
              const usable =
                !rejected && token.expiresAt !== undefined && token.expiresAt > after
                  ? token
                  : undefined;
              // Only a refused grant is forgotten; an outage keeps it for the next try.
              if (refreshed.failure.rejected === true && usable === undefined) {
                yield* forget(server);
              }
              return usable;
            }
            // A refresh without `expires_in` leaves no expiry, not the old token's.
            const { expiresAt: _previous, ...kept } = token;
            const next: StoredToken = {
              ...kept,
              ...refreshed.success,
              refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
            };
            // The issuer may already have retired the old refresh token: until the new grant is
            // saved, it stays the one this process uses.
            yield* writeStored(server, next).pipe(
              Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
              Effect.catch(() =>
                Effect.sync(() => unsaved.set(key, next)).pipe(
                  Effect.andThen(
                    Effect.logWarning("mcp-client-oauth.save-failed", { server: server.name }),
                  ),
                ),
              ),
            );
            return next;
            // A caller that stops must not abandon a refresh between the issuer rotating the
            // grant and its save. Waiting for the lock stays interruptible, and each request
            // still ends at its own timeout.
          }).pipe(
            Effect.tap((token) => keepFresh(key, server, token)),
            Effect.uninterruptible,
          ),
        ),
      ),
    );

  /**
   * Refreshes a grant ahead of its expiry even while nothing calls the server, so a request
   * rarely waits on the issuer and an idle refresh token doesn't lapse. One per server, timed
   * to the newest grant; it ends when the grant can no longer be refreshed, and a sign-out stops it.
   */
  const keepFresh = (key: string, server: ResolvedMcpServer, token: StoredToken | undefined) =>
    Effect.suspend(() => {
      if (token?.refreshToken === undefined || token.expiresAt === undefined) {
        backgroundGrants.delete(key);
        return Effect.void;
      }
      const waitingOn = backgroundGrants.get(key)?.expiresAt;
      backgroundGrants.set(key, { server, expiresAt: token.expiresAt });
      if (waitingOn === token.expiresAt) return Effect.void;
      // Replaces the refresh timed to an older grant, even when this runs inside it.
      return FiberMap.run(backgroundRefreshes, key, refreshAhead(key, token.expiresAt)).pipe(
        Effect.asVoid,
      );
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (key: string, expiresAt: number) {
    for (;;) {
      const due = expiresAt - REFRESH_MARGIN_MS - (yield* Clock.currentTimeMillis);
      yield* Effect.sleep(Duration.millis(Math.max(due, BACKGROUND_RETRY_MS)));
      const grant = backgroundGrants.get(key);
      if (grant?.expiresAt !== expiresAt) return;
      // Only an unchanged grant (the issuer was unreachable) is retried here; a new one has
      // its own refresh, and a lapsed one has none.
      if ((yield* freshToken(grant.server))?.expiresAt !== expiresAt) return;
    }
  });

  const status = Effect.fn("McpClientOAuth.status")(function* (server: ResolvedMcpServer) {
    const url = urlOf(server);
    if (url === undefined) return undefined;
    if ((yield* freshToken(server)) !== undefined) return "signedIn" as const;
    if ((yield* discover(url)) !== null) return "signedOut" as const;
    // GET may open an event stream. Any HEAD response, even a 405, confirms the server answered.
    return yield* http.execute(HttpClientRequest.head(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.match({
        onSuccess: () => "noSignIn" as const,
        onFailure: (error) => {
          // Retry discovery on the next check in case the server comes back with OAuth.
          discovered.delete(url);
          const code = transportErrorCode(error);
          return code !== undefined && UNTRUSTED_CERTIFICATE_CODES.has(code)
            ? ("untrustedCertificate" as const)
            : ("unreachable" as const);
        },
      }),
    );
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    return (yield* freshToken(server, refused))?.accessToken;
  });

  /** Whether T3 holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    const stored = yield* readStored(server);
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  });

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const url = urlOf(server);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        signOuts.set(key, (signOuts.get(key) ?? 0) + 1);
        const previous = pending.get(key);
        pending.delete(key);
        previous?.listener?.close();
        yield* FiberMap.remove(pendingFibers, key);
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
        backgroundGrants.delete(key);
        yield* FiberMap.remove(backgroundRefreshes, key);
      }).pipe(Effect.uninterruptible),
    );
    if (url !== undefined) {
      yield* PubSub.publish(changes, { type: "signedOut", server: server.name, url });
    }
  });

  return McpClientOAuth.of({
    start,
    complete,
    status,
    accessToken,
    holdsToken,
    signOut,
    get subscribeChanges() {
      return PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription));
    },
  });
});

export const layer = Layer.effect(McpClientOAuth, make);
