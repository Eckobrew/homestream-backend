import fs from 'node:fs';
import path from 'node:path';
import { stateDatabase, stateTransaction } from '@/state/database';
import { getServerConfig } from './config';
import { resolveDefaultProfileId } from './music';
import { BookshelfClient, type BookshelfBook, type BookshelfBookFile, type BookshelfCommand } from './bookshelf';
import { getBookVibes, matchBooksToProfileWatchMood } from './ai-features';
import type { BookItem, BookRequestItem, BookProgress } from '@/types';

export const safeBookId = (id: string) => /^\d{1,12}$/.test(id);
const READABLE = ['epub', 'pdf'];
const FORMAT_ORDER = ['epub', 'pdf', 'azw3', 'mobi', 'cbz', 'cbr'];
const CONTENT_TYPES: Record<string, string> = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
  cbz: 'application/vnd.comicbook+zip',
  cbr: 'application/vnd.comicbook-rar',
};

export function ensureBookTables() {
  const db = stateDatabase();
  db.exec(`
    CREATE TABLE IF NOT EXISTS profile_books (
      profile_id TEXT NOT NULL,
      book_id INTEGER NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (profile_id, book_id)
    );
    CREATE TABLE IF NOT EXISTS books_catalog (
      book_id INTEGER PRIMARY KEY,
      foreign_book_id TEXT,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      file_path TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_progress (
      profile_id TEXT NOT NULL,
      book_id INTEGER NOT NULL,
      location TEXT NOT NULL,
      percent REAL NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (profile_id, book_id)
    );
    CREATE TABLE IF NOT EXISTS book_format_progress (
      profile_id TEXT NOT NULL,
      book_id INTEGER NOT NULL,
      format TEXT NOT NULL,
      location TEXT NOT NULL,
      percent REAL NOT NULL DEFAULT 0,
      spine_index INTEGER,
      spine_pct REAL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (profile_id, book_id, format)
    );
    CREATE TABLE IF NOT EXISTS book_requests (
      foreign_book_id TEXT PRIMARY KEY,
      book_id INTEGER,
      title TEXT NOT NULL,
      author TEXT NOT NULL,
      cover_url TEXT,
      status TEXT NOT NULL,
      profile_id TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS book_request_profiles (
      foreign_book_id TEXT NOT NULL,
      profile_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (foreign_book_id, profile_id)
    );
    CREATE INDEX IF NOT EXISTS idx_profile_books_profile ON profile_books(profile_id);
  `);
}

const client = () => new BookshelfClient();
export const booksConfigured = () => client().isConfigured();

let booksCache: { at: number; books: BookshelfBook[]; files: Map<number, BookshelfBookFile[]> } | undefined;
async function library(force = false) {
  if (!force && booksCache && Date.now() - booksCache.at < 30000) return booksCache;
  const c = client();
  const books = (await c.listBooks()) || [];
  const files = await c.listBookFiles(books);
  const byBook = new Map<number, BookshelfBookFile[]>();
  for (const file of files || []) byBook.set(file.bookId, [...(byBook.get(file.bookId) || []), file]);
  booksCache = { at: Date.now(), books, files: byBook };
  syncBooksCatalog(booksCache.books, booksCache.files);
  return booksCache;
}
export const invalidateBooks = () => { booksCache = undefined; };

