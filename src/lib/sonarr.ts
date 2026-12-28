import { getServerConfig, sanitizeUrl } from './config';
import { matchesSeriesRelease } from './release-match';
import { loadArrReleasePolicy, rankArrReleases } from './arr-release-policy';

export interface SonarrSeries {
  id: number;
  title: string;
  tvdbId?: number;
  year?: number;
  path?: string;
  monitored?: boolean;
  runtime?: number;
  qualityProfileId?: number;
  seasons?: Array<{
    seasonNumber: number;
    monitored?: boolean;
    statistics?: {
      episodeFileCount?: number;
      episodeCount?: number;
      totalEpisodeCount?: number;
      sizeOnDisk?: number;
    };
  }>;
}

export interface SonarrRelease {
  guid: string;
  title: string;
  size: number;
  downloadUrl?: string;
  magnetUrl?: string;
  infoUrl?: string;
  seeders?: number;
  leechers?: number;
  protocol: 'torrent' | 'usenet';
  indexer?: string;
  quality?: {
    quality?: {
      id?: number;
      name?: string;
      resolution?: number;
    };
  };
  customFormatScore?: number;
  approved?: boolean;
  rejected?: boolean;
  rejections?: string[];
  infoHash?: string;
  seasonNumber?: number;
  episodeNumbers?: number[];
  fullSeason?: boolean;
  tvdbId?: number;
  seriesTitle?: string;
}

export class SonarrClient {
  private baseUrl: string;
  private apiKey: string;

  constructor(url?: string, apiKey?: string) {
    const config = getServerConfig();
    this.baseUrl = sanitizeUrl(url || config.sonarrUrl || '');
    this.apiKey = apiKey || config.sonarrApiKey || '';
  }

  isConfigured(): boolean {
    return Boolean(this.baseUrl && this.apiKey);
  }

