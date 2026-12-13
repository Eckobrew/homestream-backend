import crypto from 'node:crypto';
import { HttpRequest, HttpResponse } from '@/http';
import { fetch } from '@/upstream';
import { getServerConfig } from './config';

const KNABEN_URL = 'https://api.knaben.org/v1';
const ARCHIVE_URL = 'https://archive.org/advancedsearch.php';
// Knaben book, ebook, and audiobook category IDs (excludes video/XXX/misc categories).
const KNABEN_BOOK_CATEGORIES = [9000000, 9001000, 9002000, 9003000, 9004000, 9005000, 1003000];

export interface TorznabDeps {
  knabenUrl?: string;
  archiveUrl?: string;
}

interface TorznabRelease {
  guid: string;
  title: string;
  downloadUrl: string;
  magnetUrl?: string;
  infoHash?: string;
  pubDate: string;
  size: number;
  seeders: number;
  peers: number;
  category: string;
}

interface KnabenHit {
  id?: string;
  title?: string;
  bytes?: number;
  date?: string;
  hash?: string | null;
  link?: string | null;
  magnetUrl?: string | null;
  seeders?: number | null;
  liveSeeders?: number | null;
  peers?: number | null;
  livePeers?: number | null;
  categoryId?: number[];
}

interface ArchiveDoc {
  identifier?: string;
  title?: string | string[];
  creator?: string | string[];
  date?: string;
  item_size?: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlResponse(xml: string, status = 200): HttpResponse {
  return new HttpResponse(xml, {
    status,
    headers: { 'Content-Type': 'application/xml; charset=utf-8' },
  });
}

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (!bufA.length || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function capsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<caps>
  <server title="HomeStream Books Torznab" />
  <limits max="100" default="50" />
  <searching>
    <search available="yes" supportedParams="q" />
    <book-search available="yes" supportedParams="q,author,title" />
  </searching>
  <categories>
    <category id="7000" name="Books">
      <subcat id="7020" name="Books/EBook" />
      <subcat id="7030" name="Books/Comics" />
      <subcat id="7050" name="Books/Other" />
    </category>
    <category id="3000" name="Audio">
      <subcat id="3030" name="Audio/Audiobook" />
    </category>
  </categories>
</caps>`;
}

async function queryKnaben(query: string, knabenUrl: string, signal?: AbortSignal): Promise<TorznabRelease[]> {
  const timeout = AbortSignal.timeout(8000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(knabenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      ...(query ? { search_field: 'title', query } : {}),
      categories: KNABEN_BOOK_CATEGORIES,
      order_by: query ? 'seeders' : 'date',
      order_direction: 'desc',
      size: 25,
      hide_unsafe: false,
    }),
    signal: combined,
  });
  if (!res.ok) return [];
  const data = (await res.json().catch(() => null)) as { hits?: KnabenHit[] } | null;
  const out: TorznabRelease[] = [];
  for (const hit of data?.hits || []) {
    const downloadUrl = hit.magnetUrl || hit.link || '';
    const title = (hit.title || '').trim();
    if (!title || !downloadUrl) continue;
    const seeders = Math.max(Number(hit.liveSeeders) || 0, Number(hit.seeders) || 0);
    if (seeders < 1) continue;
    const peers = seeders + Math.max(Number(hit.livePeers) || 0, Number(hit.peers) || 0);
    const parsedDate = hit.date ? new Date(hit.date) : new Date();
    const pubDate = Number.isNaN(parsedDate.getTime()) ? new Date().toUTCString() : parsedDate.toUTCString();
    const isAudio = Array.isArray(hit.categoryId) && hit.categoryId.includes(1003000);
    out.push({
      guid: hit.id || hit.hash || downloadUrl,
      title,
      downloadUrl,
      magnetUrl: hit.magnetUrl || undefined,
      infoHash: hit.hash || undefined,
      pubDate,
      size: Math.max(0, Number(hit.bytes) || 0),
      seeders,
      peers,
      category: isAudio ? '3030' : '7020',
    });
  }
  return out;
}

async function queryArchiveOrg(query: string, archiveUrl: string, signal?: AbortSignal): Promise<TorznabRelease[]> {
  const words = query.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const lucene = `(${words.join(' AND ')}) AND format:"EPUB" AND NOT collection:inlibrary AND NOT collection:printdisabled`;
  const params = new URLSearchParams({
    q: lucene,
    output: 'json',
    rows: '10',
  });
  params.append('fl[]', 'identifier');
  params.append('fl[]', 'title');
  params.append('fl[]', 'creator');
  params.append('fl[]', 'date');
  params.append('fl[]', 'item_size');

  const timeout = AbortSignal.timeout(6000);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const res = await fetch(`${archiveUrl}?${params.toString()}`, {
    headers: { Accept: 'application/json' },
    signal: combined,
  });
  if (!res.ok) return [];
  const data = (await res.json().catch(() => null)) as { response?: { docs?: ArchiveDoc[] } } | null;
  const out: TorznabRelease[] = [];
  for (const doc of data?.response?.docs || []) {
    const id = (doc.identifier || '').trim();
    const rawTitle = Array.isArray(doc.title) ? doc.title[0] : doc.title;
    const rawCreator = Array.isArray(doc.creator) ? doc.creator[0] : doc.creator;
    const title = (rawTitle || '').trim();
    if (!id || !title) continue;
    const authorPrefix = rawCreator?.trim() ? `${rawCreator.trim()} - ` : '';
    const torrentUrl = `https://archive.org/download/${encodeURIComponent(id)}/${encodeURIComponent(`${id}_archive.torrent`)}`;
    const parsedDate = doc.date ? new Date(doc.date) : new Date();
    const pubDate = Number.isNaN(parsedDate.getTime()) ? new Date().toUTCString() : parsedDate.toUTCString();
    out.push({
      guid: `archive:${id}`,
      title: `${authorPrefix}${title} [EPUB]`,
      downloadUrl: torrentUrl,
      pubDate,
      size: Math.max(0, Number(doc.item_size) || 0),
      seeders: 1,
      peers: 1,
      category: '7020',
    });
  }
  return out;
}