function syncBooksCatalog(books: BookshelfBook[], files: Map<number, BookshelfBookFile[]>) {
  try {
    ensureBookTables();
    const db = stateDatabase();
    const now = new Date().toISOString();
    const upsert = db.prepare(`
      INSERT INTO books_catalog (book_id, foreign_book_id, title, author, file_path, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(book_id) DO UPDATE SET
        foreign_book_id = excluded.foreign_book_id,
        title = excluded.title,
        author = excluded.author,
        file_path = excluded.file_path,
        updated_at = excluded.updated_at
    `);
    const validIds: number[] = [];
    for (const b of books) {
      if (!b.id) continue;
      const bFiles = files.get(b.id) || [];
      if (!bFiles.length) continue;
      validIds.push(b.id);
      const ranked = [...bFiles].sort((x, y) => (FORMAT_ORDER.indexOf(extOf(x.path)) + 99) % 99 - (FORMAT_ORDER.indexOf(extOf(y.path)) + 99) % 99);
      const author = authorOf(b, 'Unknown Author');
      upsert.run(b.id, b.foreignBookId || '', b.title || 'Book', author, ranked[0].path, now);
    }
    if (validIds.length > 0) {
      db.prepare(`DELETE FROM books_catalog WHERE book_id NOT IN (${validIds.map(() => '?').join(',')})`).run(...validIds);
    } else if (books.length > 0) {
      db.prepare('DELETE FROM books_catalog').run();
    }
  } catch {
    // ignore catalog sync errors
  }
}

