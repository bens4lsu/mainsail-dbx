// ShipsLogDB data-access routes for the Mainsail app.
//
// Auth & token handling: the Databricks Apps platform authenticates every
// request (OAuth) before it reaches this server — the current user is surfaced
// via the x-forwarded-email / x-forwarded-preferred-name headers. Lakebase
// database credentials are minted and refreshed automatically by the AppKit
// lakebase() plugin; nothing is hardcoded here.

import type { Application, Request } from 'express';
import { randomUUID } from 'node:crypto';

interface AppKitWithLakebase {
  lakebase: {
    query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  };
  // AppKit files plugin — keyed volume access. The "files" volume is the
  // workspace.velvet_elvis.documents UC volume (see server.ts + databricks.yml).
  files: (volumeKey: string) => {
    upload(
      filePath: string,
      contents: Buffer,
      options?: { overwrite?: boolean },
    ): Promise<void>;
    delete(filePath: string): Promise<void>;
    list(directoryPath?: string): Promise<unknown[]>;
  };
  server: {
    extend(fn: (app: Application) => void): void;
  };
}

function errorMessage(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/permission denied for schema public/i.test(message)) {
    return (
      'The app service principal cannot read the public schema yet. ' +
      'A Lakebase project owner must grant it access to the branch (Branch Overview → access settings).'
    );
  }
  return message;
}

// A query value coerced to a positive number, else null. Used for unit
// factors: speed factors are knots-per-unit, depth factors nm-per-unit, so
// 0 / null / unparseable all mean "no conversion available".
function positiveNumberOrNull(value: unknown): number | null {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

// --- Connection validation & vessel scoping --------------------------------
// Every data route first resolves the connecting user: the users table must
// contain their email, and user_vessels must assign them at least one vessel.
// All main data queries are then scoped to those vessel_ids.

interface Viewer {
  email: string;
  userId: string;
  vesselIds: string[];
}

type ViewerResolution =
  | { status: 'ok'; viewer: Viewer }
  | { status: 'no-identity' }
  | { status: 'not-registered' }
  | { status: 'no-vessels' };

const DENIED_MESSAGES: Record<string, string> = {
  'no-identity': 'No authenticated user identity was provided.',
  'not-registered': 'Your account is not registered in the users table — contact the administrator.',
  'no-vessels': 'Your user is not assigned to any vessel — contact the administrator.',
};

async function columnsOf(
  appkit: AppKitWithLakebase,
  schema: string,
  table: string,
): Promise<string[]> {
  const result = await appkit.lakebase.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
    [schema, table],
  );
  return result.rows.map((r) => String(r.column_name));
}

