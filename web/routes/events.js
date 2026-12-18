const express = require('express');
const events = require('../../events');

const router = express.Router();

// Keep-alive interval. Stops proxies from closing an idle connection.
const PING_MS = 25 * 1000;

// Server-Sent Events stream. The web UI reloads its data on each event.
router.get('/', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 5000\n\n');

  const onTrade = (data) => {
    res.write(`event: trade\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const onOffer = (data) => {
    res.write(`event: offer\ndata: ${JSON.stringify(data)}\n\n`);
  };
  // Progress of the wishlist price queue
  const onWishlist = (data) => {
    res.write(`event: wishlist\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const ping = setInterval(() => res.write(': ping\n\n'), PING_MS);

  events.on('trade', onTrade);
  events.on('offer', onOffer);
  events.on('wishlist', onWishlist);
  req.on('close', () => {
    clearInterval(ping);
    events.off('trade', onTrade);
    events.off('offer', onOffer);
    events.off('wishlist', onWishlist);
  });
});

module.exports = router;
