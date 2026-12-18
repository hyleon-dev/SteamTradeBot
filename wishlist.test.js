const { TradeItem } = require('./utils');
const { buildSetRules } = require('./setRules');
const {
    cardKey, itemKey, cardNeed, buildNeeds, countByKey, remainingByKey, findWishlistLosses,
    neededCardsReceived, ruleHints, buildView, targetFromLevel, wishlistTradeEmbed,
    orderBookCost, cardCost, alarmState, priceAlarmEmbed, targetFor, goalLevelOf,
} = require('./wishlist');

// Trading card as TradeItem. Market names like Steam: "<appId>-<name>".
function card(appId, name, foil = false) {
    return new TradeItem({
        appId: String(appId),
        name: foil ? `${name} (Foil)` : name,
        market_hash_name: `${appId}-${name}${foil ? ' (Foil)' : ''}`,
        type: `Game${appId} ${foil ? 'Foil ' : ''}Trading Card`,
        border: foil ? 'cardborder_1' : 'cardborder_0',
        isTradingCard: true,
    });
}

// Wishlist set like wishlistStore.listSets()
function set(appId, target, cards, { foil = 0, game = `Game${appId}` } = {}) {
    return {
        app_id: String(appId), foil, game, target, main_imported_at: null, created_at: 1,
        cards: cards.map(([name, main = 0, other = 0, hash = `${appId}-${name}`]) => ({
            name, market_hash_name: hash, hash_verified: 1, image_url: null, main_count: main, other_count: other,
        })),
    };
}

describe('keys and needs', () => {
    test('item key ignores market suffixes', () => {
        expect(itemKey(card(440, 'MEDIC'))).toBe('440_0_MEDIC');
        expect(itemKey(card(440, 'MEDIC', true))).toBe('440_1_MEDIC');
        expect(cardKey('440', 0, 'MEDIC (Trading Card)')).toBe('440_0_MEDIC');
    });

    test('need = target - main - other, at least 0', () => {
        expect(cardNeed(5, { main_count: 1, other_count: 1 })).toBe(3);
        expect(cardNeed(5, { main_count: 4, other_count: 3 })).toBe(0);
    });

    test('buildNeeds and remaining with bot counts', () => {
        const needs = buildNeeds([set(1, 5, [['A', 1, 0], ['B', 0, 0]])]);
        expect(needs.get('1_0_A').need).toBe(4);
        expect(needs.get('1_0_B').need).toBe(5);
        const bot = countByKey([card(1, 'A'), card(1, 'A'), card(1, 'B', true)]);
        const remaining = remainingByKey(needs, bot);
        expect(remaining.get('1_0_A')).toBe(2);
        expect(remaining.get('1_0_B')).toBe(5);
        // Inventory unknown: remaining = need
        expect(remainingByKey(needs, null).get('1_0_A')).toBe(4);
    });
});

describe('findWishlistLosses', () => {
    const needs = buildNeeds([set(1, 3, [['A'], ['B']])]); // need 3 each

    test('no wishlist card given → no loss, inventory not needed', () => {
        expect(findWishlistLosses([card(2, 'X')], [], needs, null)).toEqual([]);
    });

    test('inventory missing → null', () => {
        expect(findWishlistLosses([card(1, 'A')], [], needs, null)).toBeNull();
    });

    test('count would fall below need → loss', () => {
        const losses = findWishlistLosses([card(1, 'A')], [], needs, new Map([['1-A', 3]]));
        expect(losses).toHaveLength(1);
        expect(losses[0]).toMatchObject({ owned: 3, given: 1, received: 0, need: 3 });
    });

    test('copies above the need can go', () => {
        expect(findWishlistLosses([card(1, 'A')], [], needs, new Map([['1-A', 4]]))).toEqual([]);
        expect(findWishlistLosses([card(1, 'A'), card(1, 'A')], [], needs, new Map([['1-A', 4]]))).toHaveLength(1);
    });

    test('below the need, every given copy is a loss (also in a same-set swap)', () => {
        // Bot has 2 of A (needs 3). Swap A for B: the count of A falls.
        expect(findWishlistLosses([card(1, 'A')], [card(1, 'B')], needs, new Map([['1-A', 2]]))).toHaveLength(1);
    });

    test('same card back → no loss', () => {
        expect(findWishlistLosses([card(1, 'A')], [card(1, 'A')], needs, new Map([['1-A', 1]]))).toEqual([]);
    });

    test('foil card is a different card', () => {
        expect(findWishlistLosses([card(1, 'A', true)], [], needs, new Map())).toEqual([]);
    });
});

test('neededCardsReceived counts only up to the remaining count', () => {
    const needs = buildNeeds([set(1, 2, [['A'], ['B']])]);
    const remaining = new Map([['1_0_A', 1], ['1_0_B', 0]]);
    const rows = neededCardsReceived([card(1, 'A'), card(1, 'A'), card(1, 'B'), card(2, 'X')], needs, remaining);
    expect(rows).toEqual([expect.objectContaining({ key: '1_0_A', count: 1 })]);
});