function pickColumn(columns: string[], preferred: string[], pattern: RegExp): string | null {
  for (const candidate of preferred) {
    if (columns.includes(candidate)) return candidate;
  }
  return columns.find((c) => pattern.test(c)) ?? null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Reads a raw (non-JSON) request body into a Buffer. Uploads arrive with
// Content-Type application/octet-stream, which the JSON body parser skips,
// so the request stream is still unconsumed when the route sees it.
async function readRawBody(req: Request): Promise<Buffer> {
  const body = (req as Request & { body?: unknown }).body;
  if (Buffer.isBuffer(body)) return body;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

// URL prefix of the files plugin's sandboxed inline-serving route — the url
// stored on documents rows that were uploaded through this app.
const APP_FILES_URL_PREFIX = '/api/files/files/raw?path=';

// Maps a documents-row url back to the stored volume file name, or null for
// external urls / anything that is not a flat, path-free file we created.
function storedFileFromUrl(url: string): string | null {
  if (!url.startsWith(APP_FILES_URL_PREFIX)) return null;
  const storedName = decodeURIComponent(url.slice(APP_FILES_URL_PREFIX.length));
  if (
    storedName === '' ||
    storedName.includes('/') ||
    storedName.includes('\\') ||
    storedName.includes('..')
  ) {
    return null;
  }
  return storedName;
}

// Strips a client-provided file name down to a safe, flat volume file name
// (no path separators, capped length). Returns null when nothing usable is left.
function sanitizedFileName(filename: string): string | null {
  const safeBase = filename
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 100);
  if (safeBase === '' || safeBase === '_' || safeBase === '.') return null;
  return safeBase;
}

// Audit columns that exist on maintenance_entries; created/updated by/at are
// optional at the schema level and only surfaced when present.
async function maintenanceAuditColumns(appkit: AppKitWithLakebase): Promise<string[]> {
  const columns = await columnsOf(appkit, 'public', 'maintenance_entries');
  return ['created_by', 'created_at', 'updated_by', 'updated_at'].filter((c) => columns.includes(c));
}

async function resolveViewer(appkit: AppKitWithLakebase, req: Request): Promise<ViewerResolution> {
  const email = req.header('x-forwarded-email');
  if (!email) return { status: 'no-identity' };

  // users table: the connecting user must be registered (matched by email).
  const usersResult = await appkit.lakebase.query(
    `SELECT table_schema FROM information_schema.tables
     WHERE table_name = 'users'
     ORDER BY CASE WHEN table_schema = 'public' THEN 0 ELSE 1 END, table_schema`,
  );
  if (usersResult.rows.length === 0) throw new Error('users table not found in the database');
  const usersSchema = String(usersResult.rows[0].table_schema);
  const userColumns = await columnsOf(appkit, usersSchema, 'users');
  const emailColumn = pickColumn(userColumns, ['email'], /email/i);
  const idColumn = pickColumn(userColumns, ['id', 'user_id'], /(^|_)id$/i);
  if (!emailColumn || !idColumn) throw new Error('users table lacks email/id columns');
  const userResult = await appkit.lakebase.query(
    `SELECT ${idColumn} AS user_id FROM ${usersSchema}.users WHERE ${emailColumn} = $1 LIMIT 1`,
    [email],
  );
  if (userResult.rows.length === 0) return { status: 'not-registered' };
  const userId = String(userResult.rows[0].user_id);

  // user_vessels table: vessels assigned to this user.
  const uvResult = await appkit.lakebase.query(
    `SELECT table_schema FROM information_schema.tables
     WHERE table_name = 'user_vessels'
     ORDER BY CASE WHEN table_schema = 'public' THEN 0 ELSE 1 END, table_schema`,
  );
  if (uvResult.rows.length === 0) throw new Error('user_vessels table not found in the database');
  const uvSchema = String(uvResult.rows[0].table_schema);
  const uvColumns = await columnsOf(appkit, uvSchema, 'user_vessels');
  const userColumn = pickColumn(uvColumns, ['user_id', 'users_id', 'user'], /user/i);
  const vesselColumn = pickColumn(uvColumns, ['vessel_id', 'vesselid'], /vessel/i);
  if (!userColumn || !vesselColumn) {
    throw new Error('user_vessels table lacks user/vessel columns');
  }
  const vesselResult = await appkit.lakebase.query(
    `SELECT DISTINCT ${vesselColumn} AS vessel_id FROM ${uvSchema}.user_vessels
     WHERE ${userColumn}::text = $1`,
    [userId],
  );
  const vesselIds = vesselResult.rows.map((r) => String(r.vessel_id)).filter(Boolean);
  if (vesselIds.length === 0) return { status: 'no-vessels' };

  return { status: 'ok', viewer: { email, userId, vesselIds } };
}

async function requireViewer(
  appkit: AppKitWithLakebase,
  req: Request,
  res: { status: (code: number) => { json: (body: unknown) => void } },
): Promise<Viewer | null> {
  const resolution = await resolveViewer(appkit, req);
  if (resolution.status !== 'ok') {
    res.status(403).json({ error: DENIED_MESSAGES[resolution.status] });
    return null;
  }
  return resolution.viewer;
}

// Ship's log view presets for the client's View dropdown. Every view's rows
// always carry EVERY non-uuid column (so the edit dialog can prefill from a
// row loaded in any view); a preset decides which columns are VISIBLE in the
// grid (`columns`, ordered) and which rows qualify: `requireAny` keeps rows
// carrying at least one of those values, or a preset can supply a raw
// `rowFilter` SQL fragment (appended to the vessel WHERE clause) — used by
// Narrative, where "has a value" must also exclude blank strings. Views
// without a preset (Full) show every non-uuid column with no row filter.
const LOG_VIEWS: Record<string, { columns: string[]; requireAny: string[]; rowFilter?: string }> = {
  fuel: {
    columns: ['title', 'entry_datetime', 'engine_status', 'overdrive', 'rpm', 'fuel'],
    requireAny: ['engine_status', 'overdrive', 'rpm', 'fuel'],
  },
  water: {
    columns: ['title', 'entry_datetime', 'watermaker', 'water_starboard', 'water_port'],
    requireAny: ['watermaker', 'water_starboard', 'water_port'],
  },
  weather: {
    columns: [
      'title',
      'entry_datetime',
      'wind_speed',
      'barometer',
      'true_wind_direction',
      'sea_state',
      'weather',
    ],
    requireAny: ['wind_speed', 'barometer', 'true_wind_direction', 'sea_state', 'weather'],
  },
  narrative: {
    columns: ['title', 'entry_datetime', 'narrative'],
    requireAny: [],
    // narrative is text and every existing row carries '' (empty string,
    // not NULL), so "has a value" means non-null AND not blank.
    rowFilter: " AND (narrative IS NOT NULL AND btrim(narrative) <> '')",
  },
};

export function setupShipsLogRoutes(appkit: AppKitWithLakebase) {
  appkit.server.extend((app) => {
    // Current Databricks user + connection validation against the users table.
    app.get('/api/whoami', async (req, res) => {
      const email = req.header('x-forwarded-email') ?? null;
      const name = req.header('x-forwarded-preferred-name') ?? email;
      try {
        const resolution = await resolveViewer(appkit, req);
        if (resolution.status !== 'ok') {
          res.json({
            email,
            name,
            authorized: false,
            reason: DENIED_MESSAGES[resolution.status],
            userId: null,
            vesselIds: [],
          });
          return;
        }
        // Ship log coordinate entry uses these vessel-specific defaults when
        // the user types numbers without a sign or hemisphere letter; the
        // instrument URL and unit factors drive the new-entry dialog's
        // onboard instrument feed prefill.
        const defaults = await appkit.lakebase.query(
          `SELECT v.latitude_default_hemisphere, v.longitude_default_hemisphere,
                  v.onboard_instrument_url,
                  tu.abbreviation AS temp_unit_abbr, tu.name AS temp_unit_name,
                  vu.abbreviation AS volume_unit_abbr,
                  su.abbreviation AS boat_speed_unit_abbr, su.factor AS boat_speed_unit_factor,
                  wu.abbreviation AS wind_speed_unit_abbr, wu.factor AS wind_speed_unit_factor,
                  du.abbreviation AS log_distance_unit_abbr,
                  xu.abbreviation AS depth_unit_abbr, xu.factor AS depth_unit_factor,
                  mu.factor AS meters_factor
           FROM public.vessels v
           LEFT JOIN public.units tu ON tu.id = v.temp_unit_id
           LEFT JOIN public.units vu ON vu.id = v.volume_unit_id
           LEFT JOIN public.units su ON su.id = v.boat_speed_unit_id
           LEFT JOIN public.units wu ON wu.id = v.wind_speed_unit_id
           LEFT JOIN public.units du ON du.id = v.log_distance_unit_id
           LEFT JOIN public.units xu ON xu.id = v.depth_unit_id
           LEFT JOIN public.units mu ON mu.unit_type = 'linear_short' AND mu.name = 'meters'
           WHERE v.id::text = ANY($1::text[])
           LIMIT 1`,
          [resolution.viewer.vesselIds],
        );
        const vessel = defaults.rows[0];
        // Temp unit label: degree sign plus C or F from the vessel's
        // configured temp unit (units.name distinguishes Celsius vs Farenheit).
        const tempUnitName = vessel?.temp_unit_name == null ? null : String(vessel.temp_unit_name);
        const tempUnit =
          vessel?.temp_unit_abbr == null
            ? null
            : `${String(vessel.temp_unit_abbr)}${/f/i.test(tempUnitName ?? '') ? 'F' : 'C'}`;
        res.json({
          email,
          name,
          authorized: true,
          userId: resolution.viewer.userId,
          vesselIds: resolution.viewer.vesselIds,
          latitudeDefaultHemisphere: vessel?.latitude_default_hemisphere ?? null,
          longitudeDefaultHemisphere: vessel?.longitude_default_hemisphere ?? null,
          tempUnit,
          tempUnitName,
          volumeUnit: vessel?.volume_unit_abbr ?? null,
          boatSpeedUnit: vessel?.boat_speed_unit_abbr ?? null,
          logDistanceUnit: vessel?.log_distance_unit_abbr ?? null,
          // Onboard instrument feed: the vessel's instrument URL plus the
          // unit factors the browser needs to convert the feed's knots /
          // meters / °C values into the vessel's preferred units. Factors
          // are knots-per-unit (speed) and nautical-miles-per-unit (depth).
          instrumentUrl:
            vessel?.onboard_instrument_url == null ? null : String(vessel.onboard_instrument_url),
          boatSpeedFactor: positiveNumberOrNull(vessel?.boat_speed_unit_factor),
          windSpeedUnit: vessel?.wind_speed_unit_abbr ?? null,
          windSpeedFactor: positiveNumberOrNull(vessel?.wind_speed_unit_factor),
          depthUnit: vessel?.depth_unit_abbr ?? null,
          depthFactor: positiveNumberOrNull(vessel?.depth_unit_factor),
          metersFactor: positiveNumberOrNull(vessel?.meters_factor),
        });
      } catch (err) {
        console.error('[shipslog] whoami failed:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Lakebase connectivity probe.
    app.get('/api/db/health', async (_req, res) => {
      try {
        const { rows } = await appkit.lakebase.query(
          'SELECT current_database() AS database, current_user AS db_user',
        );
        res.json({ status: 'ok', database: rows[0]?.database, dbUser: rows[0]?.db_user });
      } catch (err) {
        console.error('[shipslog] health check failed:', err);
        res.status(503).json({ status: 'error', error: errorMessage(err) });
      }
    });

    // Ship's log entries — scoped to the viewer's assigned vessels. Every
    // view's rows carry every non-uuid column (plus the id); the `view`
    // query param picks a preset that decides which columns are VISIBLE
    // (the `columns` list sent to the client) and which rows qualify (Fuel
    // shows only rows carrying engine data, etc.; Full has no row filter).
    // Rows page newest-first via limit/offset so the client can load older
    // records on demand.
    app.get('/api/log-entries', async (req, res) => {
      const requested = parseInt(String(req.query.limit ?? '1000'), 10);
      const limit = Math.min(Math.max(Number.isNaN(requested) ? 1000 : requested, 1), 2000);
      const offset = Math.max(parseInt(String(req.query.offset ?? '0'), 10) || 0, 0);
      const viewKey = String(req.query.view ?? 'full').toLowerCase();
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        // Introspect the table so only existing columns are selected.
        const colResult = await appkit.lakebase.query(
          `SELECT column_name, data_type FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = 'log_entries'
           ORDER BY ordinal_position`,
        );
        const all = colResult.rows.map((r) => ({
          name: String(r.column_name),
          type: String(r.data_type),
        }));
        if (!all.some((c) => c.name === 'vessel_id')) {
          throw new Error('public.log_entries has no vessel_id column — cannot scope to your vessels');
        }
        const existing = new Set(all.map((c) => c.name));
        // Every non-uuid column always rides along in each row; views differ
        // only in which columns are visible and which rows qualify.
        const selectColumns = all.filter((c) => c.type !== 'uuid').map((c) => c.name);
        if (!selectColumns.includes('entry_datetime')) {
          throw new Error('public.log_entries has no entry_datetime column');
        }
        const preset = LOG_VIEWS[viewKey];
        let columns: string[];
        let rowFilter = '';
        if (preset) {
          columns = preset.columns.filter((c) => existing.has(c));
          if (preset.rowFilter != null) {
            rowFilter = preset.rowFilter;
          } else {
            const requireAny = preset.requireAny.filter((c) => existing.has(c));
            if (requireAny.length > 0) {
              rowFilter = ` AND (${requireAny.map((c) => `${c} IS NOT NULL`).join(' OR ')})`;
            }
          }
        } else {
          columns = selectColumns;
        }
        const { rows } = await appkit.lakebase.query(
          `SELECT id::text AS id, ${selectColumns.join(', ')} FROM public.log_entries
           WHERE vessel_id::text = ANY($1::text[])${rowFilter}
           ORDER BY entry_datetime DESC NULLS LAST
           LIMIT $2 OFFSET $3`,
          [viewer.vesselIds, limit, offset],
        );
        res.json({ columns, rows, hasMore: rows.length === limit });
      } catch (err) {
        console.error('[shipslog] failed to list log entries:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Create / update / delete log entries. The dialog posts the form as a
    // flat JSON object; each field maps to a log_entries column below. Values
    // are coerced per the column's data_type (integers, numerics, enums,
    // timestamps) and empty strings become NULL, so an untouched section
    // simply leaves its columns unchanged (NULL).
    const LOG_ENTRY_FIELDS: Record<string, string> = {
      title: 'title',
      entryDatetime: 'entry_datetime',
      latitude: 'latitude',
      longitude: 'longitude',
      engineStatus: 'engine_status',
      overdrive: 'overdrive',
      rpm: 'rpm',
      temp: 'temp',
      hours: 'hours',
      fuel: 'fuel',
      mainSail: 'main_sail',
      stormJib: 'storm_jib',
      genoa: 'genoa',
      codeZero: 'code_zero',
      tack: 'tack',
      heelAngle: 'heel_angle',
      pointOfSail: 'point_of_sail',
      stw: 'stw',
      sog: 'sog',
      heading: 'heading',
      cog: 'cog',
      depth: 'depth',
      houseBatteryLife: 'house_battery_life',
      tempCabin: 'temp_cabin',
      tempTechRoom: 'temp_tech_room',
      mileage: 'mileage',
      windSpeed: 'wind_speed',
      twd: 'true_wind_direction',
      twa: 'true_wind_angle',
      seaState: 'sea_state',
      waterTemp: 'water_temp',
      barometer: 'barometer',
      weather: 'weather',
      watermaker: 'watermaker',
      waterStarboard: 'water_starboard',
      waterPort: 'water_port',
      narrative: 'narrative',
    };

    // Builds the insert/update column/value lists from a request body. Returns
    // { error } on a bad value, else the mapped columns and coerced values.
    async function logEntryValuesFrom(
      body: Record<string, unknown>,
    ): Promise<{ columns: string[]; values: unknown[]; error?: string }> {
      const colResult = await appkit.lakebase.query(
        `SELECT c.column_name, c.data_type,
                (SELECT string_agg(e.enumlabel, ',') FROM pg_type t
                 JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.oid = a.atttypid) AS enum_labels
         FROM information_schema.columns c
         JOIN pg_attribute a ON a.attrelid = 'public.log_entries'::regclass AND a.attname = c.column_name
         WHERE c.table_schema = 'public' AND c.table_name = 'log_entries'
         ORDER BY c.ordinal_position`,
      );
      const meta = new Map(
        colResult.rows.map((r) => [
          String(r.column_name),
          {
            type: String(r.data_type),
            enums: r.enum_labels == null ? [] : String(r.enum_labels).split(','),
          },
        ]),
      );
      const columns: string[] = [];
      const values: unknown[] = [];
      for (const [field, column] of Object.entries(LOG_ENTRY_FIELDS)) {
        if (!(field in body)) continue;
        const info = meta.get(column);
        if (!info) continue;
        const raw = body[field];
        const text = typeof raw === 'string' ? raw.trim() : raw == null ? '' : String(raw);
        if (text === '') {
          columns.push(column);
          values.push(null);
          continue;
        }
        if (info.type === 'integer') {
          if (!/^-?\d+$/.test(text)) return { columns, values, error: `${column} must be a whole number.` };
          columns.push(column);
          values.push(parseInt(text, 10));
        } else if (info.type === 'numeric' || info.type === 'double precision') {
          const num = Number(text);
          if (Number.isNaN(num)) return { columns, values, error: `${column} must be a number.` };
          columns.push(column);
          values.push(num);
        } else if (info.type === 'timestamp with time zone') {
          const when = new Date(text);
          if (Number.isNaN(when.getTime())) {
            return { columns, values, error: 'Log Date/Time is not a valid timestamp.' };
          }
          columns.push(column);
          values.push(when.toISOString());
        } else if (info.enums.length > 0) {
          if (!info.enums.includes(text)) {
            return { columns, values, error: `${text} is not a valid value for ${column}.` };
          }
          columns.push(column);
          values.push(text);
        } else {
          columns.push(column);
          values.push(text);
        }
      }
      return { columns, values };
    }

    app.post('/api/log-entries', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title) {
          res.status(400).json({ error: 'Title is required.' });
          return;
        }
        // entry_datetime is NOT NULL with no default; an empty value would
        // otherwise surface as a 500 from the database instead of a clear
        // form error.
        if (typeof body.entryDatetime !== 'string' || body.entryDatetime.trim() === '') {
          res.status(400).json({ error: 'Log Date/Time is required.' });
          return;
        }
        const vesselId =
          typeof body.vesselId === 'string' && UUID_RE.test(body.vesselId)
            ? body.vesselId
            : viewer.vesselIds[0];
        if (!vesselId || !viewer.vesselIds.includes(vesselId)) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const mapped = await logEntryValuesFrom(body);
        if (mapped.error) {
          res.status(400).json({ error: mapped.error });
          return;
        }
        const userName = req.header('x-forwarded-preferred-name') ?? req.header('x-forwarded-email') ?? 'unknown';
        // The base columns are only those the client never sends: id is
        // generated here (log_entries.id has no default), while title and
        // the rest of the dialog fields ride through mapped.columns — posting
        // title twice here once duplicated the column in the INSERT.
        const columns = ['id', 'vessel_id', 'created_user', 'created_datetime', ...mapped.columns];
        const values = [randomUUID(), vesselId, userName, new Date().toISOString(), ...mapped.values];
        const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
        const { rows } = await appkit.lakebase.query(
          `INSERT INTO public.log_entries (${columns.join(', ')})
           VALUES (${placeholders}) RETURNING id::text AS id`,
          values,
        );
        res.status(201).json({ id: String(rows[0].id) });
      } catch (err) {
        console.error('[shipslog] failed to create log entry:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    app.put('/api/log-entries/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid log entry id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.log_entries WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Log entry not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title) {
          res.status(400).json({ error: 'Title is required.' });
          return;
        }
        const mapped = await logEntryValuesFrom(body);
        if (mapped.error) {
          res.status(400).json({ error: mapped.error });
          return;
        }
        const userName = req.header('x-forwarded-preferred-name') ?? req.header('x-forwarded-email') ?? 'unknown';
        const columns = [...mapped.columns, 'modified_user', 'modified_datetime'];
        const values = [...mapped.values, userName, new Date().toISOString()];
        const setClause = columns.map((column, i) => `${column} = $${i + 1}`).join(', ');
        const { rows } = await appkit.lakebase.query(
          `UPDATE public.log_entries SET ${setClause} WHERE id::text = $${columns.length + 1}
           RETURNING id::text AS id`,
          [...values, id],
        );
        res.json({ id: String(rows[0].id) });
      } catch (err) {
        console.error('[shipslog] failed to update log entry:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    app.delete('/api/log-entries/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid log entry id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.log_entries WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Log entry not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        await appkit.lakebase.query('DELETE FROM public.log_entries WHERE id::text = $1', [id]);
        res.json({ id, deleted: true });
      } catch (err) {
        console.error('[shipslog] failed to delete log entry:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Contacts — loads contacts_vw, scoped to the viewer's assigned vessels.
    // The schema and columns are discovered at runtime so the panel adapts if
    // the view changes. typeColumn is the column on the view that carries the
    // contact type (matched against the contact_types lookup table).
    app.get('/api/contacts', async (req, res) => {
      const requested = parseInt(String(req.query.limit ?? '200'), 10);
      const limit = Math.min(Math.max(Number.isNaN(requested) ? 200 : requested, 1), 500);
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const found = await appkit.lakebase.query(
          `SELECT table_schema FROM information_schema.tables
           WHERE table_name = 'contacts_vw'
           ORDER BY CASE WHEN table_schema = 'public' THEN 0 ELSE 1 END, table_schema`,
        );
        if (found.rows.length === 0) {
          res.status(404).json({ error: 'contacts_vw was not found in the database.' });
          return;
        }
        const schema = String(found.rows[0].table_schema);
        const colResult = await appkit.lakebase.query(
          `SELECT column_name FROM information_schema.columns
           WHERE table_schema = $1 AND table_name = 'contacts_vw'
           ORDER BY ordinal_position`,
          [schema],
        );
        const columns = colResult.rows.map((r) => String(r.column_name));
        if (!columns.includes('vessel_id')) {
          throw new Error('contacts_vw has no vessel_id column — cannot scope to your vessels');
        }
        const typeColumn = pickColumn(
          columns,
          ['contact_type_id', 'contact_type', 'contact_type_name', 'type_id', 'type'],
          /type/i,
        );
        const { rows } = await appkit.lakebase.query(
          `SELECT * FROM ${schema}.contacts_vw
           WHERE vessel_id::text = ANY($2::text[]) LIMIT $1`,
          [limit, viewer.vesselIds],
        );
        res.json({ schema, columns, rows, typeColumn });
      } catch (err) {
        console.error('[shipslog] failed to list contacts:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Create a contact — inserts into public.contacts (the table behind
    // contacts_vw), scoped to the viewer's vessels. Read-only fields default
    // server-side: id from the client-supplied uid (falling back to the
    // table's uuid_generate_v4() default), created_by/updated_by from the
    // authenticated user, created_at/updated_at from the table's now()
    // defaults.
    app.post('/api/contacts', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const str = (key: string) => {
          const value = body[key];
          return typeof value === 'string' ? value.trim() : '';
        };
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        const name = str('name');
        const contactTypeId = str('contactTypeId');
        if (!name) {
          res.status(400).json({ error: 'Name is required.' });
          return;
        }
        if (!UUID_RE.test(contactTypeId)) {
          res.status(400).json({ error: 'A contact type is required.' });
          return;
        }
        const vesselId = UUID_RE.test(str('vesselId')) ? str('vesselId') : viewer.vesselIds[0];
        if (!vesselId || !viewer.vesselIds.includes(vesselId)) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const typeCheck = await appkit.lakebase.query(
          'SELECT 1 FROM public.contact_types WHERE id::text = $1',
          [contactTypeId],
        );
        if (typeCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown contact type.' });
          return;
        }
        const latitude = str('latitude');
        const longitude = str('longitude');
        if ((latitude !== '' && Number.isNaN(Number(latitude))) || (longitude !== '' && Number.isNaN(Number(longitude)))) {
          res.status(400).json({ error: 'Latitude and longitude must be numbers.' });
          return;
        }
        const userName = req.header('x-forwarded-preferred-name') ?? req.header('x-forwarded-email') ?? 'unknown';
        const columns = [
          'vessel_id',
          'contact_type_id',
          'name',
          'address',
          'city',
          'state',
          'zip',
          'office_phone',
          'mobile_phone',
          'email',
          'vhf',
          'notes',
          'latitude',
          'longitude',
          'created_by',
          'updated_by',
        ];
        const values: unknown[] = [
          vesselId,
          contactTypeId,
          name,
          str('address'),
          str('city'),
          str('state'),
          str('zip'),
          str('officePhone'),
          str('mobilePhone'),
          str('email'),
          str('vhf'),
          str('notes'),
          latitude === '' ? null : Number(latitude),
          longitude === '' ? null : Number(longitude),
          userName,
          userName,
        ];
        const id = str('id');
        if (UUID_RE.test(id)) {
          columns.unshift('id');
          values.unshift(id);
        }
        const placeholders = columns.map((_, i) => `$${i + 1}`).join(', ');
        const { rows } = await appkit.lakebase.query(
          `INSERT INTO public.contacts (${columns.join(', ')})
           VALUES (${placeholders}) RETURNING id, created_at, updated_at`,
          values,
        );
        res.status(201).json({
          id: String(rows[0].id),
          createdAt: rows[0].created_at,
          updatedAt: rows[0].updated_at,
        });
      } catch (err) {
        console.error('[shipslog] failed to create contact:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Update a contact — edits the row in public.contacts behind contacts_vw.
    // The contact must exist and belong to one of the viewer's vessels; the
    // vessel assignment itself is not editable. created_* columns are left
    // untouched; updated_by/updated_at reflect this edit.
    app.put('/api/contacts/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid contact id is required.' });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const str = (key: string) => {
          const value = body[key];
          return typeof value === 'string' ? value.trim() : '';
        };
        const name = str('name');
        const contactTypeId = str('contactTypeId');
        if (!name) {
          res.status(400).json({ error: 'Name is required.' });
          return;
        }
        if (!UUID_RE.test(contactTypeId)) {
          res.status(400).json({ error: 'A contact type is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.contacts WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Contact not found.' });
          return;
        }
        const vesselId = String(existing.rows[0].vessel_id);
        if (!viewer.vesselIds.includes(vesselId)) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const typeCheck = await appkit.lakebase.query(
          'SELECT 1 FROM public.contact_types WHERE id::text = $1',
          [contactTypeId],
        );
        if (typeCheck.rows.length === 0) {
          res.status(400).json({ error: 'Unknown contact type.' });
          return;
        }
        const latitude = str('latitude');
        const longitude = str('longitude');
        if ((latitude !== '' && Number.isNaN(Number(latitude))) || (longitude !== '' && Number.isNaN(Number(longitude)))) {
          res.status(400).json({ error: 'Latitude and longitude must be numbers.' });
          return;
        }
        const userName = req.header('x-forwarded-preferred-name') ?? req.header('x-forwarded-email') ?? 'unknown';
        const columns = [
          'contact_type_id',
          'name',
          'address',
          'city',
          'state',
          'zip',
          'office_phone',
          'mobile_phone',
          'email',
          'vhf',
          'notes',
          'latitude',
          'longitude',
          'updated_by',
        ];
        const values: unknown[] = [
          contactTypeId,
          name,
          str('address'),
          str('city'),
          str('state'),
          str('zip'),
          str('officePhone'),
          str('mobilePhone'),
          str('email'),
          str('vhf'),
          str('notes'),
          latitude === '' ? null : Number(latitude),
          longitude === '' ? null : Number(longitude),
          userName,
        ];
        const setClause = columns.map((column, i) => `${column} = $${i + 1}`).join(', ');
        const { rows } = await appkit.lakebase.query(
          `UPDATE public.contacts SET ${setClause}, updated_at = now()
           WHERE id::text = $${columns.length + 1}
           RETURNING id, updated_at`,
          [...values, id],
        );
        res.json({ id: String(rows[0].id), updatedAt: rows[0].updated_at });
      } catch (err) {
        console.error('[shipslog] failed to update contact:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Delete a contact — removes the row from public.contacts (the table
    // behind contacts_vw). The contact must exist and belong to one of the
    // viewer's vessels; otherwise it is not touched.
    app.delete('/api/contacts/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid contact id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.contacts WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Contact not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        await appkit.lakebase.query('DELETE FROM public.contacts WHERE id::text = $1', [id]);
        res.json({ id, deleted: true });
      } catch (err) {
        console.error('[shipslog] failed to delete contact:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // --- Maintenance log ---------------------------------------------------

    // Maintenance entries — one row per entry×component pair from
    // maintenance_vw, scoped to the viewer's vessels via maintenance_entries
    // (the view itself has no vessel_id). Audit fields are joined through when
    // those columns exist on maintenance_entries.
    app.get('/api/maintenance', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const audit = await maintenanceAuditColumns(appkit);
        const auditSelect = audit.map((c) => `e.${c}`).join(', ');
        const { rows } = await appkit.lakebase.query(
          `SELECT vw.id::text AS id, vw.name, vw.date, vw.notes,
                  vw.contact_name, vw.contact_id::text AS contact_id,
                  vw.component_id_list${auditSelect ? `, ${auditSelect}` : ''}
           FROM public.maintenance_vw vw
           JOIN public.maintenance_entries e ON e.id = vw.id
           WHERE e.vessel_id::text = ANY($1::text[])`,
          [viewer.vesselIds],
        );
        res.json({ rows });
      } catch (err) {
        console.error('[shipslog] failed to list maintenance entries:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Maintenance components — filter dropdown list.
    app.get('/api/maintenance/components', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const { rows } = await appkit.lakebase.query(
          'SELECT id::text AS id, name FROM public.maintenance_components ORDER BY name',
        );
        res.json({ items: rows.map((r) => ({ id: String(r.id), label: String(r.name) })) });
      } catch (err) {
        console.error('[shipslog] failed to list maintenance components:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Maintenance vendors — contacts flagged is_maintenance_vendor in
    // contacts_vw, scoped to the viewer's vessels (the "Svc By" dropdown).
    app.get('/api/maintenance/vendors', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const columns = await columnsOf(appkit, 'public', 'contacts_vw');
        if (!columns.includes('is_maintenance_vendor')) {
          res.json({ items: [] });
          return;
        }
        const { rows } = await appkit.lakebase.query(
          `SELECT id::text AS id, name FROM public.contacts_vw
           WHERE is_maintenance_vendor = true AND vessel_id::text = ANY($1::text[])
           ORDER BY name`,
          [viewer.vesselIds],
        );
        res.json({ items: rows.map((r) => ({ id: String(r.id), label: String(r.name) })) });
      } catch (err) {
        console.error('[shipslog] failed to list maintenance vendors:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Validates the shared maintenance payload fields; returns an error
    // message or null on the error field.
    async function validateMaintenancePayload(
      viewer: Viewer,
      body: Record<string, unknown>,
    ): Promise<{ error: string | null; name: string; date: string; contactId: string; componentIds: string[]; notes: string }> {
      const str = (key: string) => {
        const value = body[key];
        return typeof value === 'string' ? value.trim() : '';
      };
      const name = str('name');
      if (!name) return { error: 'Name is required.', name, date: '', contactId: '', componentIds: [], notes: '' };
      const date = str('date');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return { error: 'A valid date (YYYY-MM-DD) is required.', name, date, contactId: '', componentIds: [], notes: '' };
      }
      const contactId = UUID_RE.test(str('contactId')) ? str('contactId') : '';
      if (contactId) {
        const contactCheck = await appkit.lakebase.query(
          `SELECT 1 FROM public.contacts_vw
           WHERE id::text = $1 AND is_maintenance_vendor = true AND vessel_id::text = ANY($2::text[])`,
          [contactId, viewer.vesselIds],
        );
        if (contactCheck.rows.length === 0) {
          return { error: 'Svc By must be a maintenance vendor contact.', name, date, contactId, componentIds: [], notes: '' };
        }
      }
      const componentIds = Array.isArray(body.componentIds)
        ? (body.componentIds as unknown[]).filter(
            (v): v is string => typeof v === 'string' && UUID_RE.test(v),
          )
        : [];
      if (componentIds.length > 0) {
        const compCheck = await appkit.lakebase.query(
          'SELECT id::text AS id FROM public.maintenance_components WHERE id::text = ANY($1::text[])',
          [componentIds],
        );
        if (compCheck.rows.length !== componentIds.length) {
          return { error: 'Unknown component selected.', name, date, contactId, componentIds: [], notes: '' };
        }
      }
      return { error: null, name, date, contactId, componentIds, notes: str('notes') };
    }

    // Create a maintenance entry — inserts into maintenance_entries and links
    // its components in maintenance_entry_components. id comes from the
    // client-supplied uid; created/updated audit fields are set server-side
    // when those columns exist.
    app.post('/api/maintenance/entries', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const payload = await validateMaintenancePayload(viewer, body);
        if (payload.error) {
          res.status(400).json({ error: payload.error });
          return;
        }
        const vesselIdRaw = typeof body.vesselId === 'string' ? body.vesselId.trim() : '';
        const vesselId = UUID_RE.test(vesselIdRaw) ? vesselIdRaw : viewer.vesselIds[0];
        if (!vesselId || !viewer.vesselIds.includes(vesselId)) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const userName = req.header('x-forwarded-preferred-name') ?? req.header('x-forwarded-email') ?? 'unknown';
        const audit = await maintenanceAuditColumns(appkit);
        const id = typeof body.id === 'string' && UUID_RE.test(body.id.trim()) ? body.id.trim() : null;
        const pairs: { col: string; val?: unknown; sql?: string }[] = [
          { col: 'vessel_id', val: vesselId },
          { col: 'name', val: payload.name },
          { col: 'date', val: payload.date },
          { col: 'contact_id', val: payload.contactId || null },
          { col: 'notes', val: payload.notes || null },
        ];
        if (id) pairs.unshift({ col: 'id', val: id });
        if (audit.includes('created_by')) pairs.push({ col: 'created_by', val: userName });
        if (audit.includes('created_at')) pairs.push({ col: 'created_at', sql: 'now()' });
        if (audit.includes('updated_by')) pairs.push({ col: 'updated_by', val: userName });
        if (audit.includes('updated_at')) pairs.push({ col: 'updated_at', sql: 'now()' });
        let param = 0;
        const cols = pairs.map((p) => p.col);
        const placeholders = pairs.map((p) => (p.sql != null ? p.sql : `$${++param}`));
        const params = pairs.filter((p) => p.sql == null).map((p) => p.val);
        const inserted = await appkit.lakebase.query(
          `INSERT INTO public.maintenance_entries (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id::text AS id`,
          params,
        );
        const entryId = String(inserted.rows[0].id);
        if (payload.componentIds.length > 0) {
          await appkit.lakebase.query(
            `INSERT INTO public.maintenance_entry_components (maintenance_entry_id, component_id)
             SELECT $1::uuid, unnest($2::uuid[])`,
            [entryId, payload.componentIds],
          );
        }
        res.status(201).json({ id: entryId });
      } catch (err) {
        console.error('[shipslog] failed to create maintenance entry:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Update a maintenance entry — edits maintenance_entries (the entry must
    // belong to one of the viewer's vessels) and replaces its component links.
    app.put('/api/maintenance/entries/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid maintenance entry id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.maintenance_entries WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Maintenance entry not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const payload = await validateMaintenancePayload(viewer, (req.body ?? {}) as Record<string, unknown>);
        if (payload.error) {
          res.status(400).json({ error: payload.error });
          return;
        }
        const userName = req.header('x-forwarded-preferred-name') ?? req.header('x-forwarded-email') ?? 'unknown';
        const audit = await maintenanceAuditColumns(appkit);
        const setPairs: { col: string; val?: unknown; sql?: string }[] = [
          { col: 'name', val: payload.name },
          { col: 'date', val: payload.date },
          { col: 'contact_id', val: payload.contactId || null },
          { col: 'notes', val: payload.notes || null },
        ];
        if (audit.includes('updated_by')) setPairs.push({ col: 'updated_by', val: userName });
        if (audit.includes('updated_at')) setPairs.push({ col: 'updated_at', sql: 'now()' });
        let param = 0;
        const setClause = setPairs
          .map((p) => `${p.col} = ${p.sql != null ? p.sql : `$${++param}`}`)
          .join(', ');
        const params = setPairs.filter((p) => p.sql == null).map((p) => p.val);
        params.push(id);
        await appkit.lakebase.query(
          `UPDATE public.maintenance_entries SET ${setClause} WHERE id::text = $${param + 1}`,
          params,
        );
        await appkit.lakebase.query(
          'DELETE FROM public.maintenance_entry_components WHERE maintenance_entry_id::text = $1',
          [id],
        );
        if (payload.componentIds.length > 0) {
          await appkit.lakebase.query(
            `INSERT INTO public.maintenance_entry_components (maintenance_entry_id, component_id)
             SELECT $1::uuid, unnest($2::uuid[])`,
            [id, payload.componentIds],
          );
        }
        res.json({ id, updated: true });
      } catch (err) {
        console.error('[shipslog] failed to update maintenance entry:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Delete a maintenance entry — removes its component links and then the
    // entry itself, after verifying it belongs to one of the viewer's vessels.
    app.delete('/api/maintenance/entries/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid maintenance entry id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.maintenance_entries WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Maintenance entry not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        await appkit.lakebase.query(
          'DELETE FROM public.maintenance_entry_components WHERE maintenance_entry_id::text = $1',
          [id],
        );
        await appkit.lakebase.query('DELETE FROM public.maintenance_entries WHERE id::text = $1', [id]);
        res.json({ id, deleted: true });
      } catch (err) {
        console.error('[shipslog] failed to delete maintenance entry:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // --- Inventory -----------------------------------------------------------

    // Inventory items — parts with quantities and rich-text details (HTML
    // stored in details), scoped to the viewer's vessels.
    app.get('/api/inventory', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        // min_required_before_cruise rides along only where it exists, so
        // branches predating the column still serve the page (no highlight).
        const columns = await columnsOf(appkit, 'public', 'inventory');
        const hasMinimum = columns.includes('min_required_before_cruise');
        const { rows } = await appkit.lakebase.query(
          `SELECT id::text AS id, part, quantity, details${
            hasMinimum ? ', min_required_before_cruise' : ''
          }
           FROM public.inventory
           WHERE vessel_id::text = ANY($1::text[])
           ORDER BY part`,
          [viewer.vesselIds],
        );
        res.json({ rows });
      } catch (err) {
        console.error('[shipslog] failed to list inventory:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Validates the shared inventory payload fields; returns an error
    // message or null on the error field.
    function validateInventoryPayload(body: Record<string, unknown>): {
      error: string | null;
      part: string;
      quantity: number;
      minimumRequired: number;
      details: string | null;
    } {
      const part = typeof body.part === 'string' ? body.part.trim() : '';
      if (!part) {
        return { error: 'Part is required.', part, quantity: 0, minimumRequired: 0, details: null };
      }
      const rawQuantity = body.quantity;
      let quantity = 0;
      if (rawQuantity != null && rawQuantity !== '') {
        const parsed = Number(rawQuantity);
        if (!Number.isInteger(parsed) || parsed < 0) {
          return {
            error: 'Quantity must be a whole number of at least 0.',
            part,
            quantity: 0,
            minimumRequired: 0,
            details: null,
          };
        }
        quantity = parsed;
      }
      // Cruise minimum: 0 means "none required". The column is NOT NULL, so an
      // absent value lands as 0 rather than null.
      const rawMinimum = body.minimumRequired;
      let minimumRequired = 0;
      if (rawMinimum != null && rawMinimum !== '') {
        const parsedMinimum = Number(rawMinimum);
        if (!Number.isInteger(parsedMinimum) || parsedMinimum < 0) {
          return {
            error: 'Minimum required for cruise must be a whole number of at least 0.',
            part,
            quantity: 0,
            minimumRequired: 0,
            details: null,
          };
        }
        minimumRequired = parsedMinimum;
      }
      const details =
        typeof body.details === 'string' && body.details.trim() !== '' ? body.details : null;
      return { error: null, part, quantity, minimumRequired, details };
    }

    // Create an inventory item — the id column has a uuid_generate_v4()
    // default; a client-supplied uid is used when present.
    app.post('/api/inventory', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const body = (req.body ?? {}) as Record<string, unknown>;
        const payload = validateInventoryPayload(body);
        if (payload.error) {
          res.status(400).json({ error: payload.error });
          return;
        }
        const vesselIdRaw = typeof body.vesselId === 'string' ? body.vesselId.trim() : '';
        const vesselId = UUID_RE.test(vesselIdRaw) ? vesselIdRaw : viewer.vesselIds[0];
        if (!vesselId || !viewer.vesselIds.includes(vesselId)) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const id = typeof body.id === 'string' && UUID_RE.test(body.id.trim()) ? body.id.trim() : null;
        // The cruise-minimum column is only written where it exists, so this
        // route keeps working on branches predating it.
        const inventoryColumns = await columnsOf(appkit, 'public', 'inventory');
        const hasMinimum = inventoryColumns.includes('min_required_before_cruise');
        const dataColumns = [
          'part',
          'quantity',
          ...(hasMinimum ? ['min_required_before_cruise'] : []),
          'details',
        ];
        const dataValues = [
          payload.part,
          payload.quantity,
          ...(hasMinimum ? [payload.minimumRequired] : []),
          payload.details,
        ];
        const inserted = id
          ? await appkit.lakebase.query(
              `INSERT INTO public.inventory (id, vessel_id, ${dataColumns.join(', ')})
               VALUES ($1, $2, ${dataColumns.map((_, i) => `$${i + 3}`).join(', ')})
               RETURNING id::text AS id`,
              [id, vesselId, ...dataValues],
            )
          : await appkit.lakebase.query(
              `INSERT INTO public.inventory (vessel_id, ${dataColumns.join(', ')})
               VALUES ($1, ${dataColumns.map((_, i) => `$${i + 2}`).join(', ')})
               RETURNING id::text AS id`,
              [vesselId, ...dataValues],
            );
        res.status(201).json({ id: String(inserted.rows[0].id) });
      } catch (err) {
        console.error('[shipslog] failed to create inventory item:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Update an inventory item — the item must belong to one of the viewer's
    // vessels.
    app.put('/api/inventory/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid inventory item id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.inventory WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Inventory item not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        const payload = validateInventoryPayload((req.body ?? {}) as Record<string, unknown>);
        if (payload.error) {
          res.status(400).json({ error: payload.error });
          return;
        }
        // The cruise-minimum column is only written where it exists, so this
        // route keeps working on branches predating it.
        const inventoryColumns = await columnsOf(appkit, 'public', 'inventory');
        const hasMinimum = inventoryColumns.includes('min_required_before_cruise');
        const setClause = hasMinimum
          ? 'part = $1, quantity = $2, min_required_before_cruise = $3, details = $4'
          : 'part = $1, quantity = $2, details = $3';
        const values = hasMinimum
          ? [payload.part, payload.quantity, payload.minimumRequired, payload.details, id]
          : [payload.part, payload.quantity, payload.details, id];
        await appkit.lakebase.query(
          `UPDATE public.inventory SET ${setClause} WHERE id::text = $${values.length}`,
          values,
        );
        res.json({ id, updated: true });
      } catch (err) {
        console.error('[shipslog] failed to update inventory item:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Nudge an item's quantity by a single step (delta 1 or -1), floored at
    // zero — backs the up/down arrows on each inventory grid row.
    app.put('/api/inventory/:id/quantity', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid inventory item id is required.' });
          return;
        }
        const body = (req.body ?? {}) as Record<string, unknown>;
        const delta = Number(body.delta);
        if (delta !== 1 && delta !== -1) {
          res.status(400).json({ error: 'delta must be 1 or -1.' });
          return;
        }
        const updated = await appkit.lakebase.query(
          `UPDATE public.inventory SET quantity = GREATEST(quantity + $2::int, 0)
           WHERE id::text = $1 AND vessel_id::text = ANY($3::text[])
           RETURNING quantity`,
          [id, delta, viewer.vesselIds],
        );
        if (updated.rows.length === 0) {
          const existing = await appkit.lakebase.query(
            'SELECT vessel_id::text AS vessel_id FROM public.inventory WHERE id::text = $1',
            [id],
          );
          if (existing.rows.length === 0) {
            res.status(404).json({ error: 'Inventory item not found.' });
          } else {
            res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          }
          return;
        }
        res.json({ id, quantity: Number(updated.rows[0].quantity) });
      } catch (err) {
        console.error('[shipslog] failed to adjust inventory quantity:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Delete an inventory item, after verifying it belongs to one of the
    // viewer's vessels.
    app.delete('/api/inventory/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = String(req.params.id ?? '');
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid inventory item id is required.' });
          return;
        }
        const existing = await appkit.lakebase.query(
          'SELECT vessel_id::text AS vessel_id FROM public.inventory WHERE id::text = $1',
          [id],
        );
        if (existing.rows.length === 0) {
          res.status(404).json({ error: 'Inventory item not found.' });
          return;
        }
        if (!viewer.vesselIds.includes(String(existing.rows[0].vessel_id))) {
          res.status(403).json({ error: 'Vessel is not assigned to your user.' });
          return;
        }
        await appkit.lakebase.query('DELETE FROM public.inventory WHERE id::text = $1', [id]);
        res.json({ id, deleted: true });
      } catch (err) {
        console.error('[shipslog] failed to delete inventory item:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Real-time tracking — embed_title and embed_url on the viewer's vessel
    // drive the tracking page's title and full-size iframe.
    app.get('/api/tracking', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const { rows } = await appkit.lakebase.query(
          `SELECT embed_title, embed_url FROM public.vessels
           WHERE id::text = ANY($1::text[]) AND embed_url IS NOT NULL
           LIMIT 1`,
          [viewer.vesselIds],
        );
        const row = rows[0];
        res.json({
          title: row == null || row.embed_title == null ? null : String(row.embed_title),
          url: row == null ? null : String(row.embed_url),
        });
      } catch (err) {
        console.error('[shipslog] failed to load tracking embed:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Documents — an index grouped by document type; the type's description
    // is the section heading and each entry links out to its url.
    app.get('/api/documents', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const types = await appkit.lakebase.query(
          `SELECT id::text AS id, description, order_num
           FROM public.document_types
           ORDER BY order_num, description`,
        );
        const docs = await appkit.lakebase.query(
          `SELECT id::text AS id, document_type_id::text AS document_type_id, title, url
           FROM public.documents
           WHERE vessel_id::text = ANY($1::text[])
           ORDER BY title`,
          [viewer.vesselIds],
        );
        const sections = types.rows.map((type) => ({
          id: String(type.id),
          title: type.description == null ? 'Unnamed' : String(type.description),
          documents: docs.rows
            .filter((doc) => String(doc.document_type_id) === String(type.id))
            .map((doc) => ({
              id: String(doc.id),
              title: String(doc.title),
              url: String(doc.url),
            })),
        }));
        // Documents with no type (or a type missing from document_types)
        // still surface, under a trailing "Other" section.
        const unassigned = docs.rows.filter(
          (doc) =>
            doc.document_type_id == null ||
            !types.rows.some((type) => String(type.id) === String(doc.document_type_id)),
        );
        if (unassigned.length > 0) {
          sections.push({
            id: 'other',
            title: 'Other',
            documents: unassigned.map((doc) => ({
              id: String(doc.id),
              title: String(doc.title),
              url: String(doc.url),
            })),
          });
        }
        res.json({ sections });
      } catch (err) {
        console.error('[shipslog] failed to list documents:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Upload a new document. The body is the raw file bytes
    // (application/octet-stream); title, filename and type ride along in the
    // query string. The file is stored in the app's documents UC volume via
    // the AppKit files plugin, and the row's url points at the plugin's
    // sandboxed inline-serving route so the document name stays clickable.
    app.post('/api/documents/upload', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const title = typeof req.query.title === 'string' ? req.query.title.trim() : '';
        const filename = typeof req.query.filename === 'string' ? req.query.filename : '';
        const typeId = typeof req.query.type === 'string' ? req.query.type : '';
        if (title === '') {
          res.status(400).json({ error: 'A title is required.' });
          return;
        }
        if (title.length > 500) {
          res.status(400).json({ error: 'Title must be at most 500 characters.' });
          return;
        }
        if (!UUID_RE.test(typeId)) {
          res.status(400).json({ error: 'A valid document type is required.' });
          return;
        }
        const safeBase = sanitizedFileName(filename);
        if (safeBase == null) {
          res.status(400).json({ error: 'A valid file name is required.' });
          return;
        }
        const buffer = await readRawBody(req);
        if (buffer.byteLength === 0) {
          res.status(400).json({ error: 'The uploaded file is empty.' });
          return;
        }
        if (buffer.byteLength > 200_000_000) {
          res.status(413).json({ error: 'Files must be 200 MB or smaller.' });
          return;
        }
        // Validate the type before writing anything to the volume.
        const typeRows = await appkit.lakebase.query(
          `SELECT id::text AS id FROM public.document_types WHERE id = $1::uuid LIMIT 1`,
          [typeId],
        );
        if (typeRows.rows.length === 0) {
          res.status(400).json({ error: 'Unknown document type.' });
          return;
        }
        const id = randomUUID();
        const storedName = `${id}-${safeBase}`;
        const url = `/api/files/files/raw?path=${encodeURIComponent(storedName)}`;
        await appkit.files('files').upload(storedName, buffer, { overwrite: false });
        await appkit.lakebase.query(
          `INSERT INTO public.documents (id, vessel_id, document_type_id, title, url)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)`,
          [id, viewer.vesselIds[0], typeId, title, url],
        );
        res.status(201).json({ document: { id, title, url } });
      } catch (err) {
        console.error('[shipslog] failed to upload document:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Delete a document. Uploaded files (url pointing at the app's files
    // route) also have their volume file removed; external links only lose
    // their index row. The volume delete is best-effort so the row always
    // goes away when the user asks for it.
    app.delete('/api/documents/:id', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = req.params.id;
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid document id is required.' });
          return;
        }
        const found = await appkit.lakebase.query(
          `SELECT id::text AS id, title, url FROM public.documents
           WHERE id = $1::uuid AND vessel_id::text = ANY($2::text[]) LIMIT 1`,
          [id, viewer.vesselIds],
        );
        if (found.rows.length === 0) {
          res.status(404).json({ error: 'Document not found.' });
          return;
        }
        const row = found.rows[0];
        const storedName = storedFileFromUrl(String(row.url));
        if (storedName != null) {
          try {
            await appkit.files('files').delete(storedName);
          } catch (fileErr) {
            console.error('[shipslog] failed to delete volume file:', fileErr);
          }
        }
        await appkit.lakebase.query(`DELETE FROM public.documents WHERE id = $1::uuid`, [id]);
        res.json({ success: true });
      } catch (err) {
        console.error('[shipslog] failed to delete document:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Replace a document's underlying file (uploaded documents only). The
    // row — title and type — stays; the new file is stored under a fresh
    // name, the url is updated, and the old volume file is removed
    // best-effort.
    app.put('/api/documents/:id/file', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const id = req.params.id;
        if (!UUID_RE.test(id)) {
          res.status(400).json({ error: 'A valid document id is required.' });
          return;
        }
        const filename = typeof req.query.filename === 'string' ? req.query.filename : '';
        const safeBase = sanitizedFileName(filename);
        if (safeBase == null) {
          res.status(400).json({ error: 'A valid file name is required.' });
          return;
        }
        const found = await appkit.lakebase.query(
          `SELECT id::text AS id, url FROM public.documents
           WHERE id = $1::uuid AND vessel_id::text = ANY($2::text[]) LIMIT 1`,
          [id, viewer.vesselIds],
        );
        if (found.rows.length === 0) {
          res.status(404).json({ error: 'Document not found.' });
          return;
        }
        const oldStoredName = storedFileFromUrl(String(found.rows[0].url));
        if (oldStoredName == null) {
          res.status(400).json({
            error: 'Only documents uploaded through this app can have their file replaced.',
          });
          return;
        }
        const buffer = await readRawBody(req);
        if (buffer.byteLength === 0) {
          res.status(400).json({ error: 'The uploaded file is empty.' });
          return;
        }
        if (buffer.byteLength > 200_000_000) {
          res.status(413).json({ error: 'Files must be 200 MB or smaller.' });
          return;
        }
        const storedName = `${randomUUID()}-${safeBase}`;
        const url = `${APP_FILES_URL_PREFIX}${encodeURIComponent(storedName)}`;
        await appkit.files('files').upload(storedName, buffer, { overwrite: false });
        await appkit.lakebase.query(
          `UPDATE public.documents SET url = $2 WHERE id = $1::uuid`,
          [id, url],
        );
        try {
          await appkit.files('files').delete(oldStoredName);
        } catch (fileErr) {
          console.error('[shipslog] failed to remove replaced volume file:', fileErr);
        }
        res.json({ success: true, url });
      } catch (err) {
        console.error('[shipslog] failed to replace document file:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });

    // Contact types — lookup list for the Contacts panel type filter, from
    // the contact_types table (vessel-scoped when it carries a vessel_id).
    app.get('/api/contact-types', async (req, res) => {
      try {
        const viewer = await requireViewer(appkit, req, res);
        if (!viewer) return;
        const found = await appkit.lakebase.query(
          `SELECT table_schema FROM information_schema.tables
           WHERE table_name = 'contact_types'
           ORDER BY CASE WHEN table_schema = 'public' THEN 0 ELSE 1 END, table_schema`,
        );
        if (found.rows.length === 0) {
          res.status(404).json({ error: 'contact_types table not found in the database.' });
          return;
        }
        const schema = String(found.rows[0].table_schema);
        const columns = await columnsOf(appkit, schema, 'contact_types');
        const idColumn = pickColumn(columns, ['id', 'contact_type_id', 'type_id'], /(^|_)id$/i);
        const labelColumn = pickColumn(
          columns,
          ['name', 'type_name', 'type', 'label', 'title'],
          /name|type|label|title|description/i,
        );
        if (!idColumn) throw new Error('contact_types table has no id-like column');
        const label = labelColumn ?? idColumn;
        const vesselFilter = columns.includes('vessel_id')
          ? ' WHERE vessel_id::text = ANY($1::text[])'
          : '';
        const { rows } = await appkit.lakebase.query(
          `SELECT ${idColumn} AS id, ${label} AS label
           FROM ${schema}.contact_types${vesselFilter} ORDER BY 2`,
          vesselFilter ? [viewer.vesselIds] : [],
        );
        res.json({ items: rows.map((r) => ({ id: String(r.id), label: String(r.label) })) });
      } catch (err) {
        console.error('[shipslog] failed to list contact types:', err);
        res.status(500).json({ error: errorMessage(err) });
      }
    });
  });
}
