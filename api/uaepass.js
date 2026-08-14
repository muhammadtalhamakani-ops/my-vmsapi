const crypto = require('crypto');
const express = require('express');
const UaePassVerification = require('../models/UaePassVerification');
const router = express.Router();

const PENDING_STATE_TTL_MS = 10 * 60 * 1000;
const PENDING_CODE_TTL_MS = 5 * 60 * 1000;

const pendingStates = new Map();
const pendingCodes = new Map();

const getEnvValue = (key) => (process.env[key] || '').trim();

const DEFAULT_UAEPASS_BASE_URL = 'https://id.uaepass.ae/idshub';

const getMissingUaePassConfig = () => [];

const getUaePassConfig = (req) => {
  const clientId = getEnvValue('UAEPASS_CLIENT_ID');
  const clientSecret = getEnvValue('UAEPASS_CLIENT_SECRET');
  const baseUrl = getEnvValue('UAEPASS_BASE_URL') || DEFAULT_UAEPASS_BASE_URL;
  const authorizeUrl = getEnvValue('UAEPASS_AUTHORIZE_URL') || `${baseUrl}/authorize`;
  const tokenUrl = getEnvValue('UAEPASS_TOKEN_URL') || `${baseUrl}/token`;
  const userinfoUrl = getEnvValue('UAEPASS_USERINFO_URL') || `${baseUrl}/userinfo`;
  const redirectUri = getEnvValue('UAEPASS_REDIRECT_URI') || `${req.protocol}://${req.get('host')}/api/auth/uaepass/callback`;

  const missing = getMissingUaePassConfig();
  if (missing.length) {
    throw new Error(`Missing UAE PASS configuration: ${missing.join(', ')}`);
  }

  return {
    clientId,
    clientSecret,
    authorizeUrl,
    tokenUrl,
    userinfoUrl,
    redirectUri,
  };
};

const sanitizeProfile = (profile = {}) => {
  const safeName =
    profile.name ||
    [profile.given_name, profile.family_name].filter(Boolean).join(' ').trim() ||
    profile.full_name ||
    '';

  const safeEmail = profile.email || profile.mail || '';
  const safePhone =
    profile.phone_number || profile.phone || profile.mobile || profile.mobile_number || '';

  const emiratesId =
    profile.emiratesId ||
    profile.emirates_id ||
    profile.id ||
    profile.uid ||
    '';

  return {
    emiratesId,
    name: safeName,
    email: safeEmail,
    phone: safePhone,
    nationality: profile.nationality || profile.country || '',
    raw: profile,
  };
};

const buildAuthorizeUrl = (config, state) => {
  const url = new URL(config.authorizeUrl);
  const scope = getEnvValue('UAEPASS_SCOPE') || 'openid profile email phone';

  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', scope);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', crypto.randomBytes(16).toString('hex'));

  return url.toString();
};

const getAppDeepLink = () => {
  const scheme = (process.env.EXPO_PUBLIC_DEEP_LINK_SCHEME || process.env.APP_DEEP_LINK_SCHEME || 'myapp').trim();
  return `${scheme}://uaepass/callback`;
};

const createOneTimeCode = (profile) => {
  const code = crypto.randomBytes(24).toString('hex');
  const expiresAt = Date.now() + PENDING_CODE_TTL_MS;
  pendingCodes.set(code, { profile, expiresAt });
  return code;
};

router.get('/uaepass/status', (req, res) => {
  const missing = getMissingUaePassConfig();
  const configured = missing.length === 0;
  const redirectUri = getEnvValue('UAEPASS_REDIRECT_URI') || `${req.protocol}://${req.get('host')}/api/auth/uaepass/callback`;

  return res.json({
    success: true,
    configured,
    missing,
    redirectUri,
    message: configured
      ? 'UAE PASS is configured.'
      : `Missing UAE PASS configuration: ${missing.join(', ')}`,
  });
});

