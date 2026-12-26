/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Focused transport checks for `@features/google-calendar/googleCalendarTransport.ts` on a runtime
 * with no global `TextEncoder`, `URLSearchParams` or `URL`: the sign-in redirect, the callback
 * token exchange and the event-list query must give the same values as the browser globals do.
 */
import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { toBase64Url } from '@engine/binaryEncoding';
import {
  createGoogleCalendarTransport,
  GOOGLE_CALENDAR_OAUTH_SCOPES,
} from '@features/google-calendar';

const RealURLSearchParams = globalThis.URLSearchParams;
const RealTextEncoder = globalThis.TextEncoder;

function makeHarness() {
  const session = new Map<string, string>();
  const state = {
    token: null as string | null,
    href: 'https://app.test/base/',
    assigned: null as string | null,
    replaced: null as string | null,
  };
  const transport = createGoogleCalendarTransport({
    oauthStatePrefix: 'cpcal_',
    pendingSessionKey: 'pending',
    consentedSessionKey: 'consented',
    silentFailedSessionKey: 'silentFailed',
    readSessionItem: (key) => session.get(key) ?? null,
    writeSessionItem: (key, value) => session.set(key, value),
    removeSessionItem: (key) => session.delete(key),
    readLocationHref: () => state.href,
    replaceLocationUrl: (nextUrl) => {
      state.replaced = nextUrl;
    },
    assignLocation: (url) => {
      state.assigned = url;
    },
    resolveRedirectUri: () => 'https://app.test/base/',
    setAccessToken: (token) => {
      state.token = token;
    },
  });
  return { transport, session, state };
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  vi.stubGlobal('TextEncoder', undefined);
  vi.stubGlobal('URLSearchParams', undefined);
  vi.stubGlobal('URL', undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('google-calendar transport without browser globals', () => {
  it('builds the same PKCE redirect query without TextEncoder or URLSearchParams', async () => {
    const { transport, session, state } = makeHarness();

    await transport.startGoogleCalendarOAuthRedirect('client-123.apps.googleusercontent.com');

    const pending = JSON.parse(session.get('pending') || '{}');
    const expectedChallenge = toBase64Url(
      new Uint8Array(
        await webcrypto.subtle.digest(
          'SHA-256',
          new RealTextEncoder().encode(pending.codeVerifier)
        )
      )
    );
    const expectedQuery = new RealURLSearchParams({
      client_id: 'client-123.apps.googleusercontent.com',
      redirect_uri: 'https://app.test/base/',
      response_type: 'code',
      scope: GOOGLE_CALENDAR_OAUTH_SCOPES.join(' '),
      state: pending.state,
      code_challenge: expectedChallenge,
      code_challenge_method: 'S256',
      access_type: 'online',
      include_granted_scopes: 'true',
    }).toString();
    expect(state.assigned).toBe(
      `https://accounts.google.com/o/oauth2/v2/auth?${expectedQuery}`
    );
  });

  it('parses the callback, exchanges the code and builds the events query without URL globals', async () => {
    const { transport, session, state } = makeHarness();
    const idToken = `header.${Buffer.from(JSON.stringify({ email: 'user@example.test' })).toString(
      'base64url'
    )}.signature`;
    session.set(
      'pending',
      JSON.stringify({
        clientId: 'client-123.apps.googleusercontent.com',
        codeVerifier: 'verifier-abc',
        state: 'cpcal_state',
        redirectUri: 'https://app.test/base/',
      })
    );
    state.href = 'https://app.test/base/?state=cpcal_state&code=auth-code&extra=1+2#frag';
    const fetchMock = vi.fn(async (input: unknown) => {
      if (String(input).includes('oauth2.googleapis.com/token')) {
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ access_token: 'tok-1', id_token: idToken }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ items: [] }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await transport.consumeGoogleCalendarOAuthCallback();

    expect(result.handled).toBe(true);
    expect(result.user?.email).toBe('user@example.test');
    expect(state.token).toBe('tok-1');
    expect(state.replaced).toBe('/base/?extra=1+2#frag');
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(tokenUrl).toBe('https://oauth2.googleapis.com/token');
    expect(tokenInit.body).toBe(
      new RealURLSearchParams({
        client_id: 'client-123.apps.googleusercontent.com',
        code: 'auth-code',
        code_verifier: 'verifier-abc',
        grant_type: 'authorization_code',
        redirect_uri: 'https://app.test/base/',
      }).toString()
    );

    await transport.fetchUpcomingGoogleCalendarEvents({
      accessToken: 'tok-1',
      calendarId: 'primary',
      days: 7,
      maxResults: 5,
      timeMinIso: '2026-12-25T00:00:00.000Z',
    });
    const [eventsUrl] = fetchMock.mock.calls[1] as unknown as [string, RequestInit];
    const expectedQuery = new RealURLSearchParams({
      timeMin: '2026-12-25T00:00:00.000Z',
      timeMax: '2027-01-01T00:00:00.000Z',
      singleEvents: 'true',
      orderBy: 'startTime',
      maxResults: '5',
    }).toString();
    expect(eventsUrl).toBe(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events?${expectedQuery}`
    );
  });

  it('steps the window by local calendar days across a DST change', async () => {
    const previousTz = process.env.TZ;
    process.env.TZ = 'America/New_York';
    try {
      const { transport } = makeHarness();
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => ({ items: [] }),
      }));
      vi.stubGlobal('fetch', fetchMock);

      await transport.fetchUpcomingGoogleCalendarEvents({
        accessToken: 'tok-1',
        calendarId: 'primary',
        days: 7,
        timeMinIso: '2026-03-08T05:00:00.000Z',
      });

      const [eventsUrl] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      const query = new RealURLSearchParams(String(eventsUrl).split('?')[1]);
      expect(query.get('timeMin')).toBe('2026-03-08T05:00:00.000Z');
      // Local midnight seven calendar days later is 04:00Z after DST starts, not 05:00Z.
      expect(query.get('timeMax')).toBe('2026-03-15T04:00:00.000Z');
    } finally {
      if (previousTz === undefined) delete process.env.TZ;
      else process.env.TZ = previousTz;
    }
  });
});
