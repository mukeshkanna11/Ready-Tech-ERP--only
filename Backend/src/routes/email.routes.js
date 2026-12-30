// routes/email.routes.js — Email Integration (per-workspace Gmail / Microsoft 365)
const express = require('express');
const mongoose = require('mongoose');

const authenticate = require('../middleware/auth.middleware');
const tenantScope = require('../middleware/tenant.middleware');
const env = require('../config/env');
const User = require('../models/User');
const Customer = require('../models/Customer');
const resend = require('../services/resend.service');
const {
  PROVIDERS, missingConfig, buildAuthUrl, verifyState, completeConnection,
  verifyConnection, disconnect, sendViaConnectedAccount,
} = require('../services/emailOAuth.service');

const router = express.Router();

const ADMIN_ROLES = ['Super Admin', 'Admin'];

/* Active user of this workspace whose role is Admin / Super Admin */
const findWorkspaceAdmin = async (userId, companyId) => {
  if (!mongoose.Types.ObjectId.isValid(userId)) return null;
  const user = await User.findOne({ _id: userId, companyId }).select('email status role').populate('role', 'name').lean();
  return user && user.status !== 'inactive' && ADMIN_ROLES.includes(user.role?.name) ? user : null;
};

const requireAdmin = async (req, res, next) => {
  try {
    req.adminUser = await findWorkspaceAdmin(req.userId, req.companyId);
    if (!req.adminUser) return res.status(403).json({ success: false, message: 'Only workspace admins can manage the email integration' });
    return next();
  } catch (error) {
    return next(error);
  }
};

const clientRedirect = (params) =>
  `${env.CLIENT_URL.replace(/\/+$/, '')}/integrations?${new URLSearchParams(params)}`;

/* Client-safe provider list — env var names / setup steps stay server-side */
const providerList = (isAdmin) =>
  Object.entries(PROVIDERS).map(([id, p]) => {
    const available = missingConfig(id).length === 0;
    return {
      id, name: p.name, available, limitations: p.limitations, revokeUrl: p.revokeUrl,
      ...(isAdmin && { setupStatus: available ? 'Ready' : 'Awaiting one-time ReadyTech setup' }),
    };
  });

const NOT_AVAILABLE = (name) => `${name} connection isn't available yet. ReadyTech is finishing a one-time setup — please try again later or contact support.`;

/* Friendly callback errors (details are logged server-side) */
const friendlyError = (err) => {
  if (err.name === 'TokenExpiredError' || err.name === 'JsonWebTokenError' || err.message === 'Invalid OAuth state') return 'The connection link expired — please click Connect again.';
  if (/refresh token|Not allowed|no email address/.test(err.message)) return err.message;
  if (/admin|consent|AADSTS65001|AADSTS90094/i.test(err.message)) return 'Your organisation requires an administrator to approve this app. Ask your IT admin to grant consent, then connect again.';
  return "We couldn't finish connecting your email account. Please try again.";
};

/* OAuth callback — public (called by the provider), protected by signed state */
router.get('/oauth/:provider/callback', async (req, res) => {
  const { provider } = req.params;
  const { code, state, error, error_description: desc } = req.query;
  if (!PROVIDERS[provider]) return res.redirect(clientRedirect({ connected: '0', message: 'Unknown provider' }));
  if (error || !code) {
    if (error) console.warn(`Email OAuth (${provider}) provider error: ${error} ${desc || ''}`);
    const message = error === 'access_denied' ? "Sign-in was cancelled or permission wasn't granted." : friendlyError(new Error(String(desc || error || '')));
    return res.redirect(clientRedirect({ connected: '0', message }));
  }

  try {
    const s = verifyState(state, provider);
    // The initiating admin must still administer that workspace
    if (!(await findWorkspaceAdmin(s.uid, s.ws))) throw new Error('Not allowed to connect an email account for this workspace');
    const email = await completeConnection({ provider, code: String(code), workspaceId: s.ws, userId: s.uid });
    return res.redirect(clientRedirect({ connected: '1', email }));
  } catch (err) {
    console.error(`Email OAuth (${provider}) callback failed:`, err.message);
    return res.redirect(clientRedirect({ connected: '0', message: friendlyError(err).slice(0, 200) }));
  }
});

