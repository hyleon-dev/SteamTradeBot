const os = require('os');
const path = require('path');
const fs = require('fs');

// Fresh file DB per test run, so metrics.db is not touched.
const TMP_DB = path.join(os.tmpdir(), `stb-wishlist-test-${process.pid}.db`);
process.env.DB_PATH = TMP_DB;

const { db } = require('./db');
const store = require('./wishlistStore');
const { createWishlistService } = require('./wishlistService');
const { buildSetRules } = require('./setRules');
const { mapSteamItem } = require('./utils');

afterAll(() => {
    db.close();
    try { fs.unlinkSync(TMP_DB); } catch { /* ignore */ }
});

beforeEach(() => {
    db.exec('DELETE FROM wishlist_cards; DELETE FROM wishlist_sets; DELETE FROM market_prices; DELETE FROM wishlist_notified_trades;');
});

// Order book of a market page. currency 3 = EUR.
const orderBook = (sellOrders, currency = 3) => ({
    currency, lowest: sellOrders.length ? sellOrders[0][0] : null, listings: sellOrders.reduce((n, [, c]) => n + c, 0), sellOrders,
});

const silentLogger = { info: () => {}, warn: () => {}, error: () => {} };

// All field texts of a Discord embed as one text: "name: value" per field
const cardsText = (embed) => embed.fields.map(f => `${f.name}: ${f.value}`).join('\n');

// Badge page of the bot with 3 cards: A, B, C
function badgeHtml(game = 'Portal 2', names = ['A', 'B', 'C']) {
    return `<div class="badge_title">${game} Badge</div>` + names.map((name, i) => `
        <div class="badge_card_set_card unowned">
          <img class="gamecard" src="https://x/economy/image/img${i}">
          <div class="badge_card_set_text badge_card_set_title">${name}</div>
        </div>`).join('');
}

// Badge page of the main account: level and copies per card. owned: { A: 2, ... }
function mainBadgeHtml(level, owned = {}, names = ['A', 'B', 'C']) {
    return `<html><head><meta name="Description" content="Level ${level} Portal 2 Badge - 1 of 3 cards collected"></head>
        <div class="badge_title">Portal 2 Badge</div>` + names.map((name, i) => `
        <div class="badge_card_set_card ${owned[name] ? 'owned' : 'unowned'}">
          <img class="gamecard" src="https://x/economy/image/img${i}">
          <div class="badge_card_set_text badge_card_set_title">
            ${owned[name] ? `<div class="badge_card_set_text_qty">(${owned[name]})</div>` : ''}${name}
          </div>
        </div>`).join('') + '</html>';
}

// Raw Steam inventory item (as getInventoryContents returns it)
function steamItem(appId, name, { foil = false, assetid = name } = {}) {
    return {
        assetid,
        name: foil ? `${name} (Foil)` : name,
        market_hash_name: `${appId}-${name}${foil ? ' (Foil)' : ''}`,
        type: `Portal 2 ${foil ? 'Foil ' : ''}Trading Card`,
        market_fee_app: Number(appId),
        icon_url: 'icon',
        tags: [
            { category: 'item_class', internal_name: 'item_class_2', name: 'Trading Card' },
            { category: 'cardborder', internal_name: foil ? 'cardborder_1' : 'cardborder_0' },
        ],
    };
}

// Market search result like Steam sends it. currency 3 = EUR.
function searchResult(hash, name, price, currency = 3) {
    return {
        strHash: hash, eCurrency: currency, strMinSellSubtotal: price, cSellOrders: 10,
        asset_description: { type: 'Portal 2 Trading Card', name, icon_url: 'i' },
    };
}

