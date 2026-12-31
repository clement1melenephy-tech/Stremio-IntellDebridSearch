import { addonBuilder } from "stremio-addon-sdk";
import StreamProvider from './src/stream-provider.js';
import { getManifest } from './src/config/manifest.js';
import { enrichTorrentMeta } from './src/catalog/meta-enricher.js';
import { logger, setLogOutcome } from './src/utils/logger.js';
import { getProvider, listProviderLibrary } from './src/providers/index.js';
import { ProviderItemGoneError, isProviderError } from './src/providers/errors.js';
import { searchProviderLibrary } from './src/search/provider-search.js';
import { fetchExternalSubtitles, parseDebridFilename } from './src/subtitle-search.js';

const CACHE_MAX_AGE = parseInt(process.env.CACHE_MAX_AGE) || 1 * 60;
const STALE_ERROR_AGE = 1 * 24 * 60 * 60;

const UNANSWERED = Symbol('unanswered');

const builder = new addonBuilder(getManifest());
const build = logger.for('STREAM').at('build');
const convert = logger.for('CATALOG').at('convert');
const subLog = logger.for('SUBTITLES').at('fetch');

builder.defineCatalogHandler(async (args) => {
    if (args.id == 'debridsearch' || args.id == 'IntellDebridSearch') {
        if (!(args.config?.DebridProvider && args.config?.DebridApiKey)) {
            setLogOutcome({ code: 'UNCONFIGURED' });
            return { metas: [] };
        }

        const providerName = args.config.DebridProvider;
        const provider = getProvider(providerName);
        if (!provider) throw new Error(`Unsupported provider: ${providerName}`);

        let torrents = [];

        try {
            if (args.extra.search) {
                const { coordinateSearch } = await import('./src/search/coordinator.js');
                const { getApiConfig } = await import('./src/config/configuration.js');

                const apiConfig = getApiConfig();

                if (apiConfig.hasAdvancedSearch) {
                    const searchResult = await coordinateSearch({
                        apiKey: args.config.DebridApiKey,
                        searchKey: args.extra.search,
                        provider: providerName,
                        tmdbApiKey: apiConfig.tmdbApiKey,
                        tvdbApiKey: apiConfig.tvdbApiKey
                    });
                    torrents = Array.isArray(searchResult) ? searchResult : searchResult.results;
                    convert.debug('Converting items', { mode: 'search', items: torrents.length });
                } else {
                    torrents = await searchProviderLibrary(providerName, args.config.DebridApiKey, args.extra.search);
                    convert.debug('Converting items', { mode: 'basic', items: torrents.length });
                }
            } else {
                if (args.config.ShowCatalog) {
                    torrents = await listProviderLibrary(providerName, args.config.DebridApiKey);
                    convert.debug('Converting items', { mode: 'browse', items: torrents.length });
                }
            }
        } catch (error) {
            if (!isProviderError(error)) throw error;
            setLogOutcome({ degraded: true, failedAt: 'provider.list', error: error.name, code: error.code, reason: error.message });
            return { metas: [], ...enrichCacheParams() };
        }

        const { toMetas } = await import('./src/catalog-provider.js');
        const metas = await toMetas(torrents);

        return {
            metas,
            ...enrichCacheParams()
        };
    } else {
        throw new Error('Invalid catalog request');
    }
});

function parseMintedId(id) {
    const [providerNameLower, torrentId, marker, index, ...rest] = String(id).split(':');
    if (!providerNameLower || !torrentId || rest.length) return null;
    if (marker === undefined) return { providerNameLower, torrentId, fileIndex: null };
    if (marker !== 'file' || !/^\d+$/.test(index ?? '')) return null;
    return { providerNameLower, torrentId, fileIndex: Number(index) };
}

async function torrentVideos(config, providerNameLower, torrentId) {
    const providerName = config.DebridProvider;
    const provider = getProvider(providerName);
    if (!provider) throw new Error(`Unsupported provider: ${providerName}`);

    if (providerNameLower !== providerName.toLowerCase() || !provider.ownsId(torrentId, config.DebridApiKey)) {
        setLogOutcome({ code: 'FOREIGN_ID' });
        return null;
    }

    const found = await provider.fetchTorrent(config.DebridApiKey, torrentId)
        .catch(error => {
            if (error instanceof ProviderItemGoneError) return null;
            if (isProviderError(error)) {
                setLogOutcome({ degraded: true, failedAt: 'provider.fetch', error: error.name, code: error.code, reason: error.message });
                return UNANSWERED;
            }
            throw error;
        });

    if (found === UNANSWERED) return UNANSWERED;

    const torrentDetails = found && { ...found.torrent, videos: found.videos };
    if (!torrentDetails) return { providerName, torrentDetails: null, videos: [] };

    const { attachParse } = await import('./src/parsing/parser.js');
    const { toStreams } = await import('./src/stream/stream-builder.js');
    const built = toStreams(attachParse(torrentDetails), 'series', null, null);
    const byFilename = new Map(built.map(stream => [stream.behaviorHints?.filename, stream]));

    const videos = [];
    let dropped = 0;
    (torrentDetails.videos || []).forEach((file, index) => {
        const stream = byFilename.get(file.fileName);
        if (!stream) {
            dropped += 1;
            build.warn('File dropped', { provider: providerName, id: `${providerNameLower}:${torrentId}`, fileIndex: index, code: dropReason(file) });
            return;
        }

        videos.push({
            id: `${providerNameLower}:${torrentId}:file:${index}`,
            title: file.fileName || `File ${index + 1}`,
            streams: [stream]
        });
    });

    if (dropped) setLogOutcome({ dropped });
    return { providerName, torrentDetails, videos };
}

