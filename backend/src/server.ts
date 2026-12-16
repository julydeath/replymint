import { serve } from "@hono/node-server";
import { createNodeWebSocket } from "@hono/node-ws";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { z } from "zod";
import { exchangeGoogleCode, exchangeGoogleToken, requireAuth, signOut, type AuthEnv } from "./auth.js";
import { ADMIN_HTML } from "./admin.js";
import {
  adminBreakdowns,
  adminDaily,
  adminUsers,
  bumpSttSeconds,
  bumpSttSessions,
  bumpUsage,
  getProfile,
  insertBetaRequest,
  insertEvent,
  pingDb,
  saveProfile,
  todaySttUsage,
  todayUsage,
  type User,
} from "./db.js";
import { generateReply } from "./llm.js";
import { buildStyleSystem, buildStyleUser, buildSystem, buildUser } from "./prompts.js";
import { openSttSession, type SttSession } from "./stt.js";
import { ReplyRequestSchema, SttConfigSchema, SttControlSchema, type SttConfig } from "./types.js";

const app = new Hono<AuthEnv>();
const { injectWebSocket, upgradeWebSocket } = createNodeWebSocket({ app });

const FREE_DAILY_LIMIT = Number(process.env.FREE_DAILY_LIMIT ?? 50);

// Accounts that skip the free-tier cap (comma-separated emails; devs/testers). Their usage is
// still counted, just never blocked.
const exemptEmails = new Set(
  (process.env.FREE_LIMIT_EXEMPT_EMAILS ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
);
const isExempt = (email: string) => exemptEmails.has(email.toLowerCase());

// Exempt dev emails count as pro so testing needs no DB edits; the users.plan
// column stays the durable source of truth until billing (B4) writes it.
const isPro = (user: User) => user.plan === "pro" || isExempt(user.email);

// Daily ceiling on proxied STT audio per user (seconds) — bounds vendor spend.
// Exempt emails bypass it; MAX_AUDIO_SECONDS already bounds any single session.
const STT_DAILY_SECONDS = Number(process.env.STT_DAILY_SECONDS ?? 1800);

// Beta free tier: cloud dictation sessions per day for free desktop users (Android free
// stays on the on-device engine — cloud STT would be pure extra vendor spend there).
const FREE_STT_DAILY_LIMIT = Number(process.env.FREE_STT_DAILY_LIMIT ?? 50);

app.get("/health", (c) => c.json({ ok: true }));

// DB connectivity probe (error message only, never credentials) — for diagnosing deploys.
app.get("/health/db", async (c) => {
  const result = await pingDb();
  return c.json(result, result.ok ? 200 : 500);
});

app.post("/v1/auth/google", exchangeGoogleToken);
app.post("/v1/auth/google/desktop", exchangeGoogleCode);
app.post("/v1/auth/signout", signOut);

/**
 * POST /v1/beta/request — email capture from the public website ("send me the APK").
 * Unauthenticated and CORS-open by design: it accepts an email + platform and stores
 * nothing else. Idempotent per (email, platform); replies never reveal whether the
 * email was already registered.
 */
const BetaRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  platform: z.enum(["android", "windows"]).default("android"),
});
app.use("/v1/beta/*", cors());
app.post("/v1/beta/request", async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid_json" }, 400);
  }
  const parsed = BetaRequestSchema.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid_email" }, 400);
  await insertBetaRequest(parsed.data.email, parsed.data.platform);
  return c.json({ ok: true });
});

/** Feeds the home-screen usage card; also serves as a warm-up ping on app open. */
app.get("/v1/me", requireAuth, async (c) => {
  const user = c.var.user;
  const stt = await todaySttUsage(user.id);
  return c.json({
    email: user.email,
    name: user.name,
    plan: isPro(user) ? "pro" : "free", // effective plan — clients only care about entitlement
    todayCount: await todayUsage(user.id),
    dailyLimit: FREE_DAILY_LIMIT,
    sttTodayCount: stt.sessions,
    sttDailyLimit: FREE_STT_DAILY_LIMIT,
    role: user.role ?? null,
    hasStyle: Boolean(user.styleMemo?.trim()),
  });
});

/**
 * Personalization (P1). GET returns the stored profile for the Settings UI;
 * POST updates role and/or writing samples. When samples arrive, the style memo
 * is re-distilled with the cheap model and stored — from then on every draft
 * carries the user's own voice. Distillation failure is non-fatal: role and
 * samples still save, and the next sample submission retries.
 */
const ProfileSchema = z.object({
  role: z.enum(["recruiter", "sales", "founder", "support", "other"]).nullish(),
  sampleEmails: z.array(z.string().trim().min(40).max(8000)).min(1).max(3).nullish(),
});

app.get("/v1/profile", requireAuth, async (c) => {
  return c.json(await getProfile(c.var.user.id));
});

app.post("/v1/profile", requireAuth, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid json" }, 400);
  }
  const parsed = ProfileSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid request", details: parsed.error.flatten() }, 422);
  }
  const { role, sampleEmails } = parsed.data;
  if (role == null && sampleEmails == null) {
    return c.json({ error: "nothing to update" }, 400);
  }

  let memo: string | undefined;
  let memoError = false;
  if (sampleEmails?.length) {
    try {
      memo = await generateReply({
        mode: "personal", // cheap, fast model — a memo is a tiny generation
        system: buildStyleSystem(),
        user: buildStyleUser(sampleEmails),
      });
    } catch (e) {
      memoError = true;
      console.error("style distillation failed:", (e as Error).message);
    }
  }

  await saveProfile(c.var.user.id, {
    role: role ?? undefined,
    samples: sampleEmails ?? undefined,
    memo,
  });
  const profile = await getProfile(c.var.user.id);
  return c.json({ ...profile, memoUpdated: memo !== undefined, memoError });
});

/**
 * POST /v1/events — the learning loop's raw material (P2). One row per
 * dictation cycle: what mode, which app, how it landed. Labels and lengths
 * only — the schema has no column that could hold content. Fire-and-forget
 * from clients; errors are 200-swallowed so telemetry can never break dictation.
 */
const EventSchema = z.object({
  platform: z.enum(["windows", "macos", "android"]).nullish(),
  mode: z.string().max(32).nullish(),
  appName: z.string().max(120).nullish(),
  outcome: z.string().max(32).nullish(),
  hadContext: z.boolean().nullish(),
  draftChars: z.number().int().min(0).max(1_000_000).nullish(),
  latencyMs: z.number().int().min(0).max(600_000).nullish(),
});
app.post("/v1/events", requireAuth, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false }, 200);
  }
  const parsed = EventSchema.safeParse(body);
  if (!parsed.success) return c.json({ ok: false }, 200);
  try {
    await insertEvent(c.var.user.id, parsed.data);
  } catch (e) {
    console.error("event insert failed:", (e as Error).message);
  }
  return c.json({ ok: true });
});

/**
 * POST /v1/reply — the whole product in one endpoint.
 * Body: { mode, action, screen, voiceInstruction?, brain? } -> { draft }
 *
 * Privacy: personal mode is stateless (nothing stored); professional mode uses
 * the Reply Brain but we never persist raw screen text here. We also never log
 * prompt contents — only error class/message. Usage metering stores a per-day
 * counter only, never content.
 */
app.post("/v1/reply", requireAuth, async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "invalid json" }, 400);
  }

  const parsed = ReplyRequestSchema.safeParse(body);
  if (!parsed.success) {
    return c.json({ error: "invalid request", details: parsed.error.flatten() }, 422);
  }
  const req = parsed.data;

  // Free-tier gate: check before spending an LLM call, increment only after success.
  // Pro (which includes exempt emails) is unlimited on drafts — usage still counted.
  const user = c.var.user;
  if (!isPro(user) && (await todayUsage(user.id)) >= FREE_DAILY_LIMIT) {
    return c.json({ error: "daily limit reached" }, 429);
  }

  // Personal mode never uses a brain, even if one is sent.
  const brain = req.mode === "professional" ? req.brain : undefined;

  try {
    const draft = await generateReply({
      mode: req.mode,
      system: buildSystem(req.mode, req.action, user),
      user: buildUser(req, brain),
    });
    if (!draft) return c.json({ error: "empty draft" }, 502);
    await bumpUsage(user.id);
    return c.json({ draft });
  } catch (e) {
    console.error("reply generation failed:", (e as Error).message);
    return c.json({ error: "generation failed" }, 502);
  }
});

