import express from 'express';
import passport from 'passport';
import { isAuthenticated } from '../middleware/auth.js';

const router = express.Router();
let oauthRequestSequence = 0;

function nextOAuthRequestId() {
  oauthRequestSequence += 1;
  return oauthRequestSequence;
}

function getOAuthErrorDetails(error) {
  return {
    name: error?.name,
    message: error?.message,
    code: error?.code,
    status: error?.status ?? error?.oauthError?.statusCode,
    oauthCode: error?.oauthError?.data?.code,
    oauthMessage: error?.oauthError?.data?.message,
    retryAfter: error?.oauthError?.data?.retry_after,
  };
}

router.get('/csrf', isAuthenticated, (req, res) => {
  res.json({ csrfToken: req.csrfToken() });
});

// Discord OAuth is the authority for OAuth rate limits. Do not manufacture
// local 429 responses: they hide the upstream error and block users who only
// cancelled or retried the sign-in dialog.
router.get('/discord', (req, res, next) => {
  if (req.user) return res.redirect('/');

  const requestId = nextOAuthRequestId();
  console.log('[oauth] authorization started', { requestId });
  return passport.authenticate('discord')(req, res, next);
});

router.get('/discord/callback', (req, res, next) => {
  const requestId = nextOAuthRequestId();
  console.log('[oauth] callback received', { requestId });

  return passport.authenticate('discord', (error, user) => {
    if (error) {
      // Preserve the upstream response in logs so the actual Discord 429 can
      // be investigated. Do not install a local cooldown or global block.
      console.error('[oauth] Discord callback failed', {
        requestId,
        ...getOAuthErrorDetails(error),
      });
      return res.status(502).send('Discord OAuth temporarily unavailable. Please try again later.');
    }

    if (!user) return res.redirect('/auth/login-failed');

    return req.logIn(user, (loginError) => {
      if (loginError) return next(loginError);
      return req.session.save((saveError) => {
        if (saveError) return next(saveError);
        return res.redirect('/');
      });
    });
  })(req, res, next);
});

router.get('/login-failed', (req, res) => {
  res.status(401).send(
    '<h1>로그인에 실패했습니다.</h1><p>잠시 후 다시 시도하거나 관리자에게 문의해주세요.</p>'
  );
});

router.get('/logout', (req, res) => {
  req.logout(() => {
    res.redirect('/');
  });
});

export default router;
