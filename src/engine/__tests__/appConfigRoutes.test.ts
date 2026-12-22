import { describe, expect, it } from 'vitest';
import {
  formatAppDocumentTitle,
  isModuleEnabled,
  isRouteEnabled,
  listVisibleDeepLinkRoutes,
  type IAppConfiguration,
} from '@engine/primitives/appConfig';

const baseConfig: IAppConfiguration = {
  metadata: {
    appId: 'test-app',
    appName: 'Test App',
    appVersion: '1.0.0',
    description: 'Test',
    copyrightNotice: 'AGPL-3.0-or-later',
    defaultLocale: 'en',
  },
  modules: [
    { id: 'core-shell', category: 'framework', status: 'active' },
    { id: 'active-mod', category: 'content', status: 'active', ownerId: 'core-shell' },
    { id: 'hidden-owner', category: 'framework', status: 'hidden' },
    { id: 'child-of-hidden', category: 'content', status: 'active', ownerId: 'hidden-owner' },
    { id: 'cycle-a', category: 'content', status: 'active', ownerId: 'cycle-b' },
    { id: 'cycle-b', category: 'content', status: 'active', ownerId: 'cycle-a' },
  ],
  routes: [
    { id: 'home', title: 'Home', deepLinkable: true },
    { id: 'active-view', moduleId: 'active-mod', title: 'Active View', deepLinkable: true },
    { id: 'hidden-view', moduleId: 'child-of-hidden', title: 'Hidden View', deepLinkable: true },
    { id: 'non-deeplink', moduleId: 'active-mod', title: 'Modal', deepLinkable: false },
  ],
};

describe('appConfig route descriptors and ownerId', () => {
  it('evaluates isModuleEnabled with active owner, hidden owner, and cycle guard', () => {
    expect(isModuleEnabled(baseConfig, 'active-mod')).toBe(true);
    expect(isModuleEnabled(baseConfig, 'child-of-hidden')).toBe(false);
    expect(isModuleEnabled(baseConfig, 'cycle-a')).toBe(false);
    expect(isModuleEnabled(baseConfig, 'missing')).toBe(false);
  });

  it('evaluates isRouteEnabled for shell, active module, hidden module, and unknown routes', () => {
    expect(isRouteEnabled(baseConfig, 'home')).toBe(true);
    expect(isRouteEnabled(baseConfig, 'active-view')).toBe(true);
    expect(isRouteEnabled(baseConfig, 'hidden-view')).toBe(false);
    expect(isRouteEnabled(baseConfig, 'unknown')).toBe(false);
  });

  it('filters listVisibleDeepLinkRoutes to enabled deepLinkable routes', () => {
    const visible = listVisibleDeepLinkRoutes(baseConfig);
    expect(visible.map((r) => r.id)).toEqual(['home', 'active-view']);
  });

  it('formats document title for valid, hidden/unknown, and omitted routes', () => {
    expect(formatAppDocumentTitle(baseConfig, 'active-view')).toBe('Active View — Test App');
    expect(formatAppDocumentTitle(baseConfig, 'hidden-view')).toBe('Test App');
    expect(formatAppDocumentTitle(baseConfig, 'unknown')).toBe('Test App');
    expect(formatAppDocumentTitle(baseConfig)).toBe('Test App');
  });
});
