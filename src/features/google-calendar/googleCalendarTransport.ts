/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The reusable Google Calendar connection engine. It builds the sign-in
 * redirect, finishes the callback, and reads or writes events. Everything it needs from the host —
 * session storage, the redirect URI, hooks and the access token — is passed in by the caller.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Stateless Google Calendar Transport (`@features/google-calendar/googleCalendarTransport.ts`).
 *
 * `createGoogleCalendarTransport(options)` returns the PKCE OAuth flow and Google Calendar v3 REST
 * client. The module holds no state, reads no build-time environment global, and has no session
 * storage or location access of its own: every such dependency comes from `options`. The host app
 * binding owns the client-ID variable, the OAuth state prefix, the session keys and the in-memory
 * token, and supplies them here.
 */

import {
  base64ToBytesPure,
  bytesToUtf8String,
  toBase64Url,
  utf8StringToBytes,
} from '@engine/binaryEncoding';

export const GOOGLE_CALENDAR_SCOPES = [
  'https://www.googleapis.com/auth/calendar.events',
  // Least read scope that returns every event on every calendar; older grants get it on next consent.
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
] as const;

/** Identity scopes used only by the redirect flow, so the connected account can be named. */
const GOOGLE_CALENDAR_IDENTITY_SCOPES = ['openid', 'email'] as const;

/** Every scope the authorization-code redirect asks for. */
export const GOOGLE_CALENDAR_OAUTH_SCOPES: readonly string[] = [
  ...GOOGLE_CALENDAR_SCOPES,
  ...GOOGLE_CALENDAR_IDENTITY_SCOPES,
];

const GOOGLE_CALENDAR_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const GOOGLE_CALENDAR_REQUEST_TIMEOUT_MS = 30_000;
const GOOGLE_CALENDAR_NO_NETWORK_MESSAGE = 'Calendar sync needs network access on this device.';

export interface GoogleCalendarUser {
  uid?: string;
  email?: string | null;
  displayName?: string | null;
}

export interface GoogleCalendarOption {
  id: string;
  summary: string;
  primary: boolean;
  timeZone?: string;
  accessRole?: string;
}

export interface GoogleCalendarPushResult {
  createdCount: number;
  failedCount: number;
  htmlLinks: string[];
  authExpired: boolean;
  errorMessage?: string;
}

export interface GoogleCalendarOAuthOptions {
  /**
   * `none` asks Google for a token with no UI at all; omit it for the account picker and consent
   * screen. Only a click ever passes `none`, so no launch or reload triggers network traffic.
   */
  prompt?: 'none' | 'consent' | 'select_account';
}

export interface GoogleCalendarOAuthCallbackResult {
  handled: boolean;
  error?: string;
  /** A silent attempt was refused; the next press of Connect should open the consent screen. */
  needsInteraction?: boolean;
  user?: GoogleCalendarUser;
}

/** One fetched event with the start/end values an `.ics` export needs. */
export interface GoogleCalendarEventRecord {
  id: string;
  calendarId: string;
  calendarSummary: string;
  summary: string;
  description?: string;
  location?: string;
  allDay: boolean;
  startDate?: string;
  endDate?: string;
  startDateTime?: string;
  endDateTime?: string;
  startTimeZone?: string;
  endTimeZone?: string;
  htmlLink?: string;
}

export interface GoogleCalendarDataSnapshot {
  calendars: GoogleCalendarOption[];
  events: GoogleCalendarEventRecord[];
}

/** One calendar event as the read-only preview shows it. */
export interface GoogleCalendarEventSummary {
  id: string;
  summary: string;
  startIso: string;
  endIso: string;
  allDay: boolean;
  htmlLink?: string;
}

interface CalendarTaskRecord {
  dueDateIso?: string;
}

interface GenericGoogleCalendarEventPayload {
  id?: string;
}

type CalendarEventPayloadBuilder<TTask extends CalendarTaskRecord, TConfig> = (
  task: TTask,
  config: TConfig,
  calendarLabel: string,
  timeZone: string
) => GenericGoogleCalendarEventPayload | null;

export interface GoogleCalendarTransportOptions {
  /** Prefix of the host app's OAuth state values, so another flow's result is ignored. */
  oauthStatePrefix: string;
  pendingSessionKey: string;
  consentedSessionKey: string;
  silentFailedSessionKey: string;
  /** Session storage access; throws when storage is blocked. */
  readSessionItem: (key: string) => string | null;
  writeSessionItem: (key: string, value: string) => void;
  removeSessionItem: (key: string) => void;
  /** Browser location access for redirect and callback URL handling. */
  readLocationHref: () => string | null;
  replaceLocationUrl: (nextUrl: string) => void;
  assignLocation: (url: string) => void;
  /** Optional desktop-shell OAuth opener; resolves true when it handled the start. */
  startDesktopOAuth?: (authUrl: string, pendingKey: string) => Promise<boolean>;
  /** Resolves the redirect URI to send Google. */
  resolveRedirectUri: () => string;
  /** Writes or clears the host app's in-memory access token. */
  setAccessToken: (accessToken: string | null) => void;
  /** Records the connected account named by the token exchange. */
  setUser?: (user: GoogleCalendarUser) => void;
  /** Throws the host app's offline error when reads and token exchange must stop. */
  assertOnline?: () => void;
  /**
   * Effective online check from the host app, combining browser status with any app-level
   * offline switch such as Manual Offline Mode. When present and it returns false, the transport
   * refuses every network operation before any `fetch` runs. Absent keeps the previous
   * `assertOnline`-only behaviour for older callers.
   */
  isOnline?: () => boolean;
  onServerDateHeader?: (dateHeader: string | null | undefined) => void;
}