// queued: jobs the service gave to the price queue. logs: logger.info and logger.warn texts.
// discord: texts of sent Discord messages
// mainAccount: '' = no main load. mainPage(appId, foil): HTML of the main badge page.
// mainLoads: app IDs of loaded main pages. mainEvents: progress of the main load.
function createService({ inventory = [], searchResults = null, inventoryError = null, search = null, fetchPrice = null,
    fetchBook = null, mainAccount = '', mainPage = null } = {}) {
    const queued = [];
    const logs = [];
    const discord = [];
    const mainLoads = [];
    const mainEvents = [];
    const service = createWishlistService({
        store,
        logger: { ...silentLogger, info: (text) => logs.push(text), warn: (text) => logs.push(text) },
        loadBadgePage: async (appId, foil) => badgeHtml(),
        loadMainBadgePage: async (appId, foil) => {
            mainLoads.push(appId);
            return (mainPage || (() => mainBadgeHtml(0)))(appId, foil);
        },
        getMainAccount: () => mainAccount,
        onMainSync: (status) => mainEvents.push(status),
        sleep: async () => {},
        // Market knows A and B. C is missing, so its name is guessed.
        searchMarket: search || (async () => ({
            total: 2,
            results: searchResults || [
                searchResult('620-A', 'A', '0,12€'),
                searchResult('620-B (Trading Card)', 'B (Trading Card)', '0,20€'),
            ],
        })),
        fetchPriceOverview: fetchPrice || (async () => ({ lowest: 7, median: null, volume: null })),
        fetchOrderBook: fetchBook || (async () => orderBook([[9, 1], [10, 9]])),
        sendDiscord: (embed) => discord.push(embed),
        loadInventoryItems: async () => {
            if (inventoryError) throw new Error(inventoryError);
            return inventory;
        },
        getSetRules: () => buildSetRules(),
        getCurrency: () => 3,
        priceQueue: {
            enqueue: (jobs) => { queued.push(...jobs); return jobs.length; },
            has: () => false,
            status: () => ({ running: false, pending: 0, total: 0, done: 0, failed: 0 }),
        },
        now: () => 1000,
    });
    return { service, queued, logs, discord, mainLoads, mainEvents };
}

describe('addSet', () => {
    test('new set: cards from the badge page, market names from the search', async () => {
        const { service, queued } = createService();
        const { status, set } = await service.addSet({ appId: '620' });
        expect(status).toBe('added');
        expect(set).toMatchObject({ game: 'Portal 2', target: 5, cards: 3, needed: 15, onWishlist: true });
        const cards = store.getSet('620', false).cards;
        expect(cards.map(c => [c.name, c.market_hash_name, c.hash_verified])).toEqual([
            ['A', '620-A', 1],
            ['B', '620-B (Trading Card)', 1],
            ['C', '620-C', 0],
        ]);
        // Prices of A and B come with the search. Only C needs a price job.
        expect(store.getPrices(3).get('620-A')).toMatchObject({ lowest: 12, updated_at: 1000 });
        expect(store.getPrices(3).get('620-B (Trading Card)')).toMatchObject({ lowest: 20 });
        expect(queued).toEqual([expect.objectContaining({ kind: 'search', appId: '620', game: 'Portal 2', currency: 3, hashes: ['620-C'] })]);
    });

    test('foil default target is 1. Invalid input is refused.', async () => {
        const { service } = createService();
        await expect(service.addSet({ appId: '620', foil: true })).resolves.toMatchObject({ set: { target: 1 } });
        await expect(service.addSet({ appId: 'abc' })).rejects.toMatchObject({ status: 400 });
        await expect(service.addSet({ appId: '1', target: 6 })).rejects.toMatchObject({ status: 400 });
    });

    test('second add → exists', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        await expect(service.addSet({ appId: '620' })).resolves.toMatchObject({ status: 'exists' });
    });

    test('main import: target from the level, main counts by name', async () => {
        const { service } = createService();
        const { status, set } = await service.addSet({
            appId: '620',
            mainImport: { level: 2, cards: [{ name: 'A', owned: 1 }, { name: 'B', owned: 0 }, { name: 'C', owned: 3 }] },
        });
        expect(status).toBe('added');
        expect(set.target).toBe(3);
        expect(set.mainImportedAt).toBe(1000);
        expect(store.getSet('620', false).cards.map(c => c.main_count)).toEqual([1, 0, 3]);
        // A: 3-1, B: 3, C: 0
        expect(set.needed).toBe(5);
    });

    test('main import with other card names (other language) → match by position', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        const { status } = await service.addSet({
            appId: '620',
            mainImport: { level: 0, cards: [{ name: 'Ä', owned: 2 }, { name: 'Bé', owned: 0 }, { name: 'Ç', owned: 1 }] },
        });
        expect(status).toBe('updated');
        expect(store.getSet('620', false).cards.map(c => c.main_count)).toEqual([2, 0, 1]);
    });

    test('main import keeps "other" counts', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        service.updateOtherCount('620', false, 'A', 2);
        await service.addSet({ appId: '620', mainImport: { level: 1, cards: [{ name: 'A', owned: 1 }] } });
        const a = store.getSet('620', false).cards.find(c => c.name === 'A');
        expect(a).toMatchObject({ main_count: 1, other_count: 2 });
    });

    test('badge at max level and set not on the list → complete, nothing added', async () => {
        const { service } = createService();
        const result = await service.addSet({ appId: '620', mainImport: { level: 5, cards: [{ name: 'A', owned: 0 }] } });
        expect(result.status).toBe('complete');
        expect(result.set.onWishlist).toBe(false);
        expect(store.getSet('620', false)).toBeNull();
    });
});

