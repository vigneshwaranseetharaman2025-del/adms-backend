const staticSenderModel = require('../models/staticSenderModel');
const { bareAddress, cleanName } = require('../services/senderIdentity');

const EMAIL_RE = /^[^\s@<>"(),;:\\[\]]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;

const list = async (req, res, next) => {
  try { res.json(await staticSenderModel.list()); } catch (error) { next(error); }
};

const create = async (req, res, next) => {
  try {
    const email = bareAddress(req.body?.email);
    if (!EMAIL_RE.test(email) || email.length > 254) return res.status(400).json({ message: 'Enter a valid email address.' });
    const created = await staticSenderModel.create({ email, label: cleanName(req.body?.label) });
    if (!created) return res.status(409).json({ message: `${email} is already in the list.` });
    res.status(201).json(created);
  } catch (error) { next(error); }
};

const remove = async (req, res, next) => {
  try {
    const removed = await staticSenderModel.remove(parseInt(req.params.id, 10));
    if (!removed) return res.status(404).json({ message: 'Static sender not found.' });
    res.status(204).end();
  } catch (error) { next(error); }
};

module.exports = { list, create, remove };
