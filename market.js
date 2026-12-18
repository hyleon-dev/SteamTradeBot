// Steam market and badge page data for the wishlist: card lists, prices, currencies.
// Parsers are pure functions. Network functions take fetchImpl for tests.
// Requests go without login. Steam limits market requests hard. A block (HTTP 429) can last some hours.
const ECurrencyCode = require('steam-user/enums/ECurrencyCode');

const DEFAULT_CURRENCY = 3; // EUR

// ---- Currencies ----
// Steam uses its own currency codes (ECurrencyCode). Their names are ISO codes (3 = EUR).

// 'EUR' -> 3. Unknown -> null.
function currencyCode(iso) {
    const code = ECurrencyCode[String(iso || '').toUpperCase()];
    return typeof code === 'number' && code > 0 ? code : null;
}

// 3 -> 'EUR'. Unknown -> null.
function currencyIso(code) {
    const iso = ECurrencyCode[Number(code)];
    return typeof iso === 'string' && iso !== 'Invalid' ? iso : null;
}

// All currencies Steam knows, sorted by ISO code.
function currencyList() {
    return Object.keys(ECurrencyCode)
        .filter(key => /^[A-Z]{3}$/.test(key) && ECurrencyCode[key] > 0)
        .sort();
}

// setting: 'auto' or an ISO code. walletCurrency: Steam code of the bot wallet or null.
// 'auto' uses the wallet currency. Without a wallet: EUR.
function resolveCurrency(setting, walletCurrency) {
    if (setting && String(setting).toLowerCase() !== 'auto') {
        const code = currencyCode(setting);
        if (code) return code;
    }
    return currencyIso(walletCurrency) ? Number(walletCurrency) : DEFAULT_CURRENCY;
}

// ---- Parsers ----

// Price text from Steam, e.g. "0,59€", "$0.05", "1.234,56€", "1,--€", "¥ 12".
// Returns hundredths of the currency unit (0,59€ -> 59). null if the text has no number.
function parsePrice(text) {
    if (typeof text !== 'string') return null;
    const s = text.replace(/--/g, '00').replace(/[^\d.,]/g, '');
    if (!/\d/.test(s)) return null;
    let whole = s;
    let fraction = '';
    // The last separator is the decimal separator if 1 or 2 digits follow. Else it groups thousands.
    const lastSep = Math.max(s.lastIndexOf(','), s.lastIndexOf('.'));
    if (lastSep !== -1) {
        const tail = s.slice(lastSep + 1);
        if (tail.length > 0 && tail.length <= 2) {
            whole = s.slice(0, lastSep);
            fraction = tail;
        }
    }
    const value = Number(whole.replace(/[.,]/g, '') || '0') * 100 + Number(fraction.padEnd(2, '0'));
    return Number.isFinite(value) ? value : null;
}

// Card names in the inventory and on the market can have a suffix:
// "MEDIC (Trading Card)", "MEDIC (Foil Trading Card)", "Wheatley (Foil)".
// The badge page shows the name without it. Returns the name without the suffix.
function baseCardName(name) {
    return String(name || '')
        .replace(/\s*\((Foil )?Trading Card\)$/, '')
        .replace(/\s*\(Foil\)$/, '')
        .trim();
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
    return String(text).replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code) => {
        if (code[0] === '#') {
            const n = code[1].toLowerCase() === 'x' ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
            return Number.isFinite(n) ? String.fromCodePoint(n) : match;
        }
        return ENTITIES[code.toLowerCase()] ?? match;
    });
}

