const express = require('express');
const bot = require('../../bot');
const logger = require('../../logger');

const router = express.Router();

// foil in the path: 0 or 1
const parseFoil = (value) => value === '1' || value === 1 || value === true;

// Errors with a status come from the wishlist service and have a safe text.
// Other errors (Steam, network) get 502.
function sendError(res, err, action) {
  if (err.status) {
    return res.status(err.status).json({error: err.message});
  }
  logger.warn(`Web UI: could not ${action}: ${err.message}`);
  return res.status(502).json({error: err.message});
}

const handle = (action, fn) => async (req, res) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    sendError(res, err, action);
  }
};

router.get('/', handle('load wishlist', () => bot.call('getWishlist')));

// Body: { appId, foil, goalLevel? }
router.post('/', handle('add set to wishlist', async (req) => bot.call('addWishlistSet', {
  appId: req.body?.appId,
  foil: parseFoil(req.body?.foil),
  goalLevel: req.body?.goalLevel ?? null,
})));

// Loads the badge pages of the main account in the background. Answer: state of the load.
router.post('/main/sync', handle('load main account', async () => bot.call('syncWishlistMain')));

// Body: { appId?, foil? }. Without appId: all sets.
router.post('/prices/refresh', handle('refresh prices', async (req) => bot.call('refreshWishlistPrices', {
  appId: req.body?.appId ?? null,
  foil: parseFoil(req.body?.foil),
})));

// Body: { goalLevel }
router.patch('/:appId/:foil', handle('update wishlist set', async (req) => {
  await bot.call('updateWishlistGoal', req.params.appId, parseFoil(req.params.foil), req.body?.goalLevel);
  return {ok: true};
}));

// Body: { limit }: price limit in currency units, null or '' = no alarm
router.patch('/:appId/:foil/alarm', handle('update price alarm', async (req) =>
  bot.call('updateWishlistAlarm', req.params.appId, parseFoil(req.params.foil), req.body?.limit ?? null)));

// Body: { name, other }
router.patch('/:appId/:foil/cards', handle('update wishlist card', async (req) => {
  await bot.call('updateWishlistOther', req.params.appId, parseFoil(req.params.foil), req.body?.name, req.body?.other);
  return {ok: true};
}));

router.delete('/:appId/:foil', handle('remove wishlist set', async (req) => {
  await bot.call('removeWishlistSet', req.params.appId, parseFoil(req.params.foil));
  return {ok: true};
}));

module.exports = {router, sendError, parseFoil};
