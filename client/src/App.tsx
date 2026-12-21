import { createBrowserRouter, RouterProvider, NavLink, Outlet } from 'react-router';
import { useEffect, useState } from 'react';
import type { ReactElement } from 'react';
import {
  Button,
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  useIsMobile,
} from '@databricks/appkit-ui/react';
import { Anchor, Menu } from 'lucide-react';
import { ContactsPage } from './pages/ContactsPage';
import { DocumentsPage } from './pages/DocumentsPage';
import { InventoryPage } from './pages/InventoryPage';
import { LogEntriesPage } from './pages/LogEntriesPage';
import { MaintenancePage } from './pages/MaintenancePage';
import { PlaceholderPage } from './pages/PlaceholderPage';
import { TrackingPage } from './pages/TrackingPage';

// ---------------------------------------------------------------------------
// Menu registry — add a new sidebar item by adding one entry here (and, if
// the panel needs data, a matching route in server/routes/shipslog.ts).
// ---------------------------------------------------------------------------
const MENU_ITEMS: { path: string; label: string; element: ReactElement }[] = [
  { path: '/', label: "Ship's Log", element: <LogEntriesPage /> },
  { path: '/contacts', label: 'Contacts', element: <ContactsPage /> },
  { path: '/maintenance', label: 'Maintenance Log', element: <MaintenancePage /> },
  { path: '/inventory', label: 'Inventory', element: <InventoryPage /> },
  { path: '/to-do', label: 'To-Do', element: <PlaceholderPage title="To-Do" /> },
  { path: '/documents', label: 'Documents', element: <DocumentsPage /> },
  { path: '/tracking', label: 'Real Time Tracking', element: <TrackingPage /> },
];

const navLinkClass = ({ isActive }: { isActive: boolean }) =>
  `block px-3 py-2 rounded-md text-sm font-medium transition-colors ${
    isActive
      ? 'bg-primary text-primary-foreground'
      : 'text-muted-foreground hover:bg-muted hover:text-foreground'
  }`;

function NavLinks({ className, onClick }: { className?: string; onClick?: () => void }) {
  return (
    <nav className={className}>
      {MENU_ITEMS.map((item) => (
        <NavLink
          key={item.path}
          to={item.path}
          end={item.path === '/'}
          className={navLinkClass}
          onClick={onClick}
        >
          {item.label}
        </NavLink>
      ))}
    </nav>
  );
}

interface WhoAmIStatus {
  email: string | null;
  authorized: boolean;
  reason?: string;
}

// Validates the connection on load: the signed-in user must exist in the
// users table and be assigned at least one vessel (user_vessels).
function ConnectionBanner() {
  const [status, setStatus] = useState<WhoAmIStatus | null>(null);

  useEffect(() => {
    fetch('/api/whoami')
      .then((res) => {
        if (!res.ok) throw new Error('failed');
        return res.json() as Promise<WhoAmIStatus>;
      })
      .then(setStatus)
      .catch(() => setStatus(null));
  }, []);

  if (status == null || status.authorized) return null;

  return (
    <div className="mb-6 text-destructive bg-destructive/10 border border-destructive/30 p-3 rounded-md text-sm">
      {status.reason ?? 'Your account is not authorized to use this app.'}
    </div>
  );
}

function Layout() {
  const isMobile = useIsMobile();
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  return (
    <div className="min-h-screen bg-background flex flex-col">
      {/* Mobile header with hamburger menu */}
      <header className="md:hidden border-b px-4 py-3 flex items-center gap-3">
        <Sheet open={mobileNavOpen && isMobile} onOpenChange={setMobileNavOpen}>
          <Button variant="ghost" size="icon" onClick={() => setMobileNavOpen(true)}>
            <Menu className="h-5 w-5" />
            <span className="sr-only">Open navigation</span>
          </Button>
          <SheetContent side="left">
            <SheetHeader>
              <SheetTitle>Mainsail</SheetTitle>
            </SheetHeader>
            <NavLinks className="flex flex-col gap-1" onClick={() => setMobileNavOpen(false)} />
          </SheetContent>
        </Sheet>
        <h1 className="text-lg font-semibold text-foreground">Mainsail</h1>
      </header>

      <div className="flex flex-1 min-h-0">
        {/* Desktop sidebar menu */}
        <aside className="hidden md:flex w-60 shrink-0 flex-col border-r bg-muted/30">
          <div className="flex items-center gap-2 px-4 py-4 border-b">
            <Anchor className="h-5 w-5 text-primary" />
            <span className="text-lg font-semibold text-foreground">Mainsail</span>
          </div>
          <NavLinks className="flex flex-col gap-1 p-3" />
          <div className="mt-auto p-4 text-xs text-muted-foreground border-t">
            Ships log · Lakebase (ShipsLogDB)
          </div>
        </aside>

        {/* Main content panel */}
        <main className="flex-1 min-w-0 overflow-y-auto p-4 md:p-6">
          <ConnectionBanner />
          <Outlet />
        </main>
      </div>
    </div>
  );
}

const router = createBrowserRouter([
  {
    element: <Layout />,
    children: MENU_ITEMS.map((item) => ({
      path: item.path,
      element: item.element,
    })),
  },
]);

export default function App() {
  return <RouterProvider router={router} />;
}