function stripTags(html) {
    return decodeEntities(String(html).replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

// Image ID from a Steam image URL (".../economy/image/<id>" or with a size suffix "/96fx96f").
function imageIdFromUrl(url) {
    const match = String(url || '').match(/\/economy\/image\/([^"?#]+)/);
    return match ? match[1].replace(/\/\d+fx\d+f?$/, '') : null;
}

// Data of a badge page (/gamecards/<appId>/, foil: ?border=1).
// Returns { game, level, cards: [{ name, image_url, owned }] }.
// Returns null if the page has no card (private profile, error page, game without cards).
function parseBadgePage(html) {
    const text = String(html || '');
    const blocks = text.split(/<div class="badge_card_set_card[\s"]/).slice(1);
    if (blocks.length === 0) return null;

    const cards = blocks.map(block => {
        const img = block.match(/<img class="gamecard" src="([^"]+)"/);
        const titleStart = block.indexOf('badge_card_set_title');
        let title = titleStart === -1 ? '' : block.slice(block.indexOf('>', titleStart) + 1);
        // The title ends before the next text line ("1 of 9, Series 1").
        // [\s"] after the class name: the count element "badge_card_set_text_qty" is part of the title.
        const next = title.search(/<div class="badge_card_set_text[\s"]/);
        if (next !== -1) title = title.slice(0, next);
        const qty = title.match(/badge_card_set_text_qty">\s*\((\d+)\)/);
        title = title.replace(/<div class="badge_card_set_text_qty">[\s\S]*?<\/div>/, '');
        const owned = qty ? Number(qty[1]) : (block.startsWith('owned') ? 1 : 0);
        return { name: stripTags(title), image_url: img ? imageIdFromUrl(img[1]) : null, owned };
    }).filter(card => card.name);
    if (cards.length === 0) return null;

    const titleMatch = text.match(/<div class="badge_title">([\s\S]*?)<\/div>/);
    const game = titleMatch
        ? stripTags(titleMatch[1]).replace(/\s+(Foil\s+)?Badge$/, '').trim() : null;
    // Meta description: "Level 2 Team Fortress 2 Badge - 9 of 9 cards collected"
    const levelMatch = text.match(/<meta name="Description" content="Level (\d+)/i)
        || text.match(/class="badge_info_description">\s*(?:<div[^>]*>)?\s*Level (\d+)/i);
    const level = levelMatch ? Number(levelMatch[1]) : null;
    return { game, level, cards };
}

// Cards of one set from the market search results.
// The search is by text, so the results can contain cards of other games.
// Keeps only trading cards with the hash prefix "<appId>-" and the wanted type (normal or foil).
function parseSearchResults(results, appId, foil) {
    const prefix = `${appId}-`;
    return (results || []).filter(result => {
        const desc = result.asset_description || {};
        const hash = result.strHash || desc.market_hash_name;
        if (!hash || !hash.startsWith(prefix)) return false;
        const type = desc.type || '';
        if (!/Trading Card$/.test(type)) return false;
        return /Foil Trading Card$/.test(type) === !!foil;
    }).map(result => {
        const desc = result.asset_description;
        return {
            market_hash_name: result.strHash || desc.market_hash_name,
            name: desc.name || desc.market_name || '',
            image_url: desc.icon_url || null,
        };
    });
}

// Steam multibuy page. It opens with all cards and quantities in the cart form.
// cards: [{ market_hash_name, qty }]
function multibuyUrl(cards) {
    const params = new URLSearchParams({ appid: '753' });
    cards.forEach(card => {
        params.append('items[]', card.market_hash_name);
        params.append('qty[]', String(card.qty));
    });
    return `https://steamcommunity.com/market/multibuy?${params}`;
}

// ---- Network ----

function rateLimitError() {
    const err = new Error('Steam rate limit (HTTP 429)');
    err.rateLimited = true;
    return err;
}

// Market search of the new Steam market page. Not documented by Steam.
// The game filter does not work without a login, so the search uses the text query.
// Returns { total, results }.
async function searchMarket(query, { start = 0, count = 100, fetchImpl = fetch } = {}) {
    const qp = JSON.stringify([{ appid: 753, strQuery: query, start, count }]);
    const url = `https://steamcommunity.com/market/actions?q=Search&qp=${encodeURIComponent(qp)}`;
    const res = await fetchImpl(url, { headers: { 'x-valve-request-type': 'queryAction' } });
    if (res.status === 429) throw rateLimitError();
    if (!res.ok) throw new Error(`Market search failed: HTTP ${res.status}`);
    const data = (await res.json())?.data;
    if (!data || data.eResult !== 1) throw new Error(`Market search failed: result ${data?.eResult ?? 'missing'}`);
    return { total: Number(data.total_count) || 0, results: data.results || [] };
}

// Lowest and median price of one item. Prices in hundredths, null = no listing.
// Steam allows about 20 of these requests per minute.
async function fetchPriceOverview(hash, currency, { fetchImpl = fetch } = {}) {
    const params = new URLSearchParams({ appid: '753', currency: String(currency), market_hash_name: hash });
    const res = await fetchImpl(`https://steamcommunity.com/market/priceoverview/?${params}`, { headers: {} });
    if (res.status === 429) throw rateLimitError();
    if (!res.ok) throw new Error(`Price request failed: HTTP ${res.status}`);
    const body = await res.json();
    // success false: Steam does not know the item. Then there is no price.
    if (!body || body.success !== true) return { lowest: null, median: null, volume: null };
    const volume = body.volume ? Number(String(body.volume).replace(/\D/g, '')) : null;
    return {
        lowest: parsePrice(body.lowest_price),
        median: parsePrice(body.median_price),
        volume: Number.isFinite(volume) ? volume : null,
    };
}

// Sell orders kept per card: cheapest first, until this many copies. A wishlist card needs at most 5.
const ORDER_BOOK_MAX_COPIES = 10;

// Order book from the market page of one item. The new market page has its data as JSON in
// <script id="valve-ssr-data">: renderContext.queryData (JSON text) has the query ["market", "orderbook", 753, hash].
// Returns { currency, lowest, listings, sellOrders: [[price, count], ...] } or null if the page has no order book.
// Prices in hundredths, buyer price with fees. sellOrders is cut after ORDER_BOOK_MAX_COPIES copies.
function parseListingOrderBook(html, hash) {
    const script = String(html || '').match(/<script[^>]*\bid="valve-ssr-data"[^>]*>([\s\S]*?)<\/script>/);
    if (!script) return null;
    let queries;
    try {
        const queryData = JSON.parse(script[1])?.renderContext?.queryData;
        queries = (typeof queryData === 'string' ? JSON.parse(queryData) : queryData)?.queries;
    } catch {
        return null;
    }
    if (!Array.isArray(queries)) return null;
    const books = queries.filter(q => Array.isArray(q?.queryKey) && q.queryKey[0] === 'market' && q.queryKey[1] === 'orderbook');
    const data = (books.find(q => q.queryKey[3] === hash) || books[0])?.state?.data;
    if (!data || !Number(data.eCurrency)) return null;

    const compact = Array.isArray(data.rgCompactSellOrders) ? data.rgCompactSellOrders : [];
    const sellOrders = [];
    let copies = 0;
    for (let i = 0; i + 1 < compact.length && copies < ORDER_BOOK_MAX_COPIES; i += 2) {
        const price = Number(compact[i]);
        const count = Number(compact[i + 1]);
        if (!Number.isInteger(price) || !Number.isInteger(count) || count <= 0) continue;
        sellOrders.push([price, count]);
        copies += count;
    }
    const listings = Number(data.cSellOrders) || 0;
    return {
        currency: Number(data.eCurrency),
        lowest: listings > 0 && sellOrders.length > 0 ? sellOrders[0][0] : null,
        listings,
        sellOrders,
    };
}

// Market page of one item. It has the order book in the currency Steam picks for the request.
// One request per card. Returns the order book (see parseListingOrderBook) or null.
async function fetchOrderBook(hash, { fetchImpl = fetch } = {}) {
    const url = `https://steamcommunity.com/market/listings/753/${encodeURIComponent(hash)}?l=english`;
    const res = await fetchImpl(url);
    if (res.status === 429) throw rateLimitError();
    if (!res.ok) throw new Error(`Market page failed: HTTP ${res.status}`);
    return parseListingOrderBook(await res.text(), hash);
}

// Lowest offers of one app from market search results. Returns [{ hash, currency, lowest, listings }].
// strMinSellSubtotal is the buyer price with fees, the same value as lowest_price of priceoverview.
// currency: Steam currency code of the result. Steam takes it from the session (anonymous: USD).
function parseSearchPrices(results, appId) {
    const prefix = `${appId}-`;
    return (results || [])
        .filter(r => typeof r?.strHash === 'string' && r.strHash.startsWith(prefix))
        .map(r => ({
            hash: r.strHash,
            currency: Number(r.eCurrency) || null,
            lowest: parsePrice(r.strMinSellSubtotal),
            listings: Number(r.cSellOrders) || 0,
        }));
}

module.exports = {
    DEFAULT_CURRENCY, currencyCode, currencyIso, currencyList, resolveCurrency,
    parsePrice, baseCardName, decodeEntities, imageIdFromUrl, parseBadgePage, parseSearchResults, parseSearchPrices,
    multibuyUrl, parseListingOrderBook, ORDER_BOOK_MAX_COPIES,
    searchMarket, fetchPriceOverview, fetchOrderBook,
};
