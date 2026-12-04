import { all, one, run, transaction } from './db.ts';
import type { DB } from './db.ts';
import { addDays, addMinutes, formatDate, formatTime, mondayOf } from '../shared/time.ts';
import type { Entry, Routine, WeekView } from '../shared/types.ts';

export class HttpError extends Error {
  status: 400 | 401 | 403 | 404;
  constructor(status: 400 | 401 | 403 | 404, message: string) {
    super(message);
    this.status = status;
  }
}

type Row = Record<string, string | number | null>;

/** Checks that a request body is an object with only allowed keys and plain values. */
function pick(body: unknown, allowed: readonly string[]): Row {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'Body must be a JSON object');
  }
  for (const [key, value] of Object.entries(body)) {
    if (!allowed.includes(key)) throw new HttpError(400, `Unknown or read-only field: ${key}`);
    if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
      throw new HttpError(400, `Field ${key} must be a string, a number or null`);
    }
  }
  return body as Row;
}

/** INSERT ... RETURNING *. Column names come from an allowlist, never straight from the request. */
function insert<T>(db: DB, table: string, row: Row): T {
  const cols = Object.keys(row);
  if (cols.length === 0) throw new HttpError(400, 'Body is empty');
  const sql = `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${cols.map((c) => `:${c}`).join(', ')}) RETURNING *`;
  return one<T>(db, sql, row)!;
}

// Weeks

/**
 * Rule 1: the first read of a week copies every routine into it, from now on.
 * Past days get no copies, so browsing an old week never fills Overdue with routine tasks.
 */
function fillWeek(db: DB, monday: string, now: string): void {
  // ponytail: a GET request writes here on a week's first read. Fine for one user; a nightly job is the upgrade path.
  if (one(db, 'SELECT 1 FROM filled_weeks WHERE monday = ?', [monday])) return;
  transaction(db, () => {
    for (const routine of all<Routine>(db, 'SELECT * FROM routines')) insertCopies(db, routine, monday, now);
    run(db, 'INSERT INTO filled_weeks (monday) VALUES (?)', [monday]);
  });
}

/**
 * Adds a routine's copies to one week, skipping days that start before `from`.
 * A habit has no time, so its copy has no start, remembers its day, and counts from the start of today.
 */
function insertCopies(db: DB, routine: Routine, monday: string, from: string): void {
  for (let i = 0; i < 7; i++) {
    if (routine.days[i] === '.') continue;
    const day = addDays(monday, i);
    const start = routine.at === null ? null : `${day}T${routine.at}`;
    if (start === null ? day < from.slice(0, 10) : start < from) continue;
    // After an edit, a day keeps the copy it has, whether ticked, thrown away or already past
    if (one(db, 'SELECT 1 FROM entries WHERE routine_id = ? AND coalesce(day, substr(start, 1, 10)) = ?', [routine.id, day])) continue;
    run(db, 'INSERT INTO entries (kind, title, start, duration, routine_id, day) VALUES (?, ?, ?, ?, ?, ?)', [
      routine.kind, routine.title, start, routine.duration, routine.id, start === null ? day : null,
    ]);
  }
}

export function getWeek(db: DB, monday: string, now: string): WeekView {
  const today = now.slice(0, 10);
  const sunday = addDays(monday, 6);
  fillWeek(db, monday, now);
  fillWeek(db, mondayOf(now), now); // the habits list always needs this week's copies, whichever week is shown
  return {
    monday,
    entries: all<Entry>(
      db,
      "SELECT * FROM entries WHERE start >= ? AND start < ? AND status <> 'cancelled' ORDER BY start",
      [monday, addDays(monday, 7)],
    ),
    inbox: all<Entry>(db, "SELECT * FROM entries WHERE kind = 'task' AND status = 'open' AND start IS NULL AND day IS NULL ORDER BY id"),
    // Open, unplaced habit copies from this Monday to the end of the shown week, or to today for a past week.
    // A copy from before today stays only while its habit carries over, and never past its own week.
    habits: all<Entry>(
      db,
      `SELECT entries.* FROM entries JOIN routines ON routines.id = entries.routine_id
       WHERE entries.status = 'open' AND entries.start IS NULL AND entries.day BETWEEN ? AND ?
         AND (entries.day >= ? OR routines.carry = 1)
       ORDER BY entries.day, entries.id`,
      [mondayOf(now), sunday > today ? sunday : today, today],
    ),
    // Day tasks: a day but no time yet. Ones from before today are overdue instead.
    dayTasks: all<Entry>(
      db,
      `SELECT * FROM entries
       WHERE kind = 'task' AND status = 'open' AND start IS NULL AND routine_id IS NULL AND day >= ? AND day >= ? AND day <= ?
       ORDER BY day, id`,
      [today, monday, sunday],
    ),
    unfinished: all<Entry>(
      db,
      `SELECT * FROM entries
       WHERE kind = 'task' AND status = 'open' AND (
         (start IS NOT NULL AND strftime('%Y-%m-%dT%H:%M', start, '+' || duration || ' minutes') <= ?
           -- a missed routine copy stays on its day, since the routine brings another, unless it's a habit that carries over
           AND (routine_id IS NULL OR routine_id IN (SELECT id FROM routines WHERE carry = 1)))
         OR (start IS NULL AND routine_id IS NULL AND day < ?))
       ORDER BY coalesce(start, day)`,
      [now, today],
    ),
  };
}

// Routines

const ROUTINE_FIELDS = ['kind', 'title', 'days', 'at', 'duration', 'carry'];

export function listRoutines(db: DB): Routine[] {
  return all<Routine>(db, 'SELECT * FROM routines ORDER BY at NULLS LAST, id'); // habits after the timed routines
}

