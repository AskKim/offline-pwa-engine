/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The framework reads a few Vite build values from `import.meta.env`.
 *   This file names those values so the framework type-checks with no Vite or app types installed.
 *   There is no code here and nothing to run.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Minimal ambient `ImportMeta.env` shape for the standalone framework profile
 * (`tsconfig.engine.json` sets `"types": []`). The fields match Vite's `ImportMetaEnv` base
 * members so merging with `vite/client` in the app profile stays clean.
 */

interface ImportMetaEnv {
  readonly BASE_URL: string;
  readonly MODE: string;
  readonly DEV: boolean;
  readonly PROD: boolean;
  readonly SSR: boolean;
  readonly VITE_BUILD_COMMIT?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