/** Calls the host `fetch` with a timeout, or throws one plain sentence when no `fetch` exists. */
function requireFetch(input: URL | RequestInfo, init?: RequestInit): Promise<Response> {
  if (typeof fetch !== 'function') {
    throw new Error(GOOGLE_CALENDAR_NO_NETWORK_MESSAGE);
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timeoutId = controller
    ? setTimeout(() => controller.abort(), GOOGLE_CALENDAR_REQUEST_TIMEOUT_MS)
    : null;
  const clearTimer = () => {
    if (timeoutId !== null) clearTimeout(timeoutId);
  };
  const requestInit = controller ? { ...init, signal: controller.signal } : init;
  return fetch(input, requestInit).then(
    (res) => {
      clearTimer();
      return res;
    },
    (err) => {
      clearTimer();
      throw err;
    }
  );
}

/** The ordered query methods the transport uses from `URLSearchParams`. */
type UrlQueryParams = Pick<URLSearchParams, 'get' | 'set' | 'delete' | 'toString'>;

/** The parts of a callback or redirect URL the transport reads. */
interface ParsedHref {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
  searchParams: UrlQueryParams;
}

/** Appends the UTF-8 bytes of `text` to `bytes`. */
function appendUtf8Bytes(bytes: number[], text: string): void {
  const encoded = utf8StringToBytes(text);
  for (let i = 0; i < encoded.length; i += 1) bytes.push(encoded[i]);
}

/** Percent-decodes one `application/x-www-form-urlencoded` name or value. */
function decodeFormComponent(raw: string): string {
  const bytes: number[] = [];
  let literalStart = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '+' || ch === '%') {
      if (literalStart < i) appendUtf8Bytes(bytes, raw.slice(literalStart, i));
      if (ch === '+') {
        bytes.push(0x20);
      } else {
        const hex = raw.slice(i + 1, i + 3);
        if (/^[0-9A-Fa-f]{2}$/.test(hex)) {
          bytes.push(parseInt(hex, 16));
          i += 2;
        } else {
          bytes.push(0x25);
        }
      }
      literalStart = i + 1;
    }
  }
  if (literalStart < raw.length) appendUtf8Bytes(bytes, raw.slice(literalStart));
  return bytesToUtf8String(new Uint8Array(bytes));
}

/** Parses a query string into ordered name/value pairs. */
function parseQueryString(input: string): Array<{ name: string; value: string }> {
  const query = input.startsWith('?') ? input.slice(1) : input;
  const entries: Array<{ name: string; value: string }> = [];
  if (!query) return entries;
  for (const sequence of query.split('&')) {
    if (!sequence) continue;
    const equals = sequence.indexOf('=');
    const rawName = equals === -1 ? sequence : sequence.slice(0, equals);
    const rawValue = equals === -1 ? '' : sequence.slice(equals + 1);
    entries.push({ name: decodeFormComponent(rawName), value: decodeFormComponent(rawValue) });
  }
  return entries;
}

/** Encodes one name or value the way `URLSearchParams.toString()` does. */
function encodeFormComponent(value: string): string {
  let out = '';
  const bytes = utf8StringToBytes(value);
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i];
    const safe =
      (byte >= 0x30 && byte <= 0x39) ||
      (byte >= 0x41 && byte <= 0x5a) ||
      (byte >= 0x61 && byte <= 0x7a) ||
      byte === 0x2a || // *
      byte === 0x2d || // -
      byte === 0x2e || // .
      byte === 0x5f; // _
    if (safe) out += String.fromCharCode(byte);
    else if (byte === 0x20) out += '+';
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** Guarded query list with a pure fallback for a runtime that has no `URLSearchParams`. */
class PureQueryParams implements UrlQueryParams {
  private entries: Array<{ name: string; value: string }> = [];

  constructor(init?: Record<string, string> | string) {
    if (typeof init === 'string') {
      this.entries = parseQueryString(init);
    } else if (init) {
      this.entries = Object.keys(init).map((name) => ({ name, value: init[name] }));
    }
  }

  get(name: string): string | null {
    const found = this.entries.find((entry) => entry.name === name);
    return found ? found.value : null;
  }

