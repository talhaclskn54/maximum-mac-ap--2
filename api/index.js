const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_TARGET = (process.env.TARGET_DOMAIN || 'https://trgooltv70.top')
    .replace(/#.*$/, '')
    .replace(/\/+$/, '');
const MATCHES_FEED_URL = process.env.MATCHES_FEED_URL || 'https://teletv15.top/load/matches.php';
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60000);
const cache = new Map();

const BLOCKED_M3U8_HOSTS = /(?:video\.bsky\.app|googlesyndication|doubleclick|imasdk|vast|ads\.)/i;
const NOISE_RE = /\b(bahis|casino|slot|bonus|deneme|yatirim|spor bahisleri|canli bahis|canli casino|slot oyunu)\b/i;

function normalizeDomain(raw) {
    if (!raw) return DEFAULT_TARGET;
    const cleaned = String(raw).trim().replace(/#.*$/, '').replace(/\/+$/, '');
    if (!cleaned) return DEFAULT_TARGET;

    try {
        const u = new URL(cleaned.startsWith('http') ? cleaned : `https://${cleaned}`);
        return `${u.protocol}//${u.host}`;
    } catch {
        return DEFAULT_TARGET;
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

function buildHeaders(domain, refererOverride) {
    return {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': refererOverride || `${domain}/`,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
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

function extractM3u8(text, baseUrl) {
    const found = new Set();
    const raw = String(text || '').replace(/\\\//g, '/');

    for (const m of raw.matchAll(/https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi)) {
        if (!BLOCKED_M3U8_HOSTS.test(m[0])) found.add(m[0]);
    }
    for (const m of raw.matchAll(/(?:["'])(\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?)(?:["'])/gi)) {
        const resolved = resolveUrl(m[1], baseUrl);
        if (resolved && !BLOCKED_M3U8_HOSTS.test(resolved)) found.add(resolved);
    }
    return [...found];
}

function rewriteM3u8Playlist(manifestText, manifestUrl, referer) {
    return String(manifestText || '')
        .split(/\r?\n/)
        .map((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith('#') && trimmed.includes('URI="')) {
                return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
                    const abs = resolveUrl(uri, manifestUrl) || uri;
                    return `URI="${makeProxyUrl(abs, referer, 'seg')}"`;
                });
            }
            if (trimmed.startsWith('#') || !trimmed) return line;
            const resolved = resolveUrl(trimmed, manifestUrl) || trimmed;
            const kind = /\.m3u8(\?|$)/i.test(resolved) ? 'm3u8' : 'seg';
            return makeProxyUrl(resolved, referer, kind);
        })
        .join('\n');
}

function parseMatchesFeed(feedText, activeDomain) {
    const raw = String(feedText || '').trim();
    if (!raw) return [];

    if (raw.startsWith('[') || raw.startsWith('{')) {
        try {
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed) ? parsed : (parsed.matches || parsed.data || []);
            return list
                .map((item) => {
                    const title = cleanTitle(item.title || item.name || item.match || '');
                    const id = item.id || item.channel || item.slug || '';
                    const href = item.url || item.link || (id ? `${activeDomain}/matches?id=${encodeURIComponent(id)}` : '');
                    const timeMatch = String(item.time || item.hour || title).match(/\b([01]?\d|2[0-3]):[0-5]\d\b/);
                    if (!title || NOISE_RE.test(normalizeText(title))) return null;
                    return {
                        title,
                        time: timeMatch ? timeMatch[0] : 'CANLI',
                        sport: item.type || item.sport || '',
                        pageUrl: resolveUrl(href, activeDomain) || activeDomain
                    };
                })
                .filter(Boolean);
        } catch {
            // HTML olarak devam et
        }
    }

    const $ = cheerio.load(raw);
    const matches = [];
    const seen = new Set();

    const cards = $('.single-match').length ? $('.single-match') : $('a, tr, li, [class*="match"]');
    cards.each((_, el) => {
        const $el = $(el);
        const title = cleanTitle(
            $el.find('[class*="team"], [class*="title"], [class*="name"]').first().text() ||
            $el.attr('title') ||
            $el.text()
        );
        if (!title || title.length < 3 || title.length > 180) return;
        if (NOISE_RE.test(normalizeText(title))) return;

        const href =
            $el.attr('href') ||
            $el.attr('data-url') ||
            $el.attr('data-href') ||
            $el.find('a[href]').first().attr('href') ||
            '';
        const dataId = ($el.attr('data-id') || $el.attr('data-channel') || '').trim();
        const pageUrl =
            resolveUrl(href, activeDomain) ||
            (dataId ? `${activeDomain}/matches?id=${encodeURIComponent(dataId)}` : activeDomain);

        const timeMatch = ($el.find('[class*="time"], [class*="hour"], [class*="clock"]').text() || title)
            .match(/\b([01]?\d|2[0-3]):[0-5]\d\b/);
        const sport = cleanTitle($el.attr('data-matchtype') || $el.find('[class*="league"], [class*="sport"]').first().text() || '');

        const key = `${normalizeText(title)}|${pageUrl}`;
        if (seen.has(key)) return;
        seen.add(key);

        matches.push({
            title,
            time: timeMatch ? timeMatch[0] : 'CANLI',
            sport,
            pageUrl
        });
    });

    return matches;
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

        const cacheKey = `clean:${activeDomain}`;
        const cached = getCache(cacheKey);
        if (cached && !cached.expired && req.query.refresh !== '1') {
            return res.status(200).json({ ...cached.data, cached: true });
        }

        const [homeResp, feedResp] = await Promise.allSettled([
            axios.get(activeDomain, { headers: buildHeaders(activeDomain), timeout: 9000 }),
            axios.get(MATCHES_FEED_URL, { headers: buildHeaders(activeDomain, `${activeDomain}/`), timeout: 9000 })
        ]);

        const html = homeResp.status === 'fulfilled' ? String(homeResp.value.data || '') : '';
        const $ = cheerio.load(html);

        const matchIds = new Set();
        for (const m of html.matchAll(/matches\?id=([a-z0-9\-_]+)/gi)) {
            matchIds.add(m[1].toLowerCase());
        }
        $('iframe').each((_, el) => {
            const src = $(el).attr('src') || '';
            const m = src.match(/matches\?id=([a-z0-9\-_]+)/i);
            if (m) matchIds.add(m[1].toLowerCase());
        });

        const m3u8Hits = extractM3u8(html, activeDomain);
        const primaryStream = m3u8Hits[0] || '';

        const kanallar = [...matchIds].map((id) => {
            const pageUrl = `${activeDomain}/matches?id=${encodeURIComponent(id)}`;
            return {
                id,
                title: humanizeChannelId(id),
                time: 'CANLI',
                pageUrl,
                streamUrl: primaryStream,
                proxyUrl: primaryStream ? makeProxyUrl(primaryStream, pageUrl, 'm3u8') : null
            };
        });

        const feedRaw = feedResp.status === 'fulfilled' ? String(feedResp.value.data || '') : '';
        const maclar = parseMatchesFeed(feedRaw, activeDomain);

        const payload = {
            basarili: true,
            domain: activeDomain,
            feedStatus: feedResp.status === 'fulfilled' ? feedResp.value.status : (feedResp.reason?.response?.status || 0),
            toplamMac: maclar.length,
            toplamKanal: kanallar.length,
            maclar,
            kanallar,
            m3u8Hits
        };

        setCache(cacheKey, payload);
        return res.status(200).json({ ...payload, cached: false });
    } catch (error) {
        return res.status(500).json({
            basarili: false,
            status: error.response?.status || null,
            hata: error.message
        });
    }
};