async function mintedStreams(config, { providerNameLower, torrentId, fileIndex }) {
    if (!config?.DebridApiKey) return [];

    const found = await torrentVideos(config, providerNameLower, torrentId);
    if (!found || found === UNANSWERED || !found.torrentDetails) return [];

    const videos = fileIndex === null
        ? found.videos
        : found.videos.filter(video => video.id === `${providerNameLower}:${torrentId}:file:${fileIndex}`);
    return videos.flatMap(video => video.streams);
}

async function resolveMintedSubtitleContext(config, minted) {
    if (!config?.DebridApiKey || !config?.DebridProvider) return null;

    const found = await torrentVideos(config, minted.providerNameLower, minted.torrentId);
    if (!found || found === UNANSWERED || !found.torrentDetails) return null;

    const { providerName, torrentDetails } = found;
    const rawFiles = torrentDetails.videos || [];
    const targetFile = minted.fileIndex !== null ? rawFiles[minted.fileIndex] : rawFiles[0];
    const filename = targetFile?.fileName || torrentDetails.name || null;
    const videoSize = targetFile?.size || null;

    const enriched = await enrichTorrentMeta(
        {
            id: `${minted.providerNameLower}:${minted.torrentId}`,
            type: 'other',
            name: torrentDetails.name || 'Unknown Torrent',
            videos: []
        },
        { providerName, torrentDetails }
    ).catch(() => null);

    const imdbId = enriched?.imdb_id || enriched?.id?.match(/^tt\d+/)?.[0] || null;
    const parsed = parseDebridFilename(filename);

    if (imdbId) {
        if (parsed?.absoluteEpisode) {
            return {
                resolvedType: 'series',
                queryId: `${imdbId}:1:${parsed.absoluteEpisode}`,
                filename,
                videoSize
            };
        }
        return {
            resolvedType: 'movie',
            queryId: imdbId,
            filename,
            videoSize
        };
    }

    return {
        resolvedType: parsed?.absoluteEpisode ? 'series' : 'movie',
        queryId: filename || `${minted.providerNameLower}:${minted.torrentId}`,
        filename,
        videoSize
    };
}

builder.defineMetaHandler(async (args) => {
    if (!args.id.includes(':')) {
        return { meta: null };
    }

    const [providerNameLower, torrentId] = args.id.split(':');

    if (!args.config?.DebridApiKey) {
        throw new Error('No API key configured');
    }

    const found = await torrentVideos(args.config, providerNameLower, torrentId);
    if (!found || found === UNANSWERED) return { meta: null };

    const { providerName, torrentDetails, videos } = found;

    if (!torrentDetails) {
        setLogOutcome({ degraded: true, found: false, code: 'GONE' });
        return { meta: { id: args.id, type: 'other', name: 'Torrent not found', videos: [] } };
    }

    const baseMeta = {
        id: args.id,
        type: 'other',
        name: torrentDetails.name || 'Unknown Torrent',
        description: `${providerName} cached file ➡️ ${torrentDetails.name} 🔍 ${videos.length} video file(s)`,
        videos: videos
    };

    const meta = await enrichTorrentMeta(baseMeta, {
        providerName,
        torrentDetails
    });

    return { meta };
});

builder.defineStreamHandler(args => {
    return new Promise((resolve, reject) => {
        const minted = parseMintedId(args.id);
        if (minted) {
            if (minted.fileIndex !== null) setLogOutcome({ fileIndex: minted.fileIndex });
            mintedStreams(args.config, minted)
                .then(streams => resolve({ streams, ...enrichCacheParams() }))
                .catch(err => reject(err));
            return;
        }

        if (!args.id.match(/tt\d+/i)) {
            resolve({ streams: [] });
            return;
        }

        switch (args.type) {
            case 'movie':
                StreamProvider.getMovieStreams(args.config, args.type, args.id)                    .then(streams => resolve({ streams, ...enrichCacheParams() }))
                    .catch(err => reject(err));
                break;
            case 'series':
                StreamProvider.getSeriesStreams(args.config, args.type, args.id)
                    .then(streams => resolve({ streams, ...enrichCacheParams() }))
                    .catch(err => reject(err));
                break;
            default:
                resolve({ streams: [] });
                break;
        }
    });
});

builder.defineSubtitlesHandler(async (args) => {
    const extra = { ...(args.extra || {}) };
    let targetType = args.type;
    let targetId = args.id;

    const minted = parseMintedId(args.id);
    if (minted) {
        const context = await resolveMintedSubtitleContext(args.config, minted);
        if (!context) {
            return { subtitles: [] };
        }
        targetType = context.resolvedType;
        targetId = context.queryId;
        if (context.filename && !extra.filename) extra.filename = context.filename;
        if (context.videoSize && !extra.videoSize) extra.videoSize = context.videoSize;
    } else if (!/^(tt\d+|kitsu:|mal:|anilist:)/i.test(args.id)) {
        return { subtitles: [] };
    }

    subLog.debug('Fetching external subtitles', {
        originalId: args.id,
        targetType,
        targetId,
        filename: extra.filename
    });

    const subtitles = await fetchExternalSubtitles(targetType, targetId, extra);
    return {
        subtitles,
        ...enrichCacheParams()
    };
});

function enrichCacheParams() {
    return {
        cacheMaxAge: CACHE_MAX_AGE,
        staleError: STALE_ERROR_AGE
    };
}

function dropReason(file) {
    if (!file?.fileName) return 'NO_NAME';
    if (!file.url) return 'NO_URL';
    return 'NO_STREAM';
}

export default builder.getInterface();

