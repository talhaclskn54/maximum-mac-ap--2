const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_TARGET = (process.env.TARGET_DOMAIN || 'https://trgooltv70.top/')
    .replace(/#.*$/, '')
    .replace(/\/+$/, '');
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 120000);
const cache = new Map();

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

function cleanText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
}

function buildHeaders(domain, refererOverride) {
    return {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': refererOverride || `${domain}/`,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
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

function extractYear(text) {
    const m = String(text || '').match(/\b(19[5-9]\d|20[0-2]\d)\b/);
    return m ? m[0] : '';
}

function extractCast($, fullText) {
    const cast = new Set();
    $('[class*="cast"], [class*="oyuncu"], [class*="actor"], [itemprop="actor"], a[href*="oyuncu"]').each((_, el) => {
        const name = cleanText($(el).text());
        if (name && name.length > 1 && name.length < 60) cast.add(name);
    });

    if (cast.size === 0) {
        const m = String(fullText || '').match(/(?:oyuncular|başroller|cast)\s*[:\-]\s*([^\n]+)/i);
        if (m) {
            m[1].split(/[,|•/]/).forEach((part) => {
                const t = cleanText(part);
                if (t && t.length > 1 && t.length < 60) cast.add(t);
            });
        }
    }
    return [...cast].slice(0, 20);
}

function extractEpisodes($, pageUrl) {
    const episodes = [];
    const seen = new Set();

    $('[class*="episode"], [class*="bolum"], [class*="season"] li, [class*="bolumler"] a, [class*="bolumler"] tr, [class*="bolumler"] div').each((_, el) => {
        const $el = $(el);
        const linkEl = $el.is('a') ? $el : $el.find('a[href]').first();
        const href = resolveUrl(linkEl.attr('href'), pageUrl);
        const title = cleanText(
            $el.find('[class*="title"], [class*="name"], h3, h4, strong').first().text() ||
            linkEl.text()
        );
        const description = cleanText(
            $el.find('[class*="desc"], [class*="summary"], [class*="ozet"], p').first().text()
        );

        if (!title || title.length < 2 || title.length > 160) return;
        const looksLikeEpisode = /sezon|bölüm|bolum|episode|s\d+\s*e\d+/i.test(`${title} ${href || ''}`);
        if (!looksLikeEpisode) return;

        const key = `${title.toLowerCase()}|${href || ''}`;
        if (seen.has(key)) return;
        seen.add(key);

        episodes.push({
            title,
            description,
            url: href || pageUrl
        });
    });

    return episodes.slice(0, 120);
}

function extractMediaUrls($, html, pageUrl) {
    const iframes = [];
    $('iframe').each((_, el) => {
        const src = resolveUrl($(el).attr('src') || $(el).attr('data-src'), pageUrl);
        if (src && !iframes.includes(src)) iframes.push(src);
    });

    const m3u8 = [];
    for (const m of String(html || '').replace(/\\\//g, '/').matchAll(/https?:\/\/[^\s"'<>\\]+\.m3u8(?:\?[^\s"'<>\\]*)?/gi)) {
        if (!m3u8.includes(m[0])) m3u8.push(m[0]);
    }

    const videos = [];
    $('video source, video').each((_, el) => {
        const src = resolveUrl($(el).attr('src'), pageUrl);
        if (src && !videos.includes(src)) videos.push(src);
    });

    return {
        streamUrl: m3u8[0] || videos[0] || iframes[0] || '',
        m3u8,
        videos,
        iframes
    };
}

async function fetchHtml(url, domain) {
    const resp = await axios.get(url, {
        headers: buildHeaders(domain, `${domain}/`),
        timeout: 10000
    });
    return String(resp.data || '');
}

async function parseDetail(pageUrl, domain) {
    const cacheKey = `detail:${pageUrl}`;
    const cached = getCache(cacheKey);
    if (cached && !cached.expired) return cached.data;

    const html = await fetchHtml(pageUrl, domain);
    const $ = cheerio.load(html);
    const bodyText = cleanText($('body').text());

    const title = cleanText(
        $('h1').first().text() ||
        $('meta[property="og:title"]').attr('content') ||
        $('title').text().split('|')[0]
    );

    const description = cleanText(
        $('meta[name="description"]').attr('content') ||
        $('meta[property="og:description"]').attr('content') ||
        $('[class*="description"], [class*="summary"], [class*="ozet"], [class*="konu"], [class*="plot"]').first().text()
    );

    const metaYearText = cleanText(
        $('[class*="year"], [class*="yil"], [class*="date"], [itemprop="datePublished"]').first().text()
    );
    const year = extractYear(metaYearText) || extractYear(description) || extractYear(title);

    const isMovie = /film/i.test(pageUrl) || /film/i.test(title) || /film/i.test($('body').attr('class') || '');
    const cast = extractCast($, bodyText);
    const episodes = isMovie ? [] : extractEpisodes($, pageUrl);
    const media = extractMediaUrls($, html, pageUrl);

    const detail = {
        title,
        type: isMovie ? 'film' : 'dizi',
        year,
        description,
        cast,
        movieUrl: isMovie ? (media.streamUrl || pageUrl) : '',
        streamUrl: media.streamUrl,
        m3u8: media.m3u8,
        iframes: media.iframes,
        pageUrl,
        episodes
    };

    setCache(cacheKey, detail);
    return detail;
}

async function parseListingPage(url, domain, forcedType) {
    const html = await fetchHtml(url, domain);
    const $ = cheerio.load(html);
    const items = [];
    const seen = new Set();

    $('a[href]').each((_, el) => {
        const $a = $(el);
        const href = resolveUrl($a.attr('href'), domain);
        if (!href || !href.startsWith(domain)) return;

        const pathOnly = new URL(href).pathname;
        if (
            pathOnly === '/' ||
            /^\/(kategori|kategoriler|sayfa|page|iletisim|dmca|gizlilik|login|register|arama|search)(\/|$)/i.test(pathOnly)
        ) {
            return;
        }

        const card = $a.closest('article, .card, .item, .movie, .series, .dizi, .film, li');
        const title = cleanText(
            card.find('h2, h3, h4, [class*="title"], [class*="name"]').first().text() ||
            $a.attr('title') ||
            $a.text()
        );
        if (!title || title.length < 2 || title.length > 120) return;
        if (/^(tüm diziler|öne çıkan diziler|filmler|ana sayfa|giriş)$/i.test(title)) return;

        if (seen.has(href)) return;
        seen.add(href);

        const poster = resolveUrl(
            card.find('img').attr('data-src') || card.find('img').attr('src') || $a.find('img').attr('src'),
            domain
        ) || '';

        const type = forcedType || (/film/i.test(pathOnly) ? 'film' : 'dizi');
        items.push({
            title,
            type,
            year: extractYear(card.text()),
            poster,
            pageUrl: href
        });
    });

    return items;
}

async function mapWithConcurrency(list, limit, worker) {
    const results = new Array(list.length);
    let idx = 0;
    const runners = Array.from({ length: Math.min(limit, list.length) }, async () => {
        while (idx < list.length) {
            const current = idx++;
            results[current] = await worker(list[current], current);
        }
    });
    await Promise.all(runners);
    return results;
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

    const domain = normalizeDomain(req.query.domain);

    try {
        if (req.query.detail === '1' && req.query.url) {
            const targetUrl = resolveUrl(req.query.url, domain);
            if (!targetUrl) {
                return res.status(400).json({ basarili: false, hata: 'Geçersiz url' });
            }
            const detail = await parseDetail(targetUrl, domain);
            return res.status(200).json({ basarili: true, domain, ...detail });
        }

        const listKey = `catalog:${domain}`;
        const cached = getCache(listKey);
        if (cached && !cached.expired && req.query.refresh !== '1' && req.query.enrich !== '1') {
            return res.status(200).json({ ...cached.data, cached: true });
        }

        const [homeItems, movieItems] = await Promise.allSettled([
            parseListingPage(`${domain}/`, domain, null),
            parseListingPage(`${domain}/filmler`, domain, 'film')
        ]);

        const merged = new Map();
        for (const resItem of [
            ...(homeItems.status === 'fulfilled' ? homeItems.value : []),
            ...(movieItems.status === 'fulfilled' ? movieItems.value : [])
        ]) {
            if (!merged.has(resItem.pageUrl)) merged.set(resItem.pageUrl, resItem);
        }

        const maxItems = Math.min(Number(req.query.limit || 40), 100);
        let items = [...merged.values()].slice(0, maxItems);

        if (req.query.enrich === '1') {
            const enrichLimit = Math.min(Number(req.query.enrichLimit || 10), 25);
            const enriched = await mapWithConcurrency(items.slice(0, enrichLimit), 4, async (item) => {
                try {
                    const d = await parseDetail(item.pageUrl, domain);
                    return {
                        ...item,
                        type: d.type,
                        year: d.year || item.year,
                        description: d.description,
                        cast: d.cast,
                        movieUrl: d.movieUrl,
                        streamUrl: d.streamUrl,
                        episodes: d.episodes
                    };
                } catch {
                    return item;
                }
            });
            items = [...enriched, ...items.slice(enrichLimit)];
        }

        const payload = {
            basarili: true,
            domain,
            toplam: items.length,
            icerikler: items
        };

        if (req.query.enrich !== '1') setCache(listKey, payload);
        return res.status(200).json({ ...payload, cached: false });
    } catch (error) {
        return res.status(500).json({
            basarili: false,
            status: error.response?.status || null,
            hata: error.message
        });
    }
};
