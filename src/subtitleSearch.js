// Add the base URLs (everything BEFORE /manifest.json) of the subtitle addons you want to query
const SUBTITLE_PROVIDERS = [
  {
    name: 'OpenSubtitles',
    baseUrl: 'https://strem.io',
  },
  // Optional: Uncomment and paste your configured SubSense or PenguPlay base URL (no trailing slash)
  // {
  //   name: 'SubSense',
  //   baseUrl: 'https://nepiraw.com',
  // },
  // {
  //   name: 'PenguPlay',
  //   baseUrl: 'https://pengu.uk',
  // },
];

// Optional: Filter languages (use ISO-639-2 3-letter codes like 'eng', 'spa', 'fre', or leave empty [] for all)
const ALLOWED_LANGUAGES = ['eng'];

export async function fetchExternalSubtitles(type, id, extra = {}) {
  const params = new URLSearchParams();
  if (extra.filename) params.set('filename', extra.filename);
  if (extra.videoSize) params.set('videoSize', String(extra.videoSize));
  if (extra.videoHash) params.set('videoHash', extra.videoHash);

  const extraString = params.toString();
  const extraSegment = extraString ? `/${extraString}` : '';

  const requests = SUBTITLE_PROVIDERS.map(async (provider) => {
    const url = `${provider.baseUrl}/subtitles/${type}/${id}${extraSegment}.json`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return [];
      const data = await res.json();

      return (data.subtitles || [])
        .filter((sub) => {
          if (!ALLOWED_LANGUAGES.length) return true;
          const lang = (sub.lang || '').toLowerCase();
          return ALLOWED_LANGUAGES.includes(lang) || (lang === 'en' && ALLOWED_LANGUAGES.includes('eng'));
        })
        .map((sub, idx) => ({
          ...sub,
          id: `${provider.name.toLowerCase()}-${sub.id || idx}`,
        }));
    } catch (err) {
      console.error(`[SubtitleSearch] ${provider.name} error:`, err.message);
      return [];
    }
  });

  const results = await Promise.all(requests);
  return results.flat();
}
