const express = require('express');
const {getTrades, getTradeAggregates, getMessages, getReasonStats} = require('../../db');
const bot = require('../../bot');

const router = express.Router();

router.get('/trades', async (req, res) => {
  const {from, to, accepted, limit} = req.query;
  const trades = getTrades({
    from: from != null ? Number(from) : undefined,
    to: to != null ? Number(to) : undefined,
    accepted: accepted === undefined ? undefined : (accepted === 'true'
        || accepted === '1'),
    limit: limit != null ? Number(limit) : undefined,
  });
  // Marks cards of the current wishlist. Without the bot (e.g. tests) the list stays as it is.
  try {
    await bot.call('markWishlistItems', trades);
  } catch {
    // no marks
  }
  res.json(trades);
});

router.get('/trades/stats', (req, res) => {
  const groupBy = ['day', 'week', 'month'].includes(req.query.groupBy)
      ? req.query.groupBy : 'day';
  res.json(getTradeAggregates({groupBy}));
});

// Declined offers per reason code. days: optional time window.
router.get('/trades/reasons', (req, res) => {
  const days = Number(req.query.days);
  const from = Number.isFinite(days) && days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : undefined;
  res.json(getReasonStats({from}));
});

router.get('/messages', (req, res) => {
  const {limit} = req.query;
  res.json(getMessages({limit: limit != null ? Number(limit) : undefined}));
});

module.exports = router;
