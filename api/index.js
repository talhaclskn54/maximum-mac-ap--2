const axios = require('axios');
const cheerio = require('cheerio');

const DEFAULT_TV_TARGET = (process.env.TV_TARGET_DOMAIN || 'https://canlitv.ad')
    .replace(/#.*$/, '')
    .replace(/\/+$/, '');
const CACHE_TTL_MS = Number(process.env.CACHE_TTL_MS || 60000);
const cache = new Map();

const BLOCKED_M3U8_HOSTS = /(?:video\.bsky\.app|googlesyndication|doubleclick|imasdk|vast|ads\.)/i;

function getRequestOrigin(req) {
    const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim() || 'https';
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    return host ? `${proto}://${host}` : '';
}

function getBaseEndpoint(req) {
    const origin = getRequestOrigin(req);
    let pathname = String(req.url || '/').split('?')[0] || '/';
    if (!pathname || pathname === '/favicon.ico') pathname = '/';
    return origin ? `${origin}${pathname}` : pathname;
}

function normalizeInputUrl(raw) {
    if (!raw) return '';
    const arr = Array.isArray(raw) ? raw : [raw];
    for (const item of arr) {
        for (const p of String(item).split(',')) {
            const cleaned = p.trim();
            if (/^https?:\/\//i.test(cleaned)) return cleaned;
        }
    }
    return String(arr[0] || '').split(',')[0].trim();
}

function normalizeDomain(raw) {
    const cleaned = (normalizeInputUrl(raw) || DEFAULT_TV_TARGET).replace(/#.*$/, '').replace(/\/+$/, '');
    try {
        const u = new URL(cleaned.startsWith('http') ? cleaned : `https://${cleaned}`);
        return `${u.protocol}//${u.host}`;
    } catch {
        return DEFAULT_TV_TARGET;
    }
}

function resolveUrl(href, baseUrl) {
    const cleaned = normalizeInputUrl(href);
    if (!cleaned || cleaned.startsWith('javascript:') || cleaned.startsWith('mailto:') || cleaned === '#') {
        return null;
    }
    try {
        return new URL(cleaned, `${baseUrl}/`).toString();
    } catch {
        return null;
    }
}

function buildHeaders(domain, refererOverride, includeOrigin = false) {
    const headers = {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Referer': refererOverride || `${domain}/`,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'tr-TR,tr;q=0.9,en-US;q=0.8,en;q=0.7',
        'Cache-Control': 'no-cache'
    };
    if (includeOrigin) headers.Origin = domain;
    return headers;
}

function getCache(key) {
    const entry = cache.get(key);
    if (!entry) return null;
    return { data: entry.data, expired: Date.now() > entry.expiresAt };
}

function setCache(key, data) {
    cache.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function cleanText(str) {
    return String(str || '').replace(/\s+/g, ' ').trim();
}

function slugify(str) {
    return String(str || '')
        .toLowerCase()
        .replace(/ı/g, 'i')
        .replace(/ğ/g, 'g')
        .replace(/ü/g, 'u')
        .replace(/ş/g, 's')
        .replace(/ö/g, 'o')
        .replace(/ç/g, 'c')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
}

function buildApiUrl(endpoint, params, domain) {
    const qs = new URLSearchParams({ ...params, domain });
    return `${endpoint}?${qs.toString()}`;
}

function detectCategory(text, urlPath = '') {
    const hay = `${text} ${urlPath}`.toLowerCase()
        .replace(/ı/g, 'i').replace(/ğ/g, 'g').replace(/ü/g, 'u')
        .replace(/ş/g, 's').replace(/ö/g, 'o').replace(/ç/g, 'c');

    if (/(spor|futbol|basket|lig|a spor|trt spor|bein|s sport|tivibu|fb tv|gs tv|bjk|ts|eurosport)/i.test(hay)) return 'Spor';
    if (/(haber|cnn|ntv|haberturk|sozcu|halk|tele1|krt|ulke|24|bengu|a haber|trt haber)/i.test(hay)) return 'Haber';
    if (/(belgesel|nat geo|national|discovery|tarih|dmax|trt belgesel|yaban)/i.test(hay)) return 'Belgesel';
    if (/(cocuk|cizgi|cartoon|minika|trt cocuk|nickelodeon|disney)/i.test(hay)) return 'Çocuk';
    if (/(muzik|müzik|powerturk|kral|number1|dream|mtv)/i.test(hay)) return 'Müzik';
    if (/(sinema|film|dizi|movie|axn|fx|sci|action|komedi)/i.test(hay)) return 'Sinema & Dizi';
    if (/(ulusal|atv|kanal d|show|star|tv8|now|fox|trt 1|kanal 7|beyaz|teve2)/i.test(hay)) return 'Ulusal';
    return 'Genel';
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

function rewriteM3u8Playlist(manifestText, manifestUrl, referer, endpoint, domain) {
    return String(manifestText || '')
        .split(/\r?\n/)
        .map((line) => {
            const trimmed = line.trim();
            if (trimmed.startsWith('#') && trimmed.includes('URI="')) {
                return trimmed.replace(/URI="([^"]+)"/g, (_, uri) => {
                    const abs = resolveUrl(uri, manifestUrl) || uri;
                    const proxied = buildApiUrl(endpoint, { proxyM3u8: '1', kind: 'seg', url: abs, referer }, domain);
                    return `URI="${proxied}"`;
                });
            }
            if (trimmed.startsWith('#') || !trimmed) return line;
            const resolved = resolveUrl(trimmed, manifestUrl) || trimmed;
            const kind = /\.m3u8(\?|$)/i.test(resolved) ? 'm3u8' : 'seg';
            return buildApiUrl(endpoint, { proxyM3u8: '1', kind, url: resolved, referer }, domain);
        })
        .join('\n');
}

function parseScheduleFromHtml($) {
    const items = [];
    const seen = new Set();

    $('script[type="application/ld+json"]').each((_, el) => {
        try {
            const json = JSON.parse($(el).text() || '{}');
            const list = Array.isArray(json) ? json : [json];
            for (const entry of list) {
                const events = entry?.broadcastEvent || entry?.program || [];
                for (const ev of Array.isArray(events) ? events : []) {
                    const time = cleanText(String(ev?.startDate || '').match(/\b([01]?\d|2[0-3]):[0-5]\d\b/)?.[0] || '');
                    const program = cleanText(ev?.name || ev?.description || '');
                    if (time && program && !seen.has(`${time}|${program.toLowerCase()}`)) {
                        seen.add(`${time}|${program.toLowerCase()}`);
                        items.push({ time, program });
                    }
                }
            }
        } catch {}
    });

    $('[class*="akis"], [class*="epg"], [class*="program"], [class*="schedule"], [class*="yayin-akisi"], table tr, li').each((_, el) => {
        const $el = $(el);
        const text = cleanText($el.text());
        if (!text || text.length < 6 || text.length > 220) return;

        const timeMatch = text.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/);
        if (!timeMatch) return;

        const time = timeMatch[0];
        const program = cleanText(
            $el.find('[class*="title"], [class*="name"], [class*="program"], strong, b, span').not('[class*="time"], [class*="hour"]').first().text() ||
            text.replace(time, '')
        ).replace(/^[-:|•\s]+/, '');

        if (!program || program.length < 2 || program.length > 140) return;
        const key = `${time}|${program.toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);

        items.push({ time, program });
    });

    return items.slice(0, 40);
}

async function resolveStreamAndSchedule(pageUrl, activeDomain, depth = 0) {
    const resp = await axios.get(pageUrl, {
        headers: buildHeaders(activeDomain, `${activeDomain}/`, false),
        timeout: 9000
    });
    const html = String(resp.data || '');
    const $ = cheerio.load(html);

    const schedule = parseScheduleFromHtml($);
    const m3u8List = extractM3u8(html, pageUrl);

    if (m3u8List.length > 0) {
        return {
            type: 'hls',
            streamUrl: m3u8List[0],
            candidates: m3u8List,
            resolvedFrom: pageUrl,
            schedule
        };
    }

    const iframes = [];
    $('iframe, embed, source, [data-src], [data-iframe], [data-url], [data-stream]').each((_, el) => {
        const src =
            $(el).attr('src') ||
            $(el).attr('data-src') ||
            $(el).attr('data-iframe') ||
            $(el).attr('data-url') ||
            $(el).attr('data-stream');
        const abs = resolveUrl(src, pageUrl);
        if (abs && !iframes.includes(abs)) iframes.push(abs);
    });

    if (depth < 1) {
        for (const iframeUrl of iframes.slice(0, 3)) {
            try {
                const nested = await resolveStreamAndSchedule(iframeUrl, activeDomain, depth + 1);
                if (nested?.type === 'hls') {
                    return { ...nested, schedule: schedule.length ? schedule : nested.schedule };
                }
            } catch {}
        }
    }

    if (iframes.length > 0) {
        return {
            type: 'iframe',
            streamUrl: iframes[0],
            candidates: iframes,
            resolvedFrom: pageUrl,
            schedule
        };
    }

    return {
        type: 'fallback',
        streamUrl: pageUrl,
        candidates: [pageUrl],
        resolvedFrom: pageUrl,
        schedule
    };
}

function parseChannelsAndCategories(html, activeDomain, endpoint) {
    const $ = cheerio.load(html);
    const categoriesMap = new Map();
    const channelsMap = new Map();

    const fallbackLogo =
        resolveUrl($('meta[property="og:image"]').attr('content'), activeDomain) ||
        resolveUrl($('link[rel*="icon"]').first().attr('href'), activeDomain) ||
        null;

    $('a[href]').each((_, el) => {
        const $a = $(el);
        const href = $a.attr('href') || '';
        const abs = resolveUrl(href, activeDomain);
        if (!abs) return;

        const u = new URL(abs);
        if (u.origin !== activeDomain) return;

        const text = cleanText($a.attr('title') || $a.text());
        const path = u.pathname.toLowerCase();

        if (/\/(kategori|category|tur|turler|kanallar)\b/i.test(path) && text.length >= 2 && text.length <= 40) {
            const slug = slugify(text) || slugify(path);
            if (!categoriesMap.has(slug)) {
                categoriesMap.set(slug, { id: slug, name: text, url: abs });
            }
        }
    });

    const candidateEls = $('a[href]').filter((_, el) => {
        const $el = $(el);
        const href = ($el.attr('href') || '').toLowerCase();
        const hasImg = $el.find('img').length > 0;
        const parentHasLogo = $el.closest('[class*="channel"], [class*="kanal"], [class*="card"], [class*="box"], [class*="item"]').find('img').length > 0;
        const isChannelPath = /\/(tv|kanal|channel|canli|izle|yayin|watch)\b/i.test(href) || href.includes('?id=');
        return (hasImg || parentHasLogo || isChannelPath) && !/\/(kategori|category|iletisim|dmca|gizlilik|hakkimizda|login|register)\b/i.test(href);
    });

    candidateEls.each((_, el) => {
        const $a = $(el);
        const pageUrl = resolveUrl($a.attr('href'), activeDomain);
        if (!pageUrl) return;

        const u = new URL(pageUrl);
        if (u.origin !== activeDomain || u.pathname === '/' || u.pathname === '') return;

        const $card = $a.closest('[class*="channel"], [class*="kanal"], [class*="card"], [class*="box"], [class*="item"], li');
        const $img = ($a.find('img').first().length ? $a.find('img').first() : $card.find('img').first());

        const logoRaw =
            $img.attr('data-src') ||
            $img.attr('data-lazy-src') ||
            $img.attr('src') ||
            '';
        const resolvedLogo = resolveUrl(logoRaw, activeDomain);
        const logoUrl = (resolvedLogo && !/default-img\.png/i.test(resolvedLogo))
            ? resolvedLogo
            : fallbackLogo;

        const title = cleanText(
            $img.attr('alt') ||
            $a.attr('title') ||
            $card.find('[class*="title"], [class*="name"], h2, h3, h4, span').first().text() ||
            $a.text()
        );
        if (!title || title.length < 2 || title.length > 80) return;

        const liveText = cleanText($card.find('[class*="program"], [class*="akis"], [class*="epg"], [class*="now"], small, time').text());
        const nowMatch = liveText.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/);

        const sectionCat = cleanText(
            $a.closest('section, [class*="category"], [class*="kategori"], [class*="group"]')
                .find('h1, h2, h3, [class*="cat-title"], [class*="heading"]')
                .first()
                .text()
        );

        const category = (sectionCat && sectionCat.length <= 35 && !/populer|son eklenen/i.test(sectionCat))
            ? sectionCat
            : detectCategory(title, u.pathname);

        const id = slugify(title) || slugify(u.pathname);
        if (!id || channelsMap.has(pageUrl)) return;

        const inlineM3u8 = extractM3u8($a.attr('data-stream') || $card.attr('data-stream') || '', pageUrl)[0] || '';

        channelsMap.set(pageUrl, {
            id,
            title,
            category,
            logoUrl: logoUrl || null,
            pageUrl,
            nowPlaying: liveText ? { time: nowMatch ? nowMatch[0] : 'CANLI', program: liveText.slice(0, 120) } : null,
            streamUrl: inlineM3u8 || null,
            proxyUrl: inlineM3u8
                ? buildApiUrl(endpoint, { proxyM3u8: '1', kind: 'm3u8', url: inlineM3u8, referer: pageUrl }, activeDomain)
                : null,
            streamResolveUrl: buildApiUrl(endpoint, { getStream: '1', url: pageUrl }, activeDomain),
            playerUrl: buildApiUrl(endpoint, { player: '1', url: pageUrl }, activeDomain)
        });
    });

    const kanallar = [...channelsMap.values()];

    const grouped = {};
    for (const ch of kanallar) {
        if (!grouped[ch.category]) grouped[ch.category] = [];
        grouped[ch.category].push(ch);
    }

    const kategoriler = Object.entries(grouped)
        .map(([name, items]) => ({
            id: slugify(name),
            name,
            count: items.length,
            url: categoriesMap.get(slugify(name))?.url || null,
            kanallar: items
        }))
        .sort((a, b) => b.count - a.count);

    return { kategoriler, kanallar };
}

function renderPlayerHtml(pageUrl, endpoint, activeDomain) {
    const cleanPageUrl = resolveUrl(pageUrl, activeDomain) || pageUrl;
    const resolveApi = buildApiUrl(endpoint, { getStream: '1', url: cleanPageUrl, refresh: '1' }, activeDomain);
    const safePageUrl = String(cleanPageUrl).replace(/"/g, '&quot;');

    return `<!doctype html>
<html lang="tr">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Canlı TV Oynatıcı</title>
  <style>
    html,body{margin:0;height:100%;background:#000;color:#fff;font-family:sans-serif;display:flex;flex-direction:column}
    .bar{padding:8px 12px;background:#101010;border-bottom:1px solid #222;display:flex;gap:10px;align-items:center;font-size:13px}
    .bar a{color:#ff4d4d;text-decoration:none;margin-left:auto}
    .main{flex:1;display:flex;flex-direction:column;min-height:0}
    .stage{flex:1;position:relative;min-height:240px}
    video,iframe{width:100%;height:100%;border:0;display:block}
    .epg{max-height:180px;overflow:auto;background:#141416;border-top:1px solid #26262b;padding:8px 12px;font-size:12px}
    .epg-row{display:flex;gap:10px;padding:4px 0;border-bottom:1px solid #202026}
    .epg-time{color:#ff4d4d;font-weight:700;min-width:48px}
  </style>
  <script src="https://cdn.jsdelivr.net/npm/hls.js@1"></script>
</head>
<body>
  <div class="bar">
    <span>Canlı TV</span>
    <a href="${safePageUrl}" target="_blank" rel="noopener">Kaynak sayfayı aç</a>
  </div>
  <div class="main">
    <div class="stage" id="stage"></div>
    <div class="epg" id="epg" style="display:none"></div>
  </div>
  <script>
    (async () => {
      const stage = document.getElementById('stage');
      const epg = document.getElementById('epg');
      const showIframe = (src) => {
        stage.innerHTML = '<iframe src="' + src.replace(/"/g, '&quot;') + '" allowfullscreen allow="autoplay; encrypted-media"></iframe>';
      };
      try {
        const r = await fetch(${JSON.stringify(resolveApi)});
        const j = await r.json();
        if (Array.isArray(j.schedule) && j.schedule.length) {
          epg.style.display = 'block';
          epg.innerHTML = j.schedule.map(x => '<div class="epg-row"><span class="epg-time">' + x.time + '</span><span>' + x.program + '</span></div>').join('');
        }
        if (j.basarili && j.type === 'hls' && j.proxyUrl) {
          const video = document.createElement('video');
          video.controls = true;
          video.autoplay = true;
          video.playsInline = true;
          stage.innerHTML = '';
          stage.appendChild(video);
          if (window.Hls && Hls.isSupported()) {
            const hls = new Hls();
            hls.loadSource(j.proxyUrl);
            hls.attachMedia(video);
            hls.on(Hls.Events.ERROR, (_, d) => { if (d.fatal) showIframe(${JSON.stringify(safePageUrl)}); });
          } else {
            video.src = j.proxyUrl;
          }
          return;
        }
        showIframe(j.type === 'iframe' && j.streamUrl ? j.streamUrl : ${JSON.stringify(safePageUrl)});
      } catch {
        showIframe(${JSON.stringify(safePageUrl)});
      }
    })();
  </script>
</body>
</html>`;
}

module.exports = async (req, res) => {
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'X-CSRF-Token, X-Requested-With, Accept, Accept-Version, Content-Length, Content-MD5, Content-Type, Date, X-Api-Version');

    if (req.method === 'OPTIONS') return res.status(200).end();

    const endpoint = getBaseEndpoint(req);
    const activeDomain = normalizeDomain(req.query.domain);

    try {
        if (req.query.player === '1' && req.query.url) {
            const pageUrl = resolveUrl(req.query.url, activeDomain);
            if (!pageUrl) return res.status(400).send('Geçersiz url');
            res.setHeader('Content-Type', 'text/html; charset=utf-8');
            return res.status(200).send(renderPlayerHtml(pageUrl, endpoint, activeDomain));
        }

        if (req.query.proxyM3u8 && req.query.url) {
            const targetUrl = resolveUrl(req.query.url, activeDomain);
            if (!targetUrl) return res.status(400).send('Geçersiz yayın URL');

            const referer = normalizeInputUrl(req.query.referer) || `${activeDomain}/`;
            const kind = req.query.kind || 'auto';
            const isSeg = kind === 'seg' || (!/\.m3u8(\?|$)/i.test(targetUrl) && kind !== 'm3u8');

            const resp = await axios.get(targetUrl, {
                headers: buildHeaders(activeDomain, referer, false),
                timeout: 9000,
                responseType: isSeg ? 'arraybuffer' : 'text'
            });

            if (isSeg) {
                res.setHeader('Content-Type', resp.headers['content-type'] || 'video/mp2t');
                return res.status(200).send(Buffer.from(resp.data));
            }

            res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
            return res.status(200).send(rewriteM3u8Playlist(resp.data, targetUrl, referer, endpoint, activeDomain));
        }

        if (req.query.getStream && req.query.url) {
            const pageUrl = resolveUrl(req.query.url, activeDomain);
            if (!pageUrl) return res.status(400).json({ basarili: false, message: 'Geçersiz url.' });

            const resolved = await resolveStreamAndSchedule(pageUrl, activeDomain, 0);
            return res.status(200).json({
                basarili: true,
                type: resolved.type,
                streamUrl: resolved.streamUrl,
                candidates: resolved.candidates,
                schedule: resolved.schedule || [],
                proxyUrl: resolved.type === 'hls'
                    ? buildApiUrl(endpoint, { proxyM3u8: '1', kind: 'm3u8', url: resolved.streamUrl, referer: resolved.resolvedFrom }, activeDomain)
                    : null,
                playerUrl: buildApiUrl(endpoint, { player: '1', url: pageUrl }, activeDomain)
            });
        }

        const cacheKey = `tv:${activeDomain}`;
        const cached = getCache(cacheKey);
        if (cached && !cached.expired && req.query.refresh !== '1') {
            return res.status(200).json({ ...cached.data, cached: true });
        }

        const homeResp = await axios.get(activeDomain, {
            headers: buildHeaders(activeDomain, `${activeDomain}/`, true),
            timeout: 9000
        });

        const html = String(homeResp.data || '');
        const { kategoriler, kanallar } = parseChannelsAndCategories(html, activeDomain, endpoint);

        const payload = {
            basarili: true,
            domain: activeDomain,
            toplamKategori: kategoriler.length,
            toplamKanal: kanallar.length,
            kategoriler,
            kanallar
        };

        setCache(cacheKey, payload);
        return res.status(200).json({ ...payload, cached: false });
    } catch (error) {
        return res.status(error.response?.status || 500).json({
            basarili: false,
            status: error.response?.status || null,
            url: error.config?.url || null,
            hata: error.message
        });
    }
};