router.get('/uaepass/start', (req, res) => {
  try {
    const config = getUaePassConfig(req);
    const state = crypto.randomBytes(32).toString('hex');
    const authorizeUrl = buildAuthorizeUrl(config, state);

    pendingStates.set(state, {
      redirectUri: config.redirectUri,
      createdAt: Date.now(),
      expiresAt: Date.now() + PENDING_STATE_TTL_MS,
    });

    return res.json({
      success: true,
      authorizeUrl,
      state,
      redirectUri: config.redirectUri,
    });
  } catch (error) {
    return res.status(503).json({
      success: false,
      message: error.message || 'UAE PASS is not configured yet.',
    });
  }
});

router.get('/uaepass/callback', async (req, res) => {
  try {
    const { code, state, error, error_description } = req.query;
    const stateValue = typeof state === 'string' ? state : '';

    if (error) {
      const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent(String(error))}`;
      return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
    }

    if (!code || !stateValue) {
      const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent('Invalid authorization response')}`;
      return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
    }

    const pendingState = pendingStates.get(stateValue);
    if (!pendingState || Date.now() > pendingState.expiresAt) {
      pendingStates.delete(stateValue);
      const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent('Invalid OAuth state')}`;
      return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
    }
    pendingStates.delete(stateValue);

    const config = getUaePassConfig(req);
    const tokenResponse = await fetch(config.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: (() => {
        const params = new URLSearchParams({
          grant_type: 'authorization_code',
          client_id: config.clientId,
          code: String(code),
          redirect_uri: config.redirectUri,
        });

        if (config.clientSecret) {
          params.set('client_secret', config.clientSecret);
        }

        return params;
      })(),
    });

    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) {
      const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent('Token exchange failed')}`;
      return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
    }

    const userInfoResponse = await fetch(config.userinfoUrl, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: 'application/json',
      },
    });

    const userInfo = await userInfoResponse.json().catch(() => ({}));
    if (!userInfoResponse.ok) {
      const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent('Profile retrieval failed')}`;
      return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
    }

    const sanitizedProfile = sanitizeProfile(userInfo);
    if (!sanitizedProfile.name && !sanitizedProfile.email) {
      const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent('Invalid UAE PASS profile')}`;
      return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
    }

    const mobileCode = createOneTimeCode(sanitizedProfile);
    const appUrl = `${getAppDeepLink()}?code=${encodeURIComponent(mobileCode)}`;

    return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
  } catch (error) {
    const appUrl = `${getAppDeepLink()}?error=${encodeURIComponent(error.message || 'UAE PASS authentication failed')}`;
    return res.type('html').send(`<!doctype html><html><body><script>window.location='${appUrl}';</script></body></html>`);
  }
});

router.post('/uaepass/complete', (req, res) => {
  const { code } = req.body || {};

  if (!code || typeof code !== 'string') {
    return res.status(400).json({
      success: false,
      message: 'Missing UAE PASS code.',
    });
  }

  const pending = pendingCodes.get(code);
  if (!pending || Date.now() > pending.expiresAt) {
    pendingCodes.delete(code);
    return res.status(401).json({
      success: false,
      message: 'Expired or invalid authentication code.',
    });
  }

  pendingCodes.delete(code);

  return res.json({
    success: true,
    profile: pending.profile,
  });
});

router.post('/uaepass/manual-verify', async (req, res) => {
  try {
    const {
      emiratesId = '',
      name = '',
      email = '',
      phone = '',
      sourceUrl = '',
      metadata = {},
    } = req.body || {};

    if (!String(emiratesId).trim() && !String(email).trim() && !String(phone).trim() && !String(name).trim()) {
      return res.status(400).json({
        success: false,
        message: 'At least one identifier is required to save UAE PASS verification.',
      });
    }

    const record = await UaePassVerification.create({
      emiratesId: String(emiratesId || '').trim(),
      name: String(name || '').trim(),
      email: String(email || '').trim(),
      phone: String(phone || '').trim(),
      sourceUrl: String(sourceUrl || '').trim(),
      metadata: typeof metadata === 'object' && metadata ? metadata : {},
      status: 'verified',
      verifiedAt: new Date(),
    });

    return res.json({
      success: true,
      message: 'UAE PASS verification saved successfully.',
      verificationId: record._id,
      verifiedAt: record.verifiedAt,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to save UAE PASS verification.',
    });
  }
});

module.exports = router;
