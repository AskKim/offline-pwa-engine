/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: The shared contract for optional cloud sync providers so different storage clouds can plug in cleanly.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Cloud Sync Provider Contract & Registry (`@engine/sync/cloudSyncProvider.interface.ts`).
 *
 * Zero DOM globals, zero domain terms, zero feature/app imports.
 */

export interface CloudSyncFileMeta {
  readonly id: string;
  readonly name: string;
  readonly modifiedTimeUtc?: string;
  readonly sizeBytes?: number;
  readonly revision?: string;
}

export interface CloudSyncDeltaResult<TPayload = Uint8Array | string> {
  readonly cursor: string | null;
  readonly hasMore: boolean;
  readonly files: readonly CloudSyncFileMeta[];
  readonly payload?: TPayload;
}

export interface ICloudSyncProvider<TPayload = Uint8Array | string> {
  readonly id: string;
  readonly label: string;
  isConfigured(): boolean | Promise<boolean>;
  listFiles(): Promise<readonly CloudSyncFileMeta[]>;
  pullDelta(cursor?: string | null): Promise<CloudSyncDeltaResult<TPayload>>;
  pushDelta(payload: TPayload, cursor?: string | null): Promise<CloudSyncDeltaResult<TPayload>>;
  revoke(): Promise<void>;
}

export interface ICloudSyncProviderRegistry {
  register(provider: ICloudSyncProvider): void;
  unregister(id: string): boolean;
  get(id: string): ICloudSyncProvider | undefined;
  list(): readonly ICloudSyncProvider[];
}

export function createCloudSyncProviderRegistry(): ICloudSyncProviderRegistry {
  const providers = new Map<string, ICloudSyncProvider>();

  return {
    register(provider: ICloudSyncProvider): void {
      const id = provider.id.trim();
      if (!id) {
        throw new Error('Cannot register a cloud sync provider without a non-empty id.');
      }
      if (providers.has(id)) {
        throw new Error(`Cloud sync provider "${id}" is already registered.`);
      }
      providers.set(id, provider);
    },

    unregister(id: string): boolean {
      return providers.delete(id.trim());
    },

    get(id: string): ICloudSyncProvider | undefined {
      return providers.get(id.trim());
    },

    list(): readonly ICloudSyncProvider[] {
      return Array.from(providers.values());
    },
  };
}