  set(name: string, value: string): void {
    let replaced = false;
    const next: Array<{ name: string; value: string }> = [];
    for (const entry of this.entries) {
      if (entry.name === name) {
        if (!replaced) {
          next.push({ name, value });
          replaced = true;
        }
      } else {
        next.push(entry);
      }
    }
    if (!replaced) next.push({ name, value });
    this.entries = next;
  }

  delete(name: string): void {
    this.entries = this.entries.filter((entry) => entry.name !== name);
  }

  toString(): string {
    return this.entries
      .map((entry) => `${encodeFormComponent(entry.name)}=${encodeFormComponent(entry.value)}`)
      .join('&');
  }
}

/** Guarded query constructor: the host `URLSearchParams` when present, else the pure list. */
function createQueryParams(init: Record<string, string>): UrlQueryParams {
  if (typeof URLSearchParams === 'function') return new URLSearchParams(init);
  return new PureQueryParams(init);
}

/** Removes `.` and `..` segments the way a browser URL does. */
function normalizePathname(raw: string): string {
  const parts = raw.split('/');
  const stack: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === '.') {
      if (i === parts.length - 1) stack.push('');
    } else if (part === '..') {
      if (stack.length > 0) stack.pop();
      if (i === parts.length - 1) stack.push('');
    } else {
      stack.push(part);
    }
  }
  return `/${stack.join('/')}`;
}

