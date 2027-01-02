import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface InventoryResponse {
  rows: Record<string, unknown>[];
}

interface InventoryItem {
  id: string;
  part: string;
  quantity: number;
  minimumRequired: number;
  details: string | null;
}

interface InventoryForm {
  part: string;
  quantity: string;
  minimumRequired: string;
  details: string;
}

const EMPTY_FORM: InventoryForm = { part: '', quantity: '0', minimumRequired: '0', details: '' };

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// GUID-valued ids never surface in the grid; audit columns are not part of
// this screen's payload at all.
function itemsFromRows(rows: Record<string, unknown>[]): InventoryItem[] {
  const byId = new Map<string, InventoryItem>();
  for (const row of rows) {
    const id = typeof row.id === 'string' && GUID_RE.test(row.id) ? row.id : null;
    if (id == null || byId.has(id)) continue;
    const quantity = Number(row.quantity);
    const minimumRequired = Number(row.min_required_before_cruise);
    byId.set(id, {
      id,
      part: typeof row.part === 'string' ? row.part : '',
      quantity: Number.isFinite(quantity) ? quantity : 0,
      minimumRequired: Number.isFinite(minimumRequired) ? minimumRequired : 0,
      details: typeof row.details === 'string' && row.details.trim() !== '' ? row.details : null,
    });
  }
  return [...byId.values()];
}

const GRID_COLUMNS: { key: 'part' | 'quantity' | 'minimumRequired'; label: string }[] = [
  { key: 'part', label: 'Part' },
  { key: 'quantity', label: 'Quantity' },
  { key: 'minimumRequired', label: 'Min Req for Cruise' },
];

