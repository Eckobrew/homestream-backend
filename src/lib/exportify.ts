import zlib from 'node:zlib';

export interface ExportifyTrack {
  title: string;
  artist: string;
  album: string;
  durationSeconds: number;
  spotifyTrackId?: string;
  coverUrl?: string;
}

export interface ExportifyPlaylistFile {
  name: string;
  content: string;
}

/**
 * Checks if a string looks like an Exportify CSV.
 */
export function isExportifyCsv(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  const firstLine = text.trim().split(/\r?\n/)[0].toLowerCase();
  return (
    (firstLine.includes('track uri') || firstLine.includes('track name') || firstLine.includes('artist name') || firstLine.includes('spotify:track:')) &&
    firstLine.includes(',')
  );
}

/**
 * Parses an Exportify CSV file into structured track objects.
 */
export function parseExportifyCsv(csvContent: string): ExportifyTrack[] {
  if (!csvContent || typeof csvContent !== 'string') return [];

  const content = csvContent.replace(/^\uFEFF/, ''); // strip BOM
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let currentField = '';
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    const nextChar = content[i + 1];

    if (inQuotes) {
      if (char === '"') {
        if (nextChar === '"') {
          currentField += '"';
          i++; // skip escaped quote
        } else {
          inQuotes = false;
        }
      } else {
        currentField += char;
      }
    } else {
      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        currentRow.push(currentField);
        currentField = '';
      } else if (char === '\r') {
        if (nextChar === '\n') i++;
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = '';
      } else if (char === '\n') {
        currentRow.push(currentField);
        rows.push(currentRow);
        currentRow = [];
        currentField = '';
      } else {
        currentField += char;
      }
    }
  }

  if (currentField || currentRow.length > 0) {
    currentRow.push(currentField);
    rows.push(currentRow);
  }

  if (rows.length < 2) return [];

  // Parse header
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const titleIdx = headers.findIndex((h) => h === 'track name' || h === 'title' || h === 'name' || h === 'song');
  const artistIdx = headers.findIndex((h) => h === 'artist name(s)' || h === 'artist name' || h === 'artist(s)' || h === 'artist');
  const albumIdx = headers.findIndex((h) => h === 'album name' || h === 'album');
  const durationIdx = headers.findIndex((h) => h.includes('duration') || h === 'length');
  const uriIdx = headers.findIndex((h) => h.includes('track uri') || h === 'uri' || h === 'spotify uri');

  if (titleIdx === -1 && artistIdx === -1) {
    return [];
  }

  const tracks: ExportifyTrack[] = [];
  for (let r = 1; r < rows.length; r++) {
    const row = rows[r];
    if (!row || row.length === 0 || (row.length === 1 && !row[0].trim())) continue;

    const title = titleIdx !== -1 && row[titleIdx] ? row[titleIdx].trim() : '';
    const artist = artistIdx !== -1 && row[artistIdx] ? row[artistIdx].trim() : '';
    const album = albumIdx !== -1 && row[albumIdx] ? row[albumIdx].trim() : '';

    if (!title && !artist) continue;

    let durationSeconds = 0;
    if (durationIdx !== -1 && row[durationIdx]) {
      const parsedDur = parseFloat(row[durationIdx].replace(/[^0-9.]/g, ''));
      if (!isNaN(parsedDur)) {
        durationSeconds = parsedDur > 1000 ? Math.round(parsedDur / 1000) : Math.round(parsedDur);
      }
    }

    let spotifyTrackId: string | undefined;
    if (uriIdx !== -1 && row[uriIdx]) {
      const uri = row[uriIdx].trim();
      const match = uri.match(/spotify:track:([a-zA-Z0-9]+)/);
      if (match) {
        spotifyTrackId = match[1];
      } else if (/^[a-zA-Z0-9]{22}$/.test(uri)) {
        spotifyTrackId = uri;
      }
    }

    tracks.push({
      title: title || 'Unknown Title',
      artist: artist || 'Unknown Artist',
      album: album || 'Unknown Album',
      durationSeconds,
      spotifyTrackId,
    });
  }

  return tracks;
}