  private getHeaders(): Record<string, string> {
    return {
      'X-Api-Key': this.apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async testConnection(): Promise<{ success: boolean; version?: string; error?: string }> {
    if (!this.isConfigured()) {
      return { success: false, error: 'Sonarr URL or API key is missing' };
    }
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/system/status`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) {
        return { success: false, error: `HTTP ${res.status}: ${res.statusText}` };
      }
      const data = await res.json();
      return { success: true, version: data.version || 'Connected' };
    } catch (err: any) {
      return { success: false, error: err.message || 'Connection failed' };
    }
  }

  async getQualityProfiles(): Promise<Array<{ id: number; name: string }>> {
    if (!this.isConfigured()) return [];
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/qualityprofile`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return [];
      const data = await res.json();
      if (!Array.isArray(data)) return [];
      return data
        .filter((p: any) => typeof p?.id === 'number' && typeof p?.name === 'string')
        .map((p: any) => ({ id: p.id, name: p.name }));
    } catch {
      return [];
    }
  }

  async getAllSeriesStrict(): Promise<SonarrSeries[]> {
    if (!this.isConfigured()) throw new Error('Sonarr is not configured');
    const res = await fetch(`${this.baseUrl}/api/v3/series`, {
      headers: this.getHeaders(),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`Sonarr returned HTTP ${res.status}`);
    const data = await res.json();
    if (!Array.isArray(data)) throw new Error('Invalid Sonarr series response');
    return data;
  }

  async getAllSeries(): Promise<SonarrSeries[]> {
    try {
      return await this.getAllSeriesStrict();
    } catch {
      return [];
    }
  }

  async getRootFolderPath(fallback = '/tv'): Promise<string> {
    if (!this.isConfigured()) return fallback;
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/rootfolder`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return fallback;
      const data = await res.json();
      if (Array.isArray(data)) {
        const first = data.find((f: any) => typeof f?.path === 'string' && f.path.trim());
        if (first) return first.path;
      }
    } catch {
      // Fall back to default path
    }
    return fallback;
  }

  async findSeries(
    titleOrTvdb: string | number,
    downloadRequest?: { seasons?: number[]; qualityProfileId?: number }
  ): Promise<SonarrSeries | null> {
    const all = await this.getAllSeries();
    if (typeof titleOrTvdb === 'number') {
      const byTvdb = all.find(s => s.tvdbId === titleOrTvdb);
      if (byTvdb) return byTvdb;
    }

    const cleanInput = String(titleOrTvdb).toLowerCase().replace(/[^a-z0-9]/g, '');
    const matched = typeof titleOrTvdb === 'number' ? undefined : all.find(s => {
      const cleanTitle = s.title.toLowerCase().replace(/[^a-z0-9]/g, '');
      return cleanTitle.includes(cleanInput) || cleanInput.includes(cleanTitle);
    });

    if (matched) return matched;

    // Lookup series if not yet added
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/series/lookup?term=${encodeURIComponent(typeof titleOrTvdb === 'number' ? `tvdb:${titleOrTvdb}` : titleOrTvdb)}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const lookupList = await res.json();
      if (!Array.isArray(lookupList) || lookupList.length === 0) return null;
      const found = lookupList[0];

      const rootFolderPath = found.rootFolderPath || (await this.getRootFolderPath('/tv'));

      // Add download requests with their final monitoring state. Sonarr's asynchronous
      // post-add processing can otherwise overwrite an immediate monitoring PUT.
      // Torrent discovery still adds unmonitored without starting a search.
      const addRes = await fetch(`${this.baseUrl}/api/v3/series`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify({
          ...found,
          monitored: Boolean(downloadRequest),
          seasons: downloadRequest ? found.seasons?.map((season: { seasonNumber: number }) => ({
            ...season,
            monitored: downloadRequest.seasons
              ? downloadRequest.seasons.includes(season.seasonNumber)
              : season.seasonNumber > 0,
          })) : found.seasons,
          addOptions: {
            searchForMissingEpisodes: false,
          },
          rootFolderPath,
          qualityProfileId: downloadRequest?.qualityProfileId || getServerConfig().sonarrQualityProfileId || found.qualityProfileId || 1,
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!addRes.ok) return null;
      return await addRes.json();
    } catch {
      return null;
    }
  }

  async requestSeries(
    titleOrTvdb: string | number,
    seasons?: number[] | 'all',
    qualityProfileId?: number
  ): Promise<{ success: boolean; error?: string; series?: SonarrSeries }> {
    if (!this.isConfigured()) return { success: false, error: 'Sonarr is not configured' };
    const selected = Array.isArray(seasons) ? [...new Set(seasons.filter(n => Number.isInteger(n) && n >= 0))] : undefined;
    if (selected && !selected.length) return { success: false, error: 'Choose at least one season' };
    const series = await this.findSeries(titleOrTvdb, { seasons: selected, qualityProfileId });
    if (!series?.id) return { success: false, error: 'Series not found in Sonarr' };
    const updatedSeasons = series.seasons?.map(season => ({
      ...season,
      monitored: (selected ? selected.includes(season.seasonNumber) : season.seasonNumber > 0) ||
        (series.monitored !== false && season.monitored === true),
    }));
    const update = await fetch(`${this.baseUrl}/api/v3/series/${series.id}`, {
      method: 'PUT', headers: this.getHeaders(),
      body: JSON.stringify({ ...series, monitored: true, seasons: updatedSeasons,
        qualityProfileId: qualityProfileId || series.qualityProfileId || getServerConfig().sonarrQualityProfileId || 1 }),
      signal: AbortSignal.timeout(15000),
    });
    if (!update.ok) return { success: false, error: `Sonarr could not monitor this series (HTTP ${update.status})` };
    const updated: SonarrSeries = await update.json();
    const commands = selected ? selected.map(seasonNumber => ({ name: 'SeasonSearch', seriesId: series.id, seasonNumber }))
      : [{ name: 'SeriesSearch', seriesId: series.id }];
    for (const command of commands) {
      const search = await fetch(`${this.baseUrl}/api/v3/command`, {
        method: 'POST', headers: this.getHeaders(), body: JSON.stringify(command), signal: AbortSignal.timeout(10000),
      });
      if (!search.ok) return { success: false, error: `Sonarr search failed (HTTP ${search.status})` };
    }
    return { success: true, series: updated };
  }

  async getSeriesById(seriesId: number): Promise<SonarrSeries | null> {
    if (!this.isConfigured() || !Number.isInteger(seriesId) || seriesId <= 0) return null;
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/series/${seriesId}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async unmonitorAndDeleteSeasonFiles(
    seriesId: number,
    seasonNumber: number
  ): Promise<{ success: boolean; deletedFiles: number }> {
    if (!this.isConfigured() || !Number.isInteger(seriesId) || seriesId <= 0) {
      return { success: false, deletedFiles: 0 };
    }
    try {
      const series = await this.getSeriesById(seriesId);
      if (!series) return { success: true, deletedFiles: 0 };
      const updatedSeasons = (series.seasons || []).map(season =>
        season.seasonNumber === seasonNumber ? { ...season, monitored: false } : season
      );
      const anyMonitored = updatedSeasons.some(s => s.monitored);
      const putRes = await fetch(`${this.baseUrl}/api/v3/series/${seriesId}`, {
        method: 'PUT',
        headers: this.getHeaders(),
        body: JSON.stringify({ ...series, monitored: anyMonitored, seasons: updatedSeasons }),
        signal: AbortSignal.timeout(15000),
      });
      if (!putRes.ok) return { success: false, deletedFiles: 0 };

      const filesRes = await fetch(`${this.baseUrl}/api/v3/episodefile?seriesId=${seriesId}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(10000),
      });
      let deletedFiles = 0;
      if (filesRes.ok) {
        const files = (await filesRes.json()) as Array<{ id: number; seasonNumber?: number }>;
        for (const file of Array.isArray(files) ? files : []) {
          if (file.seasonNumber !== seasonNumber) continue;
          const del = await fetch(`${this.baseUrl}/api/v3/episodefile/${file.id}`, {
            method: 'DELETE',
            headers: this.getHeaders(),
            signal: AbortSignal.timeout(10000),
          });
          if (del.ok || del.status === 404) deletedFiles++;
        }
      }
      return { success: true, deletedFiles };
    } catch {
      return { success: false, deletedFiles: 0 };
    }
  }

  async getEpisodes(seriesId: number, seasonNumber?: number): Promise<any[]> {
    if (!this.isConfigured()) return [];
    try {
      const url = seasonNumber !== undefined
        ? `${this.baseUrl}/api/v3/episode?seriesId=${seriesId}&seasonNumber=${seasonNumber}`
        : `${this.baseUrl}/api/v3/episode?seriesId=${seriesId}`;
      const res = await fetch(url, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(10000),
      });
      if (!res.ok) return [];
      return await res.json();
    } catch {
      return [];
    }
  }

  async getReleases(
    seriesId: number,
    seasonNumber?: number,
    episodeId?: number,
    timeoutMs = 45000
  ): Promise<SonarrRelease[]> {
    if (!this.isConfigured()) return [];
    try {
      const params = new URLSearchParams();
      if (episodeId !== undefined) {
        params.set('episodeId', String(episodeId));
      } else {
        params.set('seriesId', String(seriesId));
        if (seasonNumber !== undefined) params.set('seasonNumber', String(seasonNumber));
      }

      const res = await fetch(`${this.baseUrl}/api/v3/release?${params.toString()}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (err) {
      console.warn('[Sonarr] Release search timed out or failed:', err);
      return [];
    }
  }

  /**
   * Searches releases for an episode or entire season pack.
   * Handles whole season series torrents seamlessly.
   */
  async getBestRelease(
    titleOrTvdb: string | number,
    seasonNumber: number,
    episodeNumber?: number
  ): Promise<{ release: SonarrRelease; isSeasonPack: boolean; targetEpisode?: number } | null> {
    const series = await this.findSeries(titleOrTvdb);
    if (!series?.id) return null;

    const [episodes, policy] = await Promise.all([
      this.getEpisodes(series.id, seasonNumber),
      loadArrReleasePolicy(this.baseUrl, this.apiKey, series.qualityProfileId),
    ]);
    const target = episodes.find(e => e.episodeNumber === episodeNumber);
    const runtime = target?.runtime || series.runtime;
    const seasonCount = new Set(episodes.filter(e => e.seasonNumber === undefined || e.seasonNumber === seasonNumber).map(e => e.episodeNumber)).size;
    const isPack = (release: SonarrRelease) => Boolean(release.fullSeason ||
      (release.episodeNumbers && release.episodeNumbers.length > 1) || /season\s*\d+|s\d+\b(?!e\d+)/i.test(release.title));
    const coveredEpisodes = (release: SonarrRelease): number | undefined => {
      const explicit = new Set(release.episodeNumbers || []).size;
      return explicit > 1 ? explicit : isPack(release) ? seasonCount || undefined : 1;
    };
    const eligible = (releases: SonarrRelease[]) => rankArrReleases(releases.filter(r =>
      (r.protocol === 'torrent' || !r.protocol) && (r.downloadUrl || r.magnetUrl) && (r.seeders || 0) > 0 &&
      matchesSeriesRelease(r, series.title, series.tvdbId, seasonNumber, episodeNumber)), policy, runtime, coveredEpisodes);

    let torrents = target?.id !== undefined ? eligible(await this.getReleases(series.id, seasonNumber, target.id)) : [];
    // A rejected episode result must not prevent trying an approved season pack.
    if (torrents.length === 0) torrents = eligible(await this.getReleases(series.id, seasonNumber));
    const chosen = torrents[0];
    if (!chosen) return null;
    const isSeasonPack = isPack(chosen);

    return {
      release: chosen,
      isSeasonPack,
      targetEpisode: episodeNumber,
    };
  }
}