/**
 * Founder dashboard (P2). Gated by ADMIN_KEY (env): unset → the routes don't
 * exist (404), so the public deployment exposes nothing by default. The key
 * rides the query string, which is fine for a single-founder internal page
 * served over HTTPS; rotate it by changing the env var.
 */
const ADMIN_KEY = process.env.ADMIN_KEY ?? "";
const adminAuthed = (c: { req: { query: (k: string) => string | undefined; header: (k: string) => string | undefined } }) =>
  ADMIN_KEY.length > 0 &&
  (c.req.query("key") === ADMIN_KEY || c.req.header("x-admin-key") === ADMIN_KEY);

app.get("/admin", (c) => {
  if (!adminAuthed(c)) return c.text("not found", 404);
  return c.html(ADMIN_HTML);
});

app.get("/admin/api/stats", async (c) => {
  if (!adminAuthed(c)) return c.json({ error: "not found" }, 404);
  const days = Math.min(90, Math.max(1, Number(c.req.query("days") ?? 14) || 14));
  try {
    const [daily, breakdowns, users] = await Promise.all([
      adminDaily(days),
      adminBreakdowns(days),
      adminUsers(),
    ]);
    return c.json({ daily, breakdowns, users });
  } catch (e) {
    console.error("admin stats failed:", (e as Error).message);
    return c.json({ error: "stats failed" }, 500);
  }
});

// A voice instruction is ~10s; 5 minutes of audio per session is a generous ceiling
// that still stops a stuck client from streaming (and paying for) audio forever.
const MAX_AUDIO_SECONDS = 300;

/**
 * GET /v1/stt/stream — WebSocket (VOICE_PLAN V3): the cloud STT proxy.
 * Device → us → Deepgram; the vendor key never leaves the server and usage is
 * metered per user (seconds only — audio and transcripts are never stored or logged).
 *
 * Client protocol (auth: same `Authorization: Bearer rt_...` header as REST):
 *   → text  {"type":"config", sampleRate?, language?, keywords?}   optional, before audio
 *   → binary raw PCM16 mono frames at the configured sample rate
 *   → text  {"type":"finish"}                                      no more audio
 *   ← {"type":"ready"} | {"type":"partial","text"} | {"type":"final","text"}
 *   ← {"type":"done","text","seconds"}  full transcript, then we close
 *   ← {"type":"error","message","code"?}  code "pro_required" (close 4403) means the
 *     account isn't entitled (free Android — use the on-device engine); "stt_quota"
 *     (close 4429) means today's STT allowance is spent. Other errors close 1011.
 *
 * Entitlement (beta): desktop free accounts get FREE_STT_DAILY_LIMIT sessions/day;
 * pro is unlimited sessions; both are bounded by STT_DAILY_SECONDS of audio/day.
 * Exempt emails bypass everything. Android free accounts stay denied (native STT).
 */
app.get(
  "/v1/stt/stream",
  requireAuth,
  upgradeWebSocket((c) => {
    const user = c.var.user;
    const userId = user.id;
    let cfg: SttConfig = SttConfigSchema.parse({ type: "config" });
    let session: SttSession | null = null;
    let audioBytes = 0;
    const finals: string[] = [];

    // Entitlement gate, resolved in onOpen. The plan check is synchronous; the daily
    // quota read is one async query, so audio racing ahead of it is buffered and
    // replayed — the first syllables of an utterance must not be lost to a DB round trip.
    let gate: "pending" | "ok" | "denied" = "pending";
    const earlyAudio: Buffer[] = [];
    let earlyBytes = 0;
    let finishWhileEarly = false;
    const EARLY_AUDIO_CAP = 1024 * 1024; // ~32s at 16kHz — far beyond any quota-check RTT

    type Ws = {
      send: (data: string) => void;
      close: (code?: number, reason?: string) => void;
    };

    const meter = () => {
      const seconds = Math.round(audioBytes / (cfg.sampleRate * 2));
      audioBytes = 0;
      bumpSttSeconds(userId, seconds).catch((e) =>
        console.error("stt metering failed:", (e as Error).message)
      );
    };

    const deny = (ws: Ws, code: string, message: string, closeCode: number) => {
      gate = "denied";
      earlyAudio.length = 0;
      ws.send(JSON.stringify({ type: "error", code, message }));
      ws.close(closeCode, code);
    };

    const admit = (ws: Ws) => {
      if (gate === "denied") return;
      gate = "ok";
      // Counted on admit, not close, so an unclean disconnect can't dodge the counter.
      // Everyone is counted (like /v1/reply); only free desktop accounts are blocked.
      bumpSttSessions(userId).catch((e) =>
        console.error("stt session count failed:", (e as Error).message)
      );
      for (const chunk of earlyAudio.splice(0)) handleAudio(chunk, ws);
      if (finishWhileEarly) session?.finish();
    };

    return {
      onOpen(_evt, ws) {
        // Exempt devs bypass all caps (their usage is still metered, like /v1/reply).
        if (isExempt(user.email)) return admit(ws);
        // Free Android uses the free on-device engine; the client falls back on this code.
        if (!isPro(user) && user.platform === "android") {
          return deny(ws, "pro_required", "Cloud transcription requires ReplyMint Pro", 4403);
        }
        todaySttUsage(userId).then(
          ({ seconds, sessions }) => {
            if (seconds >= STT_DAILY_SECONDS) {
              deny(ws, "stt_quota", "Daily transcription limit reached", 4429);
            } else if (!isPro(user) && sessions >= FREE_STT_DAILY_LIMIT) {
              deny(
                ws,
                "stt_quota",
                `You've used today's ${FREE_STT_DAILY_LIMIT} free dictations — resets at midnight UTC`,
                4429
              );
            } else {
              admit(ws);
            }
          },
          (e) => {
            // Fail open: a metering-read hiccup shouldn't kill dictation, and spend
            // is still bounded per session by MAX_AUDIO_SECONDS.
            console.error("stt quota check failed:", (e as Error).message);
            admit(ws);
          }
        );
      },
      onMessage(evt, ws) {
        const send = (msg: object) => ws.send(JSON.stringify(msg));

        if (typeof evt.data === "string") {
          const parsed = SttControlSchema.safeParse(safeJson(evt.data));
          if (!parsed.success) return send({ error: "invalid control message" });
          if (parsed.data.type === "config") {
            if (session) return send({ type: "error", message: "config must precede audio" });
            cfg = parsed.data;
          } else {
            if (gate === "pending" && earlyAudio.length > 0) {
              // Quota check still in flight but audio is buffered: finish once admitted.
              finishWhileEarly = true;
              return;
            }
            // finish with no audio ever sent: nothing to flush, report an empty transcript.
            if (!session) return send({ type: "done", text: "", seconds: 0 });
            session.finish();
          }
          return;
        }

        if (gate === "denied") return;
        const chunk = Buffer.from(evt.data as ArrayBuffer);
        if (gate === "pending") {
          if (earlyBytes + chunk.length <= EARLY_AUDIO_CAP) {
            earlyAudio.push(chunk);
            earlyBytes += chunk.length;
          }
          return;
        }
        handleAudio(chunk, ws);
      },
      onClose() {
        session?.destroy();
        meter();
      },
    };

    function handleAudio(chunk: Buffer, ws: Ws) {
      const send = (msg: object) => ws.send(JSON.stringify(msg));
      session ??= startSession(ws, send);
      if (!session) return; // startSession already reported the error and closed
      audioBytes += chunk.length;
      session.sendAudio(chunk);
      if (audioBytes >= MAX_AUDIO_SECONDS * cfg.sampleRate * 2) session.finish();
    }

    function startSession(
      ws: { close: (code?: number, reason?: string) => void },
      send: (msg: object) => void
    ): SttSession | null {
      try {
        return openSttSession(cfg, {
          onReady: () => send({ type: "ready" }),
          onPartial: (text) => send({ type: "partial", text }),
          onFinal: (text) => {
            finals.push(text);
            send({ type: "final", text });
          },
          onError: (message) => {
            send({ type: "error", message });
            ws.close(1011, "stt failed");
          },
          onDone: () => {
            send({
              type: "done",
              text: finals.join(" "),
              seconds: Math.round(audioBytes / (cfg.sampleRate * 2)),
            });
            ws.close(1000, "done");
          },
        });
      } catch (e) {
        console.error("stt session failed to start:", (e as Error).message);
        send({ type: "error", message: "stt unavailable" });
        ws.close(1011, "stt unavailable");
        return null;
      }
    }
  })
);

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

const port = Number(process.env.PORT ?? 8787);
const server = serve({ fetch: app.fetch, port });
injectWebSocket(server);
console.log(`ReplyMint backend listening on http://localhost:${port}`);
