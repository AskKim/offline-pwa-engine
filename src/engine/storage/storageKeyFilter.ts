/**
 * @license
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * PART 1 — FOR HUMANS: One shared way to filter, sort and page storage keys, used by both browser and native bridge adapters.
 * PART 2 — FOR AI / DEVELOPERS:
 *
 * Shared key filter/sort/paginate helper for storage adapters.
 */

import type { StorageFilterOptions } from './storageAdapter.interface';

export function filterAndSliceKeys(allKeys: string[], filter?: StorageFilterOptions): string[] {
  let result = allKeys.slice();
  if (filter?.prefix) {
    const prefix = filter.prefix;
    result = result.filter((k) => k.indexOf(prefix) === 0);
  }
  result.sort();
  if (filter?.reverse) {
    result.reverse();
  }
  const offset = filter?.offset && filter.offset > 0 ? filter.offset : 0;
  const limit = filter?.limit && filter.limit > 0 ? filter.limit : undefined;
  return limit !== undefined ? result.slice(offset, offset + limit) : result.slice(offset);
}