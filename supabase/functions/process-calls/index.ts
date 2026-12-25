// FollowFK cloud call processor (Edge Function "process-calls").
// Recorders (Android app, PC recorder, extension) only upload the audio to
// storage and add a row to call_jobs. pg_cron calls this function every
// minute; it makes the AI notes with each user's own Gemini key and writes
// the client + call log, exactly like the web recorder (same ai-core.js).
//
// Reliability rules
// - a job is claimed atomically (status queued -> processing), so two runs never do the same job
// - network / Gemini hiccups retry with back-off (5 tries); quota retries every hour for a day
// - missing / wrong key waits as "failed: nokey/key" and is re-queued when the user saves a key
// - jobs stuck in "processing" for 10 minutes go back to the queue
// - completeness: Gemini listens to every recording; with a Groq key Groq Whisper writes it down too, and the notes
//   are made from both texts (see analyzeCall). A long call that does not fit into one run is kept in call_jobs.memo
//   ("more") and goes on in the next one
// - a DB trigger on call_jobs (011) also calls this function right after an upload; the cron stays as backup
// - audio is deleted keep_audio_days after the notes are made (free storage stays small)
import { createClient } from "npm:@supabase/supabase-js@2";
import { analyzeCall, formatResult, isEmptyResult, planSave, callRow, normalizePhone } from "./ai-core.js";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const CRON_SECRET = Deno.env.get("CRON_SECRET") ?? "";
const BUDGET_MS = 120_000; // stay well inside the 150 s limit
const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });

type Job = {
  id: number; owner_id: string; source: string; device_id: string; audio_path: string; file_name: string;
  mime: string; duration_sec: number; recorded_at: string; mode: "file" | "pc" | "mic";
  name_hint: string; phone_hint: string; attempts: number; app: string | null; memo: Record<string, any> | null;
};

const minutes = (n: number) => new Date(Date.now() + n * 60_000).toISOString();

async function setJob(id: number, fields: Record<string, unknown>) {
  await db.from("call_jobs").update({ ...fields, updated_at: new Date().toISOString() }).eq("id", id);
}

async function claimNext(): Promise<Job | null> {
  const { data: cand } = await db.from("call_jobs").select("id,attempts")
    .eq("status", "queued").lte("next_try_at", new Date().toISOString())
    .order("created_at", { ascending: true }).limit(5);
  for (const c of cand ?? []) {
    const { data } = await db.from("call_jobs")
      .update({ status: "processing", attempts: (c.attempts ?? 0) + 1, updated_at: new Date().toISOString() })
      .eq("id", c.id).eq("status", "queued").select("*");
    if (data && data.length) return data[0] as Job;
  }
  return null;
}

async function loadAll<T>(table: string, cols: string, owner: string): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from(table).select(cols).eq("owner_id", owner).range(from, from + 999);
    if (error) throw error;
    out.push(...(data as T[]));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function processJob(job: Job, deadline: number) {
  // account still allowed?
  const { data: prof } = await db.from("profiles").select("role,status,expires_at,full_name,business_name").eq("id", job.owner_id).single();
  const allowed = prof && (prof.role === "admin" || (prof.status !== "blocked" && new Date(prof.expires_at).getTime() > Date.now()));
  if (!allowed) {
    await setJob(job.id, { status: "queued", next_try_at: minutes(24 * 60), last_error: "inactive: account is paused or expired", attempts: 0 });
    return;
  }
  // Two copies of an old PC recorder (before 1.2.6) could record the same call twice: only the first one counts.
  if (job.source === "pc" && job.device_id) {
    const at = new Date(job.recorded_at).getTime();
    const { data: twin } = await db.from("call_jobs").select("id")
      .eq("owner_id", job.owner_id).eq("source", "pc").eq("device_id", job.device_id).lt("id", job.id).neq("status", "failed")
      .gte("recorded_at", new Date(at - 10_000).toISOString()).lte("recorded_at", new Date(at + 10_000).toISOString()).limit(1);
    if (twin && twin.length) {
      await setJob(job.id, { status: "skipped", last_error: "Duplicate of another recording of the same call" });
      return;
    }
  }
  const { data: s } = await db.from("user_settings").select("gemini_api_key,groq_api_key,gemini_model,consultant_name,company_name,timezone").eq("user_id", job.owner_id).single();
  const tz = s?.timezone || "Asia/Karachi";
  const { data: tpl } = await db.from("webinar_templates").select("slot").eq("owner_id", job.owner_id);
  const slots = (tpl ?? []).map((t: { slot: string }) => t.slot);

  const dl = await db.storage.from("recordings").download(job.audio_path);
  if (dl.error || !dl.data) {
    await setJob(job.id, { status: "failed", last_error: "audio: recording file not found in storage" });
    return;
  }
  const blob = new Blob([await dl.data.arrayBuffer()], { type: job.mime || dl.data.type || "audio/mp4" });

  const hint = [job.name_hint, job.phone_hint].filter(Boolean).join(" · ");
  let result;
  const memo: Record<string, any> = job.memo ?? {};
  try {
    result = formatResult(await analyzeCall(blob, {
      key: s?.gemini_api_key || "", groqKey: s?.groq_api_key || "", model: s?.gemini_model, mode: job.mode,
      me: s?.consultant_name || prof?.full_name, company: s?.company_name || prof?.business_name,
      tz, slots, clientHint: hint, recordedAt: job.recorded_at, app: job.app || "",
      seconds: job.duration_sec || 0, deadline, memo,
    }), { app: job.app || "", mode: job.mode });
    // The AI sometimes answers with empty JSON: ask again instead of saving a call without notes.
    if (isEmptyResult({ ...result, conversation: "" })) throw Object.assign(new Error("The AI answer was empty"), { code: "net" });
  } catch (e) {
    const code = (e as { code?: string }).code || "net";
    if (code !== "more") delete memo.notes; // empty or unread notes are made again; what was heard stays
    memo.rounds = (memo.rounds ?? 0) + 1;
    const kept = await db.from("call_jobs").update({ memo }).eq("id", job.id);
    if (kept.error) console.error("memo", job.id, kept.error.message);
    // out of time: the next run goes on at once, this does not count as a failed try
    if (code === "more" && memo.rounds < 30) return await setJob(job.id, { status: "queued", next_try_at: minutes(0), attempts: Math.max(0, job.attempts - 1), last_error: "Long call: still writing it down" });
    const msg = `${code}: ${(e as Error).message}`.slice(0, 500);
    if (code === "quota" && job.attempts < 24) await setJob(job.id, { status: "queued", next_try_at: minutes(60), last_error: msg });
    // Gemini busy / network: keep trying for about 4 hours (2, 4, 8, 16, then every 30 min)
    else if ((code === "net" || code === "more") && job.attempts < 12) await setJob(job.id, { status: "queued", next_try_at: minutes(Math.min(30, 2 ** job.attempts)), last_error: msg });
    else await setJob(job.id, { status: "failed", last_error: msg });
    return;
  }

  if (!result.meaningful) {
    // unanswered / silent / no real conversation: never create a junk client.
    // Short ones are deleted at once; longer ones keep their audio until the normal clean-up (in case of a retry).
    const short = (job.duration_sec || 0) < 45;
    if (short) await db.storage.from("recordings").remove([job.audio_path]);
    await setJob(job.id, { status: "skipped", last_error: "No real conversation in this recording", audio_deleted: short, memo: null });
    return;
  }

  type C = { id: number; phone: string; client_name: string; discussion_notes: string; visa_country: string; lead_quality: string };
  const clients = await loadAll<C>("clients", "id,phone,client_name,discussion_notes,visa_country,lead_quality", job.owner_id);
  // A hint taken from a file name ("manual", "call_1765…", "Recording 12") is not a person's name.
  const GENERIC = /^(manual|call|calls|own|recording|record|rec|audio|voice|voice note|new recording|mic|unknown)?[\s_\-.\d]*$/i;
  const nameHint = (job.name_hint || "").trim();
  const typed = { name: GENERIC.test(nameHint) ? "" : nameHint, phone: normalizePhone(job.phone_hint) ? job.phone_hint : "" };
  const plan = planSave({ r: result, typed, clients, pinned: null, tz, slots });

  let client;
  if (plan.insert) {
    const ins = await db.from("clients").insert({ ...plan.fields, owner_id: job.owner_id }).select("*").single();
    if (ins.error) {
      // same number added meanwhile: update that client instead
      const ex = await db.from("clients").select("*").eq("owner_id", job.owner_id).eq("phone", plan.fields.phone).maybeSingle();
      if (!ex.data) throw ins.error;
      const { phone: _p, client_name: _n, status: _s, ...rest } = plan.fields as Record<string, unknown>;
      client = (await db.from("clients").update(rest).eq("id", ex.data.id).select("*").single()).data;
    } else client = ins.data;
  } else {
    const up = await db.from("clients").update(plan.fields).eq("id", plan.target.id).select("*").single();
    if (up.error) throw up.error;
    client = up.data;
  }

  const row = callRow({
    r: result, client, name: plan.name, seconds: job.duration_sec, when: job.recorded_at,
    recordingId: `storage:${job.audio_path}|${job.mode}`,
  });
  const log = await db.from("call_logs").upsert({ ...row, owner_id: job.owner_id }, { onConflict: "owner_id,recording_id" }).select("id").single();
  if (log.error) throw log.error;
  await setJob(job.id, { status: "done", last_error: "", call_log_id: log.data.id, memo: null });
}

async function cleanup() {
  const { data: cfg } = await db.from("app_config").select("keep_audio_days").eq("id", 1).single();
  const days = Math.max(0, cfg?.keep_audio_days ?? 7);
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data: old } = await db.from("call_jobs").select("id,audio_path")
    .in("status", ["done", "skipped"]).eq("audio_deleted", false).lt("updated_at", cutoff).limit(200);
  if (old && old.length) {
    await db.storage.from("recordings").remove(old.map((j) => j.audio_path));
    await db.from("call_jobs").update({ audio_deleted: true }).in("id", old.map((j) => j.id));
  }
  // stuck jobs go back to the queue
  await db.from("call_jobs").update({ status: "queued", next_try_at: new Date().toISOString() })
    .eq("status", "processing").lt("updated_at", new Date(Date.now() - 10 * 60_000).toISOString());
}

async function run() {
  const { data: cfg } = await db.from("app_config").select("service_enabled").eq("id", 1).single();
  if (cfg && cfg.service_enabled === false) return { off: true };
  await cleanup();
  const t0 = Date.now();
  let done = 0;
  while (Date.now() - t0 < BUDGET_MS - 60_000) {
    const job = await claimNext();
    if (!job) break;
    try { await processJob(job, t0 + 132_000); }
    catch (e) {
      const msg = `net: ${(e as Error).message ?? e}`.slice(0, 500);
      console.error("job", job.id, msg);
      await setJob(job.id, job.attempts < 5 ? { status: "queued", next_try_at: minutes(2 ** job.attempts), last_error: msg } : { status: "failed", last_error: msg });
    }
    done++;
  }
  return { done };
}

Deno.serve((req) => {
  if (!CRON_SECRET || req.headers.get("x-cron-secret") !== CRON_SECRET) return new Response("forbidden", { status: 403 });
  // answer at once; keep working in the background (pg_net does not wait)
  // @ts-ignore EdgeRuntime is provided by Supabase
  EdgeRuntime.waitUntil(run().then((r) => console.log("process-calls", JSON.stringify(r))).catch((e) => console.error(e)));
  return Response.json({ started: true });
});
