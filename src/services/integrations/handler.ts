import { processNextDownload } from '@/lib/youtube';
import { TraktSuggestions } from '@/lib/trakt';
import { HttpRequest, HttpResponse } from '@/http';
import { getServerConfig, saveServerConfig } from '@/lib/config';
import { QBittorrentClient } from '@/lib/qbittorrent';
import { RadarrClient } from '@/lib/radarr';
import { SonarrClient } from '@/lib/sonarr';
import { TmdbClient } from '@/lib/tmdb';
import { SlskdClient } from '@/lib/slskd';
import { BookshelfClient } from '@/lib/bookshelf';
import { withParentalControls } from '@/lib/parental-controls';

const fields = {
  tmdb: ['', 'tmdbApiKey'],
  trakt: ['', 'traktClientId'],
  radarr: ['radarrUrl', 'radarrApiKey'],
  sonarr: ['sonarrUrl', 'sonarrApiKey'],
  qbittorrent: ['qbittorrentUrl', 'qbittorrentPassword'],
  slskd: ['slskdUrl', 'slskdApiKey'],
  bookshelf: ['bookshelfUrl', 'bookshelfApiKey'],
  spotify: ['spotifyClientId', 'spotifyClientSecret'],
} as const;

const SLSKD_QUALITIES = new Set(['mp3-320', 'flac', 'any-lossless', 'mp3-any']);

async function get(_r: HttpRequest) {
  const c = getServerConfig();
  const [radarrProfiles, sonarrProfiles] = await Promise.all([
    c.radarrUrl && c.radarrApiKey ? new RadarrClient(c.radarrUrl, c.radarrApiKey).getQualityProfiles() : Promise.resolve([]),
    c.sonarrUrl && c.sonarrApiKey ? new SonarrClient(c.sonarrUrl, c.sonarrApiKey).getQualityProfiles() : Promise.resolve([]),
  ]);
  return HttpResponse.json({
    features: { youtubeEnabled: c.youtubeEnabled !== false },
    integrations: Object.entries(fields).map(([id, [urlField, keyField]]) => {
      const isTmdb = id === 'tmdb';
      const isTrakt = id === 'trakt';
      const isSpotify = id === 'spotify';
      const url = isTrakt ? 'https://api.trakt.tv' : isTmdb ? 'https://api.themoviedb.org/3' : isSpotify ? c.spotifyClientId || '' : (c as any)[urlField] || '';
      const configured = isTrakt ? Boolean(c.traktClientId) && c.traktEnabled !== false : isTmdb
        ? Boolean(c.tmdbApiKey)
        : isSpotify
          ? Boolean(c.spotifyClientId && c.spotifyClientSecret)
          : Boolean((c as any)[urlField] && (id === 'qbittorrent' || (c as any)[keyField]));
      const credentialSet = Boolean((c as any)[keyField]);
      const name =
        id === 'slskd' ? 'slskd (Soulseek Music)'
        : id === 'bookshelf' ? 'Bookshelf (Books)'
        : id === 'qbittorrent' ? 'qBittorrent'
        : id === 'radarr' ? 'Radarr'
        : id === 'sonarr' ? 'Sonarr'
        : id === 'trakt' ? 'Trakt Recommendations'
        : id === 'tmdb' ? 'TMDB'
        : 'Spotify (Optional Client ID & Secret)';
      return {
        id,
        name,
        url,
        configured,
        credentialSet,
        ...(isTrakt ? { enabled: c.traktEnabled !== false } : {}),
        ...(id === 'qbittorrent' ? { username: c.qbittorrentUsername || '' } : {}),
        ...(id === 'radarr' ? { qualityProfileId: c.radarrQualityProfileId || 1, qualityProfiles: radarrProfiles } : {}),
        ...(id === 'sonarr' ? { qualityProfileId: c.sonarrQualityProfileId || 1, qualityProfiles: sonarrProfiles } : {}),
        ...(id === 'slskd' ? { qualityPreference: c.slskdQualityPreference || 'mp3-320' } : {}),
      };
    }),
    downloadsPath: c.downloadsPath || '/downloads',
    booksPath: c.booksPath || '/books',
    musicPath: c.musicPath || '/music',
  });
}

