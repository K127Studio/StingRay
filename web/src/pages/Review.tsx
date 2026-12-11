import { TabHeading } from "@dem-ui/core/ui";
import { Badge } from "@dem-ui/core/base";
import { DataTable } from "@dem-ui/core/functional";
import { ClipboardCheck } from "lucide-react";
import { api } from "../lib/api";
import { navigate } from "../lib/router";
import { Empty, fmtDate, useAsync } from "../lib/ui";

interface Item {
  model: string;
  id: string | number;
  label: string | null;
  status: string;
  publishAt: string | null;
  inReview: boolean;
  updatedAt: string | null;
}

/** Everything waiting for approval, and everything scheduled, across the models with drafts. */
export function ReviewPage() {
  const { data } = useAsync(() => api.get<Item[]>("/system/review"), []);
  const waiting = (data ?? []).filter((i) => i.inReview);
  const scheduled = (data ?? []).filter((i) => i.publishAt).sort((a, b) => a.publishAt!.localeCompare(b.publishAt!));
  const open = (i: Item) => navigate(`/content/${i.model}?open=${encodeURIComponent(String(i.id))}`);
  const table = (rows: Item[], empty: string, scheduledView = false) => (
    <DataTable
      data={rows}
      isLoading={!data}
      density="compact"
      keyExtractor={(i: Item) => `${i.model}:${i.id}`}
      onRowClick={open}
      emptyState={<div className="py-8 text-center text-sm text-foreground-muted">{empty}</div>}
      columns={[
        { key: "model", header: "Model", render: (i: Item) => <Badge size="sm">{i.model}</Badge> },
        { key: "label", header: "Record", render: (i: Item) => <span className="text-foreground">{i.label ?? `#${i.id}`}</span> },
        {
          key: "status",
          header: "Status",
          render: (i: Item) => (
            <Badge size="sm" variant={i.status === "published" ? "success" : i.status === "in_review" ? "warning" : "neutral"}>
              {i.status === "published" ? (i.inReview ? "changes in review" : "published") : i.status.replace("_", " ")}
            </Badge>
          ),
        },
        scheduledView
          ? { key: "publishAt", header: "Goes live", render: (i: Item) => fmtDate(i.publishAt) }
          : { key: "updatedAt", header: "Updated", render: (i: Item) => <span className="text-foreground-muted">{fmtDate(i.updatedAt)}</span> },
      ]}
    />
  );
  return (
    <div className="flex flex-col gap-6">
      <TabHeading title="Review" subtitle="Records waiting for approval and scheduled publications" />
      {data && !data.length ? (
        <Empty icon={ClipboardCheck} title="Nothing to review">
          Records submitted for review and scheduled publications show up here. Turn on drafts in a model's schema to use them.
        </Empty>
      ) : (
        <>
          <section className="flex flex-col gap-3">
            <h2 className="font-display text-lg font-semibold text-foreground">Waiting for approval · {waiting.length}</h2>
            {table(waiting, "No records are waiting for approval.")}
          </section>
          <section className="flex flex-col gap-3">
            <h2 className="font-display text-lg font-semibold text-foreground">Scheduled · {scheduled.length}</h2>
            {table(scheduled, "Nothing is scheduled.", true)}
          </section>
        </>
      )}
    </div>
  );
}
