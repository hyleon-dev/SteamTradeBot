// SQLite storage of the wishlist and of market prices.
const { db } = require('./db');
const { baseCardName } = require('./market');

// V 1.5 - wishlist
db.exec(`
    CREATE TABLE IF NOT EXISTS wishlist_sets (
        app_id TEXT NOT NULL,
        foil INTEGER NOT NULL DEFAULT 0,
        game TEXT,
        target INTEGER NOT NULL,
        main_imported_at INTEGER,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (app_id, foil)
    );
    CREATE TABLE IF NOT EXISTS wishlist_cards (
        app_id TEXT NOT NULL,
        foil INTEGER NOT NULL DEFAULT 0,
        name TEXT NOT NULL,
        market_hash_name TEXT,
        hash_verified INTEGER NOT NULL DEFAULT 0,
        image_url TEXT,
        position INTEGER NOT NULL DEFAULT 0,
        main_count INTEGER NOT NULL DEFAULT 0,
        other_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (app_id, foil, name)
    );
    CREATE TABLE IF NOT EXISTS market_prices (
        market_hash_name TEXT NOT NULL,
        currency INTEGER NOT NULL,
        lowest INTEGER,
        median INTEGER,
        volume INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (market_hash_name, currency)
    );
    CREATE TABLE IF NOT EXISTS wishlist_notified_trades (
        trade_id TEXT PRIMARY KEY,
        notified_at INTEGER NOT NULL
    );
`);