// Deps of a service for a variant test
function serviceDeps() {
    return {
        store, logger: silentLogger, loadBadgePage: async () => badgeHtml(),
        searchMarket: async () => { throw new Error('down'); },
        loadInventoryItems: async () => [], getSetRules: () => buildSetRules(), getCurrency: () => 3,
        fetchPriceOverview: async () => ({ lowest: null }),
        priceQueue: { enqueue: () => 0, has: () => false, status: () => ({}) }, now: () => 1,
    };
}

test('market search fails → all names are guessed', async () => {
    const service = createWishlistService(serviceDeps());
    await service.addSet({ appId: '620' });
    expect(store.getSet('620', false).cards.every(c => !c.hash_verified)).toBe(true);
});

test('unknown app ID → 404', async () => {
    const service = createWishlistService({ ...serviceDeps(), loadBadgePage: async () => '<html></html>' });
    await expect(service.addSet({ appId: '1' })).rejects.toMatchObject({ status: 404 });
});

describe('edit and remove', () => {
    test('goal level, other count and remove check their input', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        service.updateGoal('620', false, 2);
        expect(store.getSet('620', false)).toMatchObject({ goal_level: 2, target: 2 });
        expect(() => service.updateGoal('620', false, 9)).toThrow(/0 to 5/);
        expect(() => service.updateGoal('621', false, 1)).toThrow(/not on the wishlist/);
        expect(() => service.updateOtherCount('620', false, 'A', -1)).toThrow(/0 to 1000/);
        expect(() => service.updateOtherCount('620', false, 'X', 1)).toThrow(/not on the wishlist/);
        service.removeSet('620', false);
        expect(store.getSet('620', false)).toBeNull();
        expect(() => service.removeSet('620', false)).toThrow(/not on the wishlist/);
    });
});

describe('getView', () => {
    test('learns the real market name from the bot inventory', async () => {
        const { service, queued } = createService({ inventory: [steamItem('620', 'C')] });
        await service.addSet({ appId: '620' });
        // Inventory has "620-C" as real name. Same as the guess, but now verified.
        const view = await service.getView();
        expect(view.currency).toBe('EUR');
        const c = view.sets[0].cards.find(card => card.name === 'C');
        expect(c).toMatchObject({ bot: 1, hash_verified: true });
        expect(queued.length).toBeGreaterThan(0);
    });

    test('inventory error → view without bot counts', async () => {
        const { service } = createService({ inventoryError: 'Steam down' });
        await service.addSet({ appId: '620' });
        const view = await service.getView();
        expect(view.inventoryError).toBe('Steam down');
        expect(view.sets[0].cards[0].bot).toBeNull();
    });

    test('prices of the currency are used', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        store.savePrice('620-A', 3, { lowest: 12 }, 1);
        store.savePrice('620-A', 1, { lowest: 99 }, 1);
        const view = await service.getView();
        expect(view.sets[0].cards[0]).toMatchObject({ price: 12, cost: 60 });
    });
});

