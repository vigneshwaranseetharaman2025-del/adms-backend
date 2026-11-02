const express = require('express');
const { authenticateToken } = require('../middleware/authMiddleware');
const c = require('../controllers/pushController');
const { rateLimit } = require('../middleware/rateLimit');

const publicLimit = rateLimit({ windowMs: 60000, max: 40, key: (req) => req.ip });

const router = express.Router();

router.get('/public-key', c.publicKey);
// No login header: sign-out must always be able to remove the device, and the service worker that
// handles notification actions cannot read the app's login. Both are authorised by other proof
// (the device's push endpoint, and a signed token scoped to one conversation).
router.post('/unsubscribe', publicLimit, c.unsubscribe);
router.post('/renew', publicLimit, c.renew);
router.post('/reply', publicLimit, c.reply);
router.post('/read', publicLimit, c.read);
router.post('/ack', rateLimit({ windowMs: 60000, max: 300, key: (req) => req.ip }), c.ack);

router.post('/subscribe', authenticateToken, c.subscribe);
router.get('/devices', authenticateToken, c.devices);
router.post('/test', authenticateToken, c.test);

module.exports = router;
