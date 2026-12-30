import { Card, CardContent, CardHeader, CardTitle, Input, Skeleton } from '@databricks/appkit-ui/react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

interface LogRow {
  id?: string;
  [column: string]: unknown;
}

interface LogEntriesResponse {
  columns: string[];
  rows: LogRow[];
  hasMore: boolean;
}

// One View dropdown option's worth of data: the columns the server picked
// for it, the rows loaded so far, and whether older records remain.
interface ViewData {
  columns: string[];
  rows: LogRow[];
  hasMore: boolean;
}

function prettyHeader(name: string): string {
  return name.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

function cellText(value: unknown): string {
  if (value == null) return '—';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

// --- Latitude / longitude coordinate helpers ----------------------------------
// Coordinates are entered and displayed as degrees + decimal minutes with a
// hemisphere letter (e.g. 30° 25.667' N, 90° 25.667' W); the database stores
// signed decimal degrees. Same convention as the contacts dialog.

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

// Parse typed coordinates. A leading minus or hemisphere letter is explicit;
// unsuffixed numbers use the vessel's default hemisphere instead of assuming
// North and West. Returns null for text that is not a coordinate.
function parseCoordinateToDecimal(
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
    const absolute = Number(degrees) + Number(minutes) / 60;
    if (hemisphere != null) return hemisphere.toUpperCase() === 'S' || hemisphere.toUpperCase() === 'W' ? -absolute : absolute;
    // Un-suffixed entry: a positive number keeps the vessel's default
    // hemisphere; a negative number assumes the opposite hemisphere.
    if (sign === '-') return defaultSign ? absolute : -absolute;
    return defaultSign ? -absolute : absolute;
  }
  const decimal = cleaned.match(/^(\-?)(\d+(?:\.\d+)?)$/);
  if (decimal) {
    const absolute = Number(decimal[2]);
    if (decimal[1] === '-') return defaultSign ? absolute : -absolute;
    return defaultSign ? -absolute : absolute;
  }
  return null;
}

// Normalize typed input on blur while leaving invalid or empty text untouched.
function normalizeCoordinateInput(
  text: string,
  isLatitude: boolean,
  defaultHemisphere: string | null,
): string {
  const numeric = parseCoordinateToDecimal(text, isLatitude, defaultHemisphere);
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

// --- Onboard instrument feed ---------------------------------------------
// The vessels table can carry an onboard_instrument_url; when the NEW entry
// dialog opens, the browser GETs it and prefills navigation/conditions
// fields. The feed's values are fixed-unit (speeds in knots, depth in
// meters, water temp in °C) and convert into the vessel's preferred units
// via the units table factors: speed factors are knots-per-unit (knots ->
// unit divides by the factor), depth factors are nautical-miles-per-unit
// (meters -> unit multiplies by the meters factor and divides by the
// vessel's factor).

// A finite number from a JSON value, else null (a null/absent feed field
// simply leaves its input blank).
function numberOrNull(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

// Feed speed (knots) to the vessel's speed unit.
function knotsToUnit(knots: number, factor: number | null): number {
  return factor != null && factor > 0 ? knots / factor : knots;
}

// Feed depth (meters) to the vessel's depth unit.
function metersToDepthUnit(
  meters: number,
  metersFactor: number | null,
  unitFactor: number | null,
): number {
  if (metersFactor != null && metersFactor > 0 && unitFactor != null && unitFactor > 0) {
    return (meters * metersFactor) / unitFactor;
  }
  return meters;
}

// Feed water temp (°C) to the vessel's temp unit (Fahrenheit is the one
// affine case the units table factors can't express).
function celsiusToTempUnit(celsius: number, isFahrenheit: boolean): number {
  return isFahrenheit ? celsius * 1.8 + 32 : celsius;
}

// Tack from the true wind angle on a 0-360 scale: starboard within 40-175,
// port within 185-320, blank on the bow zones (0-40 and 320-360) and across
// the 175-185 dead zone.
function tackFromTrueWindAngle(angleDeg: number): '' | 'port' | 'starboard' {
  const a = ((angleDeg % 360) + 360) % 360;
  if (a > 40 && a <= 175) return 'starboard';
  if (a > 185 && a < 320) return 'port';
  return '';
}

// Point of sail from the true wind angle on a 0-360 scale, folded onto
// 0-180 so both tacks share one scale.
function pointOfSailFromTrueWindAngle(angleDeg: number): string {
  const a = ((angleDeg % 360) + 360) % 360;
  const folded = a > 180 ? 360 - a : a;
  if (folded <= 45) return 'irons';
  if (folded <= 60) return 'close hauled';
  if (folded <= 80) return 'close reach';
  if (folded <= 115) return 'beam reach';
  if (folded <= 160) return 'broad reach';
  return 'run';
}

// Preferred display order for the Full view, grouped the way the log is read:
// entry, narrative, navigation, engine/fuel, sails, weather, onboard
// systems, then audit fields. Columns not listed here keep their original
// order after the listed ones, so schema evolution degrades gracefully.
const LOG_COLUMN_ORDER = [
  'entry_datetime',
  'title',
  'narrative',
  'latitude',
  'longitude',
  'stw',
  'sog',
  'heading',
  'cog',
  'mileage',
  'engine_status',
  'overdrive',
  'rpm',
  'temp',
  'hours',
  'fuel',
  'main_sail',
  'storm_jib',
  'genoa',
  'code_zero',
  'tack',
  'heel_angle',
  'point_of_sail',
  'wind_speed',
  'barometer',
  'true_wind_direction',
  'true_wind_angle',
  'sea_state',
  'water_temp',
  'weather',
  'depth',
  'house_battery_life',
  'watermaker',
  'temp_cabin',
  'temp_tech_room',
  'water_starboard',
  'water_port',
  'created_datetime',
  'created_user',
  'modified_datetime',
  'modified_user',
];

// The View dropdown's options. Each view is its own server load (Full =
// the default: every non-uuid column, all rows); Water/Weather/Narrative are
// not yet defined and load the default until they are.
const VIEW_OPTIONS = ['Full', 'Fuel', 'Water', 'Weather', 'Narrative'];

// Rows fetched per page; "Load more entries" pages in older records.
const PAGE_SIZE = 1000;

// --- New/edit entry dialog ----------------------------------------------------
// The rows carry every column (the views differ only in which are visible),
// so the dialog can prefill from a row loaded in any view. Fields are being
// laid out in pieces — title, coordinates and log datetime first.

interface LogEntryForm {
  title: string;
  latitude: string;
  longitude: string;
  entryDatetime: string;
  engineStatus: string;
  overdrive: string;
  rpm: string;
  temp: string;
  hours: string;
  fuel: string;
  mainSail: string;
  stormJib: string;
  genoa: string;
  codeZero: string;
  tack: string;
  heelAngle: string;
  pointOfSail: string;
  stw: string;
  sog: string;
  heading: string;
  cog: string;
  depth: string;
  houseBatteryLife: string;
  tempCabin: string;
  tempTechRoom: string;
  mileage: string;
  windSpeed: string;
  twd: string;
  twa: string;
  seaState: string;
  waterTemp: string;
  barometer: string;
  weather: string;
  watermaker: string;
  waterStarboard: string;
  waterPort: string;
  narrative: string;
}

const EMPTY_FORM: LogEntryForm = {
  title: '',
  latitude: '',
  longitude: '',
  entryDatetime: '',
  engineStatus: '',
  overdrive: '',
  rpm: '',
  temp: '',
  hours: '',
  fuel: '',
  mainSail: '',
  stormJib: '',
  genoa: '',
  codeZero: '',
  tack: '',
  heelAngle: '',
  pointOfSail: '',
  stw: '',
  sog: '',
  heading: '',
  cog: '',
  depth: '',
  houseBatteryLife: '',
  tempCabin: '',
  tempTechRoom: '',
  mileage: '',
  windSpeed: '',
  twd: '',
  twa: '',
  seaState: '',
  waterTemp: '',
  barometer: '',
  weather: '',
  watermaker: '',
  waterStarboard: '',
  waterPort: '',
  narrative: '',
};

// Raw string value for prefilling form fields: empty (not '—') when null.
function rawText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

// "YYYY-MM-DD HH:mm:ss ±HH:MM" in the browser's local zone — the default for
// a new entry's log datetime (e.g. 2026-12-14 22:45:07 -06:00).
function formatLocalDateTime(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ` +
    `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())} ${offset}`
  );
}

// Server timestamps arrive as ISO strings; show them in the same
// YYYY-MM-DD HH:mm:ss ±HH:MM local form as the new-entry default.
function formatDateTimeText(value: string): string {
  if (value === '') return '';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : formatLocalDateTime(parsed);
}

// Default new-entry title: "Entry ddMMM xx:yy" — day, month abbreviation,
// current 24-hour local time (e.g. Entry 14Dec 22:45).
function formatEntryTitleDefault(date: Date): string {
  const month = date.toLocaleString('en-US', { month: 'short' });
  return `Entry ${pad2(date.getDate())}${month} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formField(
  label: string,
  value: string,
  onChange: (value: string) => void,
  placeholder?: string,
  onBlur?: () => void,
) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <Input
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder ?? label}
        onBlur={onBlur}
      />
    </label>
  );
}