describe('ruleHints', () => {
    test('never get / blocked', () => {
        expect(ruleHints('1', buildSetRules({ neverGet: ['1'] }))[0].code).toBe('never_get');
        expect(ruleHints('1', buildSetRules({ blocked: ['1'] }))[0].code).toBe('never_get');
    });

    test('only swaps', () => {
        expect(ruleHints('1', buildSetRules({ onlySwap: ['1'] }))[0].code).toBe('swap_only');
    });

    test('get allowed → no hint', () => {
        expect(ruleHints('1', buildSetRules({ onlyGet: ['1'], neverGive: ['1'] }))).toEqual([]);
        expect(ruleHints('1', buildSetRules())).toEqual([]);
    });
});

describe('buildView', () => {
    const sets = [set(1, 2, [['A', 1, 0], ['B', 0, 0], ['C', 0, 2]])];
    const prices = new Map([['1-A', { lowest: 10, updated_at: 5 }], ['1-B', { lowest: 20, updated_at: 5 }]]);

    test('per card and per set', () => {
        const view = buildView(sets, { botCounts: countByKey([card(1, 'B')]), prices, setRules: buildSetRules() });
        const [s] = view.sets;
        const byName = Object.fromEntries(s.cards.map(c => [c.name, c]));
        expect(byName.A).toMatchObject({ bot: 0, main: 1, need: 1, remaining: 1, price: 10, cost: 10 });
        expect(byName.B).toMatchObject({ bot: 1, need: 2, remaining: 1, cost: 20 });
        expect(byName.C).toMatchObject({ need: 0, remaining: 0, price: null, cost: 0 });
        expect(s.remainingCards).toBe(2);
        expect(s.cost).toBe(30);
        expect(s.costMissing).toBe(0);
        expect(s.setPrice).toBe(30);
        expect(s.setPriceMissing).toBe(1);
        expect(s.have).toBe(4); // A: main 1, B: bot 1, C: other 2
        expect(s.total).toBe(6);
        expect(s.complete).toBe(false);
        const url = new URL(s.multibuyUrl);
        expect(url.searchParams.getAll('items[]')).toEqual(['1-A', '1-B']);
        expect(view.totals).toMatchObject({ sets: 1, remainingCards: 2, cost: 30, completeSets: 0 });
    });

    test('missing price makes the cost a lower limit', () => {
        const view = buildView(sets, { botCounts: null, prices: new Map(), setRules: null });
        expect(view.sets[0].cards[0].bot).toBeNull();
        expect(view.sets[0].costMissing).toBe(2);
        expect(view.totals.costMissing).toBe(2);
    });
});

test('targetFromLevel', () => {
    expect(targetFromLevel(2, false)).toBe(3);
    expect(targetFromLevel(5, false)).toBe(0);
    expect(targetFromLevel(0, true)).toBe(1);
    expect(targetFromLevel(1, true)).toBe(0);
});

test('wishlistTradeEmbed lists cards, value and complete sets', () => {
    const embed = wishlistTradeEmbed({
        tradeId: '123',
        partnerName: 'Alice',
        rows: [
            { entry: { name: 'A', game: 'Portal 2', foil: false, target: 5 }, count: 2, haveBefore: 3, price: 10 },
            { entry: { name: 'B', game: 'Portal 2', foil: true, target: 1 }, count: 1, haveBefore: 0, price: null },
        ],
        completedSets: [{ game: 'Portal 2', foil: false, target: 5 }],
        currency: 'EUR',
    });
    const field = (name) => embed.fields.find(f => f.name === name)?.value;
    expect(embed.author.name).toBe('Alice');
    expect(embed.footer.text).toBe('Trade 123');
    expect(field('Cards')).toContain('2× A (Portal 2): 3/5 → 5/5 (about €0.20)');
    expect(field('Cards')).toContain('B (Portal 2, Foil): 0/1 → 1/1');
    expect(field('Value')).toBe('about €0.20 (some prices unknown)');
    expect(field('✅ Set complete')).toBe('Portal 2, target 5 reached');
});

describe('order book costs', () => {
    test('orderBookCost takes the cheapest copies', () => {
        expect(orderBookCost([[9, 1], [10, 4]], 3)).toEqual({ cost: 29, copies: 3 });
        expect(orderBookCost([[9, 1]], 3)).toEqual({ cost: 9, copies: 1 });
        expect(orderBookCost([], 2)).toEqual({ cost: 0, copies: 0 });
    });

    test('cardCost: exact with order book, lower limit without', () => {
        const book = { lowest: 9, sell_orders: [[9, 1], [10, 4]] };
        expect(cardCost(3, book)).toEqual({ cost: 29, exact: true, short: 0 });
        expect(cardCost(3, { lowest: 9, sell_orders: null })).toEqual({ cost: 27, exact: false, short: 0 });
        // 1 copy: the lowest price is exact
        expect(cardCost(1, { lowest: 9, sell_orders: null })).toEqual({ cost: 9, exact: true, short: 0 });
        expect(cardCost(0, null)).toEqual({ cost: 0, exact: true, short: 0 });
        expect(cardCost(2, null)).toEqual({ cost: null, exact: false, short: 0 });
    });

    test('cardCost: market has too few copies', () => {
        expect(cardCost(3, { lowest: 9, sell_orders: [[9, 1]] })).toEqual({ cost: 9, exact: false, short: 2 });
        expect(cardCost(2, { lowest: null, sell_orders: [] })).toEqual({ cost: null, exact: false, short: 2 });
    });
});