describe('prices', () => {
    test('refresh skips young prices: one search job per game with the stale cards', async () => {
        const { service, queued } = createService();
        await service.addSet({ appId: '620' });
        queued.length = 0;
        // A and B got their prices with the search at now() = 1000: younger than 5 minutes
        const { queued: count } = service.refreshPrices({});
        expect(count).toBe(1);
        expect(queued).toEqual([expect.objectContaining({ id: 'search|3|620|0', hashes: ['620-C'] })]);
    });

    test('search job saves the prices and queues single requests for missing cards', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        const followUps = await service.runPriceJob({
            kind: 'search', appId: '620', game: 'Portal 2', currency: 3, start: 0,
            hashes: ['620-A', '620-B (Trading Card)', '620-C'],
        });
        expect(followUps).toEqual([{ id: 'book|3|620-C', kind: 'book', hash: '620-C', currency: 3 }]);
    });

    test('search job: more results → next page before single requests', async () => {
        const { service } = createService({ search: async () => ({ total: 250, results: [] }) });
        await service.addSet({ appId: '620' });
        const followUps = await service.runPriceJob({
            kind: 'search', appId: '620', game: 'Portal 2', currency: 3, start: 0, hashes: ['620-C'],
        });
        expect(followUps).toEqual([expect.objectContaining({ kind: 'search', start: 100, hashes: ['620-C'] })]);
        // Last page (start 200 + 100 >= 300): single requests
        await expect(service.runPriceJob({ ...followUps[0], start: 200 }))
            .resolves.toEqual([expect.objectContaining({ kind: 'book', hash: '620-C' })]);
    });

    test('search in another currency: prices are kept apart, cards get single requests', async () => {
        const usd = [searchResult('620-A', 'A', '$0.10', 1), searchResult('620-B (Trading Card)', 'B (Trading Card)', '$0.20', 1)];
        const { service, logs, queued } = createService({ searchResults: usd });
        await service.addSet({ appId: '620' });
        expect(store.getPrices(1).get('620-A').lowest).toBe(10);
        expect(store.getPrices(3).has('620-A')).toBe(false);
        expect(logs.filter(l => l.includes('market search gives prices in USD'))).toHaveLength(1);
        // Search currency is known now: one market page per card, no search job
        expect(queued.map(j => j.id)).toEqual(['book|3|620-A', 'book|3|620-B (Trading Card)', 'book|3|620-C']);

        const followUps = await service.runPriceJob({
            kind: 'search', appId: '620', game: 'Portal 2', currency: 3, start: 0, hashes: ['620-A', '620-B (Trading Card)'],
        });
        expect(followUps.map(j => j.hash)).toEqual(['620-A', '620-B (Trading Card)']);
        // Same currency again: no second log line
        expect(logs.filter(l => l.includes('market search gives prices in USD'))).toHaveLength(1);
    });

    test('price job loads one price', async () => {
        const { service } = createService({ fetchPrice: async (hash, currency) => ({ lowest: 33, median: 35, volume: 2 }) });
        await service.addSet({ appId: '620' });
        await expect(service.runPriceJob({ kind: 'price', hash: '620-C', currency: 3 })).resolves.toEqual([]);
        expect(store.getPrices(3).get('620-C')).toMatchObject({ lowest: 33, median: 35, volume: 2 });
    });

    test('book job saves the order book. The view cost is exact.', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        await expect(service.runPriceJob({ kind: 'book', hash: '620-C', currency: 3 })).resolves.toEqual([]);
        expect(store.getPrices(3).get('620-C')).toMatchObject({ lowest: 9, listings: 10, sell_orders: [[9, 1], [10, 9]] });
        const view = await service.getView();
        // C: 5 copies needed: 9 + 4 × 10
        expect(view.sets[0].cards[2]).toMatchObject({ remaining: 5, cost: 49, costExact: true });
    });

    test('market page in another currency: priceoverview for this and later cards', async () => {
        const { service, logs } = createService({ fetchBook: async () => orderBook([[5, 3]], 1) });
        await service.addSet({ appId: '620' });
        await expect(service.runPriceJob({ kind: 'book', hash: '620-C', currency: 3 }))
            .resolves.toEqual([{ id: 'price|3|620-C', kind: 'price', hash: '620-C', currency: 3 }]);
        expect(store.getPrices(3).has('620-C')).toBe(false);
        expect(logs.filter(l => l.includes('market pages give prices in USD'))).toHaveLength(1);
        // Page currency is known now: the search sends missing cards to priceoverview directly
        const followUps = await service.runPriceJob({
            kind: 'search', appId: '620', game: 'Portal 2', currency: 3, start: 0, hashes: ['620-C'],
        });
        expect(followUps.map(j => j.id)).toEqual(['price|3|620-C']);
    });

    test('market page without order book → priceoverview, one warning', async () => {
        const { service, logs } = createService({ fetchBook: async () => null });
        await service.addSet({ appId: '620' });
        await expect(service.runPriceJob({ kind: 'book', hash: '620-C', currency: 3 }))
            .resolves.toEqual([expect.objectContaining({ kind: 'price', hash: '620-C' })]);
        await service.runPriceJob({ kind: 'book', hash: '620-A', currency: 3 });
        expect(logs.filter(l => l.includes('has no order book'))).toHaveLength(1);
    });

    test('search does not save prices of cards that are not on the wishlist', async () => {
        const { service } = createService({
            searchResults: [searchResult('620-A', 'A', '0,12€'), searchResult('620-Other', 'Other', '0,50€')],
        });
        await service.addSet({ appId: '620' });
        expect(store.getPrices(3).has('620-Other')).toBe(false);
    });
});

