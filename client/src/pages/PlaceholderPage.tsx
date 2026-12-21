import { Card, CardContent, CardHeader, CardTitle } from '@databricks/appkit-ui/react';

interface PlaceholderPageProps {
  title: string;
  description?: string;
}

export function PlaceholderPage({ title, description }: PlaceholderPageProps) {
  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-foreground">{title}</h2>
      <Card>
        <CardHeader>
          <CardTitle>{title}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground">
            {description ??
              'This panel has not been built yet — describe what you want to see here and it will be added.'}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
