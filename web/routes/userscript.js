// Serves the userscript for Tampermonkey. The header gets the address of this server,
// so the script can call the bot and Tampermonkey can load updates.
// No login: the script contains no secret. The token is set in the Tampermonkey menu.
const fs = require('fs');
const path = require('path');
const express = require('express');
const {version} = require('../../package.json');

const router = express.Router();

const TEMPLATE_PATH = path.join(__dirname, '..', '..', 'userscript', 'steam-wishlist.user.js');

// Host header: name or IPv4 with optional port, or [IPv6] with optional port.
// Other values could break the script header.
const HOST_PATTERN = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

router.get('/steam-wishlist.user.js', (req, res) => {
  const host = req.get('host') || '';
  if (!HOST_PATTERN.test(host)) {
    return res.status(400).type('text').send('Invalid Host header');
  }
  const hostname = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
  const script = fs.readFileSync(TEMPLATE_PATH, 'utf8')
      .replaceAll('__BOT_URL__', `${req.protocol}://${host}`)
      .replaceAll('__BOT_HOST__', hostname)
      .replaceAll('__VERSION__', version);
  res.set('Cache-Control', 'no-cache');
  res.type('application/javascript; charset=utf-8').send(script);
});

module.exports = router;
