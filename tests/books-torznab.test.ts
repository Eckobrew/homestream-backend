import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpRequest } from '../src/http';
import { closeStateDatabases, writeState } from '../src/state/database';
import { handleBooksTorznabRequest } from '../src/lib/books-torznab';

test('books Torznab bridge authenticates, serves caps, and returns Knaben + Archive.org book releases', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'homestream-torznab-'));
  process.env.DATA_DIR = dir;
  process.env.HOMESTREAM_SESSION_SECRET = '0123456789abcdef0123456789abcdef';

  const knabenQueries: string[] = [];
  const upstream = createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://fixture');
    res.setHeader('content-type', 'application/json');
    if (u.pathname === '/knaben') {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      knabenQueries.push(body.query ?? '');
      if (body.query === 'Dave Pelzer A Child Called It') {
        res.end(JSON.stringify({ hits: [] }));
        return;
      }
      res.end(JSON.stringify({
        hits: [
          {
            id: 'k1',
            title: 'Dave Pelser - A Child Called It Triology',
            bytes: 1950351,
            date: '2014-01-21T00:00:00+00:00',
            hash: 'B7821C306E591E64E5BA7868FC030381E67FD3EB',
            magnetUrl: 'magnet:?xt=urn:btih:B7821C306E591E64E5BA7868FC030381E67FD3EB',
            seeders: 4,
            liveSeeders: 3,
            peers: 1,
            categoryId: [10000000, 9001000],
          },
          {
            id: 'k0-dead',
            title: 'Dead Torrent (0 seeders)',
            bytes: 1000,
            magnetUrl: 'magnet:?xt=urn:btih:0000000000000000000000000000000000000000',
            seeders: 0,
            liveSeeders: 0,
            categoryId: [9001000],
          },
        ],
      }));
      return;
    }
    if (u.pathname === '/archive') {
      res.end(JSON.stringify({
        response: {
          docs: [
            {
              identifier: 'open-book-123',
              title: 'Sample Rare Book',
              creator: 'Jane Doe',
              date: '2020-05-01T00:00:00Z',
              item_size: 543210,
            },
          ],
        },
      }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });

  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const port = (upstream.address() as import('node:net').AddressInfo).port;
  const deps = { knabenUrl: `http://127.0.0.1:${port}/knaben`, archiveUrl: `http://127.0.0.1:${port}/archive` };
  writeState('config', { bookshelfUrl: 'http://127.0.0.1:8787', bookshelfApiKey: 'secret-bookshelf-key' });

  try {
    const unauth = await handleBooksTorznabRequest(new HttpRequest('http://localhost/api/books-torznab?t=caps&apikey=wrong'), deps);
    assert.equal(unauth.status, 401);

    const caps = await handleBooksTorznabRequest(new HttpRequest('http://localhost/api/books-torznab?t=caps&apikey=secret-bookshelf-key'), deps);
    assert.equal(caps.status, 200);
    const capsXml = await caps.text();
    assert.match(capsXml, /subcat id="7020"/);
    assert.match(capsXml, /book-search available="yes"/);

    const rssFeed = await handleBooksTorznabRequest(
      new HttpRequest('http://localhost/api/books-torznab?t=book&apikey=secret-bookshelf-key'),
      deps
    );
    assert.equal(rssFeed.status, 200);
    assert.match(await rssFeed.text(), /Dave Pelser - A Child Called It Triology/);

    // Falls back to title-only on Knaben when author+title returns 0 hits and filters out 0-seeder torrents.
    knabenQueries.length = 0;
    const search = await handleBooksTorznabRequest(
      new HttpRequest('http://localhost/api/books-torznab?t=book&author=Dave+Pelzer&title=A+Child+Called+It&apikey=secret-bookshelf-key'),
      deps
    );
    assert.equal(search.status, 200);
    const rss = await search.text();
    assert.deepEqual(knabenQueries, ['Dave Pelzer A Child Called It', 'A Child Called It']);
    assert.match(rss, /Dave Pelser - A Child Called It Triology/);
    assert.match(rss, /name="seeders" value="4"/);
    assert.doesNotMatch(rss, /Dead Torrent/);
    assert.match(rss, /Jane Doe - Sample Rare Book \[EPUB\]/);
    assert.match(rss, /https:\/\/archive\.org\/download\/open-book-123\/open-book-123_archive\.torrent/);
  } finally {
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
    closeStateDatabases();
    await rm(dir, { recursive: true, force: true });
  }
});