const FOREIGN_EDITION_SLUG = /-(?:chinese|japanese|korean|spanish|french|german|italian|portuguese|russian|arabic|turkish|polish|dutch|swedish|hindi)-edition(?:$|[/?#])/i;
const SEARCH_EDITION_GRACE_MS = 15_000;
const SEARCH_COMPLETE_GRACE_MS = 15_000;
const SEARCH_TIMEOUT_MS = 5 * 60 * 1000;
const DOWNLOADING_MISSING_TIMEOUT_MS = 2 * 60 * 1000;
const REQUEST_LOOKUP_TIMEOUT_MS = 15 * 60 * 1000;

function titleCaseLower(name: string): string {
  return name === name.toLowerCase()
    ? name.replace(/\b[a-z]/g, ch => ch.toUpperCase())
    : name;
}

function authorOf(book: BookshelfBook, fallback = ''): string {
  const raw = book.author?.authorName || book.authorTitle?.replace(/^(.*?), (.*?) .*$/, '$2 $1') || '';
  return raw ? titleCaseLower(raw.trim()) : fallback;
}

function searchTier(book: BookshelfBook, query: string, inLibrary: boolean): number {
  if (inLibrary) return 0;
  const foreignMatch = book.links?.find(l => l.url && FOREIGN_EDITION_SLUG.test(l.url))?.url?.match(FOREIGN_EDITION_SLUG);
  if (foreignMatch) {
    const lang = foreignMatch[0].slice(1, foreignMatch[0].indexOf('-edition')).toLowerCase();
    if (!query.toLowerCase().includes(lang)) return 2;
  }
  return (book.ratings?.votes || 0) > 0 ? 0 : 1;
}

const extOf = (file: string) => path.extname(file).slice(1).toLowerCase();
const formatsOf = (files: BookshelfBookFile[] = []) =>
  [...new Set(files.map(f => extOf(f.path)).filter(Boolean))].sort((a, b) => (FORMAT_ORDER.indexOf(a) + 99) % 99 - (FORMAT_ORDER.indexOf(b) + 99) % 99);

function remoteCover(book: BookshelfBook): string {
  return book.images?.find(i => i.coverType === 'cover')?.remoteUrl || book.images?.[0]?.remoteUrl || book.remoteCover || '';
}
function toItem(book: BookshelfBook, files: BookshelfBookFile[], shelf: Set<number>, requested?: BookRequestItem): BookItem {
  const formats = formatsOf(files);
  const inLibrary = files.length > 0;
  const onShelf = book.id ? shelf.has(book.id) : false;
  return {
    id: book.id ? String(book.id) : '',
    foreignBookId: book.foreignBookId,
    title: book.title,
    author: authorOf(book),
    year: book.releaseDate ? Number(book.releaseDate.slice(0, 4)) || undefined : undefined,
    overview: book.overview || '',
    series: book.seriesTitle || '',
    pageCount: book.pageCount || 0,
    rating: book.ratings?.value || 0,
    coverUrl: book.id ? `/api/v1/books/cover?bookId=${book.id}` : remoteCover(book),
    inLibrary,
    onShelf,
    formats,
    readable: formats.some(f => READABLE.includes(f)),
    requestStatus: onShelf ? 'available' : requested?.status,
  };
}

const pidOf = (profileId?: string) => profileId || resolveDefaultProfileId();

/** Reconcile completed book_requests so any profile that requested a downloaded book gets it on their shelf. */
function reconcileRequestedBooks(downloadedBooks: BookshelfBook[]) {
  if (downloadedBooks.length === 0) return;
  try {
    ensureBookTables();
    const db = stateDatabase();
    const byForeignId = new Map(downloadedBooks.map(b => [b.foreignBookId, b]));
    const rows = db.prepare('SELECT foreign_book_id, profile_id, status, book_id FROM book_requests').all() as {
      foreign_book_id: string;
      profile_id?: string;
      status: string;
      book_id?: number;
    }[];
    const now = new Date().toISOString();
    const insertShelf = db.prepare('INSERT OR IGNORE INTO profile_books (profile_id, book_id, added_at) VALUES (?, ?, ?)');
    const markAvail = db.prepare("UPDATE book_requests SET status = 'available', book_id = ?, updated_at = ? WHERE foreign_book_id = ?");
    for (const r of rows) {
      const book = byForeignId.get(r.foreign_book_id);
      if (!book?.id) continue;
      if (r.profile_id) insertShelf.run(r.profile_id, book.id, now);
      const requesters = db.prepare('SELECT profile_id FROM book_request_profiles WHERE foreign_book_id = ?').all(r.foreign_book_id) as { profile_id: string }[];
      for (const req of requesters) {
        if (req.profile_id) insertShelf.run(req.profile_id, book.id, now);
      }
      if (r.status !== 'available' || r.book_id !== book.id) {
        markAvail.run(book.id, now, r.foreign_book_id);
      }
    }
  } catch {
    // ignore reconciliation errors
  }
}

const shelfOf = (profileId?: string) => {
  ensureBookTables();
  const pid = pidOf(profileId);
  const rows = stateDatabase().prepare('SELECT book_id FROM profile_books WHERE profile_id = ?').all(pid) as { book_id: number }[];
  return new Set(rows.map(r => r.book_id));
};
function requestRows(profileId?: string): BookRequestItem[] {
  ensureBookTables();
  const db = stateDatabase();
  const pid = profileId ? pidOf(profileId) : undefined;
  const rows = pid
    ? (db.prepare(`
        SELECT DISTINCT r.* FROM book_requests r
        LEFT JOIN book_request_profiles p ON p.foreign_book_id = r.foreign_book_id
        WHERE r.profile_id = ? OR p.profile_id = ?
        ORDER BY r.created_at DESC
      `).all(pid, pid) as any[])
    : (db.prepare('SELECT * FROM book_requests ORDER BY created_at DESC').all() as any[]);
  return rows.map(r => ({
    foreignBookId: r.foreign_book_id,
    bookId: r.book_id ? String(r.book_id) : undefined,
    title: r.title,
    author: r.author,
    coverUrl: r.cover_url || '',
    status: r.status,
    error: r.error_message || undefined,
    createdAt: r.created_at,
  }));
}

/** Per-profile books collection: only returns books added to or requested by the active profile. */
export async function getBooks(q: string, offset: number, profileId?: string) {
  if (!booksConfigured()) return { configured: false, books: [], total: 0, requests: [] };
  const lib = await library();
  const downloadedBooks = lib.books.filter(b => (lib.files.get(b.id)?.length || 0) > 0);
  reconcileRequestedBooks(downloadedBooks);
  const pid = pidOf(profileId);
  const shelf = shelfOf(pid);
  const term = q.toLowerCase();
  const allBase = downloadedBooks
    .filter(b => shelf.has(b.id))
    .map(b => toItem(b, lib.files.get(b.id) || [], shelf))
    .filter(b => !term || `${b.title} ${b.author} ${b.series}`.toLowerCase().includes(term))
    .sort((a, b) => a.title.localeCompare(b.title));
  const vibeMap = (() => {
    try { return getBookVibes(allBase.map(b => Number(b.id))); }
    catch { return new Map(); }
  })();
  const all = allBase.map(b => {
    const bv = vibeMap.get(Number(b.id));
    return bv ? { ...b, moods: bv.moods, pacing: bv.pacing } : b;
  });
  const moodRecommendations = !term && offset === 0
    ? (() => { try { return matchBooksToProfileWatchMood(all, pid); } catch { return []; } })()
    : [];
  return {
    configured: true,
    books: all.slice(offset, offset + 60),
    total: all.length,
    requests: requestRows(pid).filter(r => r.status !== 'available'),
    ...(moodRecommendations.length ? { moodRecommendations } : {}),
  };
}

export async function getBook(id: string, profileId?: string): Promise<BookItem | null> {
  const lib = await library();
  const book = lib.books.find(b => String(b.id) === id);
  return book ? toItem(book, lib.files.get(book.id) || [], shelfOf(pidOf(profileId))) : null;
}

export async function searchBooks(q: string, profileId?: string): Promise<{ books: BookItem[] }> {
  if (!q.trim()) return { books: [] };
  const pid = pidOf(profileId);
  const query = q.trim();
  const [results, lib] = await Promise.all([client().lookupBooks(query), library()]);
  const shelf = shelfOf(pid);
  const known = new Map(lib.books.map(b => [b.foreignBookId, b]));
  const requests = new Map(requestRows(pid).map(r => [r.foreignBookId, r]));
  const ranked = results
    .map((r, index) => {
      const local = known.get(r.foreignBookId);
      const inLibrary = Boolean(local && (lib.files.get(local.id)?.length || 0) > 0);
      return { r, local, index, tier: searchTier(r, query, inLibrary) };
    })
    .sort((a, b) => a.tier - b.tier || a.index - b.index);
  return {
    books: ranked.slice(0, 30).map(({ r, local }) =>
      toItem(local ? { ...r, ...local, author: r.author || local.author } : r, local ? lib.files.get(local.id) || [] : [], shelf, requests.get(r.foreignBookId))
    ),
  };
}

export async function requestBook(foreignBookId: string, title: string, author: string, profileId?: string) {
  if (!booksConfigured()) throw new Error('Bookshelf is not configured');
  if (!/^[\w-]{1,64}$/.test(foreignBookId)) throw new Error('Invalid book ID');
  ensureBookTables();
  const pid = pidOf(profileId);
  const lib = await library(true);
  const existing = lib.books.find(b => b.foreignBookId === foreignBookId);
  if (existing && (lib.files.get(existing.id)?.length || 0) > 0) {
    addBookToProfile(existing.id, pid);
    return { success: true, status: 'available', message: 'Added to your bookshelf', bookId: String(existing.id) };
  }
  const now = new Date().toISOString();
  const db = stateDatabase();
  db.prepare(`
    INSERT INTO book_requests (foreign_book_id, title, author, cover_url, status, profile_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'requested', ?, ?, ?)
    ON CONFLICT(foreign_book_id) DO UPDATE SET status = CASE WHEN status = 'failed' THEN 'requested' ELSE status END, profile_id = COALESCE(book_requests.profile_id, excluded.profile_id), error_message = NULL, updated_at = excluded.updated_at
  `).run(foreignBookId, title.slice(0, 300), author.slice(0, 200), '', pid, now, now);
  db.prepare(`
    INSERT OR IGNORE INTO book_request_profiles (foreign_book_id, profile_id, created_at)
    VALUES (?, ?, ?)
  `).run(foreignBookId, pid, now);
  void advanceBookRequests().catch(() => undefined);
  return { success: true, status: 'requested', message: 'Book requested' };
}

export function addBookToProfile(bookId: number, profileId?: string) {
  ensureBookTables();
  const pid = pidOf(profileId);
  stateDatabase().prepare('INSERT OR REPLACE INTO profile_books (profile_id, book_id, added_at) VALUES (?, ?, ?)').run(pid, bookId, new Date().toISOString());
  if (booksConfigured()) {
    void library().catch(() => undefined);
  }
  return { success: true };
}
export function removeBookFromProfile(bookId: number, profileId?: string) {
  ensureBookTables();
  const pid = pidOf(profileId);
  stateDatabase().prepare('DELETE FROM profile_books WHERE profile_id = ? AND book_id = ?').run(pid, bookId);
  return { success: true };
}

function inferBookFormat(location: string, explicit?: string): 'epub' | 'pdf' {
  const e = (explicit || '').trim().toLowerCase();
  if (e === 'pdf') return 'pdf';
  if (e === 'epub') return 'epub';
  if (/^\d+$/.test(location.trim())) return 'pdf';
  return 'epub';
}

function parseSpineAnchor(location: string, spineIndex?: number, spinePct?: number): { spineIndex?: number; spinePct?: number } {
  let idx = typeof spineIndex === 'number' && Number.isInteger(spineIndex) && spineIndex >= 0 ? spineIndex : undefined;
  if (idx === undefined) {
    const m = /^ch:(\d+):/.exec(location.trim());
    if (m) idx = Number(m[1]);
  }
  const pct = typeof spinePct === 'number' && Number.isFinite(spinePct)
    ? Math.max(0, Math.min(100, spinePct))
    : undefined;
  return { spineIndex: idx, spinePct: pct };
}

export function getProgress(bookId: number, profileId?: string, format?: string): BookProgress | null {
  ensureBookTables();
  const db = stateDatabase();
  const pid = pidOf(profileId);
  const fmt = format ? format.trim().toLowerCase() : undefined;
  const row = fmt
    ? (db.prepare('SELECT format, location, percent, spine_index, spine_pct, updated_at FROM book_format_progress WHERE profile_id = ? AND book_id = ? AND format = ?').get(pid, bookId, fmt) as any)
    : (db.prepare('SELECT format, location, percent, spine_index, spine_pct, updated_at FROM book_format_progress WHERE profile_id = ? AND book_id = ? ORDER BY updated_at DESC LIMIT 1').get(pid, bookId) as any);
  if (row) {
    const anchor = parseSpineAnchor(row.location, row.spine_index ?? undefined, row.spine_pct ?? undefined);
    return {
      location: row.location,
      percent: row.percent,
      updatedAt: row.updated_at,
      format: row.format,
      spineIndex: anchor.spineIndex,
      spinePct: anchor.spinePct,
    };
  }
  const legacy = db.prepare('SELECT location, percent, updated_at FROM book_progress WHERE profile_id = ? AND book_id = ?').get(pid, bookId) as any;
  if (!legacy) return null;
  const legacyFmt = inferBookFormat(legacy.location);
  if (fmt && legacyFmt !== fmt) return null;
  const anchor = parseSpineAnchor(legacy.location);
  return {
    location: legacy.location,
    percent: legacy.percent,
    updatedAt: legacy.updated_at,
    format: legacyFmt,
    spineIndex: anchor.spineIndex,
    spinePct: anchor.spinePct,
  };
}

export function saveProgress(
  bookId: number,
  profileId: string | undefined,
  location: string,
  percent: number,
  options?: { format?: string; spineIndex?: number; spinePct?: number }
) {
  ensureBookTables();
  const pid = pidOf(profileId);
  if (!location || location.length > 2000) return { success: false };
  const clampedPct = Math.max(0, Math.min(100, Number(percent) || 0));
  const fmt = inferBookFormat(location, options?.format);
  const anchor = parseSpineAnchor(location, options?.spineIndex, options?.spinePct);
  const now = new Date().toISOString();
  const db = stateDatabase();
  stateTransaction(db, () => {
    // Preserve any existing legacy single-row entry before overwriting book_progress
    const legacy = db.prepare('SELECT location, percent, updated_at FROM book_progress WHERE profile_id = ? AND book_id = ?').get(pid, bookId) as any;
    if (legacy) {
      const legacyFmt = inferBookFormat(legacy.location);
      const legacyAnchor = parseSpineAnchor(legacy.location);
      db.prepare(`
        INSERT OR IGNORE INTO book_format_progress (profile_id, book_id, format, location, percent, spine_index, spine_pct, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(pid, bookId, legacyFmt, legacy.location, legacy.percent, legacyAnchor.spineIndex ?? null, legacyAnchor.spinePct ?? null, legacy.updated_at);
    }

    db.prepare(`
      INSERT INTO book_format_progress (profile_id, book_id, format, location, percent, spine_index, spine_pct, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, book_id, format) DO UPDATE SET
        location = excluded.location,
        percent = excluded.percent,
        spine_index = CASE WHEN excluded.location = book_format_progress.location THEN COALESCE(excluded.spine_index, book_format_progress.spine_index) ELSE excluded.spine_index END,
        spine_pct = CASE WHEN excluded.location = book_format_progress.location THEN COALESCE(excluded.spine_pct, book_format_progress.spine_pct) ELSE excluded.spine_pct END,
        updated_at = excluded.updated_at
    `).run(pid, bookId, fmt, location, clampedPct, anchor.spineIndex ?? null, anchor.spinePct ?? null, now);
    db.prepare(`
      INSERT INTO book_progress (profile_id, book_id, location, percent, updated_at) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(profile_id, book_id) DO UPDATE SET location = excluded.location, percent = excluded.percent, updated_at = excluded.updated_at
    `).run(pid, bookId, location, clampedPct, now);
  });
  return { success: true };
}

export async function getBookCover(bookId: number) {
  const lib = await library();
  const book = lib.books.find(b => b.id === bookId);
  return book ? client().cover(book) : null;
}

/** Map a path reported by Bookshelf (container path) to this server's mount and refuse anything outside it. */
export function resolveBookPath(bookshelfPath: string): string | null {
  const root = path.resolve(getServerConfig().booksPath || '/books');
  const mapped = bookshelfPath.startsWith('/books/') ? path.join(root, bookshelfPath.slice('/books/'.length)) : bookshelfPath;
  try {
    const real = fs.realpathSync(mapped);
    const realRoot = fs.realpathSync(root);
    return real === realRoot || real.startsWith(realRoot + path.sep) ? real : null;
  } catch { return null; }
}

export async function getBookFileInfo(bookId: number, format?: string) {
  const lib = await library();
  const files = lib.files.get(bookId) || (await client().bookFiles(bookId));
  const wanted = (format || '').toLowerCase();
  const ranked = [...files].sort((a, b) => FORMAT_ORDER.indexOf(extOf(a.path)) - FORMAT_ORDER.indexOf(extOf(b.path)));
  for (const file of ranked) {
    const ext = extOf(file.path);
    if (wanted && ext !== wanted) continue;
    const resolved = resolveBookPath(file.path);
    if (!resolved) continue;
    const stat = fs.statSync(resolved);
    return { filePath: resolved, size: stat.size, ext, contentType: CONTENT_TYPES[ext] || 'application/octet-stream', fileName: path.basename(resolved) };
  }
  throw new Error('Book file not found');
}

export async function getBookQueue() {
  if (!booksConfigured()) return [];
  const requests = new Map(requestRows().map(r => [r.bookId, r]));
  return (await client().queue()).map(item => {
    const size = item.size || 0;
    return {
      id: String(item.id),
      bookId: item.bookId ? String(item.bookId) : undefined,
      title: requests.get(item.bookId ? String(item.bookId) : undefined)?.title || item.title || 'Book',
      status: item.status || 'queued',
      progress: size > 0 ? Math.round(((size - (item.sizeleft || 0)) / size) * 100) : 0,
      timeLeft: item.timeleft,
      error: item.errorMessage,
    };
  });
}

interface OpenBookRequestRow {
  foreign_book_id: string;
  book_id: number | null;
  title: string;
  author: string;
  status: string;
  created_at: string;
  updated_at: string;
}

function latestBookSearchCommand(commands: BookshelfCommand[], bookId: number, sinceMs: number): BookshelfCommand | undefined {
  let latest: BookshelfCommand | undefined;
  let latestTime = -1;
  for (const cmd of commands) {
    if (cmd.name !== 'BookSearch' || !Array.isArray(cmd.body?.bookIds) || !cmd.body.bookIds.includes(bookId)) continue;
    const cmdMs = Date.parse(cmd.ended || cmd.started || cmd.queued || '');
    if (Number.isFinite(cmdMs) && cmdMs < sinceMs - 5000) continue;
    const rankTime = Number.isFinite(cmdMs) ? cmdMs : sinceMs;
    if (rankTime >= latestTime) {
      latest = cmd;
      latestTime = rankTime;
    }
  }
  return latest;
}

async function failZeroEditionBook(
  c: BookshelfClient,
  bookId: number,
  setStatus: (status: string, bookId?: number, error?: string) => void
): Promise<boolean> {
  const editions = await c.listEditions(bookId).catch(() => null);
  if (!Array.isArray(editions) || editions.length > 0) return false;
  await c.deleteBook(bookId).catch(() => undefined);
  setStatus('failed', undefined, 'No supported edition available in Bookshelf (filtered by metadata profile)');
  return true;
}

async function advanceExistingBook(
  c: BookshelfClient,
  r: OpenBookRequestRow,
  book: BookshelfBook,
  queued: Set<string>,
  commands: BookshelfCommand[],
  setStatus: (status: string, bookId?: number, error?: string) => void
) {
  const nowMs = Date.now();
  const updatedAtMs = Date.parse(r.updated_at) || Date.parse(r.created_at) || nowMs;
  if (r.status === 'requested') {
    if (nowMs - updatedAtMs >= SEARCH_EDITION_GRACE_MS && await failZeroEditionBook(c, book.id, setStatus)) return;
    await c.monitorBooks([book.id], true);
    await c.searchBooks([book.id]);
    setStatus('searching', book.id);
    return;
  }
  if (queued.has(String(book.id))) {
    if (r.status !== 'downloading') setStatus('downloading', book.id);
    return;
  }
  if (r.status === 'downloading') {
    if (nowMs - updatedAtMs > DOWNLOADING_MISSING_TIMEOUT_MS) {
      setStatus('failed', book.id, 'Download was removed or failed before importing');
    }
    return;
  }
  const cmd = latestBookSearchCommand(commands, book.id, updatedAtMs);
  if (cmd && (cmd.status === 'queued' || cmd.status === 'started')) return;
  const cmdFailed = Boolean(cmd && (cmd.status === 'failed' || cmd.result === 'unsuccessful'));
  if ((cmdFailed || nowMs - updatedAtMs >= SEARCH_EDITION_GRACE_MS) && await failZeroEditionBook(c, book.id, setStatus)) {
    return;
  }
  if (cmdFailed) {
    setStatus('failed', book.id, cmd?.message || 'Book search failed in Bookshelf');
    return;
  }
  if (cmd && cmd.status === 'completed') {
    const endedMs = Date.parse(cmd.ended || cmd.started || cmd.queued || '') || updatedAtMs;
    if (nowMs - endedMs >= SEARCH_COMPLETE_GRACE_MS) {
      setStatus('failed', book.id, 'No downloadable release found on Bookshelf indexers');
    }
    return;
  }
  if (nowMs - updatedAtMs > SEARCH_TIMEOUT_MS) {
    setStatus('failed', book.id, 'No downloadable release found in Bookshelf');
  }
}

let advancing = false;
export async function advanceBookRequests() {
  if (advancing || !booksConfigured()) return;
  advancing = true;
  try {
    ensureBookTables();
    const db = stateDatabase();
    const c = client();
    const lib = await library(true);
    const downloadedBooks = lib.books.filter(b => (lib.files.get(b.id)?.length || 0) > 0);
    reconcileRequestedBooks(downloadedBooks);
    const open = db.prepare(`
      SELECT foreign_book_id, book_id, title, author, status, created_at, updated_at
      FROM book_requests
      WHERE status IN ('requested', 'searching', 'downloading')
      ORDER BY created_at DESC
    `).all() as unknown as OpenBookRequestRow[];
    if (!open.length) return;
    const [queuedItems, commands] = await Promise.all([
      c.queue().catch(() => []),
      open.some(r => r.status === 'searching') ? c.listCommands().catch(() => []) : Promise.resolve([] as BookshelfCommand[]),
    ]);
    const queued = new Set(queuedItems.map(q => String(q.bookId)));
    for (const r of open) {
      const setStatus = (status: string, bookId?: number, error?: string) =>
        db.prepare('UPDATE book_requests SET status = ?, book_id = COALESCE(?, book_id), error_message = ?, updated_at = ? WHERE foreign_book_id = ?')
          .run(status, bookId ?? null, error ?? null, new Date().toISOString(), r.foreign_book_id);
      try {
        const book = lib.books.find(b => b.foreignBookId === r.foreign_book_id);
        if (book && (lib.files.get(book.id)?.length || 0) > 0) {
          setStatus('available', book.id);
          const owner = (db.prepare('SELECT profile_id FROM book_requests WHERE foreign_book_id = ?').get(r.foreign_book_id) as any)?.profile_id;
          if (owner) addBookToProfile(book.id, owner);
          const requesters = db.prepare('SELECT profile_id FROM book_request_profiles WHERE foreign_book_id = ?').all(r.foreign_book_id) as { profile_id: string }[];
          for (const req of requesters) {
            if (req.profile_id) addBookToProfile(book.id, req.profile_id);
          }
          continue;
        }
        if (book) {
          await advanceExistingBook(c, r, book, queued, commands, setStatus);
          continue;
        }
        // Book is not in Bookshelf yet: add its author, which imports their catalogue asynchronously.
        const authors = await c.listAuthors();
        const matches = await c.lookupAuthors(r.author);
        const wanted = matches.find(a => a.authorName.toLowerCase() === r.author.toLowerCase()) || matches[0];
        let existingAuthor = wanted ? authors.find(a => a.foreignAuthorId === wanted.foreignAuthorId) : undefined;
        if (wanted && !existingAuthor) {
          existingAuthor = await c.addAuthor(wanted);
        }
        if (existingAuthor) {
          const refreshedBooks = await c.listBooks().catch(() => []);
          const importedBook = refreshedBooks.find(b => b.foreignBookId === r.foreign_book_id);
          if (importedBook?.id) {
            await c.monitorBooks([importedBook.id], true);
            await c.searchBooks([importedBook.id]);
            setStatus('searching', importedBook.id);
            continue;
          }
          let lookedUp = await c.lookupBooks(`${r.author} ${r.title}`).catch(() => []);
          let targetBook = lookedUp.find(b => b.foreignBookId === r.foreign_book_id);
          if (!targetBook) {
            lookedUp = await c.lookupBooks(r.title).catch(() => []);
            targetBook = lookedUp.find(b => b.foreignBookId === r.foreign_book_id);
          }
          if (targetBook) {
            const added = await c.addBook(targetBook, existingAuthor).catch(() => null);
            if (added?.id) {
              setStatus('searching', added.id);
              continue;
            }
          }
        }
        if (Date.now() - Date.parse(r.created_at) > REQUEST_LOOKUP_TIMEOUT_MS) {
          setStatus('failed', undefined, 'Book was not found in the metadata catalogue');
        }
      } catch (error) {
        if (Date.now() - Date.parse(r.created_at) > REQUEST_LOOKUP_TIMEOUT_MS) {
          setStatus('failed', undefined, error instanceof Error ? error.message : 'Request failed');
        }
      }
    }
    invalidateBooks();
  } finally { advancing = false; }
}

let timer: NodeJS.Timeout | undefined;
export function startBooksMonitor() {
  if (timer) return;
  setTimeout(() => {
    if (booksConfigured()) {
      void library(true).then(lib => {
        reconcileRequestedBooks(lib.books.filter(b => (lib.files.get(b.id)?.length || 0) > 0));
      }).catch(() => undefined);
    }
  }, 3000);
  timer = setInterval(() => { void advanceBookRequests().catch(() => undefined); }, 20000);
  timer.unref?.();
}
