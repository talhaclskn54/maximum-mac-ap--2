const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_TARGET = (process.env.TARGET_DOMAIN || 'https://trgooltv70.top')
    .replace(/#.*$/, '')
    .replace(/\/+$/, '');
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60000);
const cache = new Map();

const BLOCKED_M3U8_HOSTS = /(?:video\.bsky\.app|googlesyndication|doubleclick|imasdk|vast|ads\.)/i;

function normalizeDomain(raw) {
    if (!raw) return DEFAULT_TARGET;
    const cleaned = String(raw).trim().replace(/#.*$/, '').replace(/\/+$/, '');
    if (!cleaned) return DEFAULT_TARGET;

    try {
        const u = new URL(cleaned);
        return `${u.protocol}//${u.host}`;
    } catch {
        try {
            const u = new URL(`https://${cleaned}`);
            return `${u.protocol}//${u.host}`;
        } catch {
            return DEFAULT_TARGET;
        }
    }
}

function resolveUrl(href, baseUrl) {
    if (!href) return null;
    try {
        return new URL(String(href).trim(), `${baseUrl}/`).toString();
    } catch {
        return null;
    }
}

function extractUrlFromOnclick(onclick) {
    if (!onclick) return null;
    const m = String(onclick).match(/(?:location\.href|window\.open)\s*\(?\s*['"]([^'"]+)['"]/i);
    return m ? m[1] : null;
}

function buildHeaders(domain, refererOverride) {
    return {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': refererOverride || `${domain}/`,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Accept-Encoding': 'gzip, deflate, br',
        'Upgrade-Insecure-Requests': '1',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'same-origin',
        'Cache-Control': 'no-cache'
    };
}

function getCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    return { data: entry.data, expired: Date.now() > entry.expiresAt };
}

function setCache(key, data) {
    cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function normalizeText(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/ı/g, 'i')
        .replace(/ğ/g, 'g')
        .replace(/ü/g, 'u')
        .replace(/ş/g, 's')
        .replace(/ö/g, 'o')
        .replace(/ç/g, 'c');
}

function cleanTitle(str) {
    return String(str || '')
        .replace(/\s+/g, ' ')
        .replace(/\s*[▶►]+\s*$/g, '')
        .trim();
}

function humanizeChannelId(id) {
    if (!id) return '';
    return String(id)
        .replace(/[-_]+/g, ' ')
        .replace(/\b\w/g, (c) => c.toUpperCase())
        .trim();
}

function makeProxyUrl(targetUrl, referer, kind = 'auto') {
    return `/?proxyM3u8=1&kind=${encodeURIComponent(kind)}&url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(referer)}`;
}

function extractMediaFromText(text, baseUrl) {
    const raw = String(text || '').replace(/\\\//g, '/');
    const m3u8 = new Set();
    const streams = new Set();
    const matchIds = new Set();
    const endpoints = new Set();

    for (const m of raw.matchAll(/https?:\/\/[^\s"'<>\\]+\.(?:m3u8|mpd|m3u)(?:\?[^\s"'<>\\]*)?/gi)) {
        if (!BLOCKED_M3U8_HOSTS.test(m[0])) {
            m3u8.add(m[0]);
            streams.add(m[0]);
        }
    }
    for (const m of raw.matchAll(/(?:["'])(\/[^\s"'<>\\]+\.(?:m3u8|mpd|m3u)(?:\?[^\s"'<>\\]*)?)(?:["'])/gi)) {
        const resolved = resolveUrl(m[1], baseUrl);
        if (resolved && !BLOCKED_M3U8_HOSTS.test(resolved)) {
            m3u8.add(resolved);
            streams.add(resolved);
        }
    }
    for (const m of raw.matchAll(/matches\?id=([a-z0-9\-_]+)/gi)) {
        matchIds.add(m[1].toLowerCase());
    }
    for (const m of raw.matchAll(/["']((?:\/|\.\.?\/)?(?:matches|channels?|streams?|api|live)[^"']{0,120})["']/gi)) {
        const resolved = resolveUrl(m[1], baseUrl);
        if (resolved) endpoints.add(resolved);
    }

    const sortedM3u8 = [...m3u8].sort((a, b) => {
        const score = (u) =>
            (/master|playlist|index/i.test(u) ? 2 : 0) +
            (/720|1080|hd/i.test(u) ? 1 : 0);
        return score(b) - score(a);
    });

    return {
        m3u8: sortedM3u8,
        streams: [...streams],
        matchIds: [...matchIds],
        endpoints: [...endpoints]
    };
}

function rewriteM3u8Playlist(manifestText, manifestUrl, referer) {
    const lines = String(manifestText || '').split(/\r?\n/);
    const out = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('#') && trimmed.includes('URI="')) {
            out.push(
                trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
                    const abs = resolveUrl(uri, manifestUrl) || uri;
                    return `URI="${makeProxyUrl(abs, referer, 'seg')}"`;
                })
            );
            continue;
        }
        if (trimmed.startsWith('#') || !trimmed) {
            out.push(line);
            continue;
        }
        const resolved = resolveUrl(trimmed, manifestUrl) || trimmed;
        const isNestedPlaylist = /\.m3u8(\?|$)/i.test(resolved);
        out.push(makeProxyUrl(resolved, referer, isNestedPlaylist ? 'm3u8' : 'seg'));
    }

    return out.join('\n');
}

async function resolveStreamFromPage(pageUrl, activeDomain, depth = 0) {
    const headers = buildHeaders(activeDomain, `${activeDomain}/`);
    const resp = await axios.get(pageUrl, { headers, timeout: 9000 });
    const html = String(resp.data || '');

    const media = extractMediaFromText(html, pageUrl);
    if (media.m3u8.length > 0) {
        return {
            type: 'hls',
            streamUrl: media.m3u8[0],
            candidates: media.m3u8,
            resolvedFrom: pageUrl
        };
    }

    const $ = cheerio.load(html);
    const iframeUrls = [];
    $('iframe').each((_, el) => {
        const src = $(el).attr('src') || $(el).attr('data-src');
        const abs = resolveUrl(src, pageUrl);
        if (abs && !/sporx\.com\/_iframe\/mac-merkezi/i.test(abs) && !iframeUrls.includes(abs)) {
            iframeUrls.push(abs);
        }
    });

    if (depth < 1) {
        for (const iframeUrl of iframeUrls.slice(0, 4)) {
            try {
                const nested = await resolveStreamFromPage(iframeUrl, activeDomain, depth + 1);
                if (nested?.type === 'hls') return nested;
            } catch {
                // sonraki iframe
            }
        }
    }

    if (iframeUrls.length > 0) {
        return {
            type: 'iframe',
            streamUrl: iframeUrls[0],
            candidates: iframeUrls,
            resolvedFrom: pageUrl
        };
    }

    return null;
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    res.setHeader(
        'Access-Control-Allow-Headers',
        'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version'
    );

    if (req.method === 'OPTIONS') return res.status(200).end();

    const activeDomain = normalizeDomain(req.query.domain);
    const headers = buildHeaders(activeDomain);

    try {
        if (req.query.proxyM3u8 && req.query.url) {
            const targetUrl = resolveUrl(req.query.url, activeDomain);
            if (!targetUrl) return res.status(400).send('Geçersiz yayın URL');

            const referer = req.query.referer || `${activeDomain}/`;
            const kind = req.query.kind || 'auto';
            const isSeg = kind === 'seg' || (!/\.m3u8(\?|$)/i.test(targetUrl) && kind !== 'm3u8');

            const resp = await axios.get(targetUrl, {
                headers: buildHeaders(activeDomain, referer),
                timeout: 9000,
                responseType: isSeg ? 'arraybuffer' : 'text'
            });

            if (isSeg) {
                res.setHeader('Content-Type', resp.headers['content-type'] || 'video/mp2t');
                return res.status(200).send(Buffer.from(resp.data));
            }

            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
            return res.status(200).send(rewriteM3u8Playlist(resp.data, targetUrl, referer));
        }

        if (req.query.getStream && req.query.url) {
            const pageUrl = resolveUrl(req.query.url, activeDomain);
            if (!pageUrl) return res.status(400).json({ basarili: false, message: 'Geçersiz url.' });

            const cacheKey = `stream:${pageUrl}`;
            const cached = getCache(cacheKey);
            if (cached && !cached.expired && req.query.refresh !== '1') {
                return res.status(200).json({ ...cached.data, cached: true });
            }

            const resolved = await resolveStreamFromPage(pageUrl, activeDomain, 0);
            if (!resolved) {
                return res.status(200).json({ basarili: false, message: 'Yayın bulunamadı.' });
            }

            const payload = {
                basarili: true,
                type: resolved.type,
                streamUrl: resolved.streamUrl,
                candidates: resolved.candidates,
                proxyUrl: resolved.type === 'hls'
                    ? makeProxyUrl(resolved.streamUrl, resolved.resolvedFrom, 'm3u8')
                    : null
            };
            setCache(cacheKey, payload);
            return res.status(200).json({ ...payload, cached: false });
        }

        const listKey = `list:${activeDomain}`;
        const cachedList = getCache(listKey);
        if (cachedList && !cachedList.expired && req.query.debug !== '1' && req.query.refresh !== '1') {
            return res.status(200).json({ ...cachedList.data, cached: true });
        }

        const { data } = await axios.get(activeDomain, { headers, timeout: 9000 });
        const html = String(data || '');
        const $ = cheerio.load(html);

        const scriptTexts = [];
        const externalScripts = [];
        $('script').each((_, el) => {
            const src = $(el).attr('src');
            if (src) {
                const abs = resolveUrl(src, activeDomain);
                if (abs && !externalScripts.includes(abs)) externalScripts.push(abs);
            } else {
                const txt = $(el).html() || '';
                if (txt.trim()) scriptTexts.push(txt);
            }
        });

        const combinedText = `${html}\n${scriptTexts.join('\n')}`;
        const media = extractMediaFromText(combinedText, activeDomain);

        // İlk iframe'in (ör. matches?id=bein-sports-1) içindeki script/listeyi de tara
        const iframes = [];
        $('iframe').each((_, el) => {
            const src = $(el).attr('src') || $(el).attr('data-src');
            const abs = resolveUrl(src, activeDomain);
            iframes.push({ src: src || '', dataSrc: $(el).attr('data-src') || '', abs });
        });

        const primaryIframe = iframes.find((i) => i.abs && !/sporx\.com\/_iframe\/mac-merkezi/i.test(i.abs));
        let iframeMedia = { m3u8: [], streams: [], matchIds: [], endpoints: [] };
        if (primaryIframe?.abs) {
            try {
                const iframeResp = await axios.get(primaryIframe.abs, {
                    headers: buildHeaders(activeDomain, `${activeDomain}/`),
                    timeout: 7000
                });
                iframeMedia = extractMediaFromText(String(iframeResp.data || ''), primaryIframe.abs);
            } catch {
                // iframe erişilemezse geç
            }
        }

        const allMatchIds = [...new Set([...media.matchIds, ...iframeMedia.matchIds])];
        const allM3u8 = [...new Set([...media.m3u8, ...iframeMedia.m3u8])];
        const allEndpoints = [...new Set([...media.endpoints, ...iframeMedia.endpoints])];

        if (req.query.debug === '1') {
            return res.status(200).json({
                basarili: true,
                domain: activeDomain,
                title: $('title').text().trim(),
                htmlLength: html.length,
                iframeCount: iframes.length,
                iframes: iframes.slice(0, 10),
                externalScripts: externalScripts.slice(0, 15),
                matchIds: allMatchIds,
                endpoints: allEndpoints.slice(0, 20),
                m3u8Hits: allM3u8.slice(0, 25),
                scriptSnippets: scriptTexts
                    .filter((t) => /match|channel|stream|m3u8|bein|spor|hls/i.test(t))
                    .map((t) => t.trim().slice(0, 500))
                    .slice(0, 5)
            });
        }

        const maclar = [];
        const seen = new Set();

        for (const id of allMatchIds) {
            const pageUrl = `${activeDomain}/matches?id=${encodeURIComponent(id)}`;
            const title = humanizeChannelId(id);
            const key = `${title.toLowerCase()}|${pageUrl}`;
            if (seen.has(key)) continue;
            seen.add(key);
            maclar.push({
                title,
                time: 'CANLI',
                id,
                pageUrl,
                streamUrl: allM3u8[0] || ''
            });
        }

        const selectors = [
            'a',
            'tr',
            'li',
            'button',
            '[data-url]',
            '[data-href]',
            '[data-stream]',
            '[data-id]',
            '[onclick]'
        ].join(', ');

        $(selectors).each((_, element) => {
            const $el = $(element);
            const rawHref =
                $el.attr('href') ||
                $el.attr('data-url') ||
                $el.attr('data-href') ||
                $el.attr('data-stream') ||
                extractUrlFromOnclick($el.attr('onclick')) ||
                $el.find('a[href]').first().attr('href') ||
                '';

            const fullUrl = resolveUrl(rawHref, activeDomain) || activeDomain;
            const dataId = ($el.attr('data-id') || '').trim();
            const isMatchLink = /matches\?id=/i.test(fullUrl) || Boolean(dataId);
            const title = cleanTitle($el.text()) || humanizeChannelId(dataId) || '';
            if (!title || title.length <= 2 || title.length > 180) return;

            const lower = normalizeText(title);
            const isNoise = /\b(bahis|casino|slot|bonus|deneme|yatirim|giris|iletisim|tv rehberi|spor bahisleri)\b/i.test(lower);
            const hasTime = /\b\d{2}:\d{2}\b/.test(title);
            const hasVs = /\s-\s|\sv\s|\bvs\b/i.test(lower);
            const isChannel = /\b(bein|spor|tivibu|s sport|ssport|smart spor|trt spor|nba|futbol|basketbol|canli)\b/i.test(lower);

            if (isNoise && !hasTime && !hasVs && !isMatchLink) return;
            if (!isMatchLink && !hasTime && !hasVs && !isChannel) return;

            const key = `${lower}|${fullUrl}`;
            if (seen.has(key)) return;
            seen.add(key);

            const timeMatch = title.match(/\b\d{2}:\d{2}\b/);
            maclar.push({
                title,
                time: timeMatch ? timeMatch[0] : 'CANLI',
                pageUrl: fullUrl,
                streamUrl: isMatchLink ? (allM3u8[0] || '') : ''
            });
        });

        const payload = {
            basarili: true,
            domain: activeDomain,
            toplam: maclar.length,
            matchIds: allMatchIds,
            m3u8Hits: allM3u8,
            maclar
        };
        setCache(listKey, payload);
        return res.status(200).json({ ...payload, cached: false });
    } catch (error) {
        const pageUrl = req.query.url ? resolveUrl(req.query.url, activeDomain) : null;
        const fallbackKey = req.query.getStream && pageUrl
            ? `stream:${pageUrl}`
            : `list:${activeDomain}`;
        const fallback = getCache(fallbackKey);
        if (fallback) return res.status(200).json({ ...fallback.data, cached: true, stale: true });

        return res.status(500).json({
            basarili: false,
            status: error.response?.status || null,
            hata: error.message
        });
    }
};