describe('buildView: order book, extra cards, alarm', () => {
    // Target 2. A: bot 4 (2 extra). B: bot 0, needs 2. C: other 2, bot 1 (1 extra).
    const sets = [{ ...set(1, 2, [['A'], ['B'], ['C', 0, 2]]), alarm_price: 40, alarm_reached: 0 }];
    const botCounts = countByKey([card(1, 'A'), card(1, 'A'), card(1, 'A'), card(1, 'A'), card(1, 'C')]);

    test('exact cost from the order book, extra cards with value', () => {
        const prices = new Map([
            ['1-A', { lowest: 5, sell_orders: null, updated_at: 1 }],
            ['1-B', { lowest: 15, sell_orders: [[15, 1], [20, 5]], updated_at: 1 }],
            ['1-C', { lowest: 7, sell_orders: null, updated_at: 1 }],
        ]);
        const view = buildView(sets, { botCounts, prices, setRules: null });
        const [s] = view.sets;
        expect(s.cards.map(c => [c.name, c.remaining, c.extra, c.cost, c.costExact])).toEqual([
            ['A', 0, 2, 0, true], ['B', 2, 0, 35, true], ['C', 0, 1, 0, true],
        ]);
        expect(s).toMatchObject({ cost: 35, costExact: true, short: 0, extraCards: 3, extraValue: 17, extraValueMissing: 0 });
        expect(s).toMatchObject({ alarmPrice: 40, alarmReached: false });
        expect(view.totals).toMatchObject({ costExact: true, extraCards: 3, extraValue: 17 });
        expect(alarmState(s)).toBe('reached');
    });

    test('without order book: cost is a lower limit. Without inventory: extra unknown.', () => {
        const prices = new Map([['1-B', { lowest: 15, sell_orders: null, updated_at: 1 }]]);
        const [s] = buildView(sets, { botCounts: null, prices, setRules: null }).sets;
        expect(s.cards[1]).toMatchObject({ remaining: 2, cost: 30, costExact: false, extra: null });
        expect(s.costExact).toBe(false);
        expect(s.extraCards).toBeNull();
        // A has no price and the bot inventory is unknown: no alarm check
        expect(alarmState(s)).toBeNull();
    });
});

describe('alarmState', () => {
    const base = { alarmPrice: 100, remainingCards: 2, costMissing: 0, short: 0, cost: 100 };
    test('reached, above, or no check', () => {
        expect(alarmState(base)).toBe('reached');
        expect(alarmState({ ...base, cost: 101 })).toBe('above');
        expect(alarmState({ ...base, alarmPrice: null })).toBeNull();
        expect(alarmState({ ...base, remainingCards: 0 })).toBeNull();
        expect(alarmState({ ...base, costMissing: 1 })).toBeNull();
        expect(alarmState({ ...base, short: 1 })).toBeNull();
    });
});

test('priceAlarmEmbed names the set, cost, limit and the buy link', () => {
    const embed = priceAlarmEmbed({
        game: 'Portal 2', foil: true, cost: 180, costExact: false, remainingCards: 3, alarmPrice: 200,
        multibuyUrl: 'https://steamcommunity.com/market/multibuy?appid=753',
    }, 'EUR');
    expect(embed.title).toBe('🔔 Price alarm: Portal 2 (Foil)');
    expect(embed.url).toBe('https://steamcommunity.com/market/multibuy?appid=753');
    expect(embed.fields).toEqual([
        { name: 'Cost to goal', value: '€1.80+ for 3 cards', inline: true },
        { name: 'Limit', value: '€2.00', inline: true },
    ]);
});

test('targetFor and goalLevelOf', () => {
    expect(targetFor(5, 2)).toBe(3);
    expect(targetFor(3, null)).toBe(3);
    expect(targetFor(2, 4)).toBe(0);
    expect(goalLevelOf({ goal_level: 4, target: 1, foil: 0 }, 2)).toBe(4);
    // Old set without goal level: target counted from the level of that time
    expect(goalLevelOf({ goal_level: null, target: 3, foil: 0 }, 2)).toBe(5);
    expect(goalLevelOf({ goal_level: null, target: 5, foil: 0 }, 2)).toBe(5);
    expect(goalLevelOf({ goal_level: null, target: 1, foil: 1 }, 1)).toBe(1);
});
