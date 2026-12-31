const fs = require('fs');
const path = require('path');
const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_TARGET = (process.env.TARGET_DOMAIN || 'https://selcuksporthd.net')
    .replace(/#.*$/, '')
    .replace(/\/+$/, '');
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60000);
const cache = new Map();

const BLOCKED_M3U8_HOSTS = /(?:video\.bsky\.app|googlesyndication|doubleclick|imasdk|vast|ads\.)/i;

function loadFallbackChannels() {
    const candidates = [
        path.join(process.cwd(), 'channels.json'),
        path.join(__dirname, '..', 'channels.json')
    ];

    for (const filePath of candidates) {
        try {
            if (!fs.existsSync(filePath)) continue;
            const raw = fs.readFileSync(filePath, 'utf8');
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) return parsed;
            if (Array.isArray(parsed?.maclar)) return parsed.maclar;
        } catch {
            // bozuk JSON varsa sonraki yola geç
        }
    }
    return [];
}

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
        'Origin': domain,
        'Accept': '*/*',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Cache-Control': 'no-cache'
    };
}

function getCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    return {
        data: entry.data,
        expired: Date.now() > entry.expiresAt
    };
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

function makeProxyUrl(targetUrl, referer, kind = 'auto') {
    return `/?proxyM3u8=1&kind=${encodeURIComponent(kind)}&url=${encodeURIComponent(targetUrl)}&referer=${encodeURIComponent(referer)}`;
}

function extractM3u8Candidates(text, baseUrl) {
    const found = new Set();
    const raw = String(text || '').replace(/\\\//g, '/');

    for (const m of raw.matchAll(/https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi)) {
        found.add(m[0]);
    }
    for (const m of raw.matchAll(/(?:["'])(\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?)(?:["'])/gi)) {
        const resolved = resolveUrl(m[1], baseUrl);
        if (resolved) found.add(resolved);
    }

    const filtered = [...found].filter((u) => !BLOCKED_M3U8_HOSTS.test(u));
    filtered.sort((a, b) => {
        const score = (u) =>
            (/master|playlist|index/i.test(u) ? 2 : 0) +
            (/720|1080|hd/i.test(u) ? 1 : 0);
        return score(b) - score(a);
    });

    return filtered;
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

    const m3u8Candidates = extractM3u8Candidates(html, pageUrl);
    if (m3u8Candidates.length > 0) {
        return {
            type: 'hls',
            streamUrl: m3u8Candidates[0],
            candidates: m3u8Candidates,
            resolvedFrom: pageUrl
        };
    }

    const $ = cheerio.load(html);
    const iframeUrls = [];
    $('iframe').each((_, el) => {
        const src = $(el).attr('src') || $(el).attr('data-src');
        const abs = resolveUrl(src, pageUrl);
        if (abs && !iframeUrls.includes(abs)) iframeUrls.push(abs);
    });

    if (depth < 1) {
        for (const iframeUrl of iframeUrls.slice(0, 3)) {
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

        if (req.query.debug === '1') {
            const iframes = [];
            $('iframe').each((_, el) => {
                iframes.push({ src: $(el).attr('src') || '', dataSrc: $(el).attr('data-src') || '' });
            });

            const sampleCards = [];
            $('a, tr, li, button, [data-url], [data-href], [data-stream], [onclick]').each((_, el) => {
                if (sampleCards.length >= 20) return false;
                const text = cleanTitle($(el).text());
                if (!text || text.length > 140) return;
                if (/\b\d{2}:\d{2}\b|canli|bein|spor|tivibu|nba|futbol|basketbol/i.test(normalizeText(text))) {
                    sampleCards.push({
                        tag: el.tagName,
                        text,
                        href: $(el).attr('href') || $(el).attr('data-url') || extractUrlFromOnclick($(el).attr('onclick')) || ''
                    });
                }
            });

            const m3u8Hits = extractM3u8Candidates(html, activeDomain).slice(0, 15);
            return res.status(200).json({
                basarili: true,
                domain: activeDomain,
                title: $('title').text().trim(),
                htmlLength: html.length,
                iframeCount: iframes.length,
                iframes: iframes.slice(0, 10),
                m3u8Hits,
                sampleCards
            });
        }

        const maclar = [];
        const seen = new Set();

        const selectors = [
            'a',
            'tr',
            'li',
            'button',
            '[data-url]',
            '[data-href]',
            '[data-stream]',
            '[onclick]',
            '[class*="match"]',
            '[class*="mac"]',
            '[class*="kanal"]',
            '[class*="channel"]'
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

            const title = cleanTitle($el.text());
            if (!title || title.length <= 3 || title.length > 180) return;

            const lower = normalizeText(title);
            const hasTime = /\b\d{2}:\d{2}\b/.test(title);
            const hasVs = /\s-\s|\sv\s|\bvs\b/i.test(lower);
            const isChannel = /\b(bein|spor|tivibu|s sport|ssport|smart spor|trt spor|nba|futbol|basketbol|canli)\b/i.test(lower);
            if (!hasTime && !hasVs && !isChannel) return;

            const fullUrl = resolveUrl(rawHref, activeDomain) || activeDomain;
            const key = `${lower}|${fullUrl}`;
            if (seen.has(key)) return;
            seen.add(key);

            const timeMatch = title.match(/\b\d{2}:\d{2}\b/);
            maclar.push({
                title,
                time: timeMatch ? timeMatch[0] : 'CANLI',
                pageUrl: fullUrl
            });
        });

        const fallbackMaclar = maclar.length === 0 ? loadFallbackChannels() : maclar;
        const usedFallback = maclar.length === 0 && fallbackMaclar.length > 0;

        const payload = {
            basarili: true,
            domain: activeDomain,
            toplam: fallbackMaclar.length,
            maclar: fallbackMaclar,
            fallback: usedFallback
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

        const fileFallback = loadFallbackChannels();
        if (!req.query.getStream && fileFallback.length > 0) {
            return res.status(200).json({
                basarili: true,
                domain: activeDomain,
                toplam: fileFallback.length,
                maclar: fileFallback,
                fallback: true,
                stale: true
            });
        }

        return res.status(500).json({
            basarili: false,
            status: error.response?.status || null,
            hata: error.message
        });
    }
};
