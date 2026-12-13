import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeStateDatabases, stateDatabase, writeState } from '../src/state/database';
import { advanceBookRequests, ensureBookTables, invalidateBooks, searchBooks } from '../src/lib/books';

test('book search ranking and request failure handling prevent stuck searching requests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'homestream-books-req-'));
  process.env.DATA_DIR = dir;
  process.env.HOMESTREAM_SESSION_SECRET = '0123456789abcdef0123456789abcdef';

  let books: any[] = [];
  let authors: any[] = [];
  let editionsByBook = new Map<number, any[]>();
  let commands: any[] = [];
  const deletedBooks: number[] = [];
  const searchedBookIds: number[] = [];
  const monitoredBookIds: number[] = [];
  let lookupResults: any[] = [];

  const upstream = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture');
    const p = u.pathname;
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : undefined;
    res.setHeader('content-type', 'application/json');

    if (p === '/api/v1/book/lookup') {
      res.end(JSON.stringify(lookupResults));
      return;
    }
    if (p === '/api/v1/author/lookup') {
      res.end(JSON.stringify([{ authorName: 'Dave Pelzer', foreignAuthorId: '1881' }]));
      return;
    }
    if (p === '/api/v1/author' && req.method === 'GET') {
      res.end(JSON.stringify(authors));
      return;
    }
    if (p === '/api/v1/author' && req.method === 'POST') {
      const created = { ...body, id: 10 };
      authors.push(created);
      books.push({ id: 135, foreignBookId: '59104', title: 'A Child Called "It"', monitored: false });
      editionsByBook.set(135, [{ id: 1, bookId: 135 }]);
      res.end(JSON.stringify(created));
      return;
    }
    if (p === '/api/v1/rootfolder') {
      res.end(JSON.stringify([{ path: '/books', defaultQualityProfileId: 1, defaultMetadataProfileId: 1 }]));
      return;
    }
    if (p === '/api/v1/book' && req.method === 'GET') {
      res.end(JSON.stringify(books));
      return;
    }
    if (p === '/api/v1/book/monitor' && req.method === 'PUT') {
      monitoredBookIds.push(...(body?.bookIds || []));
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (p.startsWith('/api/v1/book/') && req.method === 'DELETE') {
      const id = Number(p.split('/').pop());
      deletedBooks.push(id);
      books = books.filter(b => b.id !== id);
      res.end(JSON.stringify({}));
      return;
    }
    if (p === '/api/v1/bookfile') {
      res.end(JSON.stringify([]));
      return;
    }
    if (p === '/api/v1/queue') {
      res.end(JSON.stringify({ records: [] }));
      return;
    }
    if (p === '/api/v1/edition') {
      const bookId = Number(u.searchParams.get('bookId'));
      res.end(JSON.stringify(editionsByBook.get(bookId) ?? []));
      return;
    }
    if (p === '/api/v1/command' && req.method === 'GET') {
      res.end(JSON.stringify(commands));
      return;
    }
    if (p === '/api/v1/command' && req.method === 'POST') {
      if (body?.name === 'BookSearch') searchedBookIds.push(...(body.bookIds || []));
      res.end(JSON.stringify({ id: 99, ...body }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as import('node:net').AddressInfo).port;
  writeState('config', { bookshelfUrl: `http://127.0.0.1:${port}`, bookshelfApiKey: 'test-key' });
  ensureBookTables();

  try {
    await t.test('searchBooks deprioritizes foreign-edition duplicates and formats lowercase authorTitle', async () => {
      lookupResults = [
        {
          title: 'A Child Called ""It',
          authorTitle: 'pelzer, david A Child Called ""It',
          foreignBookId: '100801003',
          ratings: { votes: 26, value: 4.5 },
          links: [{ url: 'https://www.goodreads.com/work/100801003-a-child-called-it-chinese-edition', name: 'Goodreads Editions' }],
        },
        {
          title: 'A Child Called "It"',
          authorTitle: 'pelzer, dave A Child Called "It"',
          foreignBookId: '59104',
          ratings: { votes: 446679, value: 4.14 },
          links: [{ url: 'https://www.goodreads.com/work/59104-a-child-called-it', name: 'Goodreads Editions' }],
        },
      ];
      invalidateBooks();
      const res = await searchBooks('A child called it');
      assert.equal(res.books.length, 2);
      assert.equal(res.books[0].foreignBookId, '59104');
      assert.equal(res.books[0].author, 'Dave Pelzer');
      assert.equal(res.books[1].foreignBookId, '100801003');
    });

    await t.test('fails and deletes a 0-edition book whose BookSearch crashed', async () => {
      const db = stateDatabase();
      const now = new Date().toISOString();
      books = [{ id: 133, foreignBookId: '100801003', title: 'A Child Called ""It', monitored: true }];
      editionsByBook = new Map([[133, []]]);
      commands = [{
        id: 1,
        name: 'BookSearch',
        status: 'failed',
        result: 'unsuccessful',
        message: 'Object reference not set to an instance of an object.',
        body: { bookIds: [133] },
        ended: now,
      }];
      db.prepare(`INSERT INTO book_requests (foreign_book_id, book_id, title, author, cover_url, status, profile_id, created_at, updated_at) VALUES (?, ?, ?, ?, '', 'searching', 'p1', ?, ?)`)
        .run('100801003', 133, 'A Child Called ""It', 'David Pelzer', now, now);

      await advanceBookRequests();

      const row = db.prepare('SELECT status, error_message FROM book_requests WHERE foreign_book_id = ?').get('100801003') as any;
      assert.equal(row.status, 'failed');
      assert.match(row.error_message, /No supported edition available/);
      assert.deepEqual(deletedBooks, [133]);
      db.prepare('DELETE FROM book_requests WHERE foreign_book_id = ?').run('100801003');
    });

    await t.test('waits while BookSearch is running and fails once completed with nothing queued', async () => {
      const db = stateDatabase();
      const old = new Date(Date.now() - 30_000).toISOString();
      books = [{ id: 135, foreignBookId: '59104', title: 'A Child Called "It"', monitored: true }];
      editionsByBook = new Map([[135, [{ id: 1, bookId: 135 }]]]);
      commands = [{ id: 2, name: 'BookSearch', status: 'started', body: { bookIds: [135] }, started: old }];
      db.prepare(`INSERT INTO book_requests (foreign_book_id, book_id, title, author, cover_url, status, profile_id, created_at, updated_at) VALUES (?, ?, ?, ?, '', 'searching', 'p1', ?, ?)`)
        .run('59104', 135, 'A Child Called "It"', 'Dave Pelzer', old, old);

      await advanceBookRequests();
      let row = db.prepare('SELECT status FROM book_requests WHERE foreign_book_id = ?').get('59104') as any;
      assert.equal(row.status, 'searching');

      commands = [{
        id: 2,
        name: 'BookSearch',
        status: 'completed',
        result: 'successful',
        message: 'Book search completed. 0 reports downloaded.',
        body: { bookIds: [135] },
        started: old,
        ended: new Date(Date.now() - 20_000).toISOString(),
      }];
      await advanceBookRequests();
      row = db.prepare('SELECT status, error_message FROM book_requests WHERE foreign_book_id = ?').get('59104') as any;
      assert.equal(row.status, 'failed');
      assert.match(row.error_message, /No downloadable release found/);
      db.prepare('DELETE FROM book_requests WHERE foreign_book_id = ?').run('59104');
    });

    await t.test('immediately monitors and searches a book imported by addAuthor in the same pass', async () => {
      const db = stateDatabase();
      const now = new Date().toISOString();
      books = [];
      authors = [];
      commands = [];
      searchedBookIds.length = 0;
      monitoredBookIds.length = 0;

      db.prepare(`INSERT INTO book_requests (foreign_book_id, book_id, title, author, cover_url, status, profile_id, created_at, updated_at) VALUES (?, NULL, ?, ?, '', 'requested', 'p1', ?, ?)`)
        .run('59104', 'A Child Called "It"', 'Dave Pelzer', now, now);

      await advanceBookRequests();
      const row = db.prepare('SELECT status, book_id FROM book_requests WHERE foreign_book_id = ?').get('59104') as any;
      assert.equal(row.status, 'searching');
      assert.equal(row.book_id, 135);
      assert.deepEqual(monitoredBookIds, [135]);
      assert.deepEqual(searchedBookIds, [135]);
    });
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    closeStateDatabases();
    await rm(dir, { recursive: true, force: true });
  }
});