describe('trade marks and messages', () => {
    test('markItems: received cards with remaining need, given cards with need', async () => {
        const { service } = createService({ inventory: [steamItem('620', 'A'), steamItem('620', 'A'), steamItem('620', 'A'),
            steamItem('620', 'A', { assetid: 'a4' }), steamItem('620', 'A', { assetid: 'a5' })] });
        await service.addSet({ appId: '620' });
        const state = await service.remainingNeeds();
        const receivedA = mapSteamItem(steamItem('620', 'A'));
        const receivedB = mapSteamItem(steamItem('620', 'B'));
        const givenA = mapSteamItem(steamItem('620', 'A'));
        const other = mapSteamItem(steamItem('999', 'X'));
        service.markItems(state, [receivedA, receivedB], [givenA, other]);
        // Bot has 5 of A: nothing left to collect
        expect(receivedA.wishlist).toBeUndefined();
        expect(receivedB.wishlist).toBe(true);
        // A has a need, so giving it is marked
        expect(givenA.wishlist).toBe(true);
        expect(other.wishlist).toBeUndefined();
    });

    test('offerLine names the needed cards', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620' });
        const line = await service.offerLine([mapSteamItem(steamItem('620', 'A')), mapSteamItem(steamItem('620', 'A')),
            mapSteamItem(steamItem('999', 'X'))]);
        expect(line).toBe('⭐ Bot gets 2 wishlist cards: 2× A (Portal 2)');
        await expect(service.offerLine([mapSteamItem(steamItem('999', 'X'))])).resolves.toBeNull();
    });

    test('tradeEmbed after the trade: progress and set complete', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620', target: 1 });
        // Inventory after the trade: A (old), B and C (received)
        const inventory = [steamItem('620', 'A', { assetid: 'old' }), steamItem('620', 'B', { assetid: 'n1' }),
            steamItem('620', 'C', { assetid: 'n2' })];
        const text = cardsText(service.tradeEmbed({
            tradeId: 't1',
            partnerName: 'Bob',
            receivedItems: [mapSteamItem(steamItem('620', 'B')), mapSteamItem(steamItem('620', 'C'))],
            inventoryItems: inventory,
            newAssetIds: new Set(['n1', 'n2']),
        }));
        expect(text).toContain('B (Portal 2): 0/1 → 1/1');
        expect(text).toContain('Set complete: Portal 2');
    });

    test('tradeEmbed before the inventory has the items: counts are not lowered', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620', target: 2 });
        const text = cardsText(service.tradeEmbed({
            tradeId: 't2',
            partnerName: 'Bob',
            receivedItems: [mapSteamItem(steamItem('620', 'A'))],
            inventoryItems: [steamItem('620', 'A', { assetid: 'old' })],
            newAssetIds: new Set(['new']),
        }));
        expect(text).toContain('A (Portal 2): 1/2 → 2/2');
        expect(text).not.toContain('Set complete');
    });

    test('tradeEmbed: no needed card → null', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620', target: 1 });
        expect(service.tradeEmbed({
            tradeId: 't3', partnerName: 'Bob',
            receivedItems: [mapSteamItem(steamItem('620', 'A'))],
            inventoryItems: [steamItem('620', 'A', { assetid: 'x' }), steamItem('620', 'A', { assetid: 'y' })],
            newAssetIds: new Set(['y']),
        })).toBeNull();
    });

    test('markTradeNotified is true only once', () => {
        expect(store.markTradeNotified('t9')).toBe(true);
        expect(store.markTradeNotified('t9')).toBe(false);
    });
});

