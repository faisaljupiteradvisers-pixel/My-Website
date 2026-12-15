// FollowFK: Paddle webhook. Paddle calls this after a card payment.
// Access is extended ONLY here, and only for a message signed with our Paddle
// webhook secret, so nobody can fake a payment from the browser.
//
// Events used:
//   transaction.completed     -> record the payment, extend access to the end of the paid month
//   subscription.created / .activated / .updated / .canceled / .past_due -> remember the subscription
//
// Secrets (Edge Function secrets, never in code): PADDLE_WEBHOOK_SECRET (live) and
// PADDLE_SANDBOX_WEBHOOK_SECRET (Paddle sandbox = test cards, no real money).
// A sandbox payment is only RECORDED (txn id "test:<id>") for the admin's own test; it never gives anyone access.
// SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are provided by Supabase.
import { createClient } from "npm:@supabase/supabase-js@2";

const SECRET = Deno.env.get("PADDLE_WEBHOOK_SECRET") ?? "";
const SANDBOX_SECRET = Deno.env.get("PADDLE_SANDBOX_WEBHOOK_SECRET") ?? "";
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
  auth: { persistSession: false },
});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const GRACE_MS = 24 * 3600 * 1000; // one extra day so a renewal a few hours late never locks anyone out

/** Paddle-Signature: "ts=1700000000;h1=<hex hmac-sha256 of `${ts}:${rawBody}`>" */
async function verified(raw: string, header: string | null, secret: string): Promise<boolean> {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(";").map((p) => p.split("=", 2) as [string, string]));
  const ts = Number(parts.ts);
  const sigs = header.split(";").filter((p) => p.startsWith("h1=")).map((p) => p.slice(3));
  if (!ts || !sigs.length) return false;
  if (Math.abs(Date.now() / 1000 - ts) > 300) return false; // replayed / very old message
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${ts}:${raw}`)));
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return sigs.some((s) => s.length === hex.length && [...s].reduce((d, c, i) => d | (c.charCodeAt(0) ^ hex.charCodeAt(i)), 0) === 0);
}

async function userFor(d: any): Promise<string | null> {
  const direct = d?.custom_data?.user_id;
  if (typeof direct === "string" && UUID.test(direct)) return direct;
  const subId = d?.subscription_id ?? (String(d?.id ?? "").startsWith("sub_") ? d.id : null);
  if (subId) {
    const { data } = await db.from("billing_subscriptions").select("user_id").eq("subscription_id", subId).maybeSingle();
    if (data?.user_id) return data.user_id;
  }
  if (d?.customer_id) {
    const { data } = await db.from("billing_subscriptions").select("user_id").eq("customer_id", d.customer_id)
      .order("updated_at", { ascending: false }).limit(1).maybeSingle();
    if (data?.user_id) return data.user_id;
  }
  return null;
}

async function rememberSubscription(subId: string, userId: string, d: any) {
  await db.from("billing_subscriptions").upsert({
    subscription_id: subId, user_id: userId, customer_id: d?.customer_id ?? null,
    status: d?.status ?? "active",
    current_period_end: d?.current_billing_period?.ends_at ?? d?.billing_period?.ends_at ?? null,
    updated_at: new Date().toISOString(),
  }, { onConflict: "subscription_id" });
}

async function onPaid(d: any) {
  const userId = await userFor(d);
  if (!userId) { console.error("paid transaction without a known user", d?.id); return; }
  const end = d?.billing_period?.ends_at ? new Date(d.billing_period.ends_at) : new Date(Date.now() + 30 * 24 * 3600 * 1000);
  const total = Number(d?.details?.totals?.grand_total ?? d?.details?.totals?.total ?? 0);

  // idempotent: Paddle may send the same event more than once
  const { data: ins, error } = await db.from("payments").upsert({
    user_id: userId, provider: "paddle", provider_txn_id: d.id,
    subscription_id: d.subscription_id ?? null, customer_id: d.customer_id ?? null,
    amount: total ? total / 100 : null, currency: d.currency_code ?? null, status: "paid",
    period_start: d?.billing_period?.starts_at ?? null, period_end: end.toISOString(),
  }, { onConflict: "provider_txn_id", ignoreDuplicates: true }).select("id");
  if (error) throw error;
  if (d.subscription_id) await rememberSubscription(d.subscription_id, userId, d);
  if (!ins || ins.length === 0) return; // already handled

  const { data: p } = await db.from("profiles").select("status, role, expires_at").eq("id", userId).maybeSingle();
  if (!p) return;
  const current = new Date(p.expires_at ?? 0).getTime();
  // paying during the free trial: the unused trial days are kept on top of the paid month
  const trialLeft = p.status === "trial" ? Math.max(0, current - Date.now()) : 0;
  const until = new Date(Math.max(current, end.getTime() + GRACE_MS + trialLeft)).toISOString();
  await db.from("profiles").update({
    expires_at: p.role === "admin" ? p.expires_at : until,
    status: p.status === "blocked" || p.role === "admin" ? p.status : "active",
  }).eq("id", userId);
  console.log("payment", d.id, "user", userId, "access until", until);
}

/** Sandbox (test card): record it so the admin can see the whole chain works. Admin only, no access change. */
async function onTestPaid(d: any) {
  const userId = d?.custom_data?.user_id;
  if (typeof userId !== "string" || !UUID.test(userId)) { console.error("test payment without user", d?.id); return; }
  const { data: p } = await db.from("profiles").select("role").eq("id", userId).maybeSingle();
  if (p?.role !== "admin") { console.warn("test payment ignored: not the admin", d?.id); return; }
  const total = Number(d?.details?.totals?.grand_total ?? d?.details?.totals?.total ?? 0);
  const { error } = await db.from("payments").upsert({
    user_id: userId, provider: "paddle_sandbox", provider_txn_id: `test:${d.id}`,
    amount: total ? total / 100 : null, currency: d.currency_code ?? null, status: "test",
    period_start: d?.billing_period?.starts_at ?? null, period_end: d?.billing_period?.ends_at ?? null,
  }, { onConflict: "provider_txn_id", ignoreDuplicates: true });
  if (error) throw error;
  console.log("test payment recorded", d.id);
}

async function onSubscription(d: any) {
  const userId = await userFor(d);
  if (userId && d?.id) await rememberSubscription(d.id, userId, d);
}

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("FollowFK Paddle webhook", { status: 200 });
  const raw = await req.text();
  const sig = req.headers.get("paddle-signature");
  const live = await verified(raw, sig, SECRET);
  const sandbox = !live && (await verified(raw, sig, SANDBOX_SECRET));
  if (!live && !sandbox) return new Response("bad signature", { status: 401 });
  let ev: any;
  try { ev = JSON.parse(raw); } catch { return new Response("bad json", { status: 400 }); }
  try {
    const t = String(ev?.event_type ?? "");
    if (sandbox) {
      if (t === "transaction.completed") await onTestPaid(ev.data);
      return Response.json({ ok: true, test: true });
    }
    if (t === "transaction.completed") await onPaid(ev.data);
    else if (t.startsWith("subscription.")) await onSubscription(ev.data);
    return Response.json({ ok: true });
  } catch (e) {
    console.error("webhook error", e);
    return new Response("error", { status: 500 }); // Paddle retries later
  }
});
