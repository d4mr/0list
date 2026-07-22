import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { toast } from "sonner";
import { useQueryClient } from "@tanstack/react-query";
import { HugeiconsIcon } from "@hugeicons/react";
import { ArrowLeft01Icon, ArrowRight01Icon, SentIcon } from "@hugeicons/core-free-icons";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  useCampaign,
  useCampaignMessages,
  useSendCampaign,
  getCampaignPreviewUrl,
  queryKeys,
  ApiError,
  type CampaignMessage,
} from "@/lib/queries";
import { useDelayedLoading } from "@/lib/hooks";
import { cn, formatNumber } from "@/lib/utils";
import { formatDistanceToNow } from "date-fns";

const BATCH = 25;

export function CampaignDetailPage() {
  const { key = "" } = useParams<{ key: string }>();
  const queryClient = useQueryClient();
  const { data: detail, isLoading } = useCampaign(key);
  const [page, setPage] = useState(1);
  const { data: messagesData } = useCampaignMessages(key, page);
  const send = useSendCampaign();
  const showLoading = useDelayedLoading(isLoading);

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [testEmail, setTestEmail] = useState("");
  const [progress, setProgress] = useState<{
    sent: number;
    failed: number;
    skipped: number;
    remaining: number;
    running: boolean;
  } | null>(null);

  const refresh = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.campaign(key) });
    queryClient.invalidateQueries({ queryKey: queryKeys.campaignMessages(key) });
    queryClient.invalidateQueries({ queryKey: queryKeys.campaigns });
  };

  async function runBackfill() {
    setConfirmOpen(false);
    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let remaining = detail?.remaining ?? 0;
    setProgress({ sent, failed, skipped, remaining, running: true });
    try {
      for (;;) {
        const r = await send.mutateAsync({ key, body: { limit: BATCH } });
        sent += r.sent ?? 0;
        failed += r.failed ?? 0;
        skipped += r.skipped ?? 0;
        remaining = r.remaining ?? 0;
        setProgress({ sent, failed, skipped, remaining, running: true });
        if (r.fatal) {
          toast.error(`Stopped: ${r.fatal}`);
          break;
        }
        if (r.rateLimited) {
          toast.warning("Hit the send/daily limit — stopping. Re-run later to resume.");
          break;
        }
        if (remaining <= 0) break;
        if ((r.sent ?? 0) === 0 && (r.skipped ?? 0) === 0) {
          toast.error("No progress this batch — stopping.");
          break;
        }
      }
      if (!send.isError) toast.success(`Done. Sent ${sent}, skipped ${skipped}, failed ${failed}.`);
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Send failed");
    } finally {
      setProgress((p) => (p ? { ...p, running: false } : null));
      refresh();
    }
  }

  async function sendTest() {
    const email = testEmail.trim();
    if (!email) return;
    try {
      const r = await send.mutateAsync({ key, body: { email } });
      if (r.sent) toast.success(`Sent to ${email}`);
      else if (r.skipped) toast.warning(`Skipped — ${r.outcome?.reason ?? "already sent / opted out"}`);
      else toast.error(`Failed: ${r.outcome?.error ?? "unknown"}`);
      refresh();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : "Not found on this campaign's lists");
    }
  }

  if (showLoading && !detail) {
    return (
      <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
        <Skeleton className="mb-4 h-8 w-64" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (!detail) return null;

  const c = detail.campaign;
  const messages = messagesData?.messages ?? [];
  const pagination = messagesData?.pagination;
  const running = progress?.running ?? false;

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <Link
        to="/admin/campaigns"
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <HugeiconsIcon icon={ArrowLeft01Icon} size={16} /> Campaigns
      </Link>

      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-2xl font-semibold tracking-tight">{c.name}</h1>
            <Badge variant={c.kind === "transactional" ? "secondary" : "outline"}>{c.kind}</Badge>
            <Badge variant="outline">{c.trigger}</Badge>
          </div>
          <p className="mt-1 font-mono text-xs text-muted-foreground">{c.key}</p>
          <p className="mt-2 text-sm">
            <span className="text-muted-foreground">Subject:</span> {c.subject}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Lists: {c.lists.join(", ") || "—"}
          </p>
          {detail.missingLists.length > 0 && (
            <p className="mt-1 text-sm text-warning">
              ⚠ Unknown list(s): {detail.missingLists.join(", ")} (no such waitlist)
            </p>
          )}
        </div>
        <Button onClick={() => setConfirmOpen(true)} disabled={running || detail.remaining === 0}>
          <HugeiconsIcon icon={SentIcon} size={16} className="mr-2" />
          {detail.remaining > 0 ? `Send to ${formatNumber(detail.remaining)}` : "Nothing to send"}
        </Button>
      </div>

      {/* Stats */}
      <div className="mb-6 grid grid-cols-2 gap-4 lg:grid-cols-6">
        <Stat label="Pending" value={detail.remaining} hint="eligible, not yet sent" />
        <Stat label="Sent" value={detail.stats.sent} />
        <Stat label="Opened" value={detail.stats.opened} of={detail.stats.sent} />
        <Stat label="Clicked" value={detail.stats.clicked} of={detail.stats.sent} />
        <Stat label="Unsubscribed" value={detail.stats.unsubscribed} of={detail.stats.sent} muted />
        <Stat label="Failed" value={detail.stats.failed + detail.stats.undeliverable} muted />
      </div>

      {/* Live preview — server-rendered HTML (the exact mailer render path) */}
      <div className="mb-8">
        <h2 className="mb-2 text-sm font-medium text-muted-foreground">Preview</h2>
        <div className="overflow-hidden rounded-lg border border-border bg-white">
          <iframe
            src={getCampaignPreviewUrl(c.key, detail.campaign.lists[0])}
            title="Campaign preview"
            className="h-[520px] w-full"
          />
        </div>
      </div>

      {/* Live send progress */}
      {progress && (
        <div className="mb-6 rounded-lg border border-border bg-card p-4 text-sm">
          <span className={cn(running && "animate-pulse")}>
            {running ? "Sending…" : "Last run:"}{" "}
          </span>
          sent <strong className="tabular-nums">{progress.sent}</strong> · skipped{" "}
          <span className="tabular-nums">{progress.skipped}</span> · failed{" "}
          <span className="tabular-nums">{progress.failed}</span> · {progress.remaining} left
        </div>
      )}

      {/* Send test */}
      <div className="mb-8 flex items-end gap-2">
        <div className="w-full max-w-xs">
          <label className="text-xs text-muted-foreground">Send a test to one recipient</label>
          <Input
            type="email"
            value={testEmail}
            onChange={(e) => setTestEmail(e.target.value)}
            placeholder="you@example.com"
            className="mt-1"
          />
        </div>
        <Button variant="outline" onClick={sendTest} disabled={running || !testEmail.trim()}>
          Send test
        </Button>
      </div>

      {/* Delivery log */}
      <h2 className="mb-2 text-sm font-medium text-muted-foreground">Delivery log</h2>
      {messages.length === 0 ? (
        <div className="rounded-lg border border-border bg-card p-8 text-center text-sm text-muted-foreground">
          No sends yet.
        </div>
      ) : (
        <div className="rounded-lg border border-border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-12">#</TableHead>
                <TableHead>Recipient</TableHead>
                <TableHead>List</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Engagement</TableHead>
                <TableHead>Sent</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {messages.map((m) => (
                <MessageRow key={m.id} m={m} />
              ))}
            </TableBody>
          </Table>

          {/* Pagination */}
          {pagination && pagination.totalPages > 1 && (
            <div className="flex items-center justify-between border-t border-border px-4 py-3">
              <p className="text-sm text-muted-foreground">
                Showing {(pagination.page - 1) * pagination.limit + 1} to{" "}
                {Math.min(pagination.page * pagination.limit, pagination.total)} of{" "}
                {formatNumber(pagination.total)} messages
              </p>
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  disabled={pagination.page <= 1}
                >
                  <HugeiconsIcon icon={ArrowLeft01Icon} size={16} />
                </Button>
                <span className="text-sm">
                  Page {pagination.page} of {pagination.totalPages}
                </span>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => setPage((p) => p + 1)}
                  disabled={pagination.page >= pagination.totalPages}
                >
                  <HugeiconsIcon icon={ArrowRight01Icon} size={16} />
                </Button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Confirm dialog */}
      <Dialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Send “{c.name}”?</DialogTitle>
            <DialogDescription>
              This will send to {formatNumber(detail.remaining)} eligible recipient(s) on{" "}
              {c.lists.join(", ")} in batches of {BATCH}. Opted-out and already-sent recipients are
              skipped. Safe to re-run.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirmOpen(false)}>
              Cancel
            </Button>
            <Button onClick={runBackfill}>Send {formatNumber(detail.remaining)}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function Stat({
  label,
  value,
  of,
  hint,
  muted,
}: {
  label: string;
  value: number;
  of?: number;
  hint?: string;
  muted?: boolean;
}) {
  const pct = of && of > 0 ? Math.round((value / of) * 100) : null;
  return (
    <div className="rounded-lg border border-border bg-card p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-1 text-2xl font-semibold tabular-nums", muted && "text-muted-foreground")}>
        {formatNumber(value)}
        {pct !== null && <span className="ml-1 text-sm font-normal text-muted-foreground">{pct}%</span>}
      </div>
      {hint && <div className="mt-0.5 text-xs text-muted-foreground">{hint}</div>}
    </div>
  );
}

function statusVariant(status: CampaignMessage["status"]) {
  if (status === "sent") return "default" as const;
  if (status === "failed" || status === "undeliverable") return "destructive" as const;
  return "secondary" as const;
}

function MessageRow({ m }: { m: CampaignMessage }) {
  return (
    <TableRow>
      <TableCell className="text-muted-foreground">{m.position ?? "—"}</TableCell>
      <TableCell className="font-medium">{m.toEmail}</TableCell>
      <TableCell className="text-sm text-muted-foreground">{m.list ?? "—"}</TableCell>
      <TableCell>
        <Badge variant={statusVariant(m.status)}>{m.status}</Badge>
      </TableCell>
      <TableCell className="text-sm">
        <span className="flex gap-2">
          <span className={cn(m.firstOpenedAt ? "text-foreground" : "text-muted-foreground")}>
            opened{m.openCount > 1 ? ` ×${m.openCount}` : ""}
          </span>
          <span className={cn(m.firstClickedAt ? "text-foreground" : "text-muted-foreground")}>
            clicked{m.clickCount > 1 ? ` ×${m.clickCount}` : ""}
          </span>
        </span>
      </TableCell>
      <TableCell className="text-sm text-muted-foreground">
        {m.sentAt ? formatDistanceToNow(new Date(m.sentAt), { addSuffix: true }) : "—"}
      </TableCell>
    </TableRow>
  );
}

export { CampaignDetailPage as default };
