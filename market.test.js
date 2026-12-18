const {
    currencyCode, currencyIso, resolveCurrency, parsePrice, baseCardName, imageIdFromUrl,
    parseBadgePage, parseSearchResults, parseSearchPrices, multibuyUrl, searchMarket, fetchPriceOverview,
    parseListingOrderBook, fetchOrderBook,
} = require('./market');

// Minimal badge page. Same structure as steamcommunity.com/.../gamecards/<appId>/
function badgePage({ title = 'Team Fortress 2 Badge', meta = 'Level 2 Team Fortress 2 Badge - 2 of 3 cards collected', cards }) {
    const cardHtml = cards.map(c => `
        <div class="badge_card_set_card ${c.owned ? 'owned' : 'unowned'}">
          <div class="game_card_ctn "><img class="gamecard" src="https://community.fastly.steamstatic.com/economy/image/${c.img}"></div>
          <div class="badge_card_set_text badge_card_set_title ellipsis">
            ${c.owned ? `<div class="badge_card_set_text_qty">(${c.owned})</div>` : ''}
            ${c.name}<div style="clear: inline-end"></div>
          </div>
          <div class="badge_card_set_text ellipsis">1 of ${cards.length}, Series 1</div>
        </div>`).join('');
    return `<html><head><meta name="Description" content="${meta}"></head><body>
        <div class="badge_title">
            ${title}&nbsp;<span class="badge_title_playgame"></span>
        </div>
        <div class="badge_card_set_cards">${cardHtml}</div></body></html>`;
}

function fakeFetch(status, body) {
    const calls = [];
    const fn = async (url, opts) => {
        calls.push({ url, opts });
        return { status, ok: status >= 200 && status < 300, json: async () => body, text: async () => body };
    };
    fn.calls = calls;
    return fn;
}

describe('currencies', () => {
    test('ISO code and Steam code', () => {
        expect(currencyCode('EUR')).toBe(3);
        expect(currencyCode('usd')).toBe(1);
        expect(currencyCode('XYZ')).toBeNull();
        expect(currencyIso(3)).toBe('EUR');
        expect(currencyIso(0)).toBeNull();
    });

    test('auto uses the wallet, else EUR. A fixed value wins.', () => {
        expect(resolveCurrency('auto', 1)).toBe(1);
        expect(resolveCurrency('auto', null)).toBe(3);
        expect(resolveCurrency('auto', 0)).toBe(3);
        expect(resolveCurrency('GBP', 1)).toBe(2);
        expect(resolveCurrency('nonsense', 1)).toBe(1);
        expect(resolveCurrency(undefined, null)).toBe(3);
    });
});

describe('parsePrice', () => {
    test.each([
        ['0,59€', 59],
        ['$0.05', 5],
        ['1.234,56€', 123456],
        ['$1,234.56', 123456],
        ['1,--€', 100],
        ['¥ 12', 1200],
        ['¥ 1,234', 123400],
        ['R$ 0,50', 50],
        ['0,5 zł', 50],
    ])('%s → %i', (text, expected) => {
        expect(parsePrice(text)).toBe(expected);
    });

    test('no number → null', () => {
        expect(parsePrice('')).toBeNull();
        expect(parsePrice('--')).toBe(0);
        expect(parsePrice(undefined)).toBeNull();
    });
});

test('baseCardName removes the market suffix', () => {
    expect(baseCardName('MEDIC (Trading Card)')).toBe('MEDIC');
    expect(baseCardName('MEDIC (Foil Trading Card)')).toBe('MEDIC');
    expect(baseCardName('Wheatley (Foil)')).toBe('Wheatley');
    expect(baseCardName('  Wheatley ')).toBe('Wheatley');
});

test('imageIdFromUrl strips the size suffix', () => {
    expect(imageIdFromUrl('https://x/economy/image/abc-DEF_1')).toBe('abc-DEF_1');
    expect(imageIdFromUrl('https://x/economy/image/abc/96fx96f')).toBe('abc');
    expect(imageIdFromUrl('https://x/other.png')).toBeNull();
});