// Integer engine fields only accept digits — no sign, decimal point, or letters.
function digitsOnly(value: string): string {
  return value.replace(/[^0-9]/g, '');
}

// Heel angle accepts an optional leading minus followed by digits, clamped
// to the valid -90..90 range.
function heelAngleInput(value: string): string {
  return signedRangeInput(value, -90, 90);
}

// Compass headings accept whole numbers; negatives are immediately converted
// to the equivalent 0..359 heading by adding 360 (e.g. -90 → 270).
function compassHeadingInput(value: string): string {
  let cleaned = value.replace(/[^0-9-]/g, '');
  const negative = cleaned.startsWith('-');
  cleaned = (negative ? '-' : '') + cleaned.replace(/-/g, '');
  const numeric = parseInt(cleaned, 10);
  if (Number.isNaN(numeric)) return cleaned;
  const heading = ((numeric % 360) + 360) % 360;
  return String(heading);
}

// Whole-number input with an optional leading minus, clamped to [min, max]
// (house battery: 0..100; heel angle: -90..90).
function signedRangeInput(value: string, min: number, max: number): string {
  let cleaned = value.replace(/[^0-9-]/g, '');
  const negative = cleaned.startsWith('-');
  cleaned = (negative ? '-' : '') + cleaned.replace(/-/g, '');
  const numeric = parseInt(cleaned, 10);
  if (Number.isNaN(numeric)) return cleaned;
  return String(Math.max(min, Math.min(max, numeric)));
}

// Non-negative decimal (speeds, mileage): digits with at most one decimal point.
function nonNegativeDecimal(value: string): string {
  const cleaned = value.replace(/[^0-9.]/g, '');
  const firstDot = cleaned.indexOf('.');
  if (firstDot === -1) return cleaned;
  return cleaned.slice(0, firstDot + 1) + cleaned.slice(firstDot + 1).replace(/\./g, '');
}

// Speeds (STW, SOG, wind speed): non-negative with at most ONE digit after
// the decimal point.
function oneDecimalInput(value: string): string {
  let cleaned = nonNegativeDecimal(value);
  const dot = cleaned.indexOf('.');
  if (dot !== -1 && cleaned.length - dot - 1 > 1) {
    cleaned = cleaned.slice(0, dot + 2);
  }
  return cleaned;
}