/**
 * Extracts all .csv files from an Exportify zip archive.
 */
const MAX_ZIP_ENTRIES = 100;
const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_RATIO = 50;
const MAX_EOCD_SCAN_BYTES = 65535 + 22;

export function parseExportifyZip(zipBuffer: Buffer): ExportifyPlaylistFile[] {
  const entries: ExportifyPlaylistFile[] = [];
  if (!zipBuffer || zipBuffer.length < 22) return entries;

  // Find End of Central Directory (EOCD) within the spec-bounded comment window.
  const minOffset = Math.max(0, zipBuffer.length - MAX_EOCD_SCAN_BYTES);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= minOffset; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset !== -1) {
    const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
    const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
    const cdCount = zipBuffer.readUInt16LE(eocdOffset + 10);
    if (cdCount > MAX_ZIP_ENTRIES || cdOffset > zipBuffer.length || cdOffset + cdSize > eocdOffset) {
      throw new Error('ZIP archive exceeds safety limits or is malformed');
    }
    let cur = cdOffset;
    let totalExtracted = 0;
    for (let c = 0; c < cdCount && cur + 46 <= eocdOffset; c++) {
      if (zipBuffer.readUInt32LE(cur) !== 0x02014b50) break;
      const method = zipBuffer.readUInt16LE(cur + 10);
      const compSize = zipBuffer.readUInt32LE(cur + 20);
      const uncompSize = zipBuffer.readUInt32LE(cur + 24);
      const nameLen = zipBuffer.readUInt16LE(cur + 28);
      const extraLen = zipBuffer.readUInt16LE(cur + 30);
      const commentLen = zipBuffer.readUInt16LE(cur + 32);
      const localHeaderOffset = zipBuffer.readUInt32LE(cur + 42);
      if (cur + 46 + nameLen + extraLen + commentLen > zipBuffer.length) break;

      const name = zipBuffer.subarray(cur + 46, cur + 46 + nameLen).toString('utf8');
      cur += 46 + nameLen + extraLen + commentLen;

      if (name.endsWith('/') || !name.toLowerCase().endsWith('.csv') || name.startsWith('__MACOSX/')) continue;
      if (uncompSize > MAX_ZIP_ENTRY_BYTES || totalExtracted + uncompSize > MAX_ZIP_TOTAL_BYTES) {
        throw new Error('ZIP archive exceeds uncompressed size limit');
      }
      if (method === 8 && compSize > 0 && uncompSize / compSize > MAX_ZIP_RATIO) {
        throw new Error('ZIP archive compression ratio exceeds safety limit');
      }

      if (localHeaderOffset + 30 <= cdOffset && zipBuffer.readUInt32LE(localHeaderOffset) === 0x04034b50) {
        const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        if (dataStart < localHeaderOffset + 30 || dataStart + compSize > cdOffset) continue;
        const compData = zipBuffer.subarray(dataStart, dataStart + compSize);

        try {
          let raw: Buffer | null = null;
          if (method === 0) {
            if (compData.length > MAX_ZIP_ENTRY_BYTES) throw new Error('ZIP entry exceeds size limit');
            raw = compData;
          } else if (method === 8) {
            raw = zlib.inflateRawSync(compData, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
            if (compData.length > 0 && raw.length / compData.length > MAX_ZIP_RATIO) {
              throw new Error('ZIP entry compression ratio exceeds safety limit');
            }
          }
          if (raw) {
            totalExtracted += raw.length;
            if (totalExtracted > MAX_ZIP_TOTAL_BYTES) throw new Error('ZIP archive exceeds uncompressed size limit');
            const content = raw.toString('utf8');
            if (content) {
              const cleanName = name.split('/').pop()?.replace(/\.csv$/i, '') || name;
              entries.push({ name: cleanName, content });
            }
          }
        } catch (err: any) {
          if (/safety limit|size limit/.test(String(err?.message || ''))) throw err;
          console.warn(`[exportify] Failed extracting ${name} from zip:`, err.message);
        }
      }
    }
  }

  return entries;
}
