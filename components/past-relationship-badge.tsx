import { Badge } from "@/components/ui/badge";
import type { RelationshipReason } from "@/lib/pastRelationships";

export function PastRelationshipBadge({ reasons }: { reasons?: RelationshipReason[] }) {
  if (!reasons?.length) return null;
  const detail = reasons.map(({ kind, label }) => `${kind}: ${label}`).join("; ");
  return <Badge tone="accent" size="xs" title={detail}>
    Past relationship · {[...new Set(reasons.map(({ kind }) => kind))].join(" / ")}
    <span className="sr-only"> ({detail})</span>
  </Badge>;
}