// Dropdown field with the same styling as the text formField.
function selectField(label: string, value: string, onChange: (value: string) => void, options: string[]) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-sm font-medium text-foreground">{label}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={label}
        className="h-9 rounded-md border border-input bg-background px-3 text-sm"
      >
        <option value="">—</option>
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
    </label>
  );
}

// Dialog section header: a toggle switch shows or hides the whole section.
// Sections start shown; the switch lets the user collapse what they don't need.
function SectionToggle({
  title,
  open,
  onToggle,
}: {
  title: string;
  open: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="flex w-full items-center justify-between bg-muted/30 px-4 py-2">
      <span className="text-sm font-semibold text-foreground">{title}</span>
      <button
        type="button"
        role="switch"
        aria-checked={open}
        aria-label={`${open ? 'Hide' : 'Show'} ${title} section`}
        onClick={onToggle}
        className={`relative h-6 w-11 shrink-0 rounded-full transition-colors ${
          open ? 'bg-primary' : 'bg-input'
        }`}
      >
        <span
          aria-hidden="true"
          className={`absolute top-0.5 h-5 w-5 rounded-full bg-background shadow transition-all ${
            open ? 'left-[22px]' : 'left-0.5'
          }`}
        />
      </button>
    </div>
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

export function LogEntriesPage() {
  // Each view's first page is cached, so switching back (e.g. returning to
  // Full) restores what was originally loaded without a refetch.
  const [viewData, setViewData] = useState<Record<string, ViewData | undefined>>({});
  const [view, setView] = useState('Full');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  // Default sort: newest entries first.
  const [sortColumn, setSortColumn] = useState<string | null>('entry_datetime');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');

  // The log row being edited (null when the dialog creates a new entry),
  // plus the read-only audit panel's values.
  const [editingEntry, setEditingEntry] = useState<LogRow | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [form, setForm] = useState<LogEntryForm>(EMPTY_FORM);
  const [newEntryId, setNewEntryId] = useState<string | null>(null);
  const [openedAt, setOpenedAt] = useState<Date | null>(null);
  const [userName, setUserName] = useState<string | null>(null);
  const [coordinateDefaults, setCoordinateDefaults] = useState<{
    latitude: string | null;
    longitude: string | null;
  }>({ latitude: null, longitude: null });
  // Vessel-configured unit abbreviations for the engine section's labels
  // (temp from the vessel's temp unit, fuel from its volume unit).
  const [vesselUnits, setVesselUnits] = useState<{
    temp: string | null;
    volume: string | null;
    boatSpeed: string | null;
    logDistance: string | null;
    windSpeed: string | null;
    depth: string | null;
  }>({
    temp: null,
    volume: null,
    boatSpeed: null,
    logDistance: null,
    windSpeed: null,
    depth: null,
  });
  // Onboard instrument feed configuration from /api/whoami: the vessel's
  // instrument URL plus the unit factors needed to convert the feed's
  // fixed-unit values (speeds in knots, depth in meters, water temp in °C)
  // into the vessel's preferred units. A null URL disables the feed.
  const [instrumentFeed, setInstrumentFeed] = useState<{
    url: string | null;
    boatSpeedFactor: number | null;
    windSpeedFactor: number | null;
    depthFactor: number | null;
    metersFactor: number | null;
    tempIsF: boolean;
  }>({
    url: null,
    boatSpeedFactor: null,
    windSpeedFactor: null,
    depthFactor: null,
    metersFactor: null,
    tempIsF: false,
  });
  // Guards the async instrument fetch: bumped every time a dialog opens so a
  // late response can never fill a different (e.g. edit) dialog's fields.
  const dialogSessionRef = useRef(0);
  const [engineOpen, setEngineOpen] = useState(true);
  const [sailsOpen, setSailsOpen] = useState(true);
  const [vesselOpen, setVesselOpen] = useState(true);
  const [conditionsOpen, setConditionsOpen] = useState(true);
  const [freshWaterOpen, setFreshWaterOpen] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  const loadView = useCallback((viewKey: string, offset = 0) => {
    const append = offset > 0;
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    fetch(
      `/api/log-entries?view=${encodeURIComponent(viewKey.toLowerCase())}&limit=${PAGE_SIZE}&offset=${offset}`,
    )
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error ?? `Failed to load log entries: ${res.statusText}`);
        }
        return res.json() as Promise<LogEntriesResponse>;
      })
      .then((body) => {
        setViewData((prev) => {
          const current = prev[viewKey];
          let rows = body.rows;
          if (append && current) {
            // Pages key off entry_datetime, so rows may shift between
            // fetches (new entries inserted); dedupe by id when appending.
            const seen = new Set(
              current.rows.map((r) => r.id).filter((id): id is string => id != null),
            );
            rows = [...current.rows, ...body.rows.filter((r) => r.id == null || !seen.has(r.id))];
          }
          return { ...prev, [viewKey]: { columns: body.columns, rows, hasMore: body.hasMore } };
        });
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load log entries'))
      .finally(() => {
        setLoading(false);
        setLoadingMore(false);
      });
  }, []);

  // Initial load: the Full view's first page.
  useEffect(() => {
    loadView('Full');
  }, [loadView]);

  // Display name for the read-only created/modified fields in the dialog.
  useEffect(() => {
    fetch('/api/whoami')
      .then(
        (res) =>
          res.ok
            ? (res.json() as Promise<{
                name?: string;
                latitudeDefaultHemisphere?: string | null;
                longitudeDefaultHemisphere?: string | null;
                tempUnit?: string | null;
                tempUnitName?: string | null;
                volumeUnit?: string | null;
                boatSpeedUnit?: string | null;
                logDistanceUnit?: string | null;
                windSpeedUnit?: string | null;
                depthUnit?: string | null;
                instrumentUrl?: string | null;
                boatSpeedFactor?: number | null;
                windSpeedFactor?: number | null;
                depthFactor?: number | null;
                metersFactor?: number | null;
              }>)
            : null,
      )
      .then((body) => {
        setUserName(body?.name ?? null);
        setCoordinateDefaults({
          latitude: body?.latitudeDefaultHemisphere ?? null,
          longitude: body?.longitudeDefaultHemisphere ?? null,
        });
        setVesselUnits({
          temp: body?.tempUnit ?? null,
          volume: body?.volumeUnit ?? null,
          boatSpeed: body?.boatSpeedUnit ?? null,
          logDistance: body?.logDistanceUnit ?? null,
          windSpeed: body?.windSpeedUnit ?? null,
          depth: body?.depthUnit ?? null,
        });
        const factorOf = (value: unknown) => {
          const numeric = Number(value);
          return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
        };
        setInstrumentFeed({
          url: body?.instrumentUrl ?? null,
          boatSpeedFactor: factorOf(body?.boatSpeedFactor),
          windSpeedFactor: factorOf(body?.windSpeedFactor),
          depthFactor: factorOf(body?.depthFactor),
          metersFactor: factorOf(body?.metersFactor),
          tempIsF: /f/i.test(body?.tempUnitName ?? ''),
        });
      })
      .catch(() => setUserName(null));
  }, []);

  const data = viewData[view];

  const changeView = (next: string) => {
    setView(next);
    if (viewData[next] == null && !loading) loadView(next);
  };

  // Load the next page of older records for the current view.
  const loadMore = () => {
    if (data == null) return;
    loadView(view, data.rows.length);
  };

  // Save the dialog: create a new entry or update the edited one. Latitude
  // and longitude are entered as degrees + decimal minutes and sent as
  // signed decimal degrees; empty section fields are simply omitted (NULL).
  const saveEntry = async () => {
    if (saving) return;
    if (!form.title.trim()) {
      setDialogError('Title is required.');
      return;
    }
    const latitude = parseCoordinateToDecimal(form.latitude, true, coordinateDefaults.latitude);
    if (form.latitude.trim() !== '' && latitude == null) {
      setDialogError("Latitude must be degrees + decimal minutes, e.g. 30° 25.667' N.");
      return;
    }
    const longitude = parseCoordinateToDecimal(form.longitude, false, coordinateDefaults.longitude);
    if (form.longitude.trim() !== '' && longitude == null) {
      setDialogError("Longitude must be degrees + decimal minutes, e.g. 90° 25.667' W.");
      return;
    }
    const payload: Record<string, string> = {
      title: form.title,
      entryDatetime: form.entryDatetime,
      latitude: latitude != null ? String(Number(latitude.toFixed(6))) : '',
      longitude: longitude != null ? String(Number(longitude.toFixed(6))) : '',
      engineStatus: form.engineStatus,
      overdrive: form.overdrive,
      rpm: form.rpm,
      temp: form.temp,
      hours: form.hours,
      fuel: form.fuel,
      mainSail: form.mainSail,
      stormJib: form.stormJib,
      genoa: form.genoa,
      codeZero: form.codeZero,
      tack: form.tack,
      heelAngle: form.heelAngle,
      pointOfSail: form.pointOfSail,
      stw: form.stw,
      sog: form.sog,
      heading: form.heading,
      cog: form.cog,
      depth: form.depth,
      houseBatteryLife: form.houseBatteryLife,
      tempCabin: form.tempCabin,
      tempTechRoom: form.tempTechRoom,
      mileage: form.mileage,
      windSpeed: form.windSpeed,
      twd: form.twd,
      twa: form.twa,
      seaState: form.seaState,
      waterTemp: form.waterTemp,
      barometer: form.barometer,
      weather: form.weather,
      watermaker: form.watermaker,
      waterStarboard: form.waterStarboard,
      waterPort: form.waterPort,
      narrative: form.narrative,
    };
    setSaving(true);
    setDialogError(null);
    try {
      const editingId = editingEntry?.id ?? null;
      const res = await fetch(
        editingId ? `/api/log-entries/${encodeURIComponent(editingId)}` : '/api/log-entries',
        {
          method: editingId ? 'PUT' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to save log entry: ${res.statusText}`);
      }
      setDialogOpen(false);
      loadView(view);
    } catch (err) {
      setDialogError(err instanceof Error ? err.message : 'Failed to save log entry');
    } finally {
      setSaving(false);
    }
  };

  // Delete the edited entry (after the confirm dialog).
  const deleteEntry = async () => {
    const editingId = editingEntry?.id ?? null;
    if (!editingId || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await fetch(`/api/log-entries/${encodeURIComponent(editingId)}`, { method: 'DELETE' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? `Failed to delete log entry: ${res.statusText}`);
      }
      setConfirmDelete(false);
      setDialogOpen(false);
      loadView(view);
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : 'Failed to delete log entry');
    } finally {
      setDeleting(false);
    }
  };

  // Full orders columns for reading; presets come back from the server in
  // their preferred order already.
  const visibleColumns = useMemo(() => {
    if (!data) return [];
    if (view !== 'Full') return data.columns;
    const rank = (c: string) => {
      const index = LOG_COLUMN_ORDER.indexOf(c);
      return index === -1 ? LOG_COLUMN_ORDER.length : index;
    };
    return [...data.columns].sort((a, b) => rank(a) - rank(b));
  }, [data, view]);

  // Rows sorted by the tapped column; nulls sink to the bottom in both
  // directions, numbers compare numerically.
  const sortedRows = useMemo(() => {
    if (!data) return [];
    if (sortColumn == null) return data.rows;
    const dir = sortDirection === 'asc' ? 1 : -1;
    return [...data.rows].sort((a, b) => {
      const av = a[sortColumn];
      const bv = b[sortColumn];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') return (av - bv) * dir;
      return cellText(av).localeCompare(cellText(bv)) * dir;
    });
  }, [data, sortColumn, sortDirection]);

  const toggleSort = (column: string) => {
    if (sortColumn === column) {
      setSortDirection((direction) => (direction === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(column);
      setSortDirection('desc');
    }
  };

  // Fills the still-empty form fields from an onboard instrument feed
  // response: speeds convert from knots to the vessel's speed units, depth
  // from meters to the vessel's depth unit, water temp from °C; tack and
  // point of sail are derived from the true wind angle.
  const applyInstrumentFeed = (state: Record<string, unknown>) => {
    const wind =
      state.wind != null && typeof state.wind === 'object' && !Array.isArray(state.wind)
        ? (state.wind as Record<string, unknown>)
        : null;
    const feed = instrumentFeed;
    const patch: Partial<Record<keyof LogEntryForm, string>> = {};
    const sog = numberOrNull(state.speedOverGroundKnots);
    if (sog != null) patch.sog = knotsToUnit(sog, feed.boatSpeedFactor).toFixed(1);
    const stw = numberOrNull(state.speedThroughWaterKnots);
    if (stw != null) patch.stw = knotsToUnit(stw, feed.boatSpeedFactor).toFixed(1);
    const cog = numberOrNull(state.courseOverGroundDeg);
    if (cog != null) patch.cog = String(Math.round(((cog % 360) + 360) % 360));
    const heading = numberOrNull(state.headingTrueDeg);
    if (heading != null) patch.heading = String(Math.round(((heading % 360) + 360) % 360));
    const depthMeters = numberOrNull(state.depthMeters);
    if (depthMeters != null) {
      patch.depth = metersToDepthUnit(depthMeters, feed.metersFactor, feed.depthFactor).toFixed(1);
    }
    const twa = numberOrNull(wind?.trueAngleDeg);
    if (twa != null) {
      // Normalize the reported angle to 0-360 for the tack/point-of-sail
      // rules, and to signed -180..180 for the true wind angle field.
      const full = ((twa % 360) + 360) % 360;
      patch.twa = String(Math.round(full > 180 ? full - 360 : full));
      patch.tack = tackFromTrueWindAngle(full);
      patch.pointOfSail = pointOfSailFromTrueWindAngle(full);
    }
    const windSpeed = numberOrNull(wind?.trueSpeedKnots);
    if (windSpeed != null) {
      patch.windSpeed = knotsToUnit(windSpeed, feed.windSpeedFactor).toFixed(1);
    }
    const twd = numberOrNull(wind?.trueDirectionDeg);
    if (twd != null) patch.twd = String(Math.round(((twd % 360) + 360) % 360));
    const waterTempC = numberOrNull(state.waterTempC);
    if (waterTempC != null) {
      patch.waterTemp = String(Math.round(celsiusToTempUnit(waterTempC, feed.tempIsF)));
    }
    // The fetch resolves after the dialog is already usable; only fill
    // fields the user hasn't typed into yet.
    setForm((current) => {
      let changed = false;
      const next = { ...current };
      for (const key of Object.keys(patch) as (keyof LogEntryForm)[]) {
        const value = patch[key];
        if (value != null && value !== '' && next[key] === '') {
          next[key] = value;
          changed = true;
        }
      }
      return changed ? next : current;
    });
  };

  const openNewDialog = () => {
    const now = new Date();
    setEditingEntry(null);
    setForm({
      title: formatEntryTitleDefault(now),
      latitude: '',
      longitude: '',
      entryDatetime: formatLocalDateTime(now),
      engineStatus: '',
      overdrive: '',
      rpm: '',
      temp: '',
      hours: '',
      fuel: '',
      mainSail: '',
      stormJib: '',
      genoa: '',
      codeZero: '',
      tack: '',
      heelAngle: '',
      pointOfSail: '',
      stw: '',
      sog: '',
      heading: '',
      cog: '',
      depth: '',
      houseBatteryLife: '',
      tempCabin: '',
      tempTechRoom: '',
      mileage: '',
      windSpeed: '',
      twd: '',
      twa: '',
      seaState: '',
      waterTemp: '',
      barometer: '',
      weather: '',
      watermaker: '',
      waterStarboard: '',
      waterPort: '',
      narrative: '',
    });
    setNewEntryId(crypto.randomUUID());
    setOpenedAt(now);
    setDialogOpen(true);
    dialogSessionRef.current += 1;
    // Best-effort current position for the latitude/longitude defaults;
    // denied or unavailable geolocation leaves the fields empty.
    navigator.geolocation?.getCurrentPosition(
      (position) => {
        setForm((current) => ({
          ...current,
          latitude: decimalToDms(position.coords.latitude, true),
          longitude: decimalToDms(position.coords.longitude, false),
        }));
      },
      () => {},
    );
    // Onboard instrument feed: best-effort browser GET to the vessel's
    // instrument URL. No response, an error response, or a body that isn't
    // the expected JSON shape fails silently — the user just fills the form
    // by hand. Only the NEW-entry dialog consults the feed; editing an
    // existing row keeps its stored values.
    const session = dialogSessionRef.current;
    const feedUrl = instrumentFeed.url;
    if (feedUrl) {
      fetch(feedUrl)
        .then(async (res) => {
          if (!res.ok) return null;
          return (await res.json().catch(() => null)) as unknown;
        })
        .then((state) => {
          // A late response must not touch a different dialog (e.g. the
          // user cancelled and opened an existing row to edit).
          if (dialogSessionRef.current !== session) return;
          if (state == null || typeof state !== 'object' || Array.isArray(state)) return;
          applyInstrumentFeed(state as Record<string, unknown>);
        })
        .catch(() => {});
    }
  };

  const openEditDialog = (row: LogRow) => {
    setForm({
      title: rawText(row.title),
      // Coordinates prefill as degrees + decimal minutes with a hemisphere
      // letter (contacts convention); the datetime shows in the same local
      // YYYY-MM-DD HH:mm:ss ±HH:MM form as the new-entry default.
      latitude: dmsFromDbValue(row.latitude, true),
      longitude: dmsFromDbValue(row.longitude, false),
      entryDatetime: formatDateTimeText(rawText(row.entry_datetime)),
      engineStatus: rawText(row.engine_status),
      overdrive: rawText(row.overdrive),
      rpm: rawText(row.rpm),
      temp: rawText(row.temp),
      hours: rawText(row.hours),
      fuel: rawText(row.fuel),
      mainSail: rawText(row.main_sail),
      stormJib: rawText(row.storm_jib),
      genoa: rawText(row.genoa),
      codeZero: rawText(row.code_zero),
      tack: rawText(row.tack),
      heelAngle: rawText(row.heel_angle),
      pointOfSail: rawText(row.point_of_sail),
      stw: rawText(row.stw),
      sog: rawText(row.sog),
      heading: rawText(row.heading),
      cog: rawText(row.cog),
      depth: rawText(row.depth),
      houseBatteryLife: rawText(row.house_battery_life),
      tempCabin: rawText(row.temp_cabin),
      tempTechRoom: rawText(row.temp_tech_room),
      mileage: rawText(row.mileage),
      windSpeed: rawText(row.wind_speed),
      twd: rawText(row.true_wind_direction),
      twa: rawText(row.true_wind_angle),
      seaState: rawText(row.sea_state),
      waterTemp: rawText(row.water_temp),
      barometer: rawText(row.barometer),
      weather: rawText(row.weather),
      watermaker: rawText(row.watermaker),
      waterStarboard: rawText(row.water_starboard),
      waterPort: rawText(row.water_port),
      narrative: rawText(row.narrative),
    });
    setEditingEntry(row);
    setDialogError(null);
    setDeleteError(null);
    setConfirmDelete(false);
    setNewEntryId(null);
    dialogSessionRef.current += 1;
    setDialogOpen(true);
  };

  return (
    <div className="space-y-6">
      <h2 className="text-2xl font-bold text-foreground">Ship's Log</h2>

      {error && <div className="text-destructive bg-destructive/10 p-3 rounded-md">{error}</div>}

      {data == null && !error && <Skeleton className="h-48 w-full" />}

      {data && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 gap-4">
            <CardTitle>
              {data.rows.length}
              {data.hasMore ? '+' : ''} entries
            </CardTitle>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={openNewDialog}
                className="h-9 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
              >
                New
              </button>
              <label className="flex items-center gap-2">
                <span className="text-sm font-medium text-foreground">View</span>
                <select
                  value={view}
                  onChange={(e) => changeView(e.target.value)}
                  aria-label="Log view"
                  className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                >
                  {VIEW_OPTIONS.map((option) => (
                    <option key={option} value={option}>
                      {option}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          </CardHeader>
          <CardContent>
            {data.rows.length === 0 ? (
              <p className="text-muted-foreground py-8 text-center">No log entries found.</p>
            ) : (
              // The grid scrolls inside its own capped-height box so the
              // header row stays frozen on screen while rows scroll past,
              // with horizontal scrolling for the wide views.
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
                        key={row.id ?? `log-${index}`}
                        onClick={() => openEditDialog(row)}
                        className="cursor-pointer border-b last:border-0 hover:bg-muted/50"
                      >
                        {visibleColumns.map((column) => (
                          <td
                            key={column}
                            className={
                              column === 'narrative'
                                ? 'py-2 pr-4 max-w-md whitespace-normal'
                                : 'py-2 pr-4 whitespace-nowrap'
                            }
                          >
                            {gridCellText(column, row[column])}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {data.hasMore && (
              <div className="mt-4 flex justify-center">
                <button
                  type="button"
                  onClick={loadMore}
                  disabled={loadingMore}
                  className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
                >
                  {loadingMore ? 'Loading…' : 'Load more entries'}
                </button>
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
          aria-label={editingEntry ? 'Edit log entry' : 'New log entry'}
          onClick={() => setDialogOpen(false)}
        >
          <div
            className="max-h-[85vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">
              {editingEntry ? 'Edit' : 'New'} Log Entry
            </h3>

            {/* Title leads the dialog unlabeled, spanning the full width. */}
            <div className="mt-4">
              <Input
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
                placeholder="Entry title"
                aria-label="Entry title"
              />
            </div>

            <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
              {formField(
                'Latitude',
                form.latitude,
                (v) => setForm({ ...form, latitude: v }),
                `30° 25.667' ${coordinateDefaults.latitude ?? 'N'}`,
                () =>
                  setForm((current) => ({
                    ...current,
                    latitude: normalizeCoordinateInput(current.latitude, true, coordinateDefaults.latitude),
                  })),
              )}
              {formField(
                'Longitude',
                form.longitude,
                (v) => setForm({ ...form, longitude: v }),
                `90° 25.667' ${coordinateDefaults.longitude ?? 'E'}`,
                () =>
                  setForm((current) => ({
                    ...current,
                    longitude: normalizeCoordinateInput(current.longitude, false, coordinateDefaults.longitude),
                  })),
              )}
              {formField('Log Date/Time', form.entryDatetime, (v) => setForm({ ...form, entryDatetime: v }))}
            </div>

            {/* Collapsible entry sections: Engine is the first; tapping the
                header expands or hides the whole section so it can be ignored. */}
            <div className="mt-6 overflow-hidden rounded-md border border-border">
              <SectionToggle title="Engine" open={engineOpen} onToggle={() => setEngineOpen(!engineOpen)} />
              {engineOpen && (
                <div className="grid grid-cols-1 gap-4 border-t border-border p-4 sm:mx-auto sm:max-w-3xl sm:grid-cols-3">
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">Engine</span>
                  <select
                    value={form.engineStatus}
                    onChange={(e) => setForm({ ...form, engineStatus: e.target.value })}
                    aria-label="Engine status"
                    className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="">—</option>
                    <option value="on">on</option>
                    <option value="off">off</option>
                    <option value="idle">idle</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">Overdrive</span>
                  <select
                    value={form.overdrive}
                    onChange={(e) => setForm({ ...form, overdrive: e.target.value })}
                    aria-label="Overdrive"
                    className="h-9 rounded-md border border-input bg-background px-3 text-sm"
                  >
                    <option value="">—</option>
                    <option value="on">on</option>
                    <option value="off">off</option>
                    <option value="n/a">n/a</option>
                  </select>
                </label>
                {formField('RPM', form.rpm, (v) => setForm({ ...form, rpm: digitsOnly(v) }), 'e.g. 1500')}
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">
                    Temp ({vesselUnits.temp ?? '°'})
                  </span>
                  <Input
                    value={form.temp}
                    onChange={(e) => setForm({ ...form, temp: digitsOnly(e.target.value) })}
                    placeholder="e.g. 180"
                    inputMode="numeric"
                  />
                </label>
                {formField('Engine Hours', form.hours, (v) => setForm({ ...form, hours: digitsOnly(v) }), 'e.g. 1240')}
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">
                    Fuel ({vesselUnits.volume ?? ''})
                  </span>
                  <Input
                    value={form.fuel}
                    onChange={(e) => setForm({ ...form, fuel: digitsOnly(e.target.value) })}
                    placeholder="e.g. 25"
                    inputMode="numeric"
                  />
                </label>
                </div>
              )}
            </div>

            <div className="mt-6 overflow-hidden rounded-md border border-border">
              <SectionToggle title="Sails" open={sailsOpen} onToggle={() => setSailsOpen(!sailsOpen)} />
              {sailsOpen && (
                <div className="grid grid-cols-1 gap-4 border-t border-border p-4 sm:mx-auto sm:max-w-3xl sm:grid-cols-3">
                {selectField('Main', form.mainSail, (v) => setForm({ ...form, mainSail: v }), [
                  'full',
                  '1st reef',
                  '2nd reef',
                  'none',
                ])}
                {selectField('Storm Jib', form.stormJib, (v) => setForm({ ...form, stormJib: v }), [
                  'deployed',
                  'not deployed',
                ])}
                {selectField('Genoa', form.genoa, (v) => setForm({ ...form, genoa: v }), [
                  'full',
                  '75%',
                  '50%',
                  '25%',
                  'furled',
                ])}
                {selectField('Code Zero', form.codeZero, (v) => setForm({ ...form, codeZero: v }), [
                  'deployed',
                  'not deployed',
                ])}
                {selectField('Tack', form.tack, (v) => setForm({ ...form, tack: v }), ['port', 'starboard'])}
                <label className="flex flex-col gap-1.5">
                  <span className="text-sm font-medium text-foreground">Heel Angle (°)</span>
                  <Input
                    value={form.heelAngle}
                    onChange={(e) => setForm({ ...form, heelAngle: heelAngleInput(e.target.value) })}
                    placeholder="e.g. -15"
                    inputMode="numeric"
                  />
                </label>
                {selectField('Point of Sail', form.pointOfSail, (v) => setForm({ ...form, pointOfSail: v }), [
                  'irons',
                  'close hauled',
                  'close reach',
                  'beam reach',
                  'broad reach',
                  'run',
                ])}
                </div>
              )}
            </div>

            {/* Vessel section: speeds and mileage use the vessel's
                configured boat-speed and log-distance units; heading/COG are
                whole degrees from -180 to 359; battery is a 0..100 percent. */}
            <div className="mt-6 overflow-hidden rounded-md border border-border">
              <SectionToggle title="Vessel" open={vesselOpen} onToggle={() => setVesselOpen(!vesselOpen)} />
              {vesselOpen && (
                <div className="grid grid-cols-1 gap-4 border-t border-border p-4 sm:mx-auto sm:max-w-3xl sm:grid-cols-3">
                {formField(
                  `STW (${vesselUnits.boatSpeed ?? ''})`,
                  form.stw,
                  (v) => setForm({ ...form, stw: oneDecimalInput(v) }),
                  'e.g. 6.5',
                )}
                {formField(
                  `SOG (${vesselUnits.boatSpeed ?? ''})`,
                  form.sog,
                  (v) => setForm({ ...form, sog: oneDecimalInput(v) }),
                  'e.g. 7.2',
                )}
                {formField('Heading (°T)', form.heading, (v) => setForm({ ...form, heading: compassHeadingInput(v) }), 'e.g. 45')}
                {formField('COG (°T)', form.cog, (v) => setForm({ ...form, cog: compassHeadingInput(v) }), 'e.g. 45')}
                {formField('House Batt (%)', form.houseBatteryLife, (v) => setForm({ ...form, houseBatteryLife: signedRangeInput(v, 0, 100) }), 'e.g. 85')}
                {formField(`Temp Cabin (${vesselUnits.temp ?? '°'})`, form.tempCabin, (v) => setForm({ ...form, tempCabin: digitsOnly(v) }), 'e.g. 72')}
                {formField(`Temp Tech (${vesselUnits.temp ?? '°'})`, form.tempTechRoom, (v) => setForm({ ...form, tempTechRoom: digitsOnly(v) }), 'e.g. 70')}
                {formField(
                  `Mileage (${vesselUnits.logDistance ?? ''})`,
                  form.mileage,
                  (v) => setForm({ ...form, mileage: nonNegativeDecimal(v) }),
                  'e.g. 42.5',
                )}
                </div>
              )}
            </div>

            {/* Conditions section: wind speed uses the vessel's boat-speed
                unit; TWD is a compass heading (negatives wrap by +360); TWA
                is the relative wind angle (-180..180); sea state and weather
                are database enums; barometer is whole millimeters; depth uses
                the vessel's depth unit. */}
            <div className="mt-6 overflow-hidden rounded-md border border-border">
              <SectionToggle title="Conditions" open={conditionsOpen} onToggle={() => setConditionsOpen(!conditionsOpen)} />
              {conditionsOpen && (
                <div className="grid grid-cols-1 gap-4 border-t border-border p-4 sm:mx-auto sm:max-w-3xl sm:grid-cols-3">
                {formField(
                  `Wind Spd (${vesselUnits.boatSpeed ?? 'kts'})`,
                  form.windSpeed,
                  (v) => setForm({ ...form, windSpeed: oneDecimalInput(v) }),
                  'e.g. 12.5',
                )}
                {formField('TWD (°T)', form.twd, (v) => setForm({ ...form, twd: compassHeadingInput(v) }), 'e.g. 45')}
                {formField('TWA (°T)', form.twa, (v) => setForm({ ...form, twa: signedRangeInput(v, -180, 180) }), 'e.g. 45')}
                {selectField('Sea State', form.seaState, (v) => setForm({ ...form, seaState: v }), [
                  'calm or small ripples',
                  'gentle small rolling waves',
                  'large rolling waves',
                  'steep waves & whitecaps',
                  'very rough large and/or confused waves',
                ])}
                {formField(`Water Temp (${vesselUnits.temp ?? '°'})`, form.waterTemp, (v) => setForm({ ...form, waterTemp: digitsOnly(v) }), 'e.g. 26')}
                {formField('Barometer (mm)', form.barometer, (v) => setForm({ ...form, barometer: digitsOnly(v) }), 'e.g. 1015')}
                {selectField('Weather', form.weather, (v) => setForm({ ...form, weather: v }), [
                  'clear',
                  'clear with a few clouds',
                  'partly cloudy',
                  'cloudy',
                  'light rain',
                  'heavy rain',
                  'winter precipitation',
                  'storm',
                ])}
                {formField(
                  `Depth (${vesselUnits.depth ?? ''})`,
                  form.depth,
                  (v) => setForm({ ...form, depth: nonNegativeDecimal(v) }),
                  'e.g. 12.5',
                )}
                </div>
              )}
            </div>

            {/* Fresh Water section: tank labels show the vessel's volume
                unit; watermaker is a database enum; tank levels are digits only. */}
            <div className="mt-6 overflow-hidden rounded-md border border-border">
              <SectionToggle title="Fresh Water" open={freshWaterOpen} onToggle={() => setFreshWaterOpen(!freshWaterOpen)} />
              {freshWaterOpen && (
                <div className="grid grid-cols-1 gap-4 border-t border-border p-4 sm:mx-auto sm:max-w-3xl sm:grid-cols-3">
                {selectField('Water Maker', form.watermaker, (v) => setForm({ ...form, watermaker: v }), [
                  'on',
                  'off',
                  'flush',
                ])}
                {formField(`Starboard (${vesselUnits.volume ?? ''})`, form.waterStarboard, (v) => setForm({ ...form, waterStarboard: digitsOnly(v) }), 'e.g. 80')}
                {formField(`Port (${vesselUnits.volume ?? ''})`, form.waterPort, (v) => setForm({ ...form, waterPort: digitsOnly(v) }), 'e.g. 75')}
                </div>
              )}
            </div>

            {/* Notes/Observations: free-form text saved to the narrative
                column. */}
            <label className="mt-6 flex flex-col gap-1.5">
              <span className="text-sm font-medium text-foreground">Notes/Observations</span>
              <textarea
                value={form.narrative}
                onChange={(e) => setForm({ ...form, narrative: e.target.value })}
                rows={6}
                aria-label="Notes/Observations"
                className="rounded-md border border-input bg-background px-3 py-2 text-sm"
              />
            </label>

            {/* Read-only fields: record id on its own row, then each audit
                event grouped with its actor and timestamp side by side. */}
            <div className="mt-6 rounded-md border border-border bg-muted/30 p-4">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="sm:col-span-2">
                  {readonlyField('ID', editingEntry ? (editingEntry.id ?? '—') : (newEntryId ?? '—'))}
                </div>
                {readonlyField(
                  'Created By',
                  editingEntry ? rawText(editingEntry.created_user) || '—' : (userName ?? '—'),
                )}
                {readonlyField(
                  'Created',
                  editingEntry ? rawText(editingEntry.created_datetime) || '—' : openedAt != null ? formatLocalDateTime(openedAt) : '—',
                )}
                {readonlyField('Modified By', editingEntry ? rawText(editingEntry.modified_user) || '—' : '—')}
                {readonlyField('Modified', editingEntry ? rawText(editingEntry.modified_datetime) || '—' : '—')}
              </div>
            </div>

            {/* Save-time validation and server errors. */}
            {dialogError && (
              <div className="mt-4 rounded-md bg-destructive/10 p-3 text-sm text-destructive">{dialogError}</div>
            )}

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
                disabled={saving}
                className="h-9 rounded-md border border-input bg-background px-4 text-sm font-medium hover:bg-muted/50 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={saveEntry}
                disabled={saving}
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
          aria-label="Confirm delete log entry"
          onClick={() => {
            if (!deleting) setConfirmDelete(false);
          }}
        >
          <div
            className="w-full max-w-md rounded-lg border border-border bg-background p-6 shadow-lg"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-lg font-semibold text-foreground">Delete Log Entry</h3>
            <p className="mt-3 text-sm text-muted-foreground">
              Permanently delete{' '}
              <span className="font-medium text-foreground">{rawText(editingEntry.title) || 'this entry'}</span>{' '}
              from the ship's log? This cannot be undone.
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