function renderRss(items: TorznabRelease[]): string {
  const body = items.map(item => {
    const attrs = [
      `<torznab:attr name="category" value="${escapeXml(item.category)}" />`,
      `<torznab:attr name="seeders" value="${item.seeders}" />`,
      `<torznab:attr name="peers" value="${item.peers}" />`,
      item.magnetUrl ? `<torznab:attr name="magneturl" value="${escapeXml(item.magnetUrl)}" />` : '',
      item.infoHash ? `<torznab:attr name="infohash" value="${escapeXml(item.infoHash)}" />` : '',
    ].filter(Boolean).join('\n      ');
    return `    <item>
      <title>${escapeXml(item.title)}</title>
      <guid isPermaLink="false">${escapeXml(item.guid)}</guid>
      <link>${escapeXml(item.downloadUrl)}</link>
      <pubDate>${escapeXml(item.pubDate)}</pubDate>
      <size>${item.size}</size>
      <enclosure url="${escapeXml(item.downloadUrl)}" length="${item.size}" type="application/x-bittorrent" />
      ${attrs}
    </item>`;
  }).join('\n');

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:torznab="http://torznab.com/schemas/2015/feed">
  <channel>
    <title>HomeStream Books Torznab</title>
    <description>Book-only Torznab feed for Bookshelf</description>
${body}
  </channel>
</rss>`;
}

/** Book-only Torznab endpoint for Bookshelf so rare EPUBs do not affect Sonarr or Radarr. */
export async function handleBooksTorznabRequest(request: HttpRequest, deps: TorznabDeps = {}): Promise<HttpResponse> {
  const expectedKey = getServerConfig().bookshelfApiKey || '';
  if (!expectedKey) return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Bookshelf API key is not configured" />', 403);
  const providedKey = request.nextUrl.searchParams.get('apikey') || request.headers.get('x-api-key') || '';
  if (!timingSafeMatch(providedKey, expectedKey)) {
    return xmlResponse('<?xml version="1.0" encoding="UTF-8"?><error code="100" description="Incorrect user credentials" />', 401);
  }

  const params = request.nextUrl.searchParams;
  const type = (params.get('t') || 'search').toLowerCase();
  if (type === 'caps') return xmlResponse(capsXml());

  const q = (params.get('q') || '').trim();
  const title = (params.get('title') || '').trim();
  const author = (params.get('author') || '').trim();
  const query = q || [author, title].filter(Boolean).join(' ').trim();
  const knabenUrl = deps.knabenUrl || KNABEN_URL;
  const archiveUrl = deps.archiveUrl || ARCHIVE_URL;

  const [knabenPrimary, archiveItems] = await Promise.all([
    queryKnaben(query, knabenUrl, request.signal).catch(() => [] as TorznabRelease[]),
    query ? queryArchiveOrg(query, archiveUrl, request.signal).catch(() => [] as TorznabRelease[]) : Promise.resolve([] as TorznabRelease[]),
  ]);

  let knabenItems = knabenPrimary;
  if (!knabenItems.length && !q && title && author) {
    knabenItems = await queryKnaben(title, knabenUrl, request.signal).catch(() => [] as TorznabRelease[]);
  }

  const seen = new Set<string>();
  const combined: TorznabRelease[] = [];
  for (const item of [...knabenItems, ...archiveItems]) {
    const key = item.infoHash?.toLowerCase() || item.downloadUrl;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(item);
  }
  return xmlResponse(renderRss(combined));
}