// V 1.6 - order book per price, price alarm per set
function addColumn(table, column, type) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
    if (!columns.includes(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn('market_prices', 'sell_orders', 'TEXT');
addColumn('market_prices', 'listings', 'INTEGER');
addColumn('wishlist_sets', 'alarm_price', 'INTEGER');
addColumn('wishlist_sets', 'alarm_reached', 'INTEGER NOT NULL DEFAULT 0');
// V 1.7 - goal level per set, badge level of the main account.
// target stays: it is goal_level - main_level, saved for the trade checks.
// goal_level NULL: set from before V 1.7. The next main load sets it from target and level.
addColumn('wishlist_sets', 'goal_level', 'INTEGER');
addColumn('wishlist_sets', 'main_level', 'INTEGER');

const foilInt = (foil) => (foil ? 1 : 0);

// All sets with their cards. Sorted by game, normal before foil. Cards in badge page order.
function listSets() {
    const sets = db.prepare('SELECT * FROM wishlist_sets ORDER BY game COLLATE NOCASE, app_id, foil').all();
    const cards = db.prepare('SELECT * FROM wishlist_cards ORDER BY position, name').all();
    const byKey = new Map(sets.map(set => [`${set.app_id}_${set.foil}`, { ...set, cards: [] }]));
    cards.forEach(card => byKey.get(`${card.app_id}_${card.foil}`)?.cards.push(card));
    return [...byKey.values()];
}

function getSet(appId, foil) {
    const set = db.prepare('SELECT * FROM wishlist_sets WHERE app_id = ? AND foil = ?').get(String(appId), foilInt(foil));
    if (!set) return null;
    set.cards = db.prepare('SELECT * FROM wishlist_cards WHERE app_id = ? AND foil = ? ORDER BY position, name')
        .all(String(appId), foilInt(foil));
    return set;
}

// Creates the set or updates its game name and card list. Counts of known cards stay.
// cards: [{ name, market_hash_name, hash_verified, image_url }] in badge page order.
// goalLevel: the badge level you want. A new set has target = goalLevel until the main account is loaded.
const saveSetTx = db.transaction(({ appId, foil, game, goalLevel, cards, now }) => {
    db.prepare(`
        INSERT INTO wishlist_sets (app_id, foil, game, target, goal_level, created_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (app_id, foil) DO UPDATE SET game = excluded.game
    `).run(String(appId), foilInt(foil), game, goalLevel, goalLevel, now);
    const upsertCard = db.prepare(`
        INSERT INTO wishlist_cards (app_id, foil, name, market_hash_name, hash_verified, image_url, position)
        VALUES (@appId, @foil, @name, @hash, @verified, @image, @position)
        ON CONFLICT (app_id, foil, name) DO UPDATE SET
            market_hash_name = excluded.market_hash_name, hash_verified = excluded.hash_verified,
            image_url = excluded.image_url, position = excluded.position
    `);
    cards.forEach((card, position) => upsertCard.run({
        appId: String(appId), foil: foilInt(foil), name: baseCardName(card.name), hash: card.market_hash_name,
        verified: card.hash_verified ? 1 : 0, image: card.image_url || null, position,
    }));
});

function saveSet({ appId, foil, game, goalLevel, cards, now = Date.now() }) {
    saveSetTx({ appId, foil, game, goalLevel, cards, now });
}

// target: goalLevel - main level, computed by the caller
function setGoal(appId, foil, goalLevel, target) {
    return db.prepare('UPDATE wishlist_sets SET goal_level = ?, target = ? WHERE app_id = ? AND foil = ?')
        .run(goalLevel, target, String(appId), foilInt(foil)).changes > 0;
}

function setOtherCount(appId, foil, name, count) {
    return db.prepare('UPDATE wishlist_cards SET other_count = ? WHERE app_id = ? AND foil = ? AND name = ?')
        .run(count, String(appId), foilInt(foil), baseCardName(name)).changes > 0;
}

// State of the main account from its badge page (loaded by the bot or sent by the userscript).
// counts: Map base card name -> copies on main. Cards missing in counts get 0.
// level: badge level on main. goalLevel and target: computed by the caller.
const importMainTx = db.transaction(({ appId, foil, level, goalLevel, target, counts, now }) => {
    db.prepare(`UPDATE wishlist_sets SET main_level = ?, goal_level = ?, target = ?, main_imported_at = ?
        WHERE app_id = ? AND foil = ?`).run(level, goalLevel, target, now, String(appId), foilInt(foil));
    const update = db.prepare('UPDATE wishlist_cards SET main_count = ? WHERE app_id = ? AND foil = ? AND name = ?');
    getSet(appId, foil).cards.forEach(card => {
        update.run(counts.get(card.name) || 0, String(appId), foilInt(foil), card.name);
    });
});

function importMain({ appId, foil, level, goalLevel, target, counts, now = Date.now() }) {
    importMainTx({ appId, foil, level, goalLevel, target, counts, now });
}

// Real market_hash_name from the bot inventory. Replaces a guessed name.
function setCardHash(appId, foil, name, hash) {
    db.prepare('UPDATE wishlist_cards SET market_hash_name = ?, hash_verified = 1 WHERE app_id = ? AND foil = ? AND name = ?')
        .run(hash, String(appId), foilInt(foil), baseCardName(name));
}

const removeSetTx = db.transaction((appId, foil) => {
    db.prepare('DELETE FROM wishlist_cards WHERE app_id = ? AND foil = ?').run(String(appId), foilInt(foil));
    return db.prepare('DELETE FROM wishlist_sets WHERE app_id = ? AND foil = ?').run(String(appId), foilInt(foil)).changes > 0;
});

function removeSet(appId, foil) {
    return removeSetTx(appId, foil);
}

// Price alarm of one set. price: limit in hundredths, null = off. reached: cost is at or below the limit now.
function setAlarm(appId, foil, price, reached) {
    return db.prepare('UPDATE wishlist_sets SET alarm_price = ?, alarm_reached = ? WHERE app_id = ? AND foil = ?')
        .run(price, reached ? 1 : 0, String(appId), foilInt(foil)).changes > 0;
}

function setAlarmReached(appId, foil, reached) {
    db.prepare('UPDATE wishlist_sets SET alarm_reached = ? WHERE app_id = ? AND foil = ?')
        .run(reached ? 1 : 0, String(appId), foilInt(foil));
}

// ---- Prices ----

function parseSellOrders(text) {
    if (!text) return null;
    try {
        const orders = JSON.parse(text);
        return Array.isArray(orders) ? orders : null;
    } catch {
        return null;
    }
}

// Returns Map market_hash_name -> { lowest, median, volume, listings, sell_orders, updated_at } for one currency.
// sell_orders: [[price, count], ...] cheapest first, null = no order book (price from search or priceoverview).
function getPrices(currency) {
    const rows = db.prepare('SELECT * FROM market_prices WHERE currency = ?').all(currency);
    return new Map(rows.map(row => [row.market_hash_name, { ...row, sell_orders: parseSellOrders(row.sell_orders) }]));
}

function savePrice(hash, currency, { lowest, median, volume, listings, sellOrders }, now = Date.now()) {
    db.prepare(`
        INSERT OR REPLACE INTO market_prices (market_hash_name, currency, lowest, median, volume, listings, sell_orders, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(hash, currency, lowest ?? null, median ?? null, volume ?? null, listings ?? null,
        Array.isArray(sellOrders) ? JSON.stringify(sellOrders) : null, now);
}

// Like staleHashes, with the app and the game of each card: [{ appId, game, hash }].
// The queue loads prices per game with one market search.
function staleCards(currency, olderThan, { appId, foil } = {}) {
    const params = { currency, olderThan };
    let where = '(p.updated_at IS NULL OR p.updated_at < @olderThan) AND c.market_hash_name IS NOT NULL';
    if (appId != null) {
        where += ' AND c.app_id = @appId AND c.foil = @foil';
        params.appId = String(appId);
        params.foil = foilInt(foil);
    }
    return db.prepare(`
        SELECT DISTINCT c.app_id AS appId, s.game AS game, c.market_hash_name AS hash FROM wishlist_cards c
        JOIN wishlist_sets s ON s.app_id = c.app_id AND s.foil = c.foil
        LEFT JOIN market_prices p ON p.market_hash_name = c.market_hash_name AND p.currency = @currency
        WHERE ${where}
        ORDER BY c.app_id, c.foil, c.position
    `).all(params);
}

// Wishlist cards without a price, or with a price older than olderThan (unix ms).
// appId/foil: optional, only cards of this set.
function staleHashes(currency, olderThan, { appId, foil } = {}) {
    const params = { currency, olderThan };
    let where = '(p.updated_at IS NULL OR p.updated_at < @olderThan) AND c.market_hash_name IS NOT NULL';
    if (appId != null) {
        where += ' AND c.app_id = @appId AND c.foil = @foil';
        params.appId = String(appId);
        params.foil = foilInt(foil);
    }
    return db.prepare(`
        SELECT DISTINCT c.market_hash_name AS hash FROM wishlist_cards c
        LEFT JOIN market_prices p ON p.market_hash_name = c.market_hash_name AND p.currency = @currency
        WHERE ${where}
        ORDER BY c.app_id, c.foil, c.position
    `).all(params).map(row => row.hash);
}

// ---- Notifications ----

// Marks a trade as reported. Returns false if it was reported before.
function markTradeNotified(tradeId, now = Date.now()) {
    return db.prepare('INSERT OR IGNORE INTO wishlist_notified_trades (trade_id, notified_at) VALUES (?, ?)')
        .run(String(tradeId), now).changes > 0;
}

module.exports = {
    listSets, getSet, saveSet, setGoal, setOtherCount, importMain, setCardHash, removeSet, setAlarm, setAlarmReached,
    getPrices, savePrice, staleHashes, staleCards, markTradeNotified,
};
