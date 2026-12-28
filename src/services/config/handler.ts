import { withParentalControls } from '@/lib/parental-controls';
import { HttpRequest, HttpResponse } from '@/http';
import { QBittorrentClient } from '@/lib/qbittorrent';
import { RadarrClient } from '@/lib/radarr';
import { SonarrClient } from '@/lib/sonarr';
import { TmdbClient } from '@/lib/tmdb';
import { getServerConfig, saveServerConfig } from '@/lib/config';
import { getHomeflixProfiles } from '@/lib/profiles';
import { listNativeLibraryItems } from '@/lib/native-media';

async function handleGET(_request: HttpRequest) {
  const config = getServerConfig();
  const profiles = await getHomeflixProfiles();

  const isTmdbConfigured = Boolean(config.tmdbApiKey);
  const isQbittorrentConfigured = Boolean(config.qbittorrentUrl);
  const isRadarrConfigured = Boolean(config.radarrUrl && config.radarrApiKey);
  const isSonarrConfigured = Boolean(config.sonarrUrl && config.sonarrApiKey);
  const hasNativeMedia = listNativeLibraryItems({ limit: 1 }).length > 0;
  const isConfigured = config.isConfigured || hasNativeMedia || profiles.length > 0;
  const isSetupNeeded = profiles.length === 0;

  return HttpResponse.json({
    appName: config.appName || 'HomeStream',
    youtubeEnabled: config.youtubeEnabled !== false,
    hasTmdbKey: isTmdbConfigured,
    hasTraktClientId: Boolean(config.traktClientId),
    isTmdbConfigured,
    qbittorrentUrl: config.qbittorrentUrl,
    qbittorrentUsername: config.qbittorrentUsername,
    hasQbittorrentPassword: Boolean(config.qbittorrentPassword),
    downloadsPath: config.downloadsPath || '/downloads',
    radarrUrl: config.radarrUrl,
    hasRadarrKey: Boolean(config.radarrApiKey),
    sonarrUrl: config.sonarrUrl,
    hasSonarrKey: Boolean(config.sonarrApiKey),
    isConfigured,
    mediaEngine: 'native',
    isQbittorrentConfigured,
    isRadarrConfigured,
    isSonarrConfigured,
    isSetupNeeded,
    profilesCount: profiles.length,
  });
}

function validTestUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const u = new URL(trimmed);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash) return null;
    return trimmed;
  } catch {
    return null;
  }
}

async function handlePOST(request: HttpRequest) {
  try {
    const body = await request.json();
    const action = request.nextUrl.searchParams.get('action') || body.action;

    if (action === 'save') {
      const saved = saveServerConfig({
        tmdbApiKey: body.tmdbApiKey,
        traktClientId: body.traktClientId,
        qbittorrentUrl: body.qbittorrentUrl,
        qbittorrentUsername: body.qbittorrentUsername,
        qbittorrentPassword: body.qbittorrentPassword,
        downloadsPath: body.downloadsPath,
        radarrUrl: body.radarrUrl,
        radarrApiKey: body.radarrApiKey,
        sonarrUrl: body.sonarrUrl,
        sonarrApiKey: body.sonarrApiKey,
      });

      return HttpResponse.json({
        success: true,
        config: {
          hasTmdbKey: Boolean(saved.tmdbApiKey),
          hasTraktClientId: Boolean(saved.traktClientId),
          qbittorrentUrl: saved.qbittorrentUrl,
          hasQbittorrentPassword: Boolean(saved.qbittorrentPassword),
          downloadsPath: saved.downloadsPath,
          radarrUrl: saved.radarrUrl,
          hasRadarrKey: Boolean(saved.radarrApiKey),
          sonarrUrl: saved.sonarrUrl,
          hasSonarrKey: Boolean(saved.sonarrApiKey),
          isConfigured: saved.isConfigured,
        },
      });
    }

    if (action === 'test-tmdb') {
      const client = new TmdbClient(typeof body.apiKey === 'string' && body.apiKey ? body.apiKey : undefined);
      const res = await client.testConnection();
      return HttpResponse.json(res);
    }

    if (action === 'test-qbittorrent') {
      const cfg = getServerConfig();
      const url = validTestUrl(body.url);
      if (!url) return HttpResponse.json({ success: false, error: 'Enter a valid HTTP(S) server URL' }, { status: 400 });
      const savedUrl = (cfg.qbittorrentUrl || '').trim().replace(/\/+$/, '');
      if (url !== savedUrl && !body.password && cfg.qbittorrentPassword) {
        return HttpResponse.json({ success: false, error: 'Re-enter the password when testing a different server URL' }, { status: 400 });
      }
      const password = body.password || (url === savedUrl ? cfg.qbittorrentPassword : '');
      const username = typeof body.username === 'string' ? body.username : (url === savedUrl ? cfg.qbittorrentUsername : '');
      const client = new QBittorrentClient(url, username, password);
      const res = await client.testConnection();
      return HttpResponse.json(res);
    }

    if (action === 'test-radarr') {
      const cfg = getServerConfig();
      const url = validTestUrl(body.url);
      if (!url) return HttpResponse.json({ success: false, error: 'Enter a valid HTTP(S) server URL' }, { status: 400 });
      const savedUrl = (cfg.radarrUrl || '').trim().replace(/\/+$/, '');
      if (url !== savedUrl && !body.apiKey && cfg.radarrApiKey) {
        return HttpResponse.json({ success: false, error: 'Re-enter the API key when testing a different server URL' }, { status: 400 });
      }
      const apiKey = body.apiKey || (url === savedUrl ? cfg.radarrApiKey : '');
      const client = new RadarrClient(url, apiKey);
      const res = await client.testConnection();
      return HttpResponse.json(res);
    }

    if (action === 'test-sonarr') {
      const cfg = getServerConfig();
      const url = validTestUrl(body.url);
      if (!url) return HttpResponse.json({ success: false, error: 'Enter a valid HTTP(S) server URL' }, { status: 400 });
      const savedUrl = (cfg.sonarrUrl || '').trim().replace(/\/+$/, '');
      if (url !== savedUrl && !body.apiKey && cfg.sonarrApiKey) {
        return HttpResponse.json({ success: false, error: 'Re-enter the API key when testing a different server URL' }, { status: 400 });
      }
      const apiKey = body.apiKey || (url === savedUrl ? cfg.sonarrApiKey : '');
      const client = new SonarrClient(url, apiKey);
      const res = await client.testConnection();
      return HttpResponse.json(res);
    }

    return HttpResponse.json({ error: 'Invalid action' }, { status: 400 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return HttpResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export const GET = withParentalControls(handleGET);
export const POST = withParentalControls(handlePOST);
