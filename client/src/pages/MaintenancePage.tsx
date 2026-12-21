import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { useCallback, useEffect, useMemo, useState } from 'react';

interface MaintenanceResponse {
  rows: Record<string, unknown>[];
}

interface LookupItem {
  id: string;
  label: string;
}

interface MaintenanceEntry {
  id: string;
  name: string;
  date: string;
  contactId: string | null;
  contactName: string | null;
  notes: string | null;
  componentIds: string[];
  createdBy: string | null;
  createdAt: string | null;
  updatedBy: string | null;
  updatedAt: string | null;
}

interface MaintenanceForm {
  name: string;
  date: string;
  contactId: string;
  componentIds: string[];
  notes: string;
}

const EMPTY_FORM: MaintenanceForm = {
  name: '',
  date: '',
  contactId: '',
  componentIds: [],
  notes: '',
};

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cellText(value: unknown): string {
  if (value == null) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// maintenance_vw emits one row per entry×component pair, with the entry's
// scalar fields repeated and component_id_list carrying the full component
// set on every pair. Collapse to one entry per id; GUID-valued ids and the
// component_id_list never surface in the grid.
function entriesFromView(rows: Record<string, unknown>[]): MaintenanceEntry[] {
  const byId = new Map<string, MaintenanceEntry>();
  for (const row of rows) {
    const id = typeof row.id === 'string' && GUID_RE.test(row.id) ? row.id : null;
    if (id == null || byId.has(id)) continue;
    byId.set(id, {
      id,
      name: typeof row.name === 'string' ? row.name : '',
      date: typeof row.date === 'string' ? row.date : '',
      contactId:
        typeof row.contact_id === 'string' && GUID_RE.test(row.contact_id) ? row.contact_id : null,
      contactName: row.contact_name == null ? null : String(row.contact_name),
      notes: row.notes == null ? null : String(row.notes),
      componentIds:
        typeof row.component_id_list === 'string'
          ? row.component_id_list.split(',').map((s) => s.trim()).filter(Boolean)
          : [],
      createdBy: row.created_by == null ? null : String(row.created_by),
      createdAt: row.created_at == null ? null : String(row.created_at),
      updatedBy: row.updated_by == null ? null : String(row.updated_by),
      updatedAt: row.updated_at == null ? null : String(row.updated_at),
    });
  }
  return [...byId.values()];
}

function readonlyField(label: string, value: string) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <span className="break-all rounded-md border border-border bg-muted/50 px-2 py-1.5 font-mono text-xs text-muted-foreground">
        {value}
      </span>
    </div>
  );
}

// Sortable columns of the maintenance grid: Name, Date, Svc By (the contact
// that performed the service), Components, and Notes.
const GRID_COLUMNS: { key: string; label: string }[] = [
  { key: 'name', label: 'Name' },
  { key: 'date', label: 'Date' },
  { key: 'contactName', label: 'Svc By' },
  { key: 'components', label: 'Components' },
  { key: 'notes', label: 'Notes' },
];

