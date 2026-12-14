import { getServerConfig, sanitizeUrl } from './config';
import { matchesMovieRelease } from './release-match';
import { loadArrReleasePolicy, rankArrReleases } from './arr-release-policy';

export interface RadarrMovie {
  id: number;
  title: string;
  tmdbId: number;
  year?: number;
  path?: string;
  monitored?: boolean;
  hasFile?: boolean;
  sizeOnDisk?: number;
  runtime?: number;
  qualityProfileId?: number;
}

export interface RadarrRelease {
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
  infoHash?: string;
  tmdbId?: number;
  movieTitles?: string[];
  approved?: boolean;
  rejected?: boolean;
  rejections?: string[];
}

export class RadarrClient {
  private baseUrl: string;
  private apiKey: string;

  constructor(url?: string, apiKey?: string) {
    const config = getServerConfig();
    this.baseUrl = sanitizeUrl(url || config.radarrUrl || '');
    this.apiKey = apiKey || config.radarrApiKey || '';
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
      return { success: false, error: 'Radarr URL or API key is missing' };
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

  async getMovieByTmdbStrict(tmdbId:number):Promise<RadarrMovie|null> {
    if(!this.isConfigured())throw new Error('Radarr is not configured');
    const res=await fetch(`${this.baseUrl}/api/v3/movie?tmdbId=${tmdbId}`,{headers:this.getHeaders(),signal:AbortSignal.timeout(10000)});
    if(!res.ok)throw new Error(`Radarr lookup failed (${res.status})`);
    const movies=await res.json() as RadarrMovie[];
    if(!Array.isArray(movies))throw new Error('Invalid Radarr movie response');
    return movies.find(movie=>movie.tmdbId===tmdbId)||null;
  }
  async getMovieByTmdb(tmdbId:number):Promise<RadarrMovie|null> {
    try{return await this.getMovieByTmdbStrict(tmdbId);}catch{return null;}
  }

  async lookupMovie(tmdbId: number): Promise<any | null> {
    if (!this.isConfigured()) return null;
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/movie/lookup?term=tmdb:${tmdbId}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) return null;
      const movies = await res.json();
      return Array.isArray(movies) && movies.length > 0 ? movies[0] : null;
    } catch {
      return null;
    }
  }

  async getRootFolderPath(fallback = '/movies'): Promise<string> {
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

  async ensureMovie(tmdbId: number): Promise<RadarrMovie | null> {
    const existing = await this.getMovieByTmdb(tmdbId);
    if (existing) return existing;

    const lookup = await this.lookupMovie(tmdbId);
    if (!lookup) return null;

    try {
      const rootFolderPath = lookup.rootFolderPath || (await this.getRootFolderPath('/movies'));
      // Add unmonitored so Radarr does not auto-download to disk
      const payload = {
        ...lookup,
        monitored: false,
        addOptions: {
          searchForMovie: false,
        },
        rootFolderPath,
        qualityProfileId: getServerConfig().radarrQualityProfileId || lookup.qualityProfileId || 1,
      };

      const res = await fetch(`${this.baseUrl}/api/v3/movie`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  async requestMovie(tmdbId: number, qualityProfileId?: number, onlyNew = false): Promise<{ success: boolean; error?: string; movie?: RadarrMovie }> {
    if (!this.isConfigured()) return { success: false, error: 'Radarr is not configured' };

    let movie = onlyNew ? await this.getMovieByTmdbStrict(tmdbId) : await this.getMovieByTmdb(tmdbId);
    if(onlyNew && movie)return {success:false,error:'Movie already exists in Radarr; ownership remains manual'};
    if (!movie) {
      const lookup = await this.lookupMovie(tmdbId);
      if (!lookup) return { success: false, error: 'Movie not found on TMDB / Radarr' };

      const rootFolderPath = lookup.rootFolderPath || (await this.getRootFolderPath('/movies'));
      const payload = {
        ...lookup,
        monitored: true,
        addOptions: {
          searchForMovie: true,
        },
        rootFolderPath,
        qualityProfileId: qualityProfileId || getServerConfig().radarrQualityProfileId || lookup.qualityProfileId || 1,
      };

      const res = await fetch(`${this.baseUrl}/api/v3/movie`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        const errData = await res.json().catch(() => null);
        return { success: false, error: errData?.[0]?.errorMessage || `HTTP ${res.status}` };
      }
      movie = await res.json();
    } else {
      // Stream discovery adds titles unmonitored; a library request must enable them.
      const update = await fetch(`${this.baseUrl}/api/v3/movie/${movie.id}`, {
        method: 'PUT', headers: this.getHeaders(),
        body: JSON.stringify({ ...movie, monitored: true,
          qualityProfileId: qualityProfileId || movie.qualityProfileId || getServerConfig().radarrQualityProfileId || 1 }),
        signal: AbortSignal.timeout(15000),
      });
      if (!update.ok) return { success: false, error: `Radarr could not monitor this movie (HTTP ${update.status})` };
      movie = await update.json();
      const search = await fetch(`${this.baseUrl}/api/v3/command`, {
        method: 'POST', headers: this.getHeaders(),
        body: JSON.stringify({ name: 'MoviesSearch', movieIds: [movie!.id] }),
        signal: AbortSignal.timeout(10000),
      });
      if (!search.ok) return { success: false, error: `Radarr search failed (HTTP ${search.status})` };
    }

    return { success: true, movie: movie || undefined };
  }

  async deleteMovie(movieId: number, deleteFiles = true): Promise<boolean> {
    if (!this.isConfigured() || !Number.isInteger(movieId) || movieId <= 0) return false;
    try {
      const res = await fetch(
        `${this.baseUrl}/api/v3/movie/${movieId}?deleteFiles=${deleteFiles ? 'true' : 'false'}&addImportExclusion=false`,
        { method: 'DELETE', headers: this.getHeaders(), signal: AbortSignal.timeout(15000) }
      );
      return res.ok || res.status === 404;
    } catch {
      return false;
    }
  }

  async getReleases(movieId: number, timeoutMs = 45000): Promise<RadarrRelease[]> {
    if (!this.isConfigured()) return [];
    try {
      const res = await fetch(`${this.baseUrl}/api/v3/release?movieId=${movieId}`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? data : [];
    } catch (err) {
      console.warn('[Radarr] Release search timed out or failed:', err);
      return [];
    }
  }

  async getBestRelease(tmdbId: number): Promise<RadarrRelease | null> {
    const movie = await this.ensureMovie(tmdbId);
    if (!movie?.id) return null;

    const [releases, policy] = await Promise.all([
      this.getReleases(movie.id),
      loadArrReleasePolicy(this.baseUrl, this.apiKey, movie.qualityProfileId),
    ]);
    const torrents = releases.filter(
      r =>
        (r.protocol === 'torrent' || !r.protocol) &&
        (r.downloadUrl || r.magnetUrl) &&
        (r.seeders || 0) > 0 &&
        matchesMovieRelease(r, movie.title, tmdbId, movie.year)
    );

    return rankArrReleases(torrents, policy, movie.runtime)[0] || null;
  }
}
