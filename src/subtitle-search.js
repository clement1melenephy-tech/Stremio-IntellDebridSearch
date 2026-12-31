// src/subtitle-search.js

const SUBTITLE_PROVIDERS = [
  {
    name: 'OpenSubtitles',
    baseUrl: 'https://strem.io',
    supportsKitsu: false,
  },
  {
    name: 'SubSense',
    // Replace with your self-hosted or configured SubSense base URL if needed
    baseUrl: process.env.SUBSENSE_URL || 'https://elfhosted.com',
    supportsKitsu: true,
  },
];

const ALLOWED_LANGUAGES = ['eng'];

/**
 * Translates single-season IMDb Donghua IDs (e.g., tt12879782:1:206)
 * into Kitsu cour ID + relative episode number for PenguPlay / anime subtitle sources.
 */
const DONGHUA_COUR_MAP = {
  // A Record of a Mortal's Journey to Immortality (tt12879782)
  tt12879782: [
    { startAbs: 1,   endAbs: 21,  kitsuId: '43188', offset: 0 },   // Season 1
    { startAbs: 22,  endAbs: 45,  kitsuId: '44983', offset: 21 },  // Battle at Yan Jing
    { startAbs: 46,  endAbs: 72,  kitsuId: '46321', offset: 45 },  // S2 Part 2
    { startAbs: 73,  endAbs: 124, kitsuId: '47892', offset: 72 },  // Outer Sea
    { startAbs: 125, endAbs: 176, kitsuId: '49104', offset: 124 }, // S4
    { startAbs: 177, endAbs: 228, kitsuId: '50215', offset: 176 }, // Current Cour (Ep 206 -> Cour Ep 30)
  ],
};

/**
 * Extracts clean title and absolute episode number from a Debrid cloud filename.
 * e.g., "[FSP DN] A Record of a Mortal's Journey to Immortality - 206 [1080p].mkv"
 */
export function parseDebridFilename(filename) {
  if (!filename) return null;
  const cleanName = filename
    .replace(/\[.*?\]|\(.*?\)/g, ' ')
    .replace(/\.(mkv|mp4|avi|webm)$/i, '')
    .trim();

  // Matches "- 206", "EP206", "E206", "Episode 206"
  const epMatch = cleanName.match(/(?:-\s*|EP|E|Episode\s*)(\d{1,4})(?!\d|p)/i);
  const absoluteEpisode = epMatch ? parseInt(epMatch[1], 10) : null;

  const title = epMatch
    ? cleanName.slice(0, epMatch.index).replace(/[-._]+$/, '').trim()
    : cleanName;

  return { title, absoluteEpisode, rawFilename: filename };
}

/**
 * Translates an IMDb ID (tt12879782:1:206) to a Kitsu ID (kitsu:50215:30) if mapped.
 */
export function translateImdbToKitsuId(id) {
  if (!id || !id.startsWith('tt')) return null;
  const [imdbId, seasonStr, epStr] = id.split(':');
  const cours = DONGHUA_COUR_MAP[imdbId];
  if (!cours || Number(seasonStr) !== 1 || !epStr) return null;

  const absEp = Number(epStr);
  const cour = cours.find((c) => absEp >= c.startAbs && absEp <= c.endAbs);
  if (!cour) return null;

  return `kitsu:${cour.kitsuId}:${absEp - cour.offset}`;
}

/**
 * Internal helper to query a single Stremio subtitle provider
 */
async function queryProvider(provider, type, queryId, extraSegment) {
  const url = `${provider.baseUrl}/subtitles/${type}/${encodeURIComponent(queryId)}${extraSegment}.json`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
    if (!res.ok) return [];
    const data = await res.json();

    return (data.subtitles || [])
      .filter((sub) => {
        if (!ALLOWED_LANGUAGES.length) return true;
        const lang = (sub.lang || '').toLowerCase();
        return (
          ALLOWED_LANGUAGES.includes(lang) ||
          (lang === 'en' && ALLOWED_LANGUAGES.includes('eng'))
        );
      })
      .map((sub, idx) => ({
        ...sub,
        id: `${provider.name.toLowerCase()}-${sub.id || idx}`,
      }));
  } catch (err) {
    console.error(`[SubtitleSearch] ${provider.name} error (${queryId}):`, err.message);
    return [];
  }
}

export async function fetchExternalSubtitles(type, id, extra = {}) {
  const params = new URLSearchParams();
  if (extra.filename) params.set('filename', extra.filename);
  if (extra.videoSize) params.set('videoSize', String(extra.videoSize));
  if (extra.videoHash) params.set('videoHash', extra.videoHash);

  const extraString = params.toString();
  const extraSegment = extraString ? `/${extraString}` : '';

  const isKitsuOrAnimeId = /^(kitsu|mal|anilist):/i.test(id);
  const translatedKitsuId = translateImdbToKitsuId(id);

  const requests = [];

  for (const provider of SUBTITLE_PROVIDERS) {
    // 1. Primary lookup using the resolved ID (tt... or kitsu:...)
    if (isKitsuOrAnimeId && !provider.supportsKitsu) {
      // Skip OpenSubtitles for raw kitsu/mal/anilist IDs
      continue;
    }
    requests.push(queryProvider(provider, type, id, extraSegment));

    // 2. Secondary PenguPlay / Kitsu cour-translated lookup for multi-cour Donghua
    if (translatedKitsuId && provider.supportsKitsu) {
      requests.push(queryProvider(provider, 'series', translatedKitsuId, extraSegment));
    }
  }

  const results = await Promise.all(requests);
  const merged = results.flat();

  // Deduplicate identical subtitle URLs across providers
  const seenUrls = new Set();
  return merged.filter((sub) => {
    if (!sub.url || seenUrls.has(sub.url)) return false;
    seenUrls.add(sub.url);
    return true;
  });
}
