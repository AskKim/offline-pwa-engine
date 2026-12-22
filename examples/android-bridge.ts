/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Example: native bridge capability detection using the documented `@engine/bridge/platformBridge` subpath.
 */
import { createPlatformBridge } from '@engine/bridge/platformBridge';

/**
 * Use when you want to detect native Android bridge capabilities without touching WebViews directly.
 * Needs no arguments; returns whether the platform bridge reports a native bridge.
 */
export async function runAndroidBridgeExample(): Promise<boolean> {
  const bridge = createPlatformBridge();
  const caps = await bridge.detectCapabilities();
  return caps.hasNativeBridge;
}
