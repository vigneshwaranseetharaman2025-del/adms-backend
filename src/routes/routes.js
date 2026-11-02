const express = require('express');
const authRoutes = require('./authRoutes');
const documentRoutes = require('./documentRoutes');
const galleryRoutes = require('./galleryRoutes');
const chatRoutes = require('./chatRoutes');
const dashboardRoutes = require('./dashboardRoutes');
const newsletterRoutes = require('./newsletterRoutes');
const automationRoutes = require('./automationRoutes');
const emailAssetRoutes = require('./emailAssetRoutes');
const pushRoutes = require('./pushRoutes');

const router = express.Router();

router.use('/auth', authRoutes);
router.use('/documents', documentRoutes);
router.use('/gallery', galleryRoutes);
router.use('/chat', chatRoutes);
router.use('/dashboard', dashboardRoutes);
router.use('/newsletters', newsletterRoutes);
router.use('/automations', automationRoutes);
router.use('/email-assets', emailAssetRoutes);
router.use('/push', pushRoutes);
// Sharing documents and gallery photos outside ADMS (Teams, other apps, links): { source, id } in the body.
{
  const { authenticateToken } = require('../middleware/authMiddleware');
  const share = require('../controllers/chatShareController');
  router.post('/share/link', authenticateToken, share.createShareLink);
  router.post('/share/teams', authenticateToken, share.shareToTeams);
}

module.exports = router;