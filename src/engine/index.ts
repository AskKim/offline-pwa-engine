/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The front door for the reusable engine: everything here works for any app, with nothing specific to one content domain baked in.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Modular Engine — Content-Agnostic Engine Entry Surface (`@engine`).
 *
 * Exposes strictly domain-free, framework-extractable modules (`primitives`, `codecs`,
 * `render`, `bridge`, `storage`, `sync`) with zero application-domain references and zero
 * React/app/feature dependencies.
 */

export * from './binaryEncoding';
export * from './primitives';
export * from './primitives/appConfig';
export * from './bridge';
export * from './storage';
export * from './codecs/archiveAndCsvUtils';
export * from './codecs/contentCodec.interface';
export * from './render';
