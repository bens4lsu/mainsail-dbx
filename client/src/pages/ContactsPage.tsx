import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Skeleton,
} from '@databricks/appkit-ui/react';
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';

interface ContactsResponse {
  schema: string;
  columns: string[];
  rows: Record<string, unknown>[];
  typeColumn: string | null;
}

interface ContactType {
  id: string;
  label: string;
}

function prettyHeader(name: string): string {
  return name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function cellText(value: unknown): string {
  if (value == null) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// Id columns whose values are GUIDs (e.g. contacts_vw.id, vessel_id,
// contact_type_id) are noise in the main grid and get hidden.
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID_COLUMN_RE = /(^|_)id$/i;

// Display order for the main contacts grid: name, type, notes, phones, email,
// vhf, address fields, lat/long, then modified and created audit fields.
// Columns not listed here keep their original order after the listed ones,
// so schema evolution degrades gracefully.
const CONTACT_COLUMN_ORDER = [
  'name',
  'contact_type',
  'notes',
  'office_phone',
  'mobile_phone',
  'email',
  'vhf',
  'address',
  'city',
  'state',
  'zip',
  'latitude',
  'longitude',
  'updated_at',
  'updated_by',
  'created_at',
  'created_by',
];

function isHiddenIdColumn(column: string, rows: Record<string, unknown>[]): boolean {
  if (!ID_COLUMN_RE.test(column)) return false;
  const sample = rows.find((row) => row[column] != null);
  return sample != null && GUID_RE.test(cellText(sample[column]));
}

// Raw string value for prefilling form fields: empty (not '—') when null.
function rawText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// The contact's own id column in a contacts_vw row: 'id' when it carries a
// GUID, else the first other id-like column that does (skipping vessel_id and
// contact_type_id, which are GUIDs for other entities).
function contactIdOf(row: Record<string, unknown>): string | null {
  const direct = typeof row.id === 'string' && GUID_RE.test(row.id) ? row.id : null;
  if (direct) return direct;
  const fallback = Object.entries(row).find(
    ([column, value]) =>
      column !== 'vessel_id' &&
      column !== 'contact_type_id' &&
      ID_COLUMN_RE.test(column) &&
      typeof value === 'string' &&
      GUID_RE.test(value),
  );
  return fallback ? (fallback[1] as string) : null;
}

// --- New contact dialog -------------------------------------------------------

interface NewContactForm {
  name: string;
  contactTypeId: string;
  notes: string;
  officePhone: string;
  mobilePhone: string;
  email: string;
  vhf: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  latitude: string;
  longitude: string;
}

const EMPTY_FORM: NewContactForm = {
  name: '',
  contactTypeId: '',
  notes: '',
  officePhone: '',
  mobilePhone: '',
  email: '',
  vhf: '',
  address: '',
  city: '',
  state: '',
  zip: '',
  latitude: '',
  longitude: '',
};

function formField(
  label: string,
  value: string,
  onChange: (value: string) => void,
  disabled: boolean,
  options?: {
    placeholder?: string;
    span?: boolean;
    inputMode?: 'decimal';
    onBlur?: () => void;
  },
) {
  return (
    <label className={`flex flex-col gap-1.5 ${options?.span ? 'sm:col-span-2' : ''}`}>
      <span className="text-sm font-medium text-foreground">{label}</span>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={options?.placeholder ?? label}
        disabled={disabled}
        inputMode={options?.inputMode}
        onBlur={options?.onBlur}
      />
    </label>
  );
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

// --- Latitude / longitude coordinate helpers -----------------------------------
// Coordinates are entered and displayed as degrees + decimal minutes with a
// hemisphere letter (e.g. 30° 25.667' N, 90° 25.667' W); the database stores
// signed decimal degrees.

function decimalToDms(value: number, isLatitude: boolean): string {
  const hemisphere = value >= 0 ? (isLatitude ? 'N' : 'E') : isLatitude ? 'S' : 'W';
  const absolute = Math.abs(value);
  const degrees = Math.floor(absolute);
  const minutes = (absolute - degrees) * 60;
  return `${degrees}° ${minutes.toFixed(3)}' ${hemisphere}`;
}

// Prefill for the latitude/longitude inputs: decimal degrees from the
// database become degrees + decimal minutes; null/empty/unparseable stays
// empty.
function dmsFromDbValue(value: unknown, isLatitude: boolean): string {
  if (value == null || value === '') return '';
  const numeric = Number(value);
  return Number.isFinite(numeric) ? decimalToDms(numeric, isLatitude) : '';
}

// Parse coordinate entry into signed decimal degrees. A leading minus or
// hemisphere letter is explicit; unsuffixed numbers use the vessel's default
// hemisphere instead of assuming North and West. Returns null for invalid text.
function parseDmsToDecimal(
  text: string,
  isLatitude: boolean,
  defaultHemisphere: string | null,
): number | null {
  const cleaned = text.replace(/°/g, ' ').replace(/'/g, ' ').trim();
  const defaultSign = isLatitude
    ? (defaultHemisphere ?? 'N') === 'S'
    : (defaultHemisphere ?? 'E') === 'W';
  const dms = cleaned.match(/^(\-?)(\d+(?:\.\d+)?)\s+(\d+(?:\.\d+)?)\s*([NnSsEeWw])?$/);
  if (dms) {
    const [, sign, degrees, minutes, hemisphere] = dms;
    let value = Number(degrees) + Number(minutes) / 60;
    if (sign === '-') value = -value;
    const suffix = hemisphere?.toUpperCase();
    if (suffix === 'S' || suffix === 'W') value = -Math.abs(value);
    else if (suffix == null) {
      // Un-suffixed entry: a positive number keeps the vessel's default
      // hemisphere; a negative number assumes the opposite hemisphere.
      value = sign === '-'
        ? defaultSign ? Math.abs(value) : -Math.abs(value)
        : defaultSign ? -Math.abs(value) : Math.abs(value);
    }
    return value;
  }
  if (/^-?\d+(\.\d+)?$/.test(cleaned)) {
    const value = Number(cleaned);
    if (cleaned.startsWith('-')) return defaultSign ? Math.abs(value) : -Math.abs(value);
    return defaultSign ? -Math.abs(value) : Math.abs(value);
  }
  return null;
}

// Normalize typed input on blur while leaving invalid or empty text untouched.
function normalizeCoordinateInput(
  text: string,
  isLatitude: boolean,
  defaultHemisphere: string | null,
): string {
  const numeric = parseDmsToDecimal(text, isLatitude, defaultHemisphere);
  return numeric == null ? text : decimalToDms(numeric, isLatitude);
}

// Grid cell text: latitude/longitude render as degrees + decimal minutes
// with a hemisphere letter; every other column renders as before.
function gridCellText(column: string, value: unknown): string {
  if (column === 'latitude' || column === 'longitude') {
    const numeric = value == null || value === '' ? NaN : Number(value);
    if (Number.isFinite(numeric)) return decimalToDms(numeric, column === 'latitude');
  }
  return cellText(value);
}

// Phone grid cells become tappable links so browsing from a cell phone can
// open the OS phone/call options without opening the edit dialog. The stored
// display format (e.g. +1 (225) 205-3411) is normalized to a dialable href;
// anything unparseable stays plain text.
function telHref(value: string): string | null {
  let digits = value.replace(/\D/g, '');
  if (digits.length < 7) return null;
  if (digits.length === 10) digits = '1' + digits;
  if (digits.length === 11 && digits.startsWith('1')) return `tel:+${digits}`;
  return `tel:${digits}`;
}

function gridCell(column: string, value: unknown): ReactNode {
  if (column === 'office_phone' || column === 'mobile_phone') {
    const text = cellText(value);
    if (text === '—' || text.trim() === '') return text;
    const href = telHref(text);
    if (href == null) return text;
    return (
      <a
        href={href}
        onClick={(e) => e.stopPropagation()}
        className="text-primary hover:underline"
      >
        {text}
      </a>
    );
  }
  return gridCellText(column, value);
}

export function ContactsPage() {
  const [data, setData] = useState<ContactsResponse | null>(null);
  const [types, setTypes] = useState<ContactType[]>([]);
  const [selectedType, setSelectedType] = useState('');
  // The contacts_vw row being edited, or null when the dialog is creating a
  // new contact.
  const [editingContact, setEditingContact] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<NewContactForm>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [userName, setUserName] = useState<string | null>(null);
  const [newContactId, setNewContactId] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState<Date | null>(null);
  const [coordinateDefaults, setCoordinateDefaults] = useState<{
    latitude: string | null;
    longitude: string | null;
  }>({ latitude: null, longitude: null });
  // Default sort: most recently updated contacts first (Updated At desc).
  const [sortColumn, setSortColumn] = useState<string | null>('updated_at');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  const loadContacts = useCallback(() => {
    fetch('/api/contacts')
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to load contacts: ${res.statusText}`);
        }
        return res.json() as Promise<ContactsResponse>;
      })
      .then(setData)
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load contacts'));
  }, []);

  useEffect(() => {
    loadContacts();

    fetch('/api/contact-types')
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load contact types: ${res.statusText}`);
        return res.json() as Promise<{ items: ContactType[] }>;
      })
      .then((body) => setTypes(body.items))
      .catch(() => setTypes([]));

    // Display name for the read-only created/updated fields in the dialog.
    fetch('/api/whoami')
      .then(
        (res) =>
          res.ok
            ? (res.json() as Promise<{
                name?: string;
                latitudeDefaultHemisphere?: string | null;
                longitudeDefaultHemisphere?: string | null;
              }>)
            : null,
      )
      .then((body) => {
        setUserName(body?.name ?? null);
        setCoordinateDefaults({
          latitude: body?.latitudeDefaultHemisphere ?? null,
          longitude: body?.longitudeDefaultHemisphere ?? null,
        });
      })
      .catch(() => setUserName(null));
  }, [loadContacts]);

  // Id columns holding GUID values are noise in the main grid — hide them.
  const visibleColumns = useMemo(() => {
    if (!data) return [];
    const visible = data.columns.filter((c) => !isHiddenIdColumn(c, data.rows));
    const rank = (c: string) => {
      const index = CONTACT_COLUMN_ORDER.indexOf(c);
      return index === -1 ? CONTACT_COLUMN_ORDER.length : index;
    };
    return [...visible].sort((a, b) => rank(a) - rank(b));
  }, [data]);

  const filtered = useMemo(() => {
    if (!data) return null;
    const typeColumn = data.typeColumn;
    const selected = types.find((t) => t.id === selectedType);
    const matchesType = (row: Record<string, unknown>) => {
      if (!selectedType || !typeColumn) return true;
      const value = cellText(row[typeColumn]);
      return value === selectedType || (selected != null && value === selected.label);
    };
    const query = filter.trim().toLowerCase();
    const rows = data.rows.filter(
      (row) =>
        matchesType(row) &&
        (query === '' || visibleColumns.some((c) => gridCellText(c, row[c]).toLowerCase().includes(query))),
    );
    return { ...data, rows };
  }, [data, visibleColumns, types, selectedType, filter]);

  const toggleSort = (column: string) => {
    if (sortColumn === column) {
      setSortDirection((direction) => (direction === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(column);
      setSortDirection('asc');
    }
  };

  const openEditContactDialog = (row: Record<string, unknown>) => {
    const typeValue = data?.typeColumn != null ? cellText(row[data.typeColumn]) : '';
    const matchedType = types.find((t) => t.id === typeValue || t.label === typeValue);
    setForm({
      name: rawText(row.name),
      contactTypeId: matchedType?.id ?? '',
      notes: rawText(row.notes),
      officePhone: rawText(row.office_phone),
      mobilePhone: rawText(row.mobile_phone),
      email: rawText(row.email),
      vhf: rawText(row.vhf),
      address: rawText(row.address),
      city: rawText(row.city),
      state: rawText(row.state),
      zip: rawText(row.zip),
      latitude: dmsFromDbValue(row.latitude, true),
      longitude: dmsFromDbValue(row.longitude, false),
    });
    setEditingContact(row);
    setDialogError(null);
    setNewContactId(null);
    setDialogOpen(true);
  };

  // Rows sorted by the tapped column; nulls sink to the bottom in both
  // directions, numbers compare numerically.
  const sortedRows = useMemo(() => {
    if (!filtered) return [];
    if (sortColumn == null) return filtered.rows;
    const dir = sortDirection === 'asc' ? 1 : -1;
    return [...filtered.rows].sort((a, b) => {
      const av = a[sortColumn];
      const bv = b[sortColumn];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return cellText(av).localeCompare(cellText(bv)) * dir;
    });
  }, [filtered, sortColumn, sortDirection]);

  const openNewContactDialog = () => {
    setEditingContact(null);
    setForm(EMPTY_FORM);
    setDialogError(null);
    setNewContactId(crypto.randomUUID());
    setOpenedAt(new Date());
    setDialogOpen(true);
  };

  const saveNewContact = async () => {
    // Email validation
if (form.email && !/^([\w.%+-]+@[\w.-]+\.[A-Za-z]{2,})$/.test(form.email)) {
  setDialogError('Email address is not a valid format.');
  return;
}
if (!form.name.trim()) {
      setDialogError('Name is required.');
      return;
    }
    if (!form.contactTypeId) {
      setDialogError('A contact type is required.');
      return;
    }
    // Latitude/longitude are entered and displayed as degrees + decimal
    // minutes with a hemisphere letter; save them to the database as signed
    // decimal degrees.
    const latitude = parseDmsToDecimal(form.latitude, true, coordinateDefaults.latitude);
    if (form.latitude.trim() !== '' && (latitude == null || Math.abs(latitude) > 90)) {
      setDialogError("Latitude must be degrees + decimal minutes, e.g. 30° 25.667' N.");
      return;
    }
    const longitude = parseDmsToDecimal(form.longitude, false, coordinateDefaults.longitude);
    if (form.longitude.trim() !== '' && (longitude == null || Math.abs(longitude) > 180)) {
      setDialogError("Longitude must be degrees + decimal minutes, e.g. 90° 25.667' W.");
      return;
    }
    const payload: NewContactForm = {
      ...form,
      latitude: latitude != null ? String(Number(latitude.toFixed(6))) : '',
      longitude: longitude != null ? String(Number(longitude.toFixed(6))) : '',
    };
    const editingId = editingContact != null ? contactIdOf(editingContact) : null;
    setSaving(true);
    setDialogError(null);
    try {
      const res =
        editingId != null
          ? await fetch(`/api/contacts/${encodeURIComponent(editingId)}`, {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
            })
          : await fetch('/api/contacts', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ id: newContactId, ...payload }),
            });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to save contact: ${res.statusText}`);
      }
      setDialogOpen(false);
      setEditingContact(null);
      loadContacts();
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to save contact');
    } finally {
      setSaving(false);
    }
  };

  // Delete the contact currently open in the dialog (edit mode only), after
  // the user confirms in the confirmation dialog.
  const deleteContact = async () => {
    const id = editingContact != null ? contactIdOf(editingContact) : null;
    if (id == null) {
      setDeleteError('This contact has no id and cannot be deleted.');
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/contacts/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to delete contact: ${res.statusText}`);
      }
      setConfirmDelete(false);
      setDialogOpen(false);
      setEditingContact(null);
      loadContacts();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete contact');
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-foreground">Contacts</h2>

      {error && <div className="text-destructive bg-destructive/10 p-3 rounded-md">{error}</div>}

      {data == null && !error && <Skeleton className="h-48 w-full" />}

      {filtered && data && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 gap-4">
            <CardTitle>
              {filtered.rows.length} of {data.rows.length} contacts
            </CardTitle>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={openNewContactDialog}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                New
              </button>
              {types.length > 0 && (
                <select
                  value={selectedType}
                  onChange={(e) => setSelectedType(e.target.value)}
                  aria-label="Filter by contact type"
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                      
                >
                  <option value="">All types</option>
                  {types.map((type) => (
                    <option key={type.id} value={type.id}>
                      {type.label}
                    </option>
                  ))}
                </select>
              )}
              <Input
                placeholder="Filter contacts…"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                className="max-w-xs"
              />
            </div>
          </CardHeader>
          <CardContent>
            {filtered.rows.length === 0 ? (
              <p className="text-muted-foreground py-8 text-center">
                {data.rows.length === 0 ? 'No contacts found.' : 'No contacts match the filter.'}
              </p>
            ) : (
              <div className="max-h-[70dvh] overflow-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-muted-foreground">
                      {visibleColumns.map((column) => (
                        <th
                          key={column}
                          className="sticky top-0 z-10 border-b border-border bg-background py-2 pr-4 font-medium whitespace-nowrap"
                          aria-sort={
                            sortColumn === column
                              ? sortDirection === 'asc'
                                ? 'ascending'
                                : 'descending'
                              : undefined
                          }
                        >
                          <button
                            type="button"
                            onClick={() => toggleSort(column)}
                            className="inline-flex items-center gap-1 hover:text-foreground"
                          >
                            {prettyHeader(column)}
                            {sortColumn === column && (
                              <span aria-hidden="true">{sortDirection === 'asc' ? '↑' : '↓'}</span>
                            )}
                          </button>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {sortedRows.map((row, index) => (
                      <tr
                        key={`contact-${index}`}
                        onClick={() => openEditContactDialog(row)}
                        className="cursor-pointer border-b last:border-0 hover:bg-muted/50"
                      >
                        {visibleColumns.map((column) => (
                          <td key={column} className="py-2 pr-4">
                            {gridCell(column, row[column])}
                          </td>
                        ))}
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
          aria-label={editingContact ? 'Edit contact' : 'New contact'}
          onClick={() => {
            if (!saving) setDialogOpen(false);
          }}
        >
          <div
            className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">
              {editingContact ? 'Edit' : 'New'} Contact
            </h3>

            {dialogError && (
              <div className="mt-3 rounded-md bg-destructive/10 p-3 text-destructive">{dialogError}</div>
            )}

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2">
              {formField('Name *', form.name, (v) => setForm({ ...form, name: v }), saving)}
              <label className="flex flex-col gap-1.5">
                <span className="text-sm font-medium text-foreground">Contact Type *</span>
                <select
                  value={form.contactTypeId}
                  onChange={(e) => setForm({ ...form, contactTypeId: e.target.value })}
                  aria-label="Contact type"
                  disabled={saving}
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                >
                  <option value="">Select a type…</option>
                  {types.map((type) => (
                    <option key={type.id} value={type.id}>
                      {type.label}
                    </option>
                  ))}
                </select>
              </label>
              {formField('Office Phone', form.officePhone, (v) => {
  // Phone mask: +1 (AAA) BBB-CCCC for 10 or 11 digits. A number that starts
  // with + followed by a country code other than 1 keeps its own format.
  // Seven-digit entry stays raw while typing; the 225 area code is applied
  // on blur so the mask never fires mid-number.
  if (v.trim().startsWith('+') && !v.replace(/\D/g, '').startsWith('1')) {
    setForm({ ...form, officePhone: v });
    return;
  }
  let digits = v.replace(/\D/g, '');
  if (digits.length === 10) digits = '1' + digits;
  if (digits.length >= 11) {
    digits = digits.slice(0, 11);
    const masked = `+${digits[0]} (${digits.slice(1,4)}) ${digits.slice(4,7)}-${digits.slice(7,11)}`;
    setForm({ ...form, officePhone: masked });
  } else {
    setForm({ ...form, officePhone: v });
  }
}, saving, {
  onBlur: () =>
    setForm((current) => {
      if (current.officePhone.trim().startsWith('+') && !current.officePhone.replace(/\D/g, '').startsWith('1')) return current;
      const digits = current.officePhone.replace(/\D/g, '');
      if (digits.length === 7) {
        return { ...current, officePhone: `+1 (225) ${digits.slice(0,3)}-${digits.slice(3,7)}` };
      }
      return current;
    }),
})}
              {formField('Mobile Phone', form.mobilePhone, (v) => {
  // Phone mask: +1 (AAA) BBB-CCCC for 10 or 11 digits. A number that starts
  // with + followed by a country code other than 1 keeps its own format.
  // Seven-digit entry stays raw while typing; the 225 area code is applied
  // on blur so the mask never fires mid-number.
  if (v.trim().startsWith('+') && !v.replace(/\D/g, '').startsWith('1')) {
    setForm({ ...form, mobilePhone: v });
    return;
  }
  let digits = v.replace(/\D/g, '');
  if (digits.length === 10) digits = '1' + digits;
  if (digits.length >= 11) {
    digits = digits.slice(0, 11);
    const masked = `+${digits[0]} (${digits.slice(1,4)}) ${digits.slice(4,7)}-${digits.slice(7,11)}`;
    setForm({ ...form, mobilePhone: masked });
  } else {
    setForm({ ...form, mobilePhone: v });
  }
}, saving, {
  onBlur: () =>
    setForm((current) => {
      if (current.mobilePhone.trim().startsWith('+') && !current.mobilePhone.replace(/\D/g, '').startsWith('1')) return current;
      const digits = current.mobilePhone.replace(/\D/g, '');
      if (digits.length === 7) {
        return { ...current, mobilePhone: `+1 (225) ${digits.slice(0,3)}-${digits.slice(3,7)}` };
      }
      return current;
    }),
})}
              {formField('Email', form.email, (v) => {
  setForm({ ...form, email: v });
}, saving, { span: false })}
{form.email && !/^([\w.%+-]+@[\w.-]+\.[A-Za-z]{2,})$/.test(form.email) && !saving && (
  <div className='text-xs text-destructive ml-1'>Invalid email address format</div>
)}
              {formField('VHF', form.vhf, (v) => setForm({ ...form, vhf: v }), saving)}
              {formField('Address', form.address, (v) => setForm({ ...form, address: v }), saving, { span: true })}
              {formField('City', form.city, (v) => setForm({ ...form, city: v }), saving)}
              {formField('State', form.state, (v) => setForm({ ...form, state: v }), saving)}
              {formField('Zip', form.zip, (v) => setForm({ ...form, zip: v }), saving)}
              {formField('Latitude', form.latitude, (v) => setForm({ ...form, latitude: v }), saving, {
                placeholder: `30° 25.667' ${coordinateDefaults.latitude ?? 'N'}`,
                onBlur: () =>
                  setForm((current) => ({
                    ...current,
                    latitude: normalizeCoordinateInput(current.latitude, true, coordinateDefaults.latitude),
                  })),
              })}
              {formField('Longitude', form.longitude, (v) => setForm({ ...form, longitude: v }), saving, {
                placeholder: `90° 25.667' ${coordinateDefaults.longitude ?? 'E'}`,
                onBlur: () =>
                  setForm((current) => ({
                    ...current,
                    longitude: normalizeCoordinateInput(current.longitude, false, coordinateDefaults.longitude),
                  })),
              })}
              <label className="flex flex-col gap-1.5 sm:col-span-2">
                <span className="text-sm font-medium text-foreground">Notes</span>
                <textarea
                  value={form.notes}
                  onChange={(e) => setForm({ ...form, notes: e.target.value })}
                  placeholder="Notes"
                  disabled={saving}
                  rows={3}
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
                    editingContact ? (contactIdOf(editingContact) ?? '—') : (newContactId ?? '—'),
                  )}
                </div>
                {readonlyField(
                  'Created By',
                  editingContact ? cellText(editingContact.created_by) : (userName ?? '—'),
                )}
                {readonlyField(
                  'Created',
                  editingContact
                    ? cellText(editingContact.created_at)
                    : openedAt
                      ? openedAt.toLocaleString()
                      : '—',
                )}
                {readonlyField(
                  'Updated By',
                  editingContact ? cellText(editingContact.updated_by) : (userName ?? '—'),
                )}
                {readonlyField(
                  'Updated',
                  editingContact
                    ? cellText(editingContact.updated_at)
                    : openedAt
                      ? openedAt.toLocaleString()
                      : '—',
                )}
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2">
              {editingContact && (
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
                disabled={saving}
                className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveNewContact}
                disabled={saving}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
              >
                {saving ? 'Saving…' : 'Save Contact'}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmDelete && editingContact && (
        <div
          className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm delete contact"
          onClick={() => {
            if (!deleting) setConfirmDelete(false);
          }}
        >
          <div
            className="w-full max-w-md rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">Delete Contact</h3>
            <p className="mt-3 text-sm text-muted-foreground">
              Permanently delete{' '}
              <span className="font-medium text-foreground">{cellText(editingContact.name)}</span>{' '}
              from the contacts table? This cannot be undone.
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
                onClick={deleteContact}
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