export function InventoryPage() {
  const [items, setItems] = useState<InventoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<InventoryItem | null>(null);
  const [form, setForm] = useState<InventoryForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [newItemId, setNewItemId] = useState<string | null>(null);
  const [sortColumn, setSortColumn] = useState<'part' | 'quantity' | 'minimumRequired'>('part');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('asc');
  const editorRef = useRef<HTMLDivElement | null>(null);

  const loadItems = useCallback(() => {
    fetch('/api/inventory')
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to load inventory: ${res.statusText}`);
        }
        return res.json() as Promise<InventoryResponse>;
      })
      .then((body) => setItems(itemsFromRows(body.rows)))
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load inventory'));
  }, []);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  const filteredItems = useMemo(() => {
    if (items == null) return null;
    const query = filter.trim().toLowerCase();
    if (query === '') return items;
    return items.filter(
      (item) =>
        item.part.toLowerCase().includes(query) ||
        String(item.quantity).includes(query) ||
        String(item.minimumRequired).includes(query) ||
        (item.details ?? '').toLowerCase().includes(query),
    );
  }, [items, filter]);

  const sortedItems = useMemo(() => {
    if (filteredItems == null) return [];
    const dir = sortDirection === 'asc' ? 1 : -1;
    return [...filteredItems].sort((a, b) => {
      if (sortColumn === 'quantity') return (a.quantity - b.quantity) * dir;
      if (sortColumn === 'minimumRequired') return (a.minimumRequired - b.minimumRequired) * dir;
      return a.part.localeCompare(b.part) * dir;
    });
  }, [filteredItems, sortColumn, sortDirection]);

  const selectedItem = useMemo(
    () => (items == null ? null : (items.find((item) => item.id === selectedId) ?? null)),
    [items, selectedId],
  );

  const toggleSort = (key: 'part' | 'quantity' | 'minimumRequired') => {
    if (sortColumn === key) {
      setSortDirection((direction) => (direction === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(key);
      setSortDirection('asc');
    }
  };

  const openEditDialog = (item: InventoryItem) => {
    setForm({
      part: item.part,
      quantity: String(item.quantity),
      minimumRequired: String(item.minimumRequired),
      details: item.details ?? '',
    });
    setEditingItem(item);
    setDialogError(null);
    setNewItemId(null);
    setDialogOpen(true);
  };

  const openNewDialog = () => {
    setEditingItem(null);
    setForm(EMPTY_FORM);
    setDialogError(null);
    setNewItemId(crypto.randomUUID());
    setDialogOpen(true);
  };

  // Seed the rich-text editor once per dialog open; after that the editable
  // div owns its own DOM (uncontrolled) and only reports innerHTML upward.
  useEffect(() => {
    if (dialogOpen && editorRef.current != null) {
      editorRef.current.innerHTML = form.details;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dialogOpen]);

  const runEditorCommand = (command: string, value?: string) => {
    editorRef.current?.focus();
    document.execCommand(command, false, value);
    setForm((current) => ({ ...current, details: editorRef.current?.innerHTML ?? current.details }));
  };

  const addLink = () => {
    const url = window.prompt('Link URL', 'https://');
    if (url) runEditorCommand('createLink', url);
  };

  const saveItem = async () => {
    if (!form.part.trim()) {
      setDialogError('Part is required.');
      return;
    }
    if (!/^(0|[1-9]\d*)$/.test(form.quantity.trim())) {
      setDialogError('Quantity must be a whole number of at least 0.');
      return;
    }
    if (!/^(0|[1-9]\d*)$/.test(form.minimumRequired.trim())) {
      setDialogError('Minimum required for cruise must be a whole number of at least 0.');
      return;
    }
    setSaving(true);
    setDialogError(null);
    try {
      const editingId = editingItem != null ? editingItem.id : null;
      const payload = {
        part: form.part.trim(),
        quantity: Number(form.quantity.trim()),
        minimumRequired: Number(form.minimumRequired.trim()),
        details: form.details,
      };
      const res =
        editingId != null
          ? await fetch(`/api/inventory/${encodeURIComponent(editingId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
          : await fetch('/api/inventory', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: newItemId, ...payload }),
            });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to save inventory item: ${res.statusText}`);
      }
      setDialogOpen(false);
      setEditingItem(null);
      loadItems();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to save inventory item');
    } finally {
      setSaving(false);
    }
  };

  const deleteItem = async () => {
    if (editingItem == null) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/inventory/${encodeURIComponent(editingItem.id)}`, {
        method: 'DELETE',
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to delete inventory item: ${res.statusText}`);
      }
      if (selectedId === editingItem.id) setSelectedId(null);
      setConfirmDelete(false);
      setDialogOpen(false);
      setEditingItem(null);
      loadItems();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete inventory item');
    } finally {
      setDeleting(false);
    }
  };

  // Row-level quantity nudges: up arrow +1, down arrow -1, floored at zero on
  // the server. The response value is applied directly to the grid.
  const adjustQuantity = async (item: InventoryItem, delta: 1 | -1) => {
    try {
      const res = await fetch(`/api/inventory/${encodeURIComponent(item.id)}/quantity`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ delta }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to adjust quantity: ${res.statusText}`);
      }
      const body = (await res.json()) as { quantity: number };
      setItems((current) =>
        current == null
          ? current
          : current.map((row) => (row.id === item.id ? { ...row, quantity: body.quantity } : row)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to adjust quantity');
    }
  };

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-foreground">Inventory</h2>

      {error && <div className="text-destructive bg-destructive/10 p-3 rounded-md">{error}</div>}

      {items == null && !error && <Skeleton className="h-48 w-full" />}

      {filteredItems != null && items != null && (
        <>
          <Card>
            <CardHeader className="flex flex-row items-center justify-between space-y-0 gap-4">
              <CardTitle>
                {filteredItems.length} of {items.length} parts
              </CardTitle>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={openNewDialog}
                  className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                >
                  New
                </button>
                <Input
                  placeholder="Filter parts…"
                  value={filter}
                  onChange={(e) => setFilter(e.target.value)}
                  className="max-w-xs"
                />
              </div>
            </CardHeader>
            <CardContent>
              {filteredItems.length === 0 ? (
                <p className="text-muted-foreground py-8 text-center">
                  {items.length === 0 ? 'No inventory items found.' : 'No items match the filter.'}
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
                        <th className="sticky top-0 z-10 border-b border-border bg-background py-2 pr-4 font-medium whitespace-nowrap" aria-label="Actions" />
                      </tr>
                    </thead>
                    <tbody>
                      {sortedItems.map((item) => (
                        <tr
                          key={item.id}
                          onClick={() => setSelectedId(item.id)}
                          aria-selected={selectedId === item.id}
                          // Low stock — quantity below the cruise minimum —
                          // highlights the row light red; the selection tint
                          // applies otherwise.
                          className={
                            item.quantity < item.minimumRequired
                              ? 'cursor-pointer border-b bg-destructive/10 last:border-0 hover:bg-destructive/20'
                              : selectedId === item.id
                                ? 'cursor-pointer border-b bg-primary/10 last:border-0'
                                : 'cursor-pointer border-b last:border-0 hover:bg-muted/50'
                          }
                        >
                          <td className="py-2 pr-4">{item.part}</td>
                          <td className="py-2 pr-4">
                            <div className="flex items-center gap-1">
                              <button
                                type="button"
                                aria-label={`Increase ${item.part} quantity by one`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  adjustQuantity(item, 1);
                                }}
                                className="h-7 w-7 rounded-md border border-input text-xs hover:bg-muted/50"
                              >
                                ▲
                              </button>
                              <span className="min-w-6 text-center tabular-nums">{item.quantity}</span>
                              <button
                                type="button"
                                aria-label={`Decrease ${item.part} quantity by one`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  adjustQuantity(item, -1);
                                }}
                                className="h-7 w-7 rounded-md border border-input text-xs hover:bg-muted/50"
                              >
                                ▼
                              </button>
                            </div>
                          </td>
                          <td className="py-2 pr-4 tabular-nums">{item.minimumRequired}</td>
                          <td className="py-2 pr-4 text-right">
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                openEditDialog(item);
                              }}
                              className="h-7 rounded-md border border-input px-3 text-xs hover:bg-muted/50"
                            >
                              Edit
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Read-only details pane: renders the highlighted row's details
              field as HTML — bold, lists, and clickable links. */}
          <Card>
            <CardHeader className="space-y-0">
              <CardTitle>
                {selectedItem ? `Details — ${selectedItem.part}` : 'Details'}
              </CardTitle>
            </CardHeader>
            <CardContent>
              {selectedItem == null ? (
                <p className="text-muted-foreground py-6 text-center text-sm">
                  Select a row to see its details.
                </p>
              ) : selectedItem.details == null ? (
                <p className="text-muted-foreground py-6 text-center text-sm">
                  No details for this part.
                </p>
              ) : (
                <div
                  className="text-sm leading-relaxed [&_a]:text-primary [&_a]:underline [&_ol]:list-decimal [&_ol]:pl-5 [&_p]:mb-2 [&_ul]:list-disc [&_ul]:pl-5"
                  dangerouslySetInnerHTML={{ __html: selectedItem.details }}
                />
              )}
            </CardContent>
          </Card>
        </>
      )}

      {dialogOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label={editingItem ? 'Edit inventory item' : 'New inventory item'}
          onClick={() => {
            if (!saving && !deleting) setDialogOpen(false);
          }}
        >
          <div
            className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">
              {editingItem ? 'Edit' : 'New'} Inventory Item
            </h3>

            {dialogError && (
              <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{dialogError}</div>
            )}

            {/* Part leads the dialog unlabeled, like a document title. */}
            <div className="mt-4">
              <Input
                value={form.part}
                onChange={(e) => setForm({ ...form, part: e.target.value })}
                placeholder="Part"
                disabled={saving || deleting}
                aria-label="Part"
              />
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">Quantity *</span>
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={form.quantity}
                  onChange={(e) => setForm({ ...form, quantity: e.target.value })}
                  disabled={saving || deleting}
                />
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">Minimum Required for Cruise</span>
                <Input
                  type="number"
                  min={0}
                  step={1}
                  value={form.minimumRequired}
                  onChange={(e) => setForm({ ...form, minimumRequired: e.target.value })}
                  disabled={saving || deleting}
                />
              </label>

              {/* Notes/Links rich-text editor: bold/italic/underline/link
                  toolbar over a contentEditable surface; HTML is stored in the
                  details field as-is. */}
              <div className="flex flex-col gap-1.5 sm:col-span-2">
                <span className="text-sm font-medium text-foreground">Notes/Links</span>
                <div className="flex flex-wrap gap-1">
                  <button
                    type="button"
                    aria-label="Bold"
                    title="Bold"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => runEditorCommand('bold')}
                    disabled={saving || deleting}
                    className="h-8 w-8 rounded-md border border-input text-sm font-bold hover:bg-muted/50 disabled:opacity-50"
                  >
                    B
                  </button>
                  <button
                    type="button"
                    aria-label="Italic"
                    title="Italic"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => runEditorCommand('italic')}
                    disabled={saving || deleting}
                    className="h-8 w-8 rounded-md border border-input text-sm italic hover:bg-muted/50 disabled:opacity-50"
                  >
                    I
                  </button>
                  <button
                    type="button"
                    aria-label="Underline"
                    title="Underline"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => runEditorCommand('underline')}
                    disabled={saving || deleting}
                    className="h-8 w-8 rounded-md border border-input text-sm underline hover:bg-muted/50 disabled:opacity-50"
                  >
                    U
                  </button>
                  <button
                    type="button"
                    aria-label="Insert link"
                    title="Insert link"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={addLink}
                    disabled={saving || deleting}
                    className="h-8 rounded-md border border-input px-3 text-xs hover:bg-muted/50 disabled:opacity-50"
                  >
                    Link
                  </button>
                </div>
                <div
                  ref={editorRef}
                  contentEditable
                  role="textbox"
                  aria-multiline="true"
                  aria-label="Notes and links"
                  suppressContentEditableWarning
                  onInput={(e) =>
                    setForm((current) => ({
                      ...current,
                      details: (e.target as HTMLDivElement).innerHTML,
                    }))
                  }
                  className="min-h-40 rounded-md border border-input bg-background p-3 text-sm leading-relaxed focus:outline-none focus:ring-1 focus:ring-ring [&_a]:text-primary [&_a]:underline"
                />
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2">
              {editingItem && (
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
                onClick={saveItem}
                disabled={saving || deleting}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Save Item'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && editingItem && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm delete inventory item"
          onClick={() => {
            if (!deleting) setConfirmDelete(false);
          }}
        >
          <div
            className="w-full max-w-md rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">Delete Inventory Item</h3>
            <p className="mt-3 text-sm text-muted-foreground">
              Permanently delete{' '}
              <span className="font-medium text-foreground">{editingItem.part}</span> from the
              inventory? This cannot be undone.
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
                onClick={deleteItem}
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
