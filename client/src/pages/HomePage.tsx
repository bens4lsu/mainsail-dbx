import { Card, CardContent, CardHeader, CardTitle, Skeleton } from '@databricks/appkit-ui/react';
import { useEffect, useState } from 'react';

interface WhoAmI {
  email: string | null;
  name: string | null;
}

interface DbHealth {
  status: 'ok' | 'error';
  database?: string;
  dbUser?: string;
  error?: string;
}

export function HomePage() {
  const [user, setUser] = useState<WhoAmI | null>(null);
  const [health, setHealth] = useState<DbHealth | null>(null);

  useEffect(() => {
    fetch('/api/whoami')
      .then((res) => {
        if (!res.ok) throw new Error(`whoami failed: ${res.statusText}`);
        return res.json() as Promise<WhoAmI>;
      })
      .then(setUser)
      .catch(() => setUser({ email: null, name: null }));

    fetch('/api/db/health')
      .then((res) => res.json() as Promise<DbHealth>)
      .then(setHealth)
      .catch((err) =>
        setHealth({ status: 'error', error: err instanceof Error ? err.message : 'unreachable' }),
      );
  }, []);

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-3xl font-bold mb-2 text-foreground">Welcome to Mainsail</h2>
        <p className="text-lg text-muted-foreground">
          Ships log for S/V Velvet Elvis, powered by Databricks Apps and Lakebase.
        </p>
      </div>

      <div className="grid gap-6 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Signed-in user</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            {user ? (
              <>
                <p className="font-medium text-foreground">{user.name ?? 'Unknown'}</p>
                <p className="text-muted-foreground">{user.email ?? 'unknown'}</p>
              </>
            ) : (
              <Skeleton className="h-4 w-40" />
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Lakebase connection (ShipsLogDB)</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1 text-sm">
            {health ? (
              health.status === 'ok' ? (
                <>
                  <p className="font-medium text-foreground">Connected</p>
                  <p className="text-muted-foreground">
                    Database: {health.database} (db user: {health.dbUser})
                  </p>
                </>
              ) : (
                <>
                  <p className="font-medium text-destructive">Not connected</p>
                  <p className="text-muted-foreground">{health.error}</p>
                </>
              )
            ) : (
              <Skeleton className="h-4 w-40" />
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
