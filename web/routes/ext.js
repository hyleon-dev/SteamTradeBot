// External API for the userscript. It has an own token (WISHLIST_API_TOKEN), no web UI session.
// The token allows only these routes: read the wishlist state and add sets.
const express = require('express');
const config = require('../../config');
const bot = require('../../bot');
const {sendError, parseFoil} = require('./wishlist');

const router = express.Router();

function badRequest(message, status = 400) {
  const err = new Error(message);
  err.status = status;
  return err;
}

// Progress from the badge page of the main account: { viewerSteamId, level, cards: [{ name, owned }] }.
// Only the main account may send it. Its counts go to the "main" column.
function parseImport(data, foil) {
  if (data == null) {
    return null;
  }
  if (typeof data !== 'object' || Array.isArray(data)) {
    throw badRequest('Invalid import data');
  }
  const main = String(config.steam_main_account || '');
  if (!main || String(data.viewerSteamId || '') !== main) {
    throw badRequest('Import works only on the badge page of the main account (STEAM_MAIN_ACCOUNT). '
        + 'Sign in to Steam with this account.', 403);
  }
  const maxLevel = foil ? 1 : 5;
  const level = Number(data.level);
  if (!Number.isInteger(level) || level < 0 || level > maxLevel) {
    throw badRequest(`Badge level must be a whole number from 0 to ${maxLevel}`);
  }
  if (!Array.isArray(data.cards) || data.cards.length === 0 || data.cards.length > 100) {
    throw badRequest('Import needs the cards of the badge page');
  }
  const cards = data.cards.map(card => {
    const name = typeof card?.name === 'string' ? card.name.trim() : '';
    const owned = Number(card?.owned);
    if (!name || name.length > 200 || !Number.isInteger(owned) || owned < 0 || owned > 100000) {
      throw badRequest('Invalid card in import data');
    }
    return {name, owned};
  });
  return {level, cards};
}

const handle = (action, fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    sendError(res, err, action);
  }
};

// All sets on the wishlist: [{ appId, foil }]. The badge overview page needs this list.
router.get('/wishlist', handle('list wishlist', () => ({sets: bot.call('wishlistKeys')})));

router.get('/wishlist/:appId', handle('read wishlist set', (req) => {
  if (!/^\d{1,10}$/.test(req.params.appId)) {
    throw badRequest('Invalid app ID');
  }
  return bot.call('wishlistSummary', req.params.appId, parseFoil(req.query.foil));
}));

// Body: { appId, foil, import? }
router.post('/wishlist', handle('add set via API', async (req) => {
  const foil = parseFoil(req.body?.foil);
  return bot.call('addWishlistSet', {
    appId: req.body?.appId,
    foil,
    mainImport: parseImport(req.body?.import, foil),
  });
}));

module.exports = router;