describe('parseBadgePage', () => {
    test('reads game, level and all cards with owned count', () => {
        const page = parseBadgePage(badgePage({
            cards: [
                { name: 'DEMOMAN', owned: 0, img: 'img1' },
                { name: 'ENGINEER', owned: 1, img: 'img2' },
                { name: 'Tom &amp; Jerry', owned: 3, img: 'img3' },
            ],
        }));
        expect(page.game).toBe('Team Fortress 2');
        expect(page.level).toBe(2);
        expect(page.cards).toEqual([
            { name: 'DEMOMAN', image_url: 'img1', owned: 0 },
            { name: 'ENGINEER', image_url: 'img2', owned: 1 },
            { name: 'Tom & Jerry', image_url: 'img3', owned: 3 },
        ]);
    });

    test('foil badge title loses "Foil Badge"', () => {
        const page = parseBadgePage(badgePage({ title: 'Portal 2 Foil Badge', cards: [{ name: 'A', owned: 0, img: 'x' }] }));
        expect(page.game).toBe('Portal 2');
    });

    test('page without cards → null', () => {
        expect(parseBadgePage('<html>private profile</html>')).toBeNull();
        expect(parseBadgePage(null)).toBeNull();
    });
});

describe('parseSearchResults', () => {
    const result = (hash, type, name = hash.replace(/^\d+-/, '')) => ({
        strHash: hash,
        asset_description: { type, name, icon_url: `icon-${name}` },
    });
    const results = [
        result('440-MEDIC (Trading Card)', 'Team Fortress 2 Trading Card'),
        result('440-MEDIC (Foil Trading Card)', 'Team Fortress 2 Foil Trading Card'),
        result('4400-Other', 'Other Game Trading Card'),
        result('440-Some Background', 'Team Fortress 2 Profile Background'),
    ];

    test('keeps normal cards of the app', () => {
        expect(parseSearchResults(results, '440', false)).toEqual([
            { market_hash_name: '440-MEDIC (Trading Card)', name: 'MEDIC (Trading Card)', image_url: 'icon-MEDIC (Trading Card)' },
        ]);
    });

    test('keeps foil cards of the app', () => {
        expect(parseSearchResults(results, '440', true).map(c => c.market_hash_name)).toEqual(['440-MEDIC (Foil Trading Card)']);
    });
});

test('multibuyUrl lists items and quantities', () => {
    const url = new URL(multibuyUrl([{ market_hash_name: '440-A & B', qty: 2 }, { market_hash_name: '440-C', qty: 1 }]));
    expect(url.pathname).toBe('/market/multibuy');
    expect(url.searchParams.get('appid')).toBe('753');
    expect(url.searchParams.getAll('items[]')).toEqual(['440-A & B', '440-C']);
    expect(url.searchParams.getAll('qty[]')).toEqual(['2', '1']);
});

describe('network', () => {
    test('fetchPriceOverview parses prices', async () => {
        const fetchImpl = fakeFetch(200, { success: true, lowest_price: '0,59€', median_price: '0,61€', volume: '4,929' });
        await expect(fetchPriceOverview('440-A', 3, { fetchImpl })).resolves.toEqual({ lowest: 59, median: 61, volume: 4929 });
        const url = new URL(fetchImpl.calls[0].url);
        expect(url.searchParams.get('currency')).toBe('3');
        expect(url.searchParams.get('market_hash_name')).toBe('440-A');
    });

    test('fetchPriceOverview: unknown item → no price', async () => {
        await expect(fetchPriceOverview('x', 3, { fetchImpl: fakeFetch(200, { success: false }) }))
            .resolves.toEqual({ lowest: null, median: null, volume: null });
        await expect(fetchPriceOverview('x', 3, { fetchImpl: fakeFetch(200, { success: true }) }))
            .resolves.toEqual({ lowest: null, median: null, volume: null });
    });

    test('HTTP 429 → error with rateLimited', async () => {
        await expect(fetchPriceOverview('x', 3, { fetchImpl: fakeFetch(429, null) })).rejects.toMatchObject({ rateLimited: true });
        await expect(searchMarket('x', { fetchImpl: fakeFetch(429, null) })).rejects.toMatchObject({ rateLimited: true });
    });

    test('searchMarket sends the query action', async () => {
        const fetchImpl = fakeFetch(200, { data: { eResult: 1, total_count: 2, results: [{ strHash: 'a' }] } });
        await expect(searchMarket('Portal 2 Trading Card', { start: 100, fetchImpl })).resolves.toEqual({ total: 2, results: [{ strHash: 'a' }] });
        const { url, opts } = fetchImpl.calls[0];
        expect(opts.headers['x-valve-request-type']).toBe('queryAction');
        const qp = JSON.parse(new URL(url).searchParams.get('qp'));
        expect(qp).toEqual([{ appid: 753, strQuery: 'Portal 2 Trading Card', start: 100, count: 100 }]);
    });

    test('searchMarket: bad result → error', async () => {
        await expect(searchMarket('x', { fetchImpl: fakeFetch(200, { data: { eResult: 2 } }) })).rejects.toThrow(/result 2/);
    });
});

