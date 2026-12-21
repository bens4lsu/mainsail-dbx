import { Skeleton } from '@databricks/appkit-ui/react';
import { useEffect, useState } from 'react';

interface TrackingResponse {
  title: string | null;
  url: string | null;
}

// Real-time tracking: embed_title from the vessels table is the page title,
// and embed_url fills an iframe with as much of the viewport as possible.
export function TrackingPage() {
  const [data, setData] = useState<TrackingResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetch('/api/tracking')
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to load tracking: ${res.statusText}`);
        }
        return res.json() as Promise<TrackingResponse>;
      })
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load tracking'));
  }, []);

  if (data == null && error == null) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold text-foreground">Real Time Tracking</h2>
        <Skeleton className="h-[70vh] w-full" />
      </div>
    );
  }

  if (error != null || data == null) {
    return (
      <div className="space-y-6">
        <h2 className="text-2xl font-bold text-foreground">Real Time Tracking</h2>
        <div className="text-destructive bg-destructive/10 p-3 rounded-md">{error}</div>
      </div>
    );
  }

  const title = data.title ?? 'Real Time Tracking';

  return (
    <div className="flex h-[calc(100dvh-9rem)] flex-col gap-6 md:h-[calc(100dvh-7.5rem)]">
      <h2 className="shrink-0 text-2xl font-bold text-foreground">{title}</h2>
      {data.url == null ? (
        <div className="flex flex-1 items-center justify-center rounded-md border border-border bg-muted/30">
          <p className="max-w-md px-4 text-center text-sm text-muted-foreground">
            No tracking embed configured yet — set embed_url (and optionally embed_title) on this
            vessel&rsquo;s record in the vessels table.
          </p>
        </div>
      ) : (
        <iframe
          src={data.url}
          title={title}
          className="w-full flex-1 rounded-md border border-border bg-background"
          allowFullScreen
        />
      )}
    </div>
  );
}
