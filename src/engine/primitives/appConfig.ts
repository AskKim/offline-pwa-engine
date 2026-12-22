/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: A small shared way to list the add-on pieces an app ships and to say which ones are switched on.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Sterilized Module Registry Primitives (`@engine/primitives/appConfig.ts`).
 *
 * A registration is either a `framework` module (plumbing the shell ships) or a `content`
 * module (a feature pack), and it is either `active` or `hidden`. Nothing here knows what a
 * module does, so the same contract fits a browser PWA, a Kotlin WebView shell, an Apple
 * `WKWebView` wrapper and a desktop shell. The caller supplies the concrete registrations;
 * this module is pure, has no I/O and is safe in a worker.
 */

export type ModuleCategory = 'framework' | 'content';

export type ModuleStatus = 'active' | 'hidden';

/**
 * One add-on the host app ships, described without any content-specific vocabulary.
 */
export interface AppModuleRegistration {
  readonly id: string;
  readonly category: ModuleCategory;
  readonly status: ModuleStatus;
  readonly ownerId?: string;
}

/**
 * V4 pre-split host-to-engine route descriptor contract.
 * When `moduleId` is omitted, the route is a shell route and is always enabled.
 */
export interface AppRouteDescriptor {
  readonly id: string;
  readonly moduleId?: string;
  readonly title: string;
  readonly deepLinkable: boolean;
  readonly requiresSelection?: boolean;
}

/**
 * Display strings and versioning for one app instance.
 */
export interface AppMetadataConfig {
  readonly appId: string;
  readonly appName: string;
  readonly appVersion: string;
  readonly description: string;
  readonly copyrightNotice: string;
  readonly defaultLocale: string;
}

/**
 * Root contract for an app configuration: identity, registered modules, and optional routes.
 */
export interface IAppConfiguration {
  readonly metadata: AppMetadataConfig;
  readonly modules: readonly AppModuleRegistration[];
  readonly routes?: readonly AppRouteDescriptor[];
}

/**
 * Whether a registered module exists and is switched on, walking `ownerId` with a cycle guard.
 *
 * @param config App configuration holding the registrations
 * @param id Module id to look up
 * @returns `true` when the module and all its transitive owners are registered with `status: 'active'`
 */
export function isModuleEnabled(config: IAppConfiguration, id: string): boolean {
  const visited = new Set<string>();
  let currentId: string | undefined = id;
  while (currentId !== undefined) {
    if (visited.has(currentId)) {
      return false;
    }
    visited.add(currentId);
    const registration = config.modules.find((module) => module.id === currentId);
    if (registration === undefined || registration.status !== 'active') {
      return false;
    }
    currentId = registration.ownerId;
  }
  return true;
}

/**
 * Whether a route is registered and enabled in the app configuration.
 */
export function isRouteEnabled(config: IAppConfiguration, routeId: string): boolean {
  const route = config.routes?.find((r) => r.id === routeId);
  if (route === undefined) {
    return false;
  }
  if (route.moduleId === undefined) {
    return true;
  }
  return isModuleEnabled(config, route.moduleId);
}

/**
 * Lists all enabled routes that are marked `deepLinkable: true`.
 */
export function listVisibleDeepLinkRoutes(config: IAppConfiguration): readonly AppRouteDescriptor[] {
  if (!config.routes) {
    return [];
  }
  return config.routes.filter((route) => route.deepLinkable && isRouteEnabled(config, route.id));
}

/**
 * Formats the document title for an optional route, falling back to the app name.
 */
export function formatAppDocumentTitle(config: IAppConfiguration, routeId?: string): string {
  const appName = config.metadata.appName;
  if (routeId === undefined) {
    return appName;
  }
  const route = config.routes?.find((r) => r.id === routeId);
  if (route === undefined || !isRouteEnabled(config, route.id)) {
    return appName;
  }
  return `${route.title} — ${appName}`;
}
