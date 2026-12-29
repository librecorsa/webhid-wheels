// SPDX-License-Identifier: LicenseRef-MIT-Credit
/** Reading a parsed report descriptor (`device.collections`) */
import type { HidCollectionLike, HidReportItemLike } from "./types.js";

/**
 * Reports of one kind per report id. A report may be listed on its collection and again on parent collections; the
 * most complete listing (most bits) wins, so a split report is never half-parsed when one node has it all.
 */
export function gatherReports(
  collections: readonly HidCollectionLike[],
  kind: "outputReports" | "featureReports" | "inputReports",
  out = new Map<number, { items: readonly HidReportItemLike[]; bits: number }>()
) {
  for (const c of collections) {
    for (const r of c[kind] ?? []) {
      const items = r.items ?? [];
      const bits = items.reduce((s, i) => s + Math.max(0, i.reportSize ?? 0) * Math.max(0, i.reportCount ?? 0), 0);
      const id = r.reportId ?? 0;
      const prev = out.get(id);
      if (!prev || bits > prev.bits) out.set(id, { items, bits });
    }
    gatherReports(c.children ?? [], kind, out);
  }
  return out;
}