/** Percent-encodes the characters a browser URL encodes in a pathname. */
function encodePathname(pathname: string): string {
  let out = '';
  for (const char of pathname) {
    const code = char.codePointAt(0) ?? 0;
    const encode =
      code <= 0x20 ||
      code >= 0x7f ||
      char === '"' ||
      char === '#' ||
      char === '<' ||
      char === '>' ||
      char === '?' ||
      char === '`' ||
      char === '{' ||
      char === '}';
    if (!encode) {
      out += char;
      continue;
    }
    const bytes = utf8StringToBytes(char);
    for (let i = 0; i < bytes.length; i += 1) {
      out += `%${bytes[i].toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

class PureParsedHref implements ParsedHref {
  readonly pathname: string;
  readonly hash: string;
  readonly searchParams: PureQueryParams;

  constructor(pathname: string, hash: string, searchParams: PureQueryParams) {
    this.pathname = pathname;
    this.hash = hash;
    this.searchParams = searchParams;
  }

  get search(): string {
    const query = this.searchParams.toString();
    return query ? `?${query}` : '';
  }
}

/**
 * Pure parser for the absolute `scheme://host/path?query#hash` location URL. Throws instead of
 * guessing when the href has another shape, so the transport never builds a wrong URL.
 */
function parsePureHref(href: string): ParsedHref {
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(href);
  if (!schemeMatch) throw new Error('Cannot read the callback URL on this device.');
  const scheme = schemeMatch[1].toLowerCase();
  if (['http', 'https', 'ws', 'wss', 'ftp', 'file'].indexOf(scheme) === -1) {
    throw new Error('Cannot read the callback URL on this device.');
  }
  const afterSlashes = href.slice(schemeMatch[0].length);
  let authorityEnd = afterSlashes.length;
  for (let i = 0; i < afterSlashes.length; i += 1) {
    const ch = afterSlashes[i];
    if (ch === '/' || ch === '\\' || ch === '?' || ch === '#') {
      authorityEnd = i;
      break;
    }
  }
  const authority = afterSlashes.slice(0, authorityEnd);
  if (scheme !== 'file' && authority.length === 0) {
    throw new Error('Cannot read the callback URL on this device.');
  }
  const rest = afterSlashes.slice(authorityEnd);
  const hashIndex = rest.indexOf('#');
  const hash = hashIndex === -1 ? '' : rest.slice(hashIndex);
  const beforeHash = hashIndex === -1 ? rest : rest.slice(0, hashIndex);
  const queryIndex = beforeHash.indexOf('?');
  let rawPath = queryIndex === -1 ? beforeHash : beforeHash.slice(0, queryIndex);
  const rawQuery = queryIndex === -1 ? '' : beforeHash.slice(queryIndex + 1);
  if (scheme !== 'file') rawPath = rawPath.replace(/\\/g, '/');
  if (rawPath === '') rawPath = '/';
  if (!rawPath.startsWith('/')) rawPath = `/${rawPath}`;
  const pathname = encodePathname(normalizePathname(rawPath));
  return new PureParsedHref(pathname, hash, new PureQueryParams(rawQuery));
}

/** Guarded URL parser: the host `URL` when present, else the pure parser. */
function parseHref(href: string): ParsedHref {
  if (typeof URL === 'function') return new URL(href);
  return parsePureHref(href);
}

/** Reads an id_token's claims; only used to label the connected account. */
function decodeJwtClaims(idToken: string | undefined): Record<string, unknown> | null {
  if (!idToken) return null;
  const part = idToken.split('.')[1];
  if (!part) return null;
  try {
    const padded = part
      .replace(/-/g, '+')
      .replace(/_/g, '/')
      .padEnd(Math.ceil(part.length / 4) * 4, '=');
    return JSON.parse(bytesToUtf8String(base64ToBytesPure(padded))) as Record<string, unknown>;
  } catch {
    // Deliberately silent: an unreadable label claim costs the account name, never the token.
    return null;
  }
}

async function googleErrorDetail(res: Response): Promise<string> {
  try {
    if (typeof res.json !== 'function') return '';
    const body = (await res.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string }> };
    };
    const reason = body?.error?.errors?.[0]?.reason || '';
    const message = body?.error?.message || '';
    return `${reason} ${message}`.trim();
  } catch {
    // A non-JSON error body is reported by status code only.
    return '';
  }
}

/**
 * Builds the stateless transport. The returned methods hold no state of their own; the caller
 * supplies the session, location, token and hooks they read and write.
 */
export function createGoogleCalendarTransport(options: GoogleCalendarTransportOptions) {
  /** Stops before any network work, using the host sentence when it provides one. */
  function assertOnlineNow(): void {
    if (options.isOnline && !options.isOnline()) {
      options.assertOnline?.();
      throw new Error(GOOGLE_CALENDAR_NO_NETWORK_MESSAGE);
    }
    options.assertOnline?.();
  }

  function readSessionFlag(key: string): boolean {
    try {
      return options.readSessionItem(key) === '1';
    } catch {
      // Deliberately silent: a blocked session storage only costs the shortcut, never the flow.
      return false;
    }
  }

  function writeSessionFlag(key: string, on: boolean): void {
    try {
      if (on) options.writeSessionItem(key, '1');
      else options.removeSessionItem(key);
    } catch {
      // Deliberately silent: the flag is an optimisation for this tab, not state the app depends on.
    }
  }

  function shouldTrySilentGoogleCalendarAuth(): boolean {
    return (
      readSessionFlag(options.consentedSessionKey) &&
      !readSessionFlag(options.silentFailedSessionKey)
    );
  }

  async function startGoogleCalendarOAuthRedirect(
    clientId: string,
    oauthOptions: GoogleCalendarOAuthOptions = {}
  ): Promise<void> {
    const cleanClientId = (clientId || '').trim();
    if (!cleanClientId) {
      throw new Error(
        'This build has no Google OAuth Client ID. Set one in Settings (self-hosted builds) or paste an access token.'
      );
    }
    const cryptoApi = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
    if (options.readLocationHref() === null || !cryptoApi?.subtle) {
      throw new Error('WebCrypto PKCE is unavailable here; paste an access token instead.');
    }

    const verifierBytes = new Uint8Array(32);
    cryptoApi.getRandomValues(verifierBytes);
    const codeVerifier = toBase64Url(verifierBytes);
    const verifierBytesToHash = new Uint8Array(utf8StringToBytes(codeVerifier));
    const digest = await cryptoApi.subtle.digest('SHA-256', verifierBytesToHash);
    const codeChallenge = toBase64Url(new Uint8Array(digest));
    const stateBytes = new Uint8Array(16);
    cryptoApi.getRandomValues(stateBytes);
    const state = `${options.oauthStatePrefix}${toBase64Url(stateBytes)}`;
    const redirectUri = options.resolveRedirectUri();

    try {
      options.writeSessionItem(
        options.pendingSessionKey,
        JSON.stringify({
          clientId: cleanClientId,
          codeVerifier,
          state,
          redirectUri,
          prompt: oauthOptions.prompt,
        })
      );
    } catch {
      throw new Error(
        'Session storage is blocked here, so the redirect cannot be verified; paste an access token instead.'
      );
    }

    const params = createQueryParams({
      client_id: cleanClientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: GOOGLE_CALENDAR_OAUTH_SCOPES.join(' '),
      state,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      access_type: 'online',
      include_granted_scopes: 'true',
    });
    if (oauthOptions.prompt) params.set('prompt', oauthOptions.prompt);
    const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
    if (await options.startDesktopOAuth?.(authUrl, options.pendingSessionKey)) return;
    options.assignLocation(authUrl);
  }

  async function consumeGoogleCalendarOAuthCallback(nativeResult?: {
    outcome: 'code' | 'cancelled' | 'error';
    code?: string;
    state?: string;
    error?: string;
  }): Promise<GoogleCalendarOAuthCallbackResult> {
    const href = options.readLocationHref();
    // A result whose state carries another flow's prefix belongs to that consumer; ignore it and
    // leave this flow's pending request untouched.
    if (
      href === null ||
      (nativeResult?.state && !nativeResult.state.startsWith(options.oauthStatePrefix))
    ) {
      return { handled: false };
    }

    let rawPending: string | null = null;
    try {
      rawPending = options.readSessionItem(options.pendingSessionKey);
    } catch {
      // Deliberately silent: without session storage there is no pending redirect to finish.
      return { handled: false };
    }
    let returnedState: string | null = (nativeResult && nativeResult.state) || null;
    if (returnedState && !returnedState.startsWith(options.oauthStatePrefix)) {
      return { handled: false };
    }
    if (!rawPending) {
      if (returnedState) {
        return {
          handled: true,
          error: 'Google sign-in expired or was already used. Press Connect to try again.',
        };
      }
      return { handled: false };
    }

    let code: string | null = null;
    let oauthError: string | null = null;
    let url: ParsedHref | null = null;
    if (nativeResult) {
      code = nativeResult.code || null;
      if (nativeResult.outcome === 'cancelled' || nativeResult.outcome === 'error') {
        oauthError =
          nativeResult.error || (nativeResult.outcome === 'cancelled' ? 'access_denied' : null);
      }
    } else {
      url = parseHref(href);
      returnedState = url.searchParams.get('state');
      if (!returnedState || !returnedState.startsWith(options.oauthStatePrefix)) {
        return { handled: false };
      }
      code = url.searchParams.get('code');
      oauthError = url.searchParams.get('error');
    }

    try {
      options.removeSessionItem(options.pendingSessionKey);
    } catch {
      // Deliberately silent: the pending record is single-use; a stale copy is harmless.
    }
    if (url) {
      try {
        url.searchParams.delete('code');
        url.searchParams.delete('state');
        url.searchParams.delete('scope');
        url.searchParams.delete('error');
        url.searchParams.delete('error_description');
        options.replaceLocationUrl(`${url.pathname}${url.search}${url.hash}`);
      } catch {
        // Deliberately silent: URL cleanup is cosmetic when history is restricted.
      }
    }

    let pending: {
      clientId?: string;
      codeVerifier?: string;
      state?: string;
      redirectUri?: string;
      prompt?: string;
    } = {};
    try {
      pending = JSON.parse(rawPending) as typeof pending;
    } catch {
      // The failure becomes the returned error, so the caller still reports it.
      return {
        handled: true,
        error: 'The saved Google sign-in request could not be read. Press Connect to try again.',
      };
    }

    if (nativeResult && nativeResult.outcome === 'error') {
      if (
        pending.prompt === 'none' &&
        (nativeResult.error === 'interaction_required' || nativeResult.error === 'access_denied')
      ) {
        writeSessionFlag(options.silentFailedSessionKey, true);
        return { handled: true, needsInteraction: true };
      }
      if (nativeResult.error === 'sign_in_expired') {
        return { handled: true, error: 'Google sign-in expired. Press Connect to try again.' };
      }
      if (nativeResult.error === 'state_mismatch') {
        return {
          handled: true,
          error: 'The Google sign-in response did not match this request. Press Connect to try again.',
        };
      }
      if (nativeResult.error === 'missing_code') {
        return {
          handled: true,
          error: 'Google sign-in did not return a code. Press Connect to try again.',
        };
      }
      return {
        handled: true,
        error: 'Google sign-in could not be completed. Press Connect to try again.',
      };
    }
    if (nativeResult && nativeResult.outcome === 'cancelled') {
      if (pending.prompt === 'none') {
        writeSessionFlag(options.silentFailedSessionKey, true);
        return { handled: true, needsInteraction: true };
      }
      if (pending.state !== returnedState) {
        return {
          handled: true,
          error: 'The Google sign-in response did not match this request. Press Connect to try again.',
        };
      }
      return {
        handled: true,
        error: 'Google sign-in was cancelled. Press Connect to try again.',
      };
    }
    if (oauthError) {
      // A silent retry is expected to fail once the grant is gone; that is not an error to show.
      if (pending.prompt === 'none') {
        writeSessionFlag(options.silentFailedSessionKey, true);
        return { handled: true, needsInteraction: true };
      }
      if (oauthError === 'access_denied') {
        return {
          handled: true,
          error: 'Google sign-in was cancelled. Press Connect to try again.',
        };
      }
      return { handled: true, error: `Google sign-in was refused (${oauthError}).` };
    }
    if (!code || !pending.clientId || !pending.codeVerifier || pending.state !== returnedState) {
      return {
        handled: true,
        error: 'The Google sign-in response did not match this device. Press Connect to try again.',
      };
    }
    try {
      assertOnlineNow();
    } catch (error) {
      // The offline refusal is returned to the caller as the callback result.
      return {
        handled: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const body = createQueryParams({
      client_id: pending.clientId,
      code,
      code_verifier: pending.codeVerifier,
      grant_type: 'authorization_code',
      redirect_uri: pending.redirectUri || options.resolveRedirectUri(),
    });

    const res = await requireFetch(GOOGLE_CALENDAR_TOKEN_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    if (!res.ok) {
      return {
        handled: true,
        error: `Google refused the token exchange (${res.status}).`,
      };
    }

    const json = (await res.json()) as { access_token?: string; id_token?: string };
    if (!json.access_token) {
      return { handled: true, error: 'Google returned no access token.' };
    }
    options.onServerDateHeader?.(res.headers?.get?.('date'));
    options.setAccessToken(json.access_token);
    writeSessionFlag(options.consentedSessionKey, true);
    writeSessionFlag(options.silentFailedSessionKey, false);

    const claims = decodeJwtClaims(json.id_token);
    const user: GoogleCalendarUser = {
      uid: typeof claims?.sub === 'string' ? claims.sub : undefined,
      email: typeof claims?.email === 'string' ? claims.email : null,
      displayName: typeof claims?.name === 'string' ? claims.name : null,
    };
    options.setUser?.(user);
    return { handled: true, user };
  }

  async function listWritableGoogleCalendars(
    accessToken: string
  ): Promise<GoogleCalendarOption[]> {
    assertOnlineNow();
    const res = await requireFetch(
      'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=writer',
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      }
    );
    if (res.status === 401 || res.status === 403) {
      options.setAccessToken(null);
      throw new Error('GOOGLE_AUTH_EXPIRED');
    }
    if (!res.ok) {
      throw new Error(`Could not load Google calendars (${res.status}).`);
    }
    const json = (await res.json()) as {
      items?: Array<{
        id?: string;
        summary?: string;
        primary?: boolean;
        timeZone?: string;
      }>;
    };
    options.onServerDateHeader?.(res.headers?.get?.('date'));
    const items = Array.isArray(json.items) ? json.items : [];
    return items
      .filter((c) => typeof c.id === 'string' && c.id.length > 0)
      .map((c) => ({
        id: c.id!,
        summary: c.summary || (c.primary ? 'Primary Calendar' : c.id!),
        primary: Boolean(c.primary),
        timeZone: c.timeZone,
      }));
  }

  async function pushGenericTasksToGoogleCalendar<
    TTask extends CalendarTaskRecord,
    TConfig = Record<string, unknown>,
  >(params: {
    accessToken: string;
    calendarId: string;
    tasks: TTask[];
    config: TConfig;
    calendarLabel: string;
    buildPayload: CalendarEventPayloadBuilder<TTask, TConfig>;
  }): Promise<GoogleCalendarPushResult> {
    assertOnlineNow();
    const { accessToken, calendarId, tasks, config, calendarLabel, buildPayload } = params;
    const timeZone =
      (typeof Intl !== 'undefined' && Intl.DateTimeFormat().resolvedOptions().timeZone) || 'UTC';

    const datedTasks = tasks.filter((t) => /^\d{4}-\d{2}-\d{2}$/.test(t.dueDateIso || ''));
    let createdCount = 0;
    let failedCount = 0;
    const htmlLinks: string[] = [];
    let authExpired = false;
    let errorMessage: string | undefined;

    const targetId = encodeURIComponent(calendarId || 'primary');

    for (const task of datedTasks) {
      const payload = buildPayload(task, config, calendarLabel, timeZone);
      if (!payload) continue;

      try {
        let res = await requireFetch(
          `https://www.googleapis.com/calendar/v3/calendars/${targetId}/events`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
          }
        );
        // Deterministic event ID already exists on Google Calendar -> update in place (prevents duplicates)
        if (res.status === 409 && payload.id) {
          res = await requireFetch(
            `https://www.googleapis.com/calendar/v3/calendars/${targetId}/events/${encodeURIComponent(payload.id)}`,
            {
              method: 'PUT',
              headers: {
                Authorization: `Bearer ${accessToken}`,
                'Content-Type': 'application/json',
              },
              body: JSON.stringify(payload),
            }
          );
        }

        if (res.status === 401 || res.status === 403) {
          options.setAccessToken(null);
          authExpired = true;
          failedCount += datedTasks.length - createdCount - failedCount;
          errorMessage = 'Google Calendar session expired. Please sign in again.';
          break;
        }

        if (!res.ok) {
          failedCount += 1;
          errorMessage = `Google Calendar returned status ${res.status}.`;
          continue;
        }

        const data = (await res.json()) as { htmlLink?: string };
        options.onServerDateHeader?.(res.headers?.get?.('date'));
        createdCount += 1;
        if (data.htmlLink) {
          htmlLinks.push(data.htmlLink);
        }
      } catch (err) {
        // Recorded in errorMessage returned to caller.
        failedCount += datedTasks.length - createdCount - failedCount;
        errorMessage = err instanceof Error ? err.message : 'Network connection failed.';
        break;
      }
    }

    return {
      createdCount,
      failedCount,
      htmlLinks,
      authExpired,
      errorMessage,
    };
  }

  async function fetchUpcomingGoogleCalendarEvents(params: {
    accessToken: string;
    calendarId: string;
    days?: number;
    maxResults?: number;
    timeMinIso?: string;
  }): Promise<GoogleCalendarEventSummary[]> {
    assertOnlineNow();
    const days = Math.min(90, Math.max(1, Math.round(params.days ?? 14)));
    const maxResults = Math.min(250, Math.max(1, Math.round(params.maxResults ?? 25)));
    const timeMinMs = params.timeMinIso ? Date.parse(params.timeMinIso) : Date.now();
    const timeMinDate = new Date(Number.isFinite(timeMinMs) ? timeMinMs : Date.now());
    // Step by local calendar days, preserving the local time of day across a DST change.
    const timeMaxDate = new Date(timeMinDate.getTime());
    timeMaxDate.setDate(timeMaxDate.getDate() + days);
    const timeMin = timeMinDate.toISOString();
    const timeMax = timeMaxDate.toISOString();
    const targetId = encodeURIComponent(params.calendarId || 'primary');
    const query = createQueryParams({
      timeMin,
      timeMax,
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: String(maxResults),
    });

    const res = await requireFetch(
      `https://www.googleapis.com/calendar/v3/calendars/${targetId}/events?${query.toString()}`,
      { headers: { Authorization: `Bearer ${params.accessToken}` } }
    );
    if (res.status === 401 || res.status === 403) {
      options.setAccessToken(null);
      throw new Error('GOOGLE_AUTH_EXPIRED');
    }
    if (!res.ok) {
      throw new Error(`Could not read Google Calendar events (${res.status}).`);
    }

    const json = (await res.json()) as {
      items?: Array<{
        id?: string;
        summary?: string;
        htmlLink?: string;
        start?: { date?: string; dateTime?: string };
        end?: { date?: string; dateTime?: string };
      }>;
    };
    options.onServerDateHeader?.(res.headers?.get?.('date'));
    const items = Array.isArray(json.items) ? json.items : [];
    const events: GoogleCalendarEventSummary[] = [];
    for (const item of items) {
      if (typeof item.id !== 'string' || item.id.length === 0) continue;
      events.push({
        id: item.id,
        summary: item.summary || '(no title)',
        startIso: item.start?.dateTime || item.start?.date || '',
        endIso: item.end?.dateTime || item.end?.date || '',
        allDay: Boolean(item.start?.date),
        htmlLink: item.htmlLink,
      });
    }
    return events;
  }

  async function throwForGoogleError(res: Response, fallbackMessage: string): Promise<never> {
    if (res.status === 401) {
      options.setAccessToken(null);
      throw new Error('GOOGLE_AUTH_EXPIRED');
    }
    if (res.status === 403) {
      const detail = await googleErrorDetail(res);
      if (/accessNotConfigured|has not been used|not enabled|disabled/i.test(detail)) {
        throw new Error(
          'Google Calendar API is not enabled for this project. Enable the Google Calendar API in Google Cloud console, then sign in again.'
        );
      }
      if (/scope|insufficient|permission/i.test(detail)) {
        throw new Error(
          'Google Calendar did not grant permission for this read. Sign out and connect again, and allow calendar access.'
        );
      }
      options.setAccessToken(null);
      throw new Error('GOOGLE_AUTH_EXPIRED');
    }
    throw new Error(`${fallbackMessage} (${res.status}).`);
  }

  /** Lists every calendar in the connected account's calendar list, following every page token. */
  async function listGoogleCalendars(accessToken: string): Promise<GoogleCalendarOption[]> {
    assertOnlineNow();
    const calendars: GoogleCalendarOption[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';
    do {
      const query = createQueryParams({ maxResults: '250' });
      if (pageToken) query.set('pageToken', pageToken);
      const res = await requireFetch(
        `https://www.googleapis.com/calendar/v3/users/me/calendarList?${query.toString()}`,
        { headers: { Authorization: `Bearer ${accessToken}` } }
      );
      if (!res.ok) await throwForGoogleError(res, 'Could not load Google calendars');
      const json = (await res.json()) as {
        items?: Array<{
          id?: string;
          summary?: string;
          primary?: boolean;
          timeZone?: string;
          accessRole?: string;
        }>;
        nextPageToken?: string;
      };
      options.onServerDateHeader?.(res.headers?.get?.('date'));
      const items = Array.isArray(json.items) ? json.items : [];
      for (const item of items) {
        if (typeof item.id !== 'string' || item.id.length === 0) continue;
        const option: GoogleCalendarOption = {
          id: item.id,
          summary: item.summary || (item.primary ? 'Primary Calendar' : item.id),
          primary: Boolean(item.primary),
        };
        if (item.timeZone) option.timeZone = item.timeZone;
        if (item.accessRole) option.accessRole = item.accessRole;
        calendars.push(option);
      }
      const next = typeof json.nextPageToken === 'string' ? json.nextPageToken.trim() : '';
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    } while (pageToken);
    return calendars;
  }

  async function fetchGoogleCalendarEventsForCalendar(params: {
    accessToken: string;
    calendar: GoogleCalendarOption;
    timeMinIso?: string;
    timeMaxIso?: string;
  }): Promise<GoogleCalendarEventRecord[]> {
    assertOnlineNow();
    const events: GoogleCalendarEventRecord[] = [];
    const seenTokens = new Set<string>();
    let pageToken = '';
    const targetId = encodeURIComponent(params.calendar.id || 'primary');
    do {
      const query = createQueryParams({
        singleEvents: 'true',
        orderBy: 'startTime',
        maxResults: '2500',
      });
      if (params.timeMinIso) query.set('timeMin', params.timeMinIso);
      if (params.timeMaxIso) query.set('timeMax', params.timeMaxIso);
      if (pageToken) query.set('pageToken', pageToken);
      const res = await requireFetch(
        `https://www.googleapis.com/calendar/v3/calendars/${targetId}/events?${query.toString()}`,
        { headers: { Authorization: `Bearer ${params.accessToken}` } }
      );
      if (!res.ok) {
        await throwForGoogleError(res, `Could not read events from ${params.calendar.summary}`);
      }
      const json = (await res.json()) as {
        items?: Array<{
          id?: string;
          status?: string;
          summary?: string;
          description?: string;
          location?: string;
          htmlLink?: string;
          start?: { date?: string; dateTime?: string; timeZone?: string };
          end?: { date?: string; dateTime?: string; timeZone?: string };
        }>;
        nextPageToken?: string;
      };
      options.onServerDateHeader?.(res.headers?.get?.('date'));
      const items = Array.isArray(json.items) ? json.items : [];
      for (const item of items) {
        if (item.status === 'cancelled') continue;
        if (typeof item.id !== 'string' || item.id.length === 0) continue;
        const startDate =
          typeof item.start?.date === 'string' && item.start.date ? item.start.date : undefined;
        const startDateTime =
          typeof item.start?.dateTime === 'string' && item.start.dateTime
            ? item.start.dateTime
            : undefined;
        if (!startDate && !startDateTime) continue;
        const record: GoogleCalendarEventRecord = {
          id: item.id,
          calendarId: params.calendar.id,
          calendarSummary: params.calendar.summary,
          summary: item.summary || '(no title)',
          allDay: Boolean(startDate && !startDateTime),
        };
        const endDate =
          typeof item.end?.date === 'string' && item.end.date ? item.end.date : undefined;
        const endDateTime =
          typeof item.end?.dateTime === 'string' && item.end.dateTime
            ? item.end.dateTime
            : undefined;
        if (item.description) record.description = item.description;
        if (item.location) record.location = item.location;
        if (startDate) record.startDate = startDate;
        if (endDate) record.endDate = endDate;
        if (startDateTime) record.startDateTime = startDateTime;
        if (endDateTime) record.endDateTime = endDateTime;
        const startTimeZone = item.start?.timeZone || params.calendar.timeZone;
        const endTimeZone = item.end?.timeZone || params.calendar.timeZone;
        if (startTimeZone) record.startTimeZone = startTimeZone;
        if (endTimeZone) record.endTimeZone = endTimeZone;
        if (item.htmlLink) record.htmlLink = item.htmlLink;
        events.push(record);
      }
      const next = typeof json.nextPageToken === 'string' ? json.nextPageToken.trim() : '';
      if (!next || seenTokens.has(next)) break;
      seenTokens.add(next);
      pageToken = next;
    } while (pageToken);
    return events;
  }

  /**
   * Reads every calendar and every event the connected account can list, expanding recurrences into
   * instances and following every nextPageToken. Nothing is written and nothing is cached.
   */
  async function fetchAllGoogleCalendarData(params: {
    accessToken: string;
    calendars?: GoogleCalendarOption[];
    timeMinIso?: string;
    timeMaxIso?: string;
  }): Promise<GoogleCalendarDataSnapshot> {
    assertOnlineNow();
    const calendars = params.calendars ?? (await listGoogleCalendars(params.accessToken));
    const events: GoogleCalendarEventRecord[] = [];
    for (const calendar of calendars) {
      const calendarEvents = await fetchGoogleCalendarEventsForCalendar({
        accessToken: params.accessToken,
        calendar,
        timeMinIso: params.timeMinIso,
        timeMaxIso: params.timeMaxIso,
      });
      events.push(...calendarEvents);
    }
    return { calendars, events };
  }

  return {
    shouldTrySilentGoogleCalendarAuth,
    startGoogleCalendarOAuthRedirect,
    consumeGoogleCalendarOAuthCallback,
    listWritableGoogleCalendars,
    pushGenericTasksToGoogleCalendar,
    fetchUpcomingGoogleCalendarEvents,
    listGoogleCalendars,
    fetchAllGoogleCalendarData,
  };
}

export type GoogleCalendarTransport = ReturnType<typeof createGoogleCalendarTransport>;