function addToFilledWeeks(db: DB, routine: Routine, now: string): void {
  const weeks = all<{ monday: string }>(db, 'SELECT monday FROM filled_weeks WHERE monday >= ?', [mondayOf(now)]);
  for (const week of weeks) insertCopies(db, routine, week.monday, now);
}

/** Future open copies, and a habit's unplaced ones. Past and ticked copies stay. */
function deleteOpenCopies(db: DB, id: number, now: string): void {
  run(db, "DELETE FROM entries WHERE routine_id = ? AND status = 'open' AND (start > ? OR start IS NULL)", [id, now]);
}

/** Rule 2: a new routine also lands in weeks that are already filled, from now on. */
export function createRoutine(db: DB, body: unknown, now: string): Routine {
  const row = pick(body, ROUTINE_FIELDS);
  return transaction(db, () => {
    const routine = insert<Routine>(db, 'routines', row);
    addToFilledWeeks(db, routine, now);
    return routine;
  });
}

/** Rule 4: an edit replaces the routine's open copies from now on, as if it were deleted and added again, and keeps its id. */
export function updateRoutine(db: DB, id: number, body: unknown, now: string): Routine {
  const changes = pick(body, ROUTINE_FIELDS);
  if (Object.keys(changes).length === 0) throw new HttpError(400, 'Body is empty');
  return transaction(db, () => {
    deleteOpenCopies(db, id, now);
    const sets = Object.keys(changes).map((c) => `${c} = :${c}`).join(', ');
    const routine = one<Routine>(db, `UPDATE routines SET ${sets} WHERE id = :id RETURNING *`, { ...changes, id });
    if (!routine) throw new HttpError(404, `No routine with id ${id}`);
    addToFilledWeeks(db, routine, now);
    return routine;
  });
}

/** Rule 3: the open copies go, and ON DELETE SET NULL clears routine_id on the ones that stay. */
export function deleteRoutine(db: DB, id: number, now: string): void {
  transaction(db, () => {
    deleteOpenCopies(db, id, now);
    if (run(db, 'DELETE FROM routines WHERE id = ?', [id]) === 0) throw new HttpError(404, `No routine with id ${id}`);
  });
}

// Entries

const CREATE_FIELDS = ['kind', 'title', 'notes', 'start', 'duration', 'day'];
const UPDATE_FIELDS = ['title', 'notes', 'start', 'duration', 'status', 'day'];

/** The day column has no CHECK, because adding one would mean rebuilding entries, so its format is checked here. */
function checkDay(row: Row): Row {
  const day = row.day;
  if (day === undefined || day === null) return row;
  const date = new Date(`${day}T00:00Z`); // an impossible day like 11-31 rolls over into December instead of failing
  const real = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(date.getTime()) && date.toISOString().startsWith(day);
  if (!real) throw new HttpError(400, 'Field day must be a date like 2026-11-25, or null');
  return row;
}

/**
 * One day as bullet journal lines to paste into an Obsidian daily note, ticked and thrown away ones too.
 * The day's things without a time come first, like on the Today page, then the rest in time order.
 */
export function dayLog(db: DB, day: string): string {
  checkDay({ day });
  const entries = all<Entry>(
    db,
    'SELECT * FROM entries WHERE (start >= ? AND start < ?) OR (start IS NULL AND day = ?) ORDER BY start IS NOT NULL, start, id',
    [day, addDays(day, 1), day],
  );
  const lines = entries.map((e) => {
    const box = e.status === 'cancelled' ? '[-]' : e.kind === 'event' ? 'o' : e.status === 'done' ? '[x]' : '[ ]';
    return `- ${box} ${e.start ? `${formatTime(e.start)} ` : ''}${e.title}`;
  });
  return [`## ${formatDate(day)}`, '', ...lines, ''].join('\n');
}

export function createEntry(db: DB, body: unknown, createdBy: 'me' | 'agent' = 'me'): Entry {
  return insert<Entry>(db, 'entries', { ...checkDay(pick(body, CREATE_FIELDS)), created_by: createdBy });
}

export function updateEntry(db: DB, id: number, body: unknown, now: string): Entry {
  const changes: Row = { ...checkDay(pick(body, UPDATE_FIELDS)) };
  const old = one<Entry>(db, 'SELECT * FROM entries WHERE id = ?', [id]);
  if (!old) throw new HttpError(404, `No entry with id ${id}`);
  if (Object.keys(changes).length === 0) return old;
  // Rule 6: back to the inbox means "not done yet", so a ticked task reopens instead of vanishing.
  if (changes.start === null && old.kind === 'task' && !('status' in changes)) changes.status = 'open';
  // Rule 5: an open task whose time, or whole day, had already passed counts a migration when it leaves that day,
  // for another day or the inbox. A later time on the same day doesn't count.
  const dayOf = (start: string | null, day: string | null) => start?.slice(0, 10) ?? day;
  const fromDay = dayOf(old.start, old.day);
  const toDay = dayOf(
    'start' in changes ? (changes.start as string | null) : old.start,
    'day' in changes ? (changes.day as string | null) : old.day,
  );
  const passed = old.start ? addMinutes(old.start, old.duration) <= now : old.day !== null && old.day < now.slice(0, 10);
  if (old.kind === 'task' && old.status === 'open' && passed && toDay !== fromDay) {
    changes.migrations = old.migrations + 1;
  }
  const sets = Object.keys(changes).map((c) => `${c} = :${c}`).join(', ');
  return one<Entry>(db, `UPDATE entries SET ${sets} WHERE id = :id RETURNING *`, { ...changes, id })!;
}

export function deleteEntry(db: DB, id: number): void {
  if (run(db, 'DELETE FROM entries WHERE id = ?', [id]) === 0) throw new HttpError(404, `No entry with id ${id}`);
}