describe('price alarm', () => {
    // Set 620 with target 1: A 12, B 20 (from the search), C 9 (order book). Cost to target 41.
    async function setup(opts) {
        const ctx = createService(opts);
        await ctx.service.addSet({ appId: '620', target: 1 });
        await ctx.service.runPriceJob({ kind: 'book', hash: '620-C', currency: 3 });
        return ctx;
    }

    test('limit is checked and saved in hundredths. Empty = off.', async () => {
        const { service } = await setup();
        await expect(service.updateAlarm('620', false, 'abc')).rejects.toMatchObject({ status: 400 });
        await expect(service.updateAlarm('620', false, 0)).rejects.toMatchObject({ status: 400 });
        await expect(service.updateAlarm('999', false, 1)).rejects.toMatchObject({ status: 404 });
        await expect(service.updateAlarm('620', false, 0.3)).resolves.toEqual({ alarmPrice: 30, alarmReached: false });
        expect(store.getSet('620', false).alarm_price).toBe(30);
        await expect(service.updateAlarm('620', false, '')).resolves.toEqual({ alarmPrice: null, alarmReached: false });
        expect(store.getSet('620', false).alarm_price).toBeNull();
    });

    test('cost below the limit when it is set → reached, no message', async () => {
        const { service, discord } = await setup();
        await expect(service.updateAlarm('620', false, 0.5)).resolves.toEqual({ alarmPrice: 50, alarmReached: true });
        await expect(service.checkPriceAlarms()).resolves.toBe(0);
        expect(discord).toEqual([]);
    });

    test('message once when the cost falls to the limit. Again only after it went above.', async () => {
        const { service, discord } = await setup();
        await service.updateAlarm('620', false, 0.4);
        await expect(service.checkPriceAlarms()).resolves.toBe(0);

        // C gets cheaper: 12 + 20 + 8 = 40
        store.savePrice('620-C', 3, { lowest: 8, listings: 1, sellOrders: [[8, 1]] }, 1000);
        await expect(service.checkPriceAlarms()).resolves.toBe(1);
        expect(discord).toHaveLength(1);
        expect(discord[0].title).toContain('Price alarm: Portal 2');
        expect(cardsText(discord[0])).toContain('Cost to goal: €0.40 for 3 cards');
        expect(cardsText(discord[0])).toContain('Limit: €0.40');
        await expect(service.checkPriceAlarms()).resolves.toBe(0);

        // Above the limit, then below again: second message
        store.savePrice('620-C', 3, { lowest: 30, listings: 1, sellOrders: [[30, 1]] }, 1000);
        await expect(service.checkPriceAlarms()).resolves.toBe(0);
        expect(store.getSet('620', false).alarm_reached).toBe(0);
        store.savePrice('620-C', 3, { lowest: 8, listings: 1, sellOrders: [[8, 1]] }, 1000);
        await expect(service.checkPriceAlarms()).resolves.toBe(1);
        expect(discord).toHaveLength(2);
    });

    test('inventory not loaded → no check, state stays', async () => {
        const { service, discord } = await setup({ inventoryError: 'Steam down' });
        await service.updateAlarm('620', false, 5);
        store.setAlarmReached('620', false, false);
        await expect(service.checkPriceAlarms()).resolves.toBe(0);
        expect(discord).toEqual([]);
        expect(store.getSet('620', false).alarm_reached).toBe(0);
    });
});

