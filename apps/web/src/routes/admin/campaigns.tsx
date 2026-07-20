import { Link } from "react-router-dom";
import { HugeiconsIcon } from "@hugeicons/react";
import { Mail01Icon } from "@hugeicons/core-free-icons";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { useCampaigns } from "@/lib/queries";
import { useDelayedLoading } from "@/lib/hooks";
import { cn, formatNumber } from "@/lib/utils";

export function CampaignsPage() {
  const { data, isLoading } = useCampaigns();
  const showLoading = useDelayedLoading(isLoading);
  const campaigns = data?.campaigns;

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight">Campaigns</h1>
        <p className="text-sm text-muted-foreground">
          Email templates live in code (<code className="text-xs">apps/api/src/campaigns</code>).
          Preview, send a test, and launch them here — no deploy needed once the template exists.
        </p>
      </div>

      {showLoading && !campaigns ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : !isLoading && campaigns && campaigns.length === 0 ? (
        <div className="rounded-lg border border-border bg-card p-10 text-center">
          <HugeiconsIcon
            icon={Mail01Icon}
            size={28}
            className="mx-auto mb-3 text-muted-foreground"
          />
          <p className="text-sm font-medium">No campaigns defined</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Copy <code className="text-xs">apps/api/src/campaigns/_sample</code>, register it in{" "}
            <code className="text-xs">campaigns/index.ts</code>, and deploy.
          </p>
        </div>
      ) : campaigns ? (
        <div className="rounded-lg border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Campaign</TableHead>
                <TableHead>Type</TableHead>
                <TableHead>Lists</TableHead>
                <TableHead className="text-right">Sent</TableHead>
                <TableHead className="text-right">Opened</TableHead>
                <TableHead className="text-right">Clicked</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {campaigns.map((c) => (
                <TableRow key={c.key} className="cursor-pointer">
                  <TableCell>
                    <Link to={`/admin/campaigns/${c.key}`} className="block">
                      <div className="font-medium">{c.name}</div>
                      <div className="font-mono text-xs text-muted-foreground">{c.key}</div>
                    </Link>
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-1">
                      <Badge variant={c.kind === "transactional" ? "secondary" : "outline"}>
                        {c.kind}
                      </Badge>
                      <Badge variant="outline">{c.trigger}</Badge>
                    </div>
                  </TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    {c.lists.join(", ") || "—"}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(c.sent)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    <EngagementCell value={c.opened} of={c.sent} />
                  </TableCell>
                  <TableCell className="text-right tabular-nums">
                    <EngagementCell value={c.clicked} of={c.sent} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      ) : null}
    </div>
  );
}

function EngagementCell({ value, of }: { value: number; of: number }) {
  const pct = of > 0 ? Math.round((value / of) * 100) : 0;
  return (
    <span className={cn(value === 0 && "text-muted-foreground")}>
      {formatNumber(value)}
      {of > 0 && <span className="ml-1 text-xs text-muted-foreground">{pct}%</span>}
    </span>
  );
}

export { CampaignsPage as default };
