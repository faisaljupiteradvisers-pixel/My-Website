// FollowFK billing: $10 / month by card, through Paddle's own secure checkout.
// The browser only OPENS the checkout. Access is switched on by the server
// (Edge Function "paddle-webhook") after Paddle confirms the payment, so it
// cannot be faked from here. Card and payout details never touch FollowFK.
import * as db from "./data.js";

const PADDLE_JS = "https://cdn.paddle.com/paddle/v2/paddle.js";
const listeners = new Set();
let loading = null;

/** Online payment is ready only when the admin has switched it on and filled in Paddle's ids. */
export function billingOn(cfg) {
  return !!(cfg && cfg.billing_enabled && cfg.paddle_client_token && cfg.paddle_price_id);
}

export function priceLabel(cfg) {
  const n = Number((cfg && cfg.price_usd) || 10);
  return `$${Number.isInteger(n) ? n : n.toFixed(2)} / month`;
}

let loadedEnv = "";
function loadPaddle(cfg) {
  const env = cfg.paddle_env === "production" ? "production" : "sandbox";
  // Paddle.js can be set up for one mode per page load
  if (loading && loadedEnv !== env) return Promise.reject(new Error("Reload the page to switch between test and live payment."));
  if (loading) return loading;
  loadedEnv = env;
  loading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = PADDLE_JS;
    s.async = true;
    s.onload = () => {
      try {
        const P = window.Paddle;
        if (env !== "production") P.Environment.set("sandbox");
        P.Initialize({ token: cfg.paddle_client_token, eventCallback: (e) => listeners.forEach((fn) => fn(e)) });
        resolve(P);
      } catch (e) { loading = null; reject(e); }
    };
    s.onerror = () => { loading = null; s.remove(); reject(new Error("The payment page could not load. Check your internet and try again.")); };
    document.head.appendChild(s);
  });
  return loading;
}

/** Admin only: the same checkout in Paddle's sandbox (test cards, no real money). */
export function testConfig(test) {
  return { billing_enabled: true, paddle_env: "sandbox", paddle_client_token: test.token, paddle_price_id: test.priceId };
}

/** Opens Paddle's checkout over the page. onPaid runs when Paddle says the card payment went through. */
export async function openCheckout({ cfg, user, profile, onPaid }) {
  if (!billingOn(cfg)) throw new Error("Online payment is not switched on yet. Please contact FollowFK support.");
  const P = await loadPaddle(cfg);
  const fn = (e) => {
    if (!e || !e.name) return;
    if (e.name === "checkout.completed") { listeners.delete(fn); if (onPaid) onPaid(); }
    else if (e.name === "checkout.closed") listeners.delete(fn);
  };
  listeners.add(fn);
  P.Checkout.open({
    items: [{ priceId: cfg.paddle_price_id, quantity: 1 }],
    customer: { email: profile.email },
    customData: { user_id: user.id }, // the webhook uses this to know whose account to extend
    settings: {
      displayMode: "overlay",
      locale: "en",
      theme: document.documentElement.dataset.theme === "dark" ? "dark" : "light",
      allowLogout: false,
    },
  });
}

/** After checkout: wait until the server has extended access (normally a few seconds). */
export async function waitForAccess(uid, previousExpiry, timeoutMs = 120000) {
  const before = new Date(previousExpiry || 0).getTime();
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 4000));
    const p = await db.getProfile(uid).catch(() => null);
    if (p && new Date(p.expires_at).getTime() > before) return p;
  }
  return null;
}