describe('main account', () => {
    test('new set loads the main account: level, copies, target = goal - level', async () => {
        const { service, mainLoads } = createService({ mainAccount: '76561190000000001', mainPage: () => mainBadgeHtml(2, { A: 1, C: 3 }) });
        const { set } = await service.addSet({ appId: '620' });
        expect(mainLoads).toEqual(['620']);
        expect(set).toMatchObject({ goalLevel: 5, mainLevel: 2, target: 3 });
        expect(store.getSet('620', false).cards.map(c => c.main_count)).toEqual([1, 0, 3]);
    });

    test('no main account → no load', async () => {
        const { service, mainLoads } = createService();
        await service.addSet({ appId: '620' });
        await expect(service.syncMain()).resolves.toMatchObject({ configured: false, running: false });
        expect(mainLoads).toEqual([]);
    });

    test('sync keeps goal and "other". Crafting on main lowers the target.', async () => {
        let page = mainBadgeHtml(1, { A: 2 });
        const { service, mainEvents } = createService({ mainAccount: '76561190000000001', mainPage: () => page });
        await service.addSet({ appId: '620' });
        service.updateGoal('620', false, 4);
        service.updateOtherCount('620', false, 'B', 1);
        expect(store.getSet('620', false).target).toBe(3);

        // Main crafts level 2: one copy of each card is gone
        page = mainBadgeHtml(2, { A: 1 });
        await expect(service.syncMain()).resolves.toMatchObject({ configured: true, running: false, total: 1, done: 1, failed: 0 });
        const set = store.getSet('620', false);
        expect(set).toMatchObject({ goal_level: 4, main_level: 2, target: 2 });
        expect(set.cards.map(c => [c.name, c.main_count, c.other_count])).toEqual([['A', 1, 0], ['B', 0, 1], ['C', 0, 0]]);
        expect(mainEvents[0]).toMatchObject({ running: true, total: 1, done: 0 });
        expect(mainEvents[mainEvents.length - 1]).toMatchObject({ running: false, done: 1 });
    });

    test('set from before goal levels: goal = old target + level', async () => {
        const { service } = createService({ mainAccount: '76561190000000001', mainPage: () => mainBadgeHtml(2) });
        await service.addSet({ appId: '620' });
        // Old row: target 2 from an import at level 2 and a lowered target, no goal level
        db.prepare("UPDATE wishlist_sets SET goal_level = NULL, main_level = NULL, target = 2 WHERE app_id = '620'").run();
        await service.syncMain();
        expect(store.getSet('620', false)).toMatchObject({ goal_level: 4, main_level: 2, target: 2 });
    });

    test('profile not visible: set fails, state stays, other sets go on', async () => {
        const { service, logs } = createService({
            mainAccount: '76561190000000001',
            mainPage: (appId) => (appId === '620' ? '<html>This profile is private.</html>' : mainBadgeHtml(1, { A: 1 })),
        });
        await service.addSet({ appId: '620' });
        await service.addSet({ appId: '730' });
        const status = await service.syncMain();
        expect(status).toMatchObject({ total: 2, done: 2, failed: 1 });
        expect(status.lastError).toMatch(/Portal 2: .*Is the profile public/);
        expect(store.getSet('620', false)).toMatchObject({ main_level: null, target: 5 });
        expect(store.getSet('730', false)).toMatchObject({ main_level: 1, target: 4 });
        expect(logs.some(l => l.includes('main account not loaded for 1 of 2 sets'))).toBe(true);
    });

    test('userscript import keeps the goal level', async () => {
        const { service } = createService();
        await service.addSet({ appId: '620', goalLevel: 3 });
        const { status, set } = await service.addSet({ appId: '620', mainImport: { level: 1, cards: [{ name: 'A', owned: 1 }] } });
        expect(status).toBe('updated');
        expect(set).toMatchObject({ goalLevel: 3, mainLevel: 1, target: 2 });
    });
});