test('parseSearchPrices: price with fees, currency, only the app', () => {
    const results = [
        { strHash: '440-MEDIC (Foil Trading Card)', eCurrency: 1, strMinSellSubtotal: '$1.40', cSellOrders: 81 },
        { strHash: '620-Atlas', eCurrency: 3, strMinSellSubtotal: '0,12€', cSellOrders: 5 },
        { strHash: '4400-Other', eCurrency: 1, strMinSellSubtotal: '$0.05', cSellOrders: 1 },
        { strHash: '440-SPY (Trading Card)', eCurrency: 1, cSellOrders: 0 },
        { eCurrency: 1 },
    ];
    expect(parseSearchPrices(results, '440')).toEqual([
        { hash: '440-MEDIC (Foil Trading Card)', currency: 1, lowest: 140, listings: 81 },
        { hash: '440-SPY (Trading Card)', currency: 1, lowest: null, listings: 0 },
    ]);
    expect(parseSearchPrices(results, 620)[0]).toEqual({ hash: '620-Atlas', currency: 3, lowest: 12, listings: 5 });
    expect(parseSearchPrices(null, '440')).toEqual([]);
});

// Market page like the new Steam market sends it: queryData is JSON text inside the JSON of the script.
function listingPage(hash, book) {
    const queries = [
        { state: { data: { price_median: 1 } }, queryKey: ['market', 'pricehistory', 753, hash] },
        { state: { data: book }, queryKey: ['market', 'orderbook', 753, hash] },
    ];
    const ssr = { route: '/market/listings/:appid/:name/:bucket?', renderContext: { queryData: JSON.stringify({ queries }) } };
    return `<html><script type="application/json" id="valve-ssr-data" nonce="x">${JSON.stringify(ssr)}</script></html>`;
}

describe('parseListingOrderBook', () => {
    const book = {
        amtMinSellOrder: 9, eCurrency: 3, cSellOrders: 1871,
        rgCompactSellOrders: [9, 1, 10, 4, 11, 216, 12, 907],
    };

    test('reads currency and sell orders. Cuts after 10 copies.', () => {
        expect(parseListingOrderBook(listingPage('753-A', book), '753-A')).toEqual({
            currency: 3, lowest: 9, listings: 1871, sellOrders: [[9, 1], [10, 4], [11, 216]],
        });
    });

    test('no sell orders → no lowest price', () => {
        const empty = { eCurrency: 3, cSellOrders: 0, rgCompactSellOrders: [] };
        expect(parseListingOrderBook(listingPage('753-A', empty), '753-A')).toEqual({ currency: 3, lowest: null, listings: 0, sellOrders: [] });
    });

    test('page without data → null', () => {
        expect(parseListingOrderBook('<html>Error</html>', '753-A')).toBeNull();
        expect(parseListingOrderBook('<script id="valve-ssr-data">{bad</script>', '753-A')).toBeNull();
        expect(parseListingOrderBook(listingPage('753-A', null), '753-A')).toBeNull();
    });

    test('fetchOrderBook loads the market page of the card', async () => {
        const fetchImpl = fakeFetch(200, listingPage('753-A & B', book));
        await expect(fetchOrderBook('753-A & B', { fetchImpl })).resolves.toMatchObject({ currency: 3, lowest: 9 });
        expect(fetchImpl.calls[0].url).toBe('https://steamcommunity.com/market/listings/753/753-A%20%26%20B?l=english');
        await expect(fetchOrderBook('x', { fetchImpl: fakeFetch(429, '') })).rejects.toMatchObject({ rateLimited: true });
        await expect(fetchOrderBook('x', { fetchImpl: fakeFetch(500, '') })).rejects.toThrow(/HTTP 500/);
    });
});