async function post(r: HttpRequest) {
  const body = await r.json().catch(() => null);
  if (body?.integration === 'youtube' && body.action === 'save') {
    if (typeof body.enabled !== 'boolean') return HttpResponse.json({ error: 'YouTube enabled must be a boolean' }, { status: 400 });
    saveServerConfig({ youtubeEnabled: body.enabled });
    if (body.enabled) processNextDownload();
    return HttpResponse.json({ success: true, features: { youtubeEnabled: body.enabled } });
  }
  if (!body || !Object.hasOwn(fields, body.integration) || !['save', 'test'].includes(body.action)) {
    return HttpResponse.json({ error: 'Choose a supported integration and action' }, { status: 400 });
  }
  const id = body.integration as keyof typeof fields;
  const [urlField, secretField] = fields[id];
  const c = getServerConfig();
  const savedUrl = String((c as any)[urlField] || '').trim().replace(/\/+$/, '');
  const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim().replace(/\/+$/, '') : savedUrl;
  if (url && id !== 'tmdb' && id !== 'trakt' && id !== 'spotify') {
    try {
      const u = new URL(url);
      if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) throw Error();
    } catch {
      return HttpResponse.json({ error: 'Enter an HTTP(S) server URL without embedded credentials, query or fragment' }, { status: 400 });
    }
  }
  if (body.secret !== undefined && (typeof body.secret !== 'string' || body.secret.length > 8192 || /[\r\n\0]/.test(body.secret))) {
    return HttpResponse.json({ error: 'Invalid credential' }, { status: 400 });
  }
  const urlChanged = id !== 'tmdb' && id !== 'trakt' && id !== 'spotify' && Boolean(typeof body.url === 'string' && body.url.trim()) && url !== savedUrl;
  if (body.action === 'test' && urlChanged && !body.secret && (c as any)[secretField]) {
    return HttpResponse.json({ error: 'Re-enter the credential when testing a different server URL' }, { status: 400 });
  }
  const secret = body.secret || (!urlChanged ? (c as any)[secretField] || '' : '');
  const username = typeof body.username === 'string' ? body.username : (!urlChanged ? c.qbittorrentUsername || '' : '');
  if (body.action === 'test' && !url && id !== 'tmdb' && id !== 'trakt' && id !== 'spotify') {
    return HttpResponse.json({ error: 'Enter a server URL before testing' }, { status: 400 });
  }
  if (body.action === 'test') {
    try {
      let result: any;
      if (id === 'trakt') result = await new TraktSuggestions(secret).testConnection();
      else if (id === 'tmdb') result = await new TmdbClient(secret).testConnection();
      else if (id === 'qbittorrent') result = await new QBittorrentClient(url, username, secret).testConnection();
      else if (id === 'radarr') result = await new RadarrClient(url, secret).testConnection();
      else if (id === 'sonarr') result = await new SonarrClient(url, secret).testConnection();
      else if (id === 'slskd') result = await new SlskdClient(url, secret).testConnection();
      else if (id === 'bookshelf') result = await new BookshelfClient(url, secret).testConnection();
      else if (id === 'spotify') result = { success: true, version: 'Spotify Web API' };
      return HttpResponse.json({ success: result.success, ...('version' in result && result.version ? { version: result.version } : {}) });
    } catch {
      return HttpResponse.json({ success: false, error: 'Connection failed. Check the URL, credential and upstream service.' }, { status: 502 });
    }
  }
  const patch: Record<string, string | number | boolean> = {};
  if (id === 'trakt' && body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return HttpResponse.json({ error: 'Enabled must be a boolean' }, { status: 400 });
    patch.traktEnabled = body.enabled;
  }
  if (id === 'spotify') {
    if (body.url !== undefined) patch.spotifyClientId = body.url.trim();
    if (body.secret) patch.spotifyClientSecret = body.secret;
  } else {
    if (urlField) patch[urlField] = url;
    if (body.secret) patch[secretField] = body.secret;
    if (id === 'qbittorrent') patch.qbittorrentUsername = username;
  }
  if ((id === 'radarr' || id === 'sonarr') && body.qualityProfileId !== undefined) {
    const qid = Number(body.qualityProfileId);
    if (!Number.isInteger(qid) || qid < 1) return HttpResponse.json({ error: 'Quality profile ID must be a positive integer' }, { status: 400 });
    patch[id === 'radarr' ? 'radarrQualityProfileId' : 'sonarrQualityProfileId'] = qid;
  }
  if (id === 'slskd' && body.qualityPreference !== undefined) {
    if (typeof body.qualityPreference !== 'string' || !SLSKD_QUALITIES.has(body.qualityPreference)) {
      return HttpResponse.json({ error: 'Invalid slskd quality preference' }, { status: 400 });
    }
    patch.slskdQualityPreference = body.qualityPreference;
  }
  if (body.booksPath !== undefined) {
    if (typeof body.booksPath !== 'string' || !body.booksPath.startsWith('/') || /[\r\n\0]/.test(body.booksPath)) {
      return HttpResponse.json({ error: 'Books path must be an absolute path inside the backend container' }, { status: 400 });
    }
    patch.booksPath = body.booksPath;
  }
  if (body.musicPath !== undefined) {
    if (typeof body.musicPath !== 'string' || !body.musicPath.startsWith('/') || /[\r\n\0]/.test(body.musicPath)) {
      return HttpResponse.json({ error: 'Music path must be an absolute path inside the backend container' }, { status: 400 });
    }
    patch.musicPath = body.musicPath;
  }
  if (body.downloadsPath !== undefined) {
    if (typeof body.downloadsPath !== 'string' || !body.downloadsPath.startsWith('/') || /[\r\n\0]/.test(body.downloadsPath)) {
      return HttpResponse.json({ error: 'Downloads path must be an absolute path inside the backend container' }, { status: 400 });
    }
    patch.downloadsPath = body.downloadsPath;
  }
  saveServerConfig(patch);
  return HttpResponse.json({ success: true });
}

export const GET = withParentalControls(get);
export const POST = withParentalControls(post);