router.use(authenticate, tenantScope);

/* Status — any workspace member (no secrets) */
router.get('/status', async (req, res) => {
  try {
    const isAdmin = !!(await findWorkspaceAdmin(req.userId, req.companyId));
    res.json({ success: true, data: { canManage: isAdmin, providers: providerList(isAdmin), connection: await verifyConnection(req.companyId) } });
  } catch (error) {
    console.error('Email integration status error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to load email integration status' });
  }
});

/* Start OAuth — admin only; state binds user + workspace */
router.get('/oauth/:provider/url', requireAdmin, (req, res) => {
  const { provider } = req.params;
  if (!PROVIDERS[provider]) return res.status(404).json({ success: false, message: 'Unknown provider' });

  const missing = missingConfig(provider);
  if (missing.length) {
    console.warn(`Email OAuth (${provider}) not configured — ReadyTech admin: set ${missing.join(', ')}. ${PROVIDERS[provider].setup}`);
    return res.status(400).json({ success: false, code: 'EMAIL_PROVIDER_NOT_CONFIGURED', message: NOT_AVAILABLE(PROVIDERS[provider].name) });
  }
  res.json({ success: true, data: { url: buildAuthUrl({ provider, userId: req.userId, workspaceId: req.companyId }) } });
});

router.post('/disconnect', requireAdmin, async (req, res) => {
  try {
    const removed = await disconnect(req.companyId);
    if (!removed) return res.status(404).json({ success: false, message: 'No email account is connected' });
    res.json({ success: true, message: 'Email account disconnected', data: { revokeUrl: PROVIDERS[removed.provider]?.revokeUrl } });
  } catch (error) {
    console.error('Email disconnect error:', error.message);
    res.status(500).json({ success: false, message: 'Failed to disconnect email account' });
  }
});

/* Real test send to the admin's own address through the connected mailbox */
router.post('/test', requireAdmin, async (req, res) => {
  try {
    const sent = await sendViaConnectedAccount(req.companyId, {
      to: req.adminUser.email,
      subject: 'ReadyTech ERP — email integration test',
      message: 'This test email was sent through your connected email account from ReadyTech ERP.',
    });
    if (!sent) return res.status(404).json({ success: false, message: 'No email account is connected' });
    res.json({ success: true, message: `Test email sent from ${sent.from} to ${req.adminUser.email}` });
  } catch (error) {
    console.error('Email test send error:', error.message);
    res.status(error.status && error.status !== 401 ? error.status : 502).json({ success: false, message: error.status ? error.message : "We couldn't send the test email. Please try again." });
  }
});

/* Email a customer of this workspace: connected mailbox first, Resend otherwise */
router.post('/customers/:id', async (req, res) => {
  const subject = String(req.body?.subject || '').trim();
  const message = String(req.body?.message || '').trim();
  if (!subject || !message) return res.status(400).json({ success: false, message: 'Subject and message are required' });
  if (!mongoose.Types.ObjectId.isValid(req.params.id)) return res.status(404).json({ success: false, message: 'Customer not found' });

  try {
    const customer = await Customer.findOne({ _id: req.params.id, companyId: req.companyId }).select('name email').lean();
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found' });
    if (!customer.email) return res.status(400).json({ success: false, message: 'This customer has no email address' });

    const viaAccount = await sendViaConnectedAccount(req.companyId, { to: customer.email, subject, message });
    const data = viaAccount
      ? { to: customer.email, id: viaAccount.id, from: viaAccount.from, provider: viaAccount.provider }
      : { to: customer.email, ...(await resend.sendCustomerEmail({ to: customer.email, subject, message })), provider: 'resend' };
    res.json({ success: true, message: `Email sent to ${customer.name || customer.email}`, data });
  } catch (error) {
    console.error('Customer email error:', error.message);
    res.status(error.status && error.status !== 401 ? error.status : 502).json({ success: false, message: error.status ? error.message : "The email couldn't be sent. Please try again or contact support." });
  }
});

module.exports = router;