export function MaintenancePage() {
  const [entries, setEntries] = useState<MaintenanceEntry[] | null>(null);
  const [components, setComponents] = useState<LookupItem[]>([]);
  const [vendors, setVendors] = useState<LookupItem[]>([]);
  const [selectedComponent, setSelectedComponent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingEntry, setEditingEntry] = useState<MaintenanceEntry | null>(null);
  const [form, setForm] = useState<MaintenanceForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [userName, setUserName] = useState<string | null>(null);
  const [newEntryId, setNewEntryId] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState<Date | null>(null);
  const [componentsOpen, setComponentsOpen] = useState(false);
  const [sortColumn, setSortColumn] = useState<string | null>('date');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  const loadEntries = useCallback(() => {
    fetch('/api/maintenance')
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to load maintenance entries: ${res.statusText}`);
        }
        return res.json() as Promise<MaintenanceResponse>;
      })
      .then((body) => setEntries(entriesFromView(body.rows)))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load maintenance entries'));
  }, []);

  useEffect(() => {
    loadEntries();

    fetch('/api/maintenance/components')
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load components: ${res.statusText}`);
        return res.json() as Promise<{ items: LookupItem[] }>;
      })
      .then((body) => setComponents(body.items))
      .catch(() => setComponents([]));

    fetch('/api/maintenance/vendors')
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load vendors: ${res.statusText}`);
        return res.json() as Promise<{ items: LookupItem[] }>;
      })
      .then((body) => setVendors(body.items))
      .catch(() => setVendors([]));

    fetch('/api/whoami')
      .then((res) => (res.ok ? (res.json() as Promise<{ name?: string }>) : null))
      .then((body) => setUserName(body?.name ?? null))
      .catch(() => setUserName(null));
  }, [loadEntries]);

  const componentLabel = useCallback(
    (id: string) => components.find((c) => c.id === id)?.label ?? null,
    [components],
  );

  const filteredEntries = useMemo(() => {
    if (entries == null) return null;
    const query = filter.trim().toLowerCase();
    return entries.filter((entry) => {
      if (selectedComponent && !entry.componentIds.includes(selectedComponent)) return false;
      if (query === '') return true;
      const haystack = [
        entry.name,
        entry.date,
        entry.contactName ?? '',
        entry.notes ?? '',
        ...entry.componentIds.map((id) => componentLabel(id) ?? ''),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(query);
    });
  }, [entries, selectedComponent, filter, componentLabel]);

  const sortedEntries = useMemo(() => {
    if (filteredEntries == null) return [];
    if (sortColumn == null) return filteredEntries;
    const dir = sortDirection === 'asc' ? 1 : -1;
    const value = (entry: MaintenanceEntry): string => {
      switch (sortColumn) {
        case 'name':
          return entry.name;
        case 'date':
          return entry.date;
        case 'contactName':
          return entry.contactName ?? '';
        case 'components':
          return entry.componentIds.map((id) => componentLabel(id) ?? '').join(', ');
        default:
          return entry.notes ?? '';
      }
    };
    return [...filteredEntries].sort((a, b) => value(a).localeCompare(value(b)) * dir || (a.name.localeCompare(b.name) * dir));
  }, [filteredEntries, sortColumn, sortDirection, componentLabel]);

  const toggleSort = (key: string) => {
    if (sortColumn === key) {
      setSortDirection((direction) => (direction === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(key);
      setSortDirection('asc');
    }
  };

  const openEditDialog = (entry: MaintenanceEntry) => {
    setForm({
      name: entry.name,
      date: entry.date,
      contactId: entry.contactId ?? '',
      componentIds: [...entry.componentIds],
      notes: entry.notes ?? '',
    });
    setEditingEntry(entry);
    setDialogError(null);
    setNewEntryId(null);
    setComponentsOpen(false);
    setDialogOpen(true);
  };

  const openNewDialog = () => {
    setEditingEntry(null);
    setForm(EMPTY_FORM);
    setDialogError(null);
    setNewEntryId(crypto.randomUUID());
    setOpenedAt(new Date());
    setComponentsOpen(false);
    setDialogOpen(true);
  };

  const saveEntry = async () => {
    if (!form.name.trim()) {
      setDialogError('Name is required.');
      return;
    }
    if (!form.date) {
      setDialogError('Date is required.');
      return;
    }
    const payload = {
      name: form.name.trim(),
      date: form.date,
      contactId: form.contactId,
      componentIds: form.componentIds,
      notes: form.notes,
    };
    setSaving(true);
    setDialogError(null);
    try {
      const editingId = editingEntry != null ? editingEntry.id : null;
      const res =
        editingId != null
          ? await fetch(`/api/maintenance/entries/${encodeURIComponent(editingId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
          : await fetch('/api/maintenance/entries', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: newEntryId, ...payload }),
            });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to save maintenance entry: ${res.statusText}`);
      }
      setDialogOpen(false);
      setEditingEntry(null);
      loadEntries();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to save maintenance entry');
    } finally {
      setSaving(false);
    }
  };

  const deleteEntry = async () => {
    if (editingEntry == null) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/maintenance/entries/${encodeURIComponent(editingEntry.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to delete maintenance entry: ${res.statusText}`);
      }
      setConfirmDelete(false);
      setDialogOpen(false);
      setEditingEntry(null);
      loadEntries();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete maintenance entry');
    } finally {
      setDeleting(false);
    }
  };

  const toggleComponent = (id: string) => {
    setForm((current) => ({
      ...current,
      componentIds: current.componentIds.includes(id)
        ? current.componentIds.filter((c) => c !== id)
        : [...current.componentIds, id],
    }));
  };

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-foreground">Maintenance Log</h2>

      {error && <div className="text-destructive bg-destructive/10 p-3 rounded-md">{error}</div>}

      {entries == null && !error && <Skeleton className="h-48 w-full" />}

      {filteredEntries != null && entries != null && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 gap-4">
            <CardTitle>
              {filteredEntries.length} of {entries.length} entries
            </CardTitle>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={openNewDialog}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                New
              </button>
              {components.length > 0 && (
                <select
                  value={selectedComponent}
                  onChange={(e) => setSelectedComponent(e.target.value)}
                  aria-label="Filter by component"
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">All components</option>
                  {components.map((component) => (
                    <option key={component.id} value={component.id}>
                      {component.label}
                    </option>
                  ))}
                </select>
              )}
              <Input
                placeholder="Filter entries…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="max-w-xs"
              />
            </div>
          </CardHeader>
          <CardContent>
            {filteredEntries.length === 0 ? (
              <p className="text-muted-foreground py-8 text-center">
                {entries.length === 0 ? 'No maintenance entries found.' : 'No entries match the filter.'}
              </p>
            ) : (
              <div className="max-h-[70dvh] overflow-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      {GRID_COLUMNS.map((column) => (
                        <th
                          key={column.key}
                          className="sticky top-0 z-10 border-b border-border bg-background py-2 pr-4 font-medium whitespace-nowrap"
                          aria-sort={
                            sortColumn === column.key
                              ? sortDirection === 'asc'
                                ? 'ascending'
                                : 'descending'
                              : undefined
                          }
                        >
                          <button
                            type="button"
                            onClick={() => toggleSort(column.key)}
                            className="inline-flex items-center gap-1 hover:text-foreground"
                          >
                            {column.label}
                            {sortColumn === column.key && (
                              <span aria-hidden="true">{sortDirection === 'asc' ? '↑' : '↓'}</span>
                            )}
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedEntries.map((entry) => (
                      <tr
                        key={entry.id}
                        onClick={() => openEditDialog(entry)}
                        className="cursor-pointer border-b last:border-0 hover:bg-muted/50"
                      >
                        <td className="py-2 pr-4">{entry.name}</td>
                        <td className="py-2 pr-4">{entry.date}</td>
                        <td className="py-2 pr-4">{entry.contactName ?? '—'}</td>
                        <td className="py-2 pr-4">
                          {entry.componentIds.map((id) => componentLabel(id) ?? '').filter(Boolean).join(', ') || '—'}
                        </td>
                        <td className="py-2 pr-4">{entry.notes ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {dialogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={editingEntry ? 'Edit maintenance entry' : 'New maintenance entry'}
          onClick={() => {
            if (!saving && !deleting) setDialogOpen(false);
          }}
        >
          <div
            className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">
              {editingEntry ? 'Edit' : 'New'} Maintenance Entry
            </h3>

            {dialogError && (
              <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{dialogError}</div>
            )}

            {/* Name leads the dialog unlabeled, like a document title. */}
            <div className="mt-4">
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="Name"
                disabled={saving || deleting}
                aria-label="Name"
              />
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">Date *</span>
                <Input
                  type="date"
                  value={form.date}
                  onChange={(e) => setForm({ ...form, date: e.target.value })}
                  disabled={saving || deleting}
                />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">Svc By</span>
                <select
                  value={form.contactId}
                  onChange={(e) => setForm({ ...form, contactId: e.target.value })}
                  aria-label="Svc By"
                  disabled={saving || deleting}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">—</option>
                  {vendors.map((vendor) => (
                    <option key={vendor.id} value={vendor.id}>
                      {vendor.label}
                    </option>
                  ))}
                </select>
              </label>

              {/* Components multi-select: selected values show as tiny chips
                  inside the dropdown control itself. */}
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <span className="text-sm font-medium text-foreground">Components</span>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setComponentsOpen((open) => !open)}
                    disabled={saving || deleting}
                    className="flex min-h-9 w-full flex-wrap items-center gap-1 rounded-md border border-input bg-background px-2 py-1.5 text-left text-sm hover:bg-muted/50 disabled:opacity-50"
                  >
                    {form.componentIds.length === 0 ? (
                      <span className="px-1 text-muted-foreground">Select components…</span>
                    ) : (
                      form.componentIds.map((id) => (
                        <span
                          key={id}
                          className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-xs"
                        >
                          {componentLabel(id) ?? id}
                          <span
                            role="button"
                            aria-label={`Remove ${componentLabel(id) ?? id}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              toggleComponent(id);
                            }}
                            className="cursor-pointer px-0.5 text-muted-foreground hover:text-foreground"
                          >
                            ×
                          </span>
                        </span>
                      ))
                    )}
                  </button>
                  {componentsOpen && (
                    <>
                      <div className="fixed inset-0 z-10" onClick={() => setComponentsOpen(false)} />
                      <div className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-md border border-border bg-background p-1 shadow-md">
                        {components.map((component) => (
                          <label
                            key={component.id}
                            className="flex cursor-pointer items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-muted/50"
                          >
                            <input
                              type="checkbox"
                              checked={form.componentIds.includes(component.id)}
                              onChange={() => toggleComponent(component.id)}
                            />
                            {component.label}
                          </label>
                        ))}
                      </div>
                    </>
                  )}
                </div>
              </div>

              <label className="flex flex-col gap-1.5 sm:col-span-2">
                <span className="text-sm font-medium text-foreground">Notes</span>
                <textarea
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  placeholder="Notes"
                  disabled={saving || deleting}
                  rows={8}
                  className="rounded-md border border-input bg-background px-3 py-2 text-sm"
                />
              </label>
            </div>

            {/* Read-only fields: record id on its own row, then each audit
                event grouped with its actor and timestamp side by side. */}
            <div className="mt-6 rounded-md border border-border bg-muted/30 p-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  {readonlyField(
                    'ID',
                    editingEntry ? editingEntry.id : (newEntryId ?? '—'),
                  )}
                </div>
                {readonlyField(
                  'Created By',
                  editingEntry ? cellText(editingEntry.createdBy) : (userName ?? '—'),
                )}
                {readonlyField(
                  'Created',
                  editingEntry
                    ? cellText(editingEntry.createdAt)
                    : openedAt
                      ? openedAt.toLocaleString()
                      : '—',
                )}
                {readonlyField(
                  'Updated By',
                  editingEntry ? cellText(editingEntry.updatedBy) : (userName ?? '—'),
                )}
                {readonlyField(
                  'Updated',
                  editingEntry
                    ? cellText(editingEntry.updatedAt)
                    : openedAt
                      ? openedAt.toLocaleString()
                      : '—',
                )}
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2">
              {editingEntry && (
                <button
                  type="button"
                  onClick={() => setConfirmDelete(true)}
                  disabled={saving || deleting}
                  className="mr-auto h-9 rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
                >
                  Delete
                </button>
              )}
              <button
                type="button"
                onClick={() => setDialogOpen(false)}
                disabled={saving || deleting}
                className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveEntry}
                disabled={saving || deleting}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Save Entry'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && editingEntry && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm delete maintenance entry"
          onClick={() => {
            if (!deleting) setConfirmDelete(false);
          }}
        >
          <div
            className="w-full max-w-md rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">Delete Maintenance Entry</h3>
            <p className="mt-3 text-sm text-muted-foreground">
              Permanently delete{' '}
              <span className="font-medium text-foreground">{editingEntry.name}</span> from the
              maintenance log? This cannot be undone.
            </p>
            {deleteError && (
              <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{deleteError}</div>
            )}
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmDelete(false)}
                disabled={deleting}
                className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={deleteEntry}
                disabled={deleting}
                className="h-9 rounded-md bg-destructive px-4 text-sm font-medium text-destructive-foreground hover:bg-destructive/90 disabled:opacity-50"
              >
                {deleting ? 'Deleting…' : 'Delete'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
