/**
 * Safewave Command Center — backend functions.
 *
 * Per-user email model: each teammate connects their OWN mailbox (address +
 * app password), stored privately in mail_credentials/{uid} (owner-only rules;
 * the backend reads it via the Admin SDK to send on their behalf).
 *
 *   sendUserEmail  — callable: send an email from the signed-in user's own
 *                    address and log it to the CRM account. Human-initiated.
 *   sourceProspects— callable: source new commercial contacts (audiology
 *                    clinics, senior-living, schools, VR agencies …) from the
 *                    Google Places business directory so the team can keep the
 *                    top of the funnel full. Needs PLACES_API_KEY (see below).
 *   runCampaigns   — daily: send the next due step of every active outreach
 *                    campaign from its owner's mailbox, personalised per
 *                    account + use case, and log it to the account.
 *   scanOverdue    — daily: flag stale accounts + SLA-breached tickets into
 *                    nudges/summary for the Pulse "needs attention" feed.
 *
 * PLACES_API_KEY: set a Google Places API key so the Prospector can source
 * contacts. Put it in functions/.env  (PLACES_API_KEY=xxxx) — Cloud Functions
 * v2 loads that automatically — or set it on the deployed service. Without it,
 * sourceProspects returns a clear "add your key" message instead of failing.
 */

const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const crypto = require("crypto");

admin.initializeApp();
const db = admin.firestore();

const REGION = "us-central1";
const SLA_HOURS = { safety: 2, high: 8, medium: 24, low: 72 };
const STALE_DAYS = 30;
const CAMPAIGN_SENDS_PER_RUN = 60; // safety cap per daily run

/* ------------------------------------------------------------------ *
 * PHONE / DESKTOP PUSH (standard Web Push, VAPID)
 *
 * Every Command Center alert is a doc in `notifications`. Each one is also
 * pushed to the recipient's devices (to: uid) or everyone's (to: "all"), so it
 * arrives even when the app is closed. Devices register in `push_subs`
 * (owner-only). The VAPID key pair is generated here on first use and kept in
 * `server_keys/vapid`, which no client can read (firestore.rules denies it), so
 * there's no secret to set up. A notification is claimed (pushedAt) inside a
 * transaction before sending, so it is never pushed twice.
 * ------------------------------------------------------------------ */
let VAPID = null;
async function vapidKeys() {
  if (VAPID) return VAPID;
  const ref = db.collection("server_keys").doc("vapid");
  VAPID = await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (s.exists && s.data().publicKey && s.data().privateKey) return s.data();
    const k = require("web-push").generateVAPIDKeys();
    const rec = { publicKey: k.publicKey, privateKey: k.privateKey, createdAt: new Date().toISOString() };
    t.set(ref, rec);
    return rec;
  });
  return VAPID;
}
async function deliverPush(ref) {
  let n = null;
  const claimed = await db.runTransaction(async (t) => {
    const s = await t.get(ref);
    if (!s.exists || s.data().pushedAt) return false;
    n = s.data();
    t.update(ref, { pushedAt: admin.firestore.FieldValue.serverTimestamp() });
    return true;
  }).catch((e) => { logger.warn("push claim failed", e && e.message); return false; });
  if (!claimed || !n || !n.to) return 0;
  const q = n.to === "all" ? db.collection("push_subs") : db.collection("push_subs").where("uid", "==", n.to);
  const subs = await q.get();
  if (subs.empty) return 0;
  // Each person's alert switches (users/{uid}.notifPrefs.off).
  const uids = [...new Set(subs.docs.map((d) => d.data().uid).filter(Boolean))];
  const modes = {};
  await Promise.all(uids.map(async (u) => {
    try { const s = await db.collection("users").doc(u).get(); modes[u] = prefsOff(s.exists ? s.data().notifPrefs : null); }
    catch (e) { modes[u] = []; }
  }));
  const webpush = require("web-push");
  const k = await vapidKeys();
  webpush.setVapidDetails("https://safewave-command-center.web.app", k.publicKey, k.privateKey);
  const payload = JSON.stringify({ title: n.title || "Safewave", body: n.body || "", link: n.link || "", id: ref.id, safety: /safety/i.test(n.title || "") });
  let sent = 0;
  await Promise.all(subs.docs.map(async (d) => {
    const sub = d.data();
    if (n.to === "all" && n.by && sub.name && sub.name === n.by) return; // don't ping the person who caused it
    if (sub.uid && !alertWanted(n, sub.uid, modes[sub.uid])) return;
    try {
      await webpush.sendNotification(sub.sub, payload, { TTL: 86400, urgency: "high", topic: undefined });
      sent++;
    } catch (e) {
      const code = e && e.statusCode;
      if (code === 404 || code === 410) await d.ref.delete().catch(() => {}); // device unsubscribed / expired
      else logger.warn("push send failed", code || (e && e.message));
    }
  }));
  return sent;
}
/* Who gets an alert. Everything is on by default; each person can switch kinds
   off in the Alerts sheet (users/{uid}.notifPrefs.off): chat, mention, task
   (anything addressed to them), overdue, order, team (other broadcasts).
   Safety alerts always come through. The person who caused an alert, and
   anyone in skip (e.g. already pinged by an @mention), aren't pinged.
   Mirrors notifWanted() in the app. */
function alertKind(n, uid) {
  const k = n.kind || "";
  if (k === "chat" || k === "mention" || k === "order" || k === "overdue") return k;
  if (k === "task" || n.to === uid) return "task";
  return "team";
}
function prefsOff(p) {
  p = p || {};
  if (Array.isArray(p.off)) return p.off;
  return p.mode === "focused" ? ["chat", "order", "overdue", "team"] : [];
}
function alertWanted(n, uid, off) {
  if (!(n.to === uid || n.to === "all")) return false;
  if (Array.isArray(n.skip) && n.skip.indexOf(uid) >= 0) return false;
  if (n.byUid && n.byUid === uid) return false;
  if (/safety/i.test(n.title || "")) return true;
  return (off || []).indexOf(alertKind(n, uid)) < 0;
}
// Add an alert and push it right away (server-side senders use this).
async function addNotification(data) {
  const ref = await db.collection("notifications").add(data);
  await deliverPush(ref).catch((e) => logger.warn("push failed", e && e.message));
  return ref;
}
// Safety net: push anything from the last hour that wasn't pushed yet
// (batched server alerts, or a client that went offline mid-send).
async function sweepPush() {
  const since = admin.firestore.Timestamp.fromMillis(Date.now() - 3600e3);
  const qs = await db.collection("notifications").where("at", ">=", since).orderBy("at", "desc").limit(60).get();
  let n = 0;
  for (const d of qs.docs) { if (!d.data().pushedAt) n += await deliverPush(d.ref).catch(() => 0); }
  return n;
}
exports.pushConfig = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const k = await vapidKeys();
  return { publicKey: k.publicKey };
});
// The app calls this right after it writes an alert, so it reaches phones now.
exports.pushNow = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const id = String((request.data && request.data.id) || "").replace(/[^\w-]/g, "");
  if (!id) return { sent: 0 };
  return { sent: await deliverPush(db.collection("notifications").doc(id)) };
});
// "Send a test to my phone" from the Alerts sheet.
exports.pushTest = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const subs = await db.collection("push_subs").where("uid", "==", request.auth.uid).get();
  if (subs.empty) return { devices: 0, sent: 0 };
  const ref = await db.collection("notifications").add({ to: request.auth.uid, title: "🔔 Test alert", body: "Push works on this device.", link: "s-pulse", by: "Push test", at: admin.firestore.FieldValue.serverTimestamp() });
  return { devices: subs.size, sent: await deliverPush(ref) };
});

/* ------------------------------------------------------------------ *
 * SEND EMAIL from the signed-in user's own mailbox
 * ------------------------------------------------------------------ */
exports.sendUserEmail = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to send email.");
  const { to, subject, text, accountId, ticketId, auto, fromInbox } = request.data || {};
  if (!to || !text) throw new HttpsError("invalid-argument", "Recipient and message are required.");

  // Email tickets can be answered from the shared sales@ mailbox (same thread).
  let creds = null, threadHeaders = null;
  if (fromInbox && ticketId) {
    if (request.auth.token.email === "jared@safewavetech.com") throw new HttpsError("permission-denied", "View-only.");
    const ib = await inboxCreds();
    if (!ib) throw new HttpsError("failed-precondition", "The sales@ inbox isn't connected.");
    creds = { email: ib.email, pass: ib.pass, smtp: ib.smtpHost, port: ib.smtpPort };
    const tk = await db.collection("tickets").doc(String(ticketId)).get();
    const mid = tk.exists ? ((tk.data().lastMessageId) || (tk.data().source && tk.data().source.messageId) || "") : "";
    if (mid && /^<.+>$/.test(mid)) threadHeaders = { inReplyTo: mid, references: [mid] };
  } else {
    creds = await getCreds(request.auth.uid);
  }
  if (!creds) throw new HttpsError("failed-precondition", "Connect your email first (Account → Connect email).");
  const prof = await getProfile(request.auth.uid);
  const sender = senderFrom(creds, prof);
  if (fromInbox) sender.name = (prof.name || "Safewave") + " · Safewave";

  try {
    await deliver(creds, sender, { to, subject, text, threadHeaders });
  } catch (e) {
    logger.error("sendUserEmail failed", e && e.message);
    throw new HttpsError("internal", "Send failed — check your email address and app password in Connect email.");
  }

  const line = `${auto ? "🤖 Auto-email" : "✉️ Email"} from ${creds.email} to ${to}: ${text.slice(0, 300)}`;
  if (accountId) await logNote(accountId, { user: creds.email, at: stamp(), text: line });
  if (ticketId) {
    await db.collection("tickets").doc(ticketId).set(
      { lastReplyAt: new Date().toISOString(), lastReplyBy: creds.email, status: "answered" },
      { merge: true }
    );
  }
  return { ok: true };
});

/* ------------------------------------------------------------------ *
 * ASK AGENT — the in-app assistant ("Ask Safewave")
 * Answers questions & writes reports over a company-data snapshot the
 * client assembles from what the signed-in user is already allowed to see.
 * The Anthropic key lives only here (server-side), never in the client.
 * ------------------------------------------------------------------ */
exports.askAgent = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to ask the assistant.");
  const key = process.env.ANTHROPIC_API_KEY || "";
  if (!key) throw new HttpsError("failed-precondition", "The AI model isn't connected yet.");

  const { question, context, history } = request.data || {};
  if (!question || !("" + question).trim()) throw new HttpsError("invalid-argument", "Ask a question.");

  const snapshot = typeof context === "string" ? context : JSON.stringify(context || {});
  const sys =
    "You are the Safewave Command Center assistant — an internal ops copilot for Safewave Technology, " +
    "maker of the Safewave Band (a vibration-alert wristband for people who are Deaf or hard of hearing).\n\n" +
    "Answer the user's question, or write the report they ask for, using ONLY the company data snapshot below. " +
    "It is a live view of what this user is allowed to see (CRM pipeline, support tickets, stock & orders, build tasks" +
    ", and — only if present — financials and the fundraise).\n\n" +
    "Rules:\n" +
    "- Be concise and specific; cite real numbers from the snapshot.\n" +
    "- Format with short Markdown (headings, bullets, bold figures). No preamble like 'Certainly'.\n" +
    "- If the answer isn't in the snapshot, say what's missing and where in the app to find it — do not invent data.\n" +
    "- Money is USD. 'Need follow-up' means an open account with no next step. Red is reserved for life-safety.\n" +
    "- Never mention API keys, secrets, environment variables, repositories, deploys or setup steps. If something isn't switched on, say it isn't available yet and that Brad can turn it on.\n" +
    "- For 'where is …' questions use ONLY this app map (phone: Menu in the bottom bar; desktop: left sidebar). If a page isn't listed, say you can't verify where it is.\n" +
    "  Home (bottom bar on phones: Today, My Work) · Messages (bottom bar on phones, top bar on desktop) · Enterprise → Pipeline (Campaigns and Prospect open from the Pipeline action row), Accounts, Invoices & POs (customer invoices with PDF + email, and the purchase orders customers send) · " +
    "Support (cases, filtered All / Consumer / Enterprise) · Operations → Orders (To ship, All orders, Returns), Inventory, Stock Forecast · Product & Quality → Priorities, Projects, Roadmap, Release Checks, Field Testing, Feedback · " +
    "Fundraising (Overview, Meetings, Traction, Financials, Plan, Investors, Data room) · Finance (Overview, 13-week cash, P&L, Projections, Budget, Payroll, Build spend, Access) · Resources → Guides, Knowledge (this assistant) · " +
    "Settings → Users, Compliance, Vault. Some pages only show for people with access.\n\n" +
    "=== COMPANY DATA SNAPSHOT ===\n" + snapshot.slice(0, 90000);

  const msgs = [];
  (Array.isArray(history) ? history.slice(-8) : []).forEach((m) => {
    if (m && (m.role === "user" || m.role === "assistant") && m.content) {
      msgs.push({ role: m.role, content: ("" + m.content).slice(0, 4000) });
    }
  });
  msgs.push({ role: "user", content: ("" + question).slice(0, 4000) });

  try {
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-sonnet-5",
        max_tokens: 1500,
        system: sys,
        messages: msgs,
      }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      logger.error("askAgent Anthropic error", resp.status, body.slice(0, 500));
      throw new HttpsError("internal", "The assistant hit an error (" + resp.status + "). Try again in a moment.");
    }
    const data = await resp.json();
    const answer = (data && Array.isArray(data.content) ? data.content : [])
      .filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
    return { answer: answer || "I couldn't find an answer in the current data." };
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.error("askAgent failed", e && e.message);
    throw new HttpsError("internal", "The assistant is unavailable right now.");
  }
});

/* ------------------------------------------------------------------ *
 * DRAFT FIRMWARE NOTES — auto-populate a firmware release's notes from
 * the firmware repo's commits since the last release.
 *
 * Reads commits from the firmware GitHub repo (FW_REPO_TOKEN, read-only),
 * cleans the subjects, and — if ANTHROPIC_API_KEY is present — summarizes
 * them into short release notes; otherwise returns the cleaned bullet list.
 * Returns the repo HEAD sha so the client can store it on the release and
 * diff from it next time (compare API). Never writes to GitHub.
 * ------------------------------------------------------------------ */
exports.draftFirmwareNotes = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to draft notes.");
  const ghToken = process.env.FW_REPO_TOKEN || "";
  if (!ghToken) throw new HttpsError("failed-precondition",
    "Connect GitHub first — add an FW_REPO_TOKEN repo secret (a token with read access to the firmware repo) and redeploy.");

  const { version, sinceSha } = request.data || {};
  const repo = (process.env.FW_REPO || "bherald42/safewave-band-firmware").replace(/^https?:\/\/github\.com\//, "").replace(/\.git$/, "");
  const branch = process.env.FW_BRANCH || "main";
  const ghHeaders = {
    "authorization": "Bearer " + ghToken,
    "accept": "application/vnd.github+json",
    "user-agent": "safewave-command-center",
    "x-github-api-version": "2022-11-28",
  };

  // 1) Gather commits. With a known baseline sha, use the compare API (only the
  //    new commits); otherwise fall back to the most recent commits on branch.
  let commits = [];
  let headSha = null;
  let range = "";
  try {
    if (sinceSha) {
      const cmp = await fetch(
        `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(sinceSha)}...${encodeURIComponent(branch)}`,
        { headers: ghHeaders });
      if (cmp.ok) {
        const d = await cmp.json();
        commits = (d.commits || []).map((c) => (c.commit && c.commit.message) || "");
        headSha = (d.commits && d.commits.length) ? d.commits[d.commits.length - 1].sha : sinceSha;
        range = sinceSha.slice(0, 7) + ".." + branch;
      } else if (cmp.status !== 404 && cmp.status !== 422) {
        const t = await cmp.text();
        logger.error("draftFirmwareNotes github compare", cmp.status, t.slice(0, 300));
        throw new HttpsError("internal",
          "GitHub returned " + cmp.status + " — check the token has read access to " + repo + ".");
      }
      // 404/422 = baseline sha not on this repo/branch anymore → fall through.
    }
    if (!headSha) {
      const lst = await fetch(
        `https://api.github.com/repos/${repo}/commits?sha=${encodeURIComponent(branch)}&per_page=30`,
        { headers: ghHeaders });
      if (!lst.ok) {
        const t = await lst.text();
        logger.error("draftFirmwareNotes github commits", lst.status, t.slice(0, 300));
        throw new HttpsError("internal",
          "GitHub returned " + lst.status + " — check the FW_REPO_TOKEN and that it can read " + repo + ".");
      }
      const arr = await lst.json();
      commits = (Array.isArray(arr) ? arr : []).map((c) => (c.commit && c.commit.message) || "");
      headSha = (Array.isArray(arr) && arr.length) ? arr[0].sha : null;
      range = "latest " + commits.length + " commits";
    }
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.error("draftFirmwareNotes github fetch failed", e && e.message);
    throw new HttpsError("internal", "Couldn't reach GitHub. Try again in a moment.");
  }

  // 2) Clean commit subjects: first line only, drop merges + exact dupes.
  const seen = new Set();
  const clean = [];
  commits.forEach((m) => {
    const subj = ("" + m).split("\n")[0].trim();
    if (!subj) return;
    if (/^merge (branch|pull request|remote-tracking)/i.test(subj)) return;
    const k = subj.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    clean.push(subj);
  });

  if (!clean.length) {
    return { notes: "", headSha, commitCount: 0, range, ai: false, message: "No new commits since the last release." };
  }

  const listText = clean.slice(0, 80).map((s) => "- " + s).join("\n");

  // 3) Summarize into release notes if the assistant is connected; else the list.
  const aiKey = process.env.ANTHROPIC_API_KEY || "";
  if (!aiKey) return { notes: listText, headSha, commitCount: clean.length, range, ai: false };

  try {
    const sys =
      "You write concise, factual firmware release notes for the Safewave Band — a vibration-alert wristband " +
      "for people who are Deaf or hard of hearing. You are given git commit subjects since the last release. " +
      "Produce short user-facing notes as Markdown bullets, grouped under **Fixes**, **Improvements**, and **New** " +
      "(include a group only if it has items). Merge related commits, drop internal noise (version bumps, formatting, " +
      "CI, refactors with no user effect). No preamble, no marketing language. Red is reserved for life-safety — never " +
      "imply severity with color.";
    const usr = "Firmware version: " + (version || "(unspecified)") + "\nCommit subjects since last release:\n" + listText;
    const resp = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": aiKey, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 900, system: sys, messages: [{ role: "user", content: usr }] }),
    });
    if (!resp.ok) {
      const t = await resp.text();
      logger.error("draftFirmwareNotes anthropic", resp.status, t.slice(0, 300));
      return { notes: listText, headSha, commitCount: clean.length, range, ai: false };
    }
    const data = await resp.json();
    const notes = (data && Array.isArray(data.content) ? data.content : [])
      .filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
    return { notes: notes || listText, headSha, commitCount: clean.length, range, ai: !!notes };
  } catch (e) {
    logger.error("draftFirmwareNotes summarize failed", e && e.message);
    return { notes: listText, headSha, commitCount: clean.length, range, ai: false };
  }
});

/* ------------------------------------------------------------------ *
 * SOURCE PROSPECTS — Google Places business directory
 * ------------------------------------------------------------------ */
exports.sourceProspects = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to source prospects.");
  const { query, location } = request.data || {};
  if (!query) throw new HttpsError("invalid-argument", "Give the prospector something to search for.");

  const key = process.env.PLACES_API_KEY || "";
  if (!key) {
    throw new HttpsError(
      "failed-precondition",
      "The prospector needs a Google Places API key. Add PLACES_API_KEY to functions/.env (or the deployed service) and redeploy — see BACKEND_SETUP.md."
    );
  }

  const textQuery = [query, location].filter(Boolean).join(" in ");
  let j;
  try {
    const res = await fetch("https://places.googleapis.com/v1/places:searchText", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask":
          "places.displayName,places.formattedAddress,places.nationalPhoneNumber,places.websiteUri,places.primaryTypeDisplayName",
      },
      body: JSON.stringify({ textQuery, maxResultCount: 20 }),
    });
    j = await res.json();
    if (!res.ok) {
      const msg = (j && j.error && j.error.message) || "Places API error";
      logger.error("Places API error", msg);
      throw new HttpsError("internal", "Prospect search failed: " + msg);
    }
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.error("sourceProspects fetch failed", e && e.message);
    throw new HttpsError("internal", "Could not reach the business directory — try again.");
  }

  const results = (j.places || []).map((p) => ({
    name: (p.displayName && p.displayName.text) || "",
    address: p.formattedAddress || "",
    phone: p.nationalPhoneNumber || "",
    website: p.websiteUri || "",
    category: (p.primaryTypeDisplayName && p.primaryTypeDisplayName.text) || "",
  })).filter((r) => r.name);

  return { results };
});

/* ------------------------------------------------------------------ *
 * SHOPIFY WEBHOOK — orders, fulfilment/tracking, and returns
 * ------------------------------------------------------------------ *
 * Point these Shopify webhook topics at this function's URL (same URL for all):
 *   orders/create          → new order → orders/{id} + "new order" alert to all
 *   fulfillments/create     → tracking number synced back onto the order + band
 *   fulfillments/update     → tracking updates
 *   returns/request         → a return opens in the Returns queue + alert to all
 *   returns/approve|close|cancel|decline → return status kept in sync
 * Set SHOPIFY_WEBHOOK_SECRET to the webhook signing secret so we can verify
 * each request is really from Shopify. (Function name kept as shopifyOrderWebhook
 * so an already-configured URL keeps working.)
 */
exports.shopifyOrderWebhook = onRequest({ region: REGION }, async (req, res) => {
  if (req.method !== "POST") { res.status(405).send("POST only"); return; }
  await loadShopifyKeys();
  const secret = process.env.SHOPIFY_WEBHOOK_SECRET || (SHOPIFY_FS && SHOPIFY_FS.webhookSecret) || "";
  if (!secret) { res.status(503).send("Webhook secret not configured"); return; }

  const hmac = req.get("X-Shopify-Hmac-Sha256") || "";
  const raw = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
  let ok = false;
  try {
    const digest = crypto.createHmac("sha256", secret).update(raw).digest("base64");
    const a = Buffer.from(digest), b = Buffer.from(hmac);
    ok = a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch (e) { ok = false; }
  if (!ok) { res.status(401).send("Invalid signature"); return; }

  const topic = req.get("X-Shopify-Topic") || "orders/create";
  const body = req.body || {};
  try {
    if (topic.indexOf("returns/") === 0) await handleShopifyReturn(topic, body);
    else if (topic.indexOf("fulfillments/") === 0 || topic === "orders/fulfilled") await handleShopifyFulfillment(body);
    else await handleShopifyOrder(body);
  } catch (e) {
    logger.error("shopifyWebhook " + topic + " failed", e && e.message);
    res.status(500).send("error"); return;
  }
  res.status(200).send("ok");
});

function shopShortDate(iso) { try { return new Date(iso || Date.now()).toLocaleDateString("en-US", { month: "short", day: "numeric" }); } catch (e) { return ""; } }

// Shared Shopify order → orders/{id} mapping, used by BOTH the real-time
// webhook and the pull-based sync so the two paths write identical docs.
function mapShopifyOrder(o) {
  const cust = o.customer || {}, ship = o.shipping_address || {};
  const name = [cust.first_name, cust.last_name].filter(Boolean).join(" ") || ship.name || o.email || "Customer";
  const n = o.name || ("#" + (o.order_number || o.id || ""));
  const id = String(o.id || n).replace(/[^\w-]/g, "") || String(Date.now());
  const f0 = (o.fulfillments && o.fulfillments[0]) || null;
  const rec = {
    n: n, name: name, email: o.email || "", total: Number(o.total_price || 0),
    date: shopShortDate(o.created_at),
    ful: String(o.fulfillment_status || "").toLowerCase() === "fulfilled" ? "FULFILLED" : "UNFULFILLED",
    source: "shopify",
    at: o.created_at ? new Date(o.created_at).toISOString() : new Date().toISOString(),
  };
  if (o.cancelled_at) rec.cancelled = true;
  if (o.test) rec.test = true;
  // Revenue after refunds (Shopify's current total), so refunded orders don't
  // count at full price in traction.
  rec.net = Number(o.current_total_price != null ? o.current_total_price : o.total_price) || 0;
  // Reporting breakdown (Finance → Sales): what made up the order total.
  const money = (x) => Math.round((Number(x) || 0) * 100) / 100;
  rec.subtotal = money(o.subtotal_price);
  rec.discounts = money(o.total_discounts);
  rec.shipping = money(o.total_shipping_price_set && o.total_shipping_price_set.shop_money && o.total_shipping_price_set.shop_money.amount);
  rec.tax = money(o.total_tax);
  rec.refunded = Math.max(0, money(Number(o.total_price || 0) - rec.net));
  if (o.financial_status) rec.financial = String(o.financial_status);
  // Where it ships, for a quick identifier and the Orders map: city, state or
  // country, and the spot rounded to ~1 km (never the street address).
  // Some shoppers type a street into the city box; never keep that.
  if (ship.city && !/\d|street|\bst\.|road|\bave|avenue|blvd|lane|drive/i.test(ship.city)) rec.city = String(ship.city).slice(0, 60);
  if (ship.province_code || ship.province) rec.region = String(ship.province_code || ship.province).slice(0, 40);
  if (ship.country_code || ship.country) rec.country = String(ship.country_code || ship.country).slice(0, 40);
  const lat = Number(ship.latitude), lng = Number(ship.longitude);
  if (ship.latitude != null && ship.longitude != null && isFinite(lat) && isFinite(lng) && (lat || lng)) {
    rec.lat = Math.round(lat * 100) / 100; rec.lng = Math.round(lng * 100) / 100;
  }
  rec.items = (o.line_items || []).map((li) => ({
    size: bandSizeOf(li.variant_title) || bandSizeOf(li.title) || "",
    qty: Number(li.quantity) || 0,
    title: String(li.title || "").slice(0, 80),
  })).filter((x) => x.qty > 0);
  const fl = (o.fulfillments || []).filter((f) => f.status !== "cancelled").pop();
  if (fl && fl.shipment_status) rec.shipStatus = String(fl.shipment_status).toUpperCase();
  if (f0) {
    rec.tracking = f0.tracking_number || (f0.tracking_numbers && f0.tracking_numbers[0]) || "";
    rec.trackingUrl = f0.tracking_url || (f0.tracking_urls && f0.tracking_urls[0]) || "";
    rec.carrier = f0.tracking_company || "";
  }
  return { id: id, rec: rec };
}

async function handleShopifyOrder(o) {
  const mapped = mapShopifyOrder(o);
  const id = mapped.id, rec = mapped.rec;
  rec.at = new Date().toISOString(); // real-time arrival stamp for webhook orders
  await db.collection("orders").doc(id).set(rec, { merge: true });
  await addNotification({
    to: "all", kind: "order", title: "New order " + rec.n, body: rec.name + " · $" + rec.total,
    link: "s-stock:order:" + String(rec.n || "").replace(/[^\w-]/g, ""), by: "Shopify", at: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function handleShopifyFulfillment(f) {
  const orderId = String(f.order_id || f.id || "").replace(/[^\w-]/g, "");
  if (!orderId) return;
  const first = (f.fulfillments && f.fulfillments[0]) || f;
  const track = first.tracking_number || (first.tracking_numbers && first.tracking_numbers[0]) || "";
  const trackUrl = first.tracking_url || (first.tracking_urls && first.tracking_urls[0]) || "";
  const carrier = first.tracking_company || "";
  const before = await db.collection("orders").doc(orderId).get();
  const wasOpen = before.exists && before.data().ful !== "FULFILLED";
  await db.collection("orders").doc(orderId).set({ ful: "FULFILLED", tracking: track, trackingUrl: trackUrl, carrier: carrier }, { merge: true });
  // mirror the tracking number onto our in-app fulfilment + band records
  const ord = await db.collection("orders").doc(orderId).get();
  const n = ord.exists ? ord.data().n : null;
  if (wasOpen && n) await deductShopifyShipment(orderId, n, ord.data().name).catch((e) => logger.warn("ship deduct failed", n, e && e.message));
  if (n && track) {
    const fs = await db.collection("fulfillments").doc(n).get();
    if (fs.exists) {
      await fs.ref.set({ tracking: track }, { merge: true });
      const serial = fs.data().serial;
      if (serial) await db.collection("bands").doc(serial).set({ tracking: track }, { merge: true });
    }
  }
}

async function handleShopifyReturn(topic, body) {
  const r = body.return || body;
  const orderId = String(r.order_id || "").replace(/[^\w-]/g, "");
  const rmaId = "RMA-SH-" + String(r.id || Date.now()).slice(-8);
  const status = topic === "returns/approve" ? "label-issued"
    : topic === "returns/close" ? "restocked"
    : (topic === "returns/cancel" || topic === "returns/decline") ? "cancelled"
    : "requested";
  let n = null, serial = "", size = "", customer = "";
  if (orderId) {
    const ord = await db.collection("orders").doc(orderId).get();
    if (ord.exists) {
      n = ord.data().n; customer = ord.data().name || "";
      if (n) { const fs = await db.collection("fulfillments").doc(n).get(); if (fs.exists) { serial = fs.data().serial || ""; size = fs.data().size || ""; } }
    }
  }
  const existing = await db.collection("returns").doc(rmaId).get();
  const rec = { id: rmaId, order: n || ("#" + (r.order_id || "")), serial: serial, size: size, customer: customer, status: status, source: "shopify", at: (existing.exists && existing.data().at) || new Date().toISOString(), updatedAt: new Date().toISOString() };
  await db.collection("returns").doc(rmaId).set(rec, { merge: true });
  if (!existing.exists && status === "requested") {
    await addNotification({
      to: "all", title: "Return requested · " + rec.order, body: (customer || "") + (serial ? " · band " + serial : ""),
      link: "s-stock:returns:" + String(rmaId).replace(/[^\w-]/g, ""), by: "Shopify", at: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
}

/* ------------------------------------------------------------------ *
 * SHOPIFY PULL SYNC  →  keep orders/ in step with Shopify without a webhook
 *
 * Webhooks only push new events and can be dropped, so the Command Center
 * can silently fall behind. This reads the Shopify Admin API directly to
 * backfill order history and self-heal past any missed delivery. Needs two
 * secrets (injected into functions/.env at deploy, never committed):
 *   SHOPIFY_STORE_DOMAIN   e.g. safewavetech.myshopify.com
 *   SHOPIFY_ADMIN_TOKEN    an Admin API access token with read_orders, OR
 *   SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET  from a Dev Dashboard app
 * Without them the callable returns a clear "connect Shopify" message and
 * the scheduled job no-ops, so nothing breaks before they're set.
 * ------------------------------------------------------------------ */
const SHOPIFY_API_VERSION = "2026-10";

// Two ways to authenticate, whichever the secrets provide:
//  - SHOPIFY_ADMIN_TOKEN: a non-expiring token from an older admin-created
//    custom app ("shpat_…").
//  - SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET: an app made in Shopify's Dev
//    Dashboard (the only kind Shopify lets you create now). We trade them for
//    a 24-hour token with the client-credentials grant and cache it.
/* Shopify keys come from repo secrets (functions/.env) OR — so a super admin
   can connect the store from inside the Command Center without touching
   GitHub — from server_keys/shopify, a server-only doc (rules deny every
   client). loadShopifyKeys() refreshes the Firestore copy at most once a
   minute; every Shopify entry point awaits it before using shopifyCreds(). */
let SHOPIFY_FS = null, SHOPIFY_FS_AT = 0;
async function loadShopifyKeys(force) {
  if (process.env.SHOPIFY_STORE_DOMAIN) return;
  if (!force && Date.now() - SHOPIFY_FS_AT < 60e3) return;
  try { const k = await db.collection("server_keys").doc("shopify").get(); SHOPIFY_FS = k.exists ? k.data() : null; } catch (e) { /* keep last */ }
  SHOPIFY_FS_AT = Date.now();
}
function shopifyCreds() {
  const fs = (!process.env.SHOPIFY_STORE_DOMAIN && SHOPIFY_FS) || {};
  const domain = (process.env.SHOPIFY_STORE_DOMAIN || fs.domain || "").replace(/^https?:\/\//, "").replace(/\/+$/, "");
  const token = process.env.SHOPIFY_ADMIN_TOKEN || fs.token || "";
  const clientId = process.env.SHOPIFY_CLIENT_ID || fs.clientId || "";
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET || fs.clientSecret || "";
  return { domain: domain, token: token, clientId: clientId, clientSecret: clientSecret,
    ok: !!(domain && (token || (clientId && clientSecret))) };
}

let shopifyTokenCache = { token: "", exp: 0 };
async function shopifyToken() {
  const c = shopifyCreds();
  if (!c.ok) throw new Error("Shopify Admin API not configured");
  if (c.token) return c.token;
  if (shopifyTokenCache.token && Date.now() < shopifyTokenCache.exp) return shopifyTokenCache.token;
  const r = await fetch("https://" + c.domain + "/admin/oauth/access_token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: c.clientId, client_secret: c.clientSecret }).toString(),
  });
  if (!r.ok) throw new Error("Shopify token exchange " + r.status + " — check the app is installed on the store");
  const d = await r.json();
  shopifyTokenCache = { token: d.access_token, exp: Date.now() + Math.max(60, (Number(d.expires_in) || 86399) - 300) * 1000 };
  return shopifyTokenCache.token;
}

// Fetch one page of orders; returns { orders, next } where next is the
// cursor URL from Shopify's Link header (null when there are no more pages).
async function fetchShopifyOrdersPage(pageUrl) {
  const c = shopifyCreds();
  const token = await shopifyToken();
  const url = pageUrl || ("https://" + c.domain + "/admin/api/" + SHOPIFY_API_VERSION +
    "/orders.json?status=any&limit=250");
  const r = await fetch(url, { headers: { "X-Shopify-Access-Token": token, "content-type": "application/json" } });
  if (!r.ok) throw new Error("Shopify API " + r.status + " " + r.statusText);
  const data = await r.json();
  let next = null;
  const link = r.headers.get("link") || "";
  const m = link.match(/<([^>]+)>;\s*rel="next"/);
  if (m) next = m[1];
  return { orders: data.orders || [], next: next };
}

// Pull orders and upsert into orders/{id}. backfill:true walks every page
// (history); backfill:false pulls just the most-recent page (cheap reconcile).
async function pullShopifyOrders(opts) {
  opts = opts || {};
  const maxPages = opts.backfill ? 40 : 1; // 40 * 250 = 10k-order ceiling
  let page = null, pages = 0;
  const items = [], recent = {};
  do {
    const res = await fetchShopifyOrdersPage(page);
    res.orders.forEach((o) => { const m = mapShopifyOrder(o); items.push(m); if (o.created_at && Date.now() - new Date(o.created_at).getTime() < 2 * 864e5) recent[m.id] = 1; });
    page = res.next;
    pages++;
  } while (page && pages < maxPages);
  // Orders Shopify now shows shipped that the Command Center still had open
  // (shipped in Shopify itself): their bands come off Covington below.
  const shipped = [];
  const done = items.filter((it) => it.rec.ful === "FULFILLED");
  for (let i = 0; i < done.length; i += 100) {
    const snaps = await db.getAll(...done.slice(i, i + 100).map((it) => db.collection("orders").doc(it.id)));
    snaps.forEach((sn, j) => {
      const it = done[i + j];
      if (sn.exists ? sn.data().ful !== "FULFILLED" : (!opts.backfill && recent[it.id])) shipped.push(it);
    });
  }
  // Commit in batches (Firestore caps a batch at 500 writes).
  for (let i = 0; i < items.length; i += 400) {
    const batch = db.batch();
    items.slice(i, i + 400).forEach((it) => batch.set(db.collection("orders").doc(it.id), it.rec, { merge: true }));
    await batch.commit();
  }
  for (const it of shipped) {
    await deductShopifyShipment(it.id, it.rec.n, it.rec.name).catch((e) => logger.warn("ship deduct failed", it.rec.n, e && e.message));
  }
  // Which permissions the store granted the app: without read_all_orders
  // Shopify only shares the last 60 days of orders; without write_inventory
  // stock can't be sent to Shopify. The app shows what's missing.
  let scopes = null;
  try { const sc = await shopifyGql("{ currentAppInstallation { accessScopes { handle } } }"); scopes = ((sc.currentAppInstallation && sc.currentAppInstallation.accessScopes) || []).map((x) => x.handle); } catch (e) { /* keep last */ }
  const meta = { lastSyncAt: new Date().toISOString(), lastSyncCount: items.length, lastSyncBy: opts.by || "system" };
  if (scopes) meta.scopes = scopes;
  if (opts.backfill) meta.backfillAt = meta.lastSyncAt;
  await db.collection("settings").doc("shopify").set(meta, { merge: true });
  return items.length;
}

// Where shipped orders are now: Shopify follows the carrier (in transit, out
// for delivery, delivered, a failed attempt) and estimates the delivery day.
// Refreshes every shipped order from the last 60 days that hasn't been
// delivered yet, so the Orders screen can tell "on the way" from "delivered".
async function refreshShipments() {
  const since = new Date(Date.now() - 60 * 864e5).toISOString();
  const qs = await db.collection("orders").where("ful", "==", "FULFILLED").get();
  const todo = qs.docs.filter((d) => { const o = d.data(); return /^\d+$/.test(d.id) && (o.at || "") >= since && !(o.ship && o.ship.status === "DELIVERED"); });
  let n = 0;
  for (let i = 0; i < todo.length; i += 50) {
    const chunk = todo.slice(i, i + 50);
    const d = await shopifyGql("query($ids: [ID!]!) { nodes(ids: $ids) { ... on Order { id fulfillments(first: 5) { status displayStatus deliveredAt inTransitAt estimatedDeliveryAt } } } }",
      { ids: chunk.map((x) => "gid://shopify/Order/" + x.id) });
    const batch = db.batch();
    (d.nodes || []).forEach((nd) => {
      if (!nd || !nd.id) return;
      const f = (nd.fulfillments || []).filter((x) => x.status !== "CANCELLED").pop();
      if (!f) return;
      const ship = { status: f.displayStatus || "", deliveredAt: f.deliveredAt || null, inTransitAt: f.inTransitAt || null, eta: f.estimatedDeliveryAt || null, at: new Date().toISOString() };
      batch.set(db.collection("orders").doc(String(nd.id).split("/").pop()), { ship }, { merge: true });
      n++;
    });
    await batch.commit();
  }
  return n;
}

// Sales velocity per band size from the Shopify orders we hold: units sold in
// each of the last 12 weeks (rolling 7-day windows ending now), the 4- and
// 12-week weekly averages, and the burn rate the forecast plans with (60% the
// last 4 weeks, 40% the last 12 — recent demand counts most, one odd week
// doesn't swing it). Cancelled and refunded orders don't count.
async function computeSalesVelocity() {
  const WEEKS = 12, WK = 7 * 864e5, now = Date.now();
  const qs = await db.collection("orders").where("at", ">=", new Date(now - WEEKS * WK).toISOString()).get();
  const weekly = { S: Array(WEEKS).fill(0), M: Array(WEEKS).fill(0), L: Array(WEEKS).fill(0) };
  let orders = 0, noItems = 0;
  qs.forEach((d) => {
    const o = d.data();
    if (o.source !== "shopify" || o.cancelled || /refunded|voided/i.test(o.financial || "")) return;
    const ago = Math.floor((now - Date.parse(o.at)) / WK);
    if (!(ago >= 0 && ago < WEEKS)) return;
    const its = (o.items || []).filter((i) => weekly[i.size]);
    if (!its.length) { noItems++; return; }
    orders++;
    its.forEach((i) => { weekly[i.size][WEEKS - 1 - ago] += Number(i.qty) || 0; });
  });
  const avg = (a, from, to) => a.slice(from, to).reduce((x, y) => x + y, 0) / (to - from);
  const r2 = (x) => Math.round(x * 100) / 100;
  const per = {};
  ["S", "M", "L"].forEach((z) => {
    const r4 = avg(weekly[z], WEEKS - 4, WEEKS), r12 = avg(weekly[z], 0, WEEKS), prev4 = avg(weekly[z], WEEKS - 8, WEEKS - 4);
    per[z] = { r4: r2(r4), r12: r2(r12), prev4: r2(prev4), burn: r2(0.6 * r4 + 0.4 * r12) };
  });
  const velocity = { weeks: WEEKS, weekly, per, orders, noItems, at: new Date().toISOString() };
  await db.collection("settings").doc("shopify").set({ velocity }, { merge: true });
  return velocity;
}

// Callable: "Sync now" / "Backfill history" from the Stock screen.

async function requireSuper(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const me = await db.collection("users").doc(request.auth.uid).get();
  if (!(me.exists && me.data().role === "superadmin")) throw new HttpsError("permission-denied", "Super admin only.");
  return (request.auth.token && request.auth.token.email) || request.auth.uid;
}
// Connect the Shopify store from inside the Command Center. Tests the keys
// against the store first; only working keys are saved (server_keys/shopify,
// never readable by any client). Then pulls order history and stock.
exports.saveShopifyConnection = onCall({ region: REGION, timeoutSeconds: 300 }, async (request) => {
  const by = await requireSuper(request);
  const d = request.data || {};
  let domain = String(d.domain || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  if (domain && !/\./.test(domain)) domain += ".myshopify.com";
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) throw new HttpsError("invalid-argument", "Use the store's .myshopify.com address (e.g. safewavetech.myshopify.com).");
  const cand = { domain, token: String(d.token || "").trim(), clientId: String(d.clientId || "").trim(), clientSecret: String(d.clientSecret || "").trim(), webhookSecret: String(d.webhookSecret || "").trim() };
  if (!cand.token && !(cand.clientId && cand.clientSecret)) throw new HttpsError("invalid-argument", "Paste the Admin API access token, or the Client ID and Client secret.");
  if (process.env.SHOPIFY_STORE_DOMAIN) throw new HttpsError("failed-precondition", "Shopify is already connected through repo secrets.");
  const prev = SHOPIFY_FS;
  SHOPIFY_FS = cand; SHOPIFY_FS_AT = Date.now(); shopifyTokenCache = { token: "", exp: 0 };
  let shopName = "";
  try { const r = await shopifyGql("{ shop { name myshopifyDomain } }"); shopName = (r.shop && r.shop.name) || ""; }
  catch (e) { SHOPIFY_FS = prev; shopifyTokenCache = { token: "", exp: 0 }; throw new HttpsError("failed-precondition", "Shopify didn't accept those keys — " + ((e && e.message) || "check them and that the app is installed")); }
  await db.collection("server_keys").doc("shopify").set(Object.assign({}, cand, { savedBy: by, savedAt: new Date().toISOString() }));
  await db.collection("settings").doc("shopify").set({ connected: true, domain, shopName, connectedAt: new Date().toISOString(), connectedBy: by, webhook: !!cand.webhookSecret }, { merge: true });
  let synced = 0, stock = true;
  try { synced = await pullShopifyOrders({ backfill: true, by: by }); await computeSalesVelocity(); } catch (e) { logger.warn("first sync failed", e && e.message); }
  try { await pullShopifyStock(); } catch (e) { stock = false; logger.warn("first stock pull failed", e && e.message); }
  return { ok: true, shopName, synced, stock };
});
exports.disconnectShopify = onCall({ region: REGION }, async (request) => {
  await requireSuper(request);
  await db.collection("server_keys").doc("shopify").delete().catch(() => {});
  await db.collection("settings").doc("shopify").set({ connected: false, disconnectedAt: new Date().toISOString() }, { merge: true });
  SHOPIFY_FS = null; SHOPIFY_FS_AT = Date.now(); shopifyTokenCache = { token: "", exp: 0 };
  return { ok: true };
});

/* ------------------------------------------------------------------ *
 * SALES@ INBOX → TICKETS
 * Every 15 minutes (with the Shopify sync) the shared sales@ mailbox is read
 * over IMAP — read-only: messages are never moved, deleted or marked read.
 *  - Customer questions become Email tickets (with a first diagnosis + draft
 *    reply); a reply on the same thread lands on the same ticket and reopens it.
 *  - The website's contact form (sent by Shopify) is treated as the customer
 *    who filled it in.
 *  - Shopify order notifications raise a "new order" alert while the Shopify
 *    API isn't connected (once it is, the order sync covers them).
 *  - Newsletters, auto-replies, bounces and the team's own mail are skipped.
 * Credentials live in server_keys/inbox (server-only); replies to email
 * tickets go out from sales@ over the same account's SMTP.
 * ------------------------------------------------------------------ */
async function inboxCreds() { const s = await db.collection("server_keys").doc("inbox").get(); return s.exists ? s.data() : null; }
function imapClient(c) {
  const { ImapFlow } = require("imapflow");
  return new ImapFlow({ host: c.imapHost, port: Number(c.imapPort) || 993, secure: Number(c.imapPort || 993) === 993, auth: { user: c.email, pass: c.pass }, logger: false });
}
exports.saveInboxConnection = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  const by = await requireSuper(request);
  const d = request.data || {};
  const c = { email: String(d.email || "").trim().toLowerCase(), pass: String(d.pass || ""), imapHost: String(d.imapHost || "imap.ionos.com").trim(), imapPort: Number(d.imapPort) || 993, smtpHost: String(d.smtpHost || "smtp.ionos.com").trim(), smtpPort: Number(d.smtpPort) || 587 };
  if (!/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(c.email) || !c.pass) throw new HttpsError("invalid-argument", "Enter the mailbox address and its password.");
  const client = imapClient(c);
  try { await client.connect(); await client.mailboxOpen("INBOX", { readOnly: true }); await client.logout(); }
  catch (e) { try { await client.logout(); } catch (x) { /* closed */ } throw new HttpsError("failed-precondition", "Couldn't sign in to the mailbox — check the address, password and server (" + ((e && (e.responseText || e.message)) || "login failed") + ")"); }
  await db.collection("server_keys").doc("inbox").set(Object.assign({}, c, { savedBy: by, savedAt: new Date().toISOString() }));
  await db.collection("server_keys").doc("inbox_state").delete().catch(() => {});
  await db.collection("settings").doc("inbox").set({ connected: true, email: c.email, connectedAt: new Date().toISOString(), connectedBy: by }, { merge: true });
  const r = await pollInbox().catch((e) => { logger.warn("first inbox poll", e && e.message); return { tickets: 0, replies: 0 }; });
  return { ok: true, email: c.email, tickets: r.tickets || 0, replies: r.replies || 0 };
});
exports.disconnectInbox = onCall({ region: REGION }, async (request) => {
  await requireSuper(request);
  await db.collection("server_keys").doc("inbox").delete().catch(() => {});
  await db.collection("settings").doc("inbox").set({ connected: false, disconnectedAt: new Date().toISOString() }, { merge: true });
  return { ok: true };
});
exports.pollInboxNow = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  return await pollInbox();
});
function cleanEmailBody(t) {
  let s = String(t || "").replace(/\r/g, "");
  const cut = s.search(/^\s*(On .{4,200}wrote:|-{2,}\s*Original Message\s*-{2,}|From: .+\nSent: |_{8,})/im);
  if (cut > 20) s = s.slice(0, cut);
  s = s.split("\n").filter((l) => !/^\s*>/.test(l)).join("\n").replace(/\n{3,}/g, "\n\n").trim();
  return s.slice(0, 5000);
}
const normSubject = (s) => String(s || "").replace(/\[[A-Z]{2,4}-[A-Z0-9]{4,12}\]/g, "").replace(/^\s*((re|fw|fwd|aw|sv)\s*:\s*)+/i, "").replace(/\s+/g, " ").trim().toLowerCase();
async function handleInboundEmail(p, inboxAddr) {
  const hdr = (k) => { const v = p.headers && p.headers.get(k); return v ? String(typeof v === "object" ? (v.value || v.text || JSON.stringify(v)) : v) : ""; };
  const from = (p.from && p.from.value && p.from.value[0]) || {};
  let addr = String(from.address || "").toLowerCase(), name = String(from.name || "").trim();
  const subject = String(p.subject || "").trim();
  const body = cleanEmailBody(p.text || (p.html ? String(p.html).replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/[ \t]+/g, " ") : ""));
  const msgId = String(p.messageId || "") || crypto.createHash("sha1").update(addr + subject + String(p.date)).digest("hex");
  const seenRef = db.collection("inbox_seen").doc(crypto.createHash("sha1").update(msgId).digest("hex").slice(0, 32));
  if ((await seenRef.get()).exists) return null;
  await seenRef.set({ at: Date.now() });
  const isShopify = /@shopify\.com$/.test(addr) || /shopify/i.test(hdr("x-mailer") + hdr("x-shopify-shop-domain"));
  // Shopify order notification → alert while the Shopify API isn't connected.
  const om = subject.match(/order\s*#?\s*(\d{3,7})\s+placed by\s+(.+)$/i);
  if (om) {
    await loadShopifyKeys();
    if (!shopifyCreds().ok) await addNotification({ to: "all", kind: "order", title: "New Shopify order #" + om[1], body: om[2].trim().slice(0, 60) + " — check Shopify → Orders", link: "s-stock:order:" + om[1], by: "sales@ inbox", at: admin.firestore.FieldValue.serverTimestamp() });
    return "order";
  }
  // Website contact form (sent by Shopify on the customer's behalf).
  if (isShopify) {
    const rt = (p.replyTo && p.replyTo.value && p.replyTo.value[0]) || null;
    if (!rt || !/customer message|contact/i.test(subject)) return "skip";
    addr = String(rt.address || "").toLowerCase(); name = String(rt.name || "").trim() || (body.match(/^\s*Name:\s*(.+)$/im) || [])[1] || "";
  }
  if (!addr || addr === inboxAddr || /@safewavetech\.com$/.test(addr)) return "skip";
  if (/^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce)/.test(addr)) return "skip";
  if (/auto-(replied|generated)/i.test(hdr("auto-submitted")) || /bulk|list|junk/i.test(hdr("precedence")) || (p.headers && p.headers.get && p.headers.get("list")) || hdr("list-unsubscribe") || hdr("list-id")) return "skip";
  if (/^(auto(matic)? ?reply|out of (the )?office|undeliverable|delivery status)/i.test(subject)) return "skip";
  const text = body || subject;
  if (!text) return "skip";
  const nowIso = new Date().toISOString();
  // Same thread? Ticket id in the subject, or same sender + same subject within 30 days.
  const idm = subject.match(/\[((?:EM|TK|APP|AUTO)-[A-Z0-9]{4,12})\]/);
  let ref = null;
  if (idm) { const s = await db.collection("tickets").doc(idm[1]).get(); if (s.exists) ref = s.ref; }
  if (!ref) {
    const q = await db.collection("tickets").where("email", "==", addr).limit(30).get();
    const ns = normSubject(subject);
    const hit = q.docs.find((x) => { const t = x.data(); return t.channel === "Email" && normSubject(t.title) === ns && Date.now() - Date.parse(t.lastCustomerAt || t.created) < 30 * 864e5; });
    if (hit) ref = hit.ref;
  }
  if (ref) {
    const t = (await ref.get()).data() || {};
    await ref.set({ replies: (t.replies || []).concat([{ by: name || addr, text: text.slice(0, 5000), at: nowIso, via: "customer-email" }]), status: "open", lastCustomerAt: nowIso, lastMessageId: msgId }, { merge: true });
    await addNotification({ to: "all", title: "Reply from " + (name || addr), body: subject.slice(0, 80), link: "s-support:" + ref.id, by: "sales@ inbox", at: admin.firestore.FieldValue.serverTimestamp() });
    return "reply";
  }
  const id = "EM-" + crypto.createHash("sha1").update(msgId).digest("hex").slice(0, 10).toUpperCase();
  const firstLine = (subject || text.split("\n")[0] || "Email").trim();
  const safety = SAFETY_WORDS.test(subject + " " + text);
  const t = {
    id, title: firstLine.length > 90 ? firstLine.slice(0, 87) + "…" : firstLine,
    customer: name || addr, email: addr, channel: "Email", product: "General",
    sev: safety ? "safety" : "medium", desc: text, assignee: "", due: "", status: "open",
    created: (p.date ? new Date(p.date) : new Date()).toISOString(), lastCustomerAt: nowIso,
    by: isShopify ? "Website contact form" : "sales@ inbox",
    source: { collection: "email", messageId: msgId, mailbox: inboxAddr },
  };
  const ref2 = db.collection("tickets").doc(id);
  await ref2.set(t);
  try { await ref2.set({ diagnosis: await diagnoseTicket(t, []) }, { merge: true }); } catch (e) { /* optional */ }
  await addNotification({ to: "all", title: (safety ? "⚠ Safety email: " : "New email: ") + t.title, body: t.customer, link: "s-support:" + id, by: "sales@ inbox", at: admin.firestore.FieldValue.serverTimestamp() });
  return "ticket";
}
async function pollInbox() {
  const c = await inboxCreds();
  if (!c) return { skipped: "not connected" };
  const { simpleParser } = require("mailparser");
  const stRef = db.collection("server_keys").doc("inbox_state");
  const st = (await stRef.get()).data() || {};
  const client = imapClient(c);
  const out = { tickets: 0, replies: 0, orders: 0, skipped: 0 };
  await client.connect();
  let lock = null;
  try {
    lock = await client.getMailboxLock("INBOX");
    const box = client.mailbox;
    const sameBox = st.uidValidity && String(st.uidValidity) === String(box.uidValidity);
    let uids = sameBox && st.lastUid
      ? (await client.search({ uid: (Number(st.lastUid) + 1) + ":*" }, { uid: true })).filter((u) => u > Number(st.lastUid))
      : await client.search({ since: new Date(Date.now() - 3 * 864e5) }, { uid: true });
    uids = (uids || []).sort((a, b) => a - b).slice(0, 40);
    let maxUid = Number(st.lastUid) || 0;
    for (const uid of uids) {
      try {
        const m = await client.fetchOne(String(uid), { source: true, flags: true }, { uid: true });
        const wasSeen = m && m.flags && m.flags.has && m.flags.has("\\Seen");
        if (m && !wasSeen) { try { await client.messageFlagsRemove(String(uid), ["\\Seen"], { uid: true }); } catch (e) { /* read-only is fine */ } }
        const r = m && m.source ? await handleInboundEmail(await simpleParser(m.source), c.email) : null;
        if (r === "ticket") out.tickets++; else if (r === "reply") out.replies++; else if (r === "order") out.orders++; else out.skipped++;
      } catch (e) { logger.warn("inbox message " + uid, e && e.message); }
      if (uid > maxUid) maxUid = uid;
    }
    if (!uids.length && !st.lastUid) maxUid = Math.max(0, (Number(box.uidNext) || 1) - 1);
    await stRef.set({ lastUid: maxUid, uidValidity: String(box.uidValidity), lastPollAt: new Date().toISOString(), lastCounts: out });
    await db.collection("settings").doc("inbox").set({ lastPollAt: new Date().toISOString(), lastCounts: out }, { merge: true });
  } finally {
    if (lock) lock.release();
    try { await client.logout(); } catch (e) { /* closed */ }
  }
  return out;
}

/* Packing slip (shipping brief, phase 1): a branded slip drawn from the order
 * as Shopify has it right now — ship-to address, items, sizes, quantities.
 * The street address is fetched for the PDF only and never stored here
 * (orders/ keeps city/state only). No prices or internal QA on the slip. */
exports.packingSlip = onCall({ region: REGION, timeoutSeconds: 60, memory: "512MiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  // Jared can fulfil orders, which includes printing the packing slip for the box.
  const n = String((request.data || {}).n || "").trim();
  if (!/^#?\d{3,10}$/.test(n)) throw new HttpsError("invalid-argument", "Which order?");
  const num = n.startsWith("#") ? n : "#" + n;
  const qs = await db.collection("orders").where("n", "==", num).limit(1).get();
  if (qs.empty) throw new HttpsError("not-found", "That order isn't synced yet.");
  await loadShopifyKeys();
  if (!shopifyCreds().ok) throw new HttpsError("failed-precondition", "Shopify isn't connected.");
  const c = shopifyCreds(), token = await shopifyToken();
  const r = await fetch("https://" + c.domain + "/admin/api/" + SHOPIFY_API_VERSION + "/orders/" + encodeURIComponent(qs.docs[0].id) + ".json?fields=name,created_at,shipping_address,line_items,shipping_lines,note",
    { headers: { "X-Shopify-Access-Token": token } });
  if (!r.ok) throw new HttpsError("unavailable", "Shopify didn't return the order (" + r.status + ").");
  const o = ((await r.json()) || {}).order || {};
  const pdf = await renderPackingSlip(o);
  return { name: (o.name || num).replace("#", ""), pdf: pdf.toString("base64") };
});
function renderPackingSlip(o) {
  const PDFDocument = require("pdfkit");
  const WAVE = "#0a8fa6", INK = "#14212b", MUTED = "#5b6b78", LINE = "#dfe6ea", SOFT = "#f3f7f9";
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", margin: 50, info: { Title: "Packing slip " + (o.name || ""), Author: "Safewave Technology" } });
    const out = []; doc.on("data", (x) => out.push(x)); doc.on("end", () => resolve(Buffer.concat(out))); doc.on("error", reject);
    const L = 50, R = doc.page.width - 50, W = R - L;
    const logo = invLogoBuffer({});
    if (logo) { try { doc.image(logo, L, 44, { fit: [170, 54] }); } catch (e) { doc.fillColor(WAVE).font("Helvetica-Bold").fontSize(20).text("Safewave", L, 50); } }
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(24).text("PACKING SLIP", L + W / 2, 50, { width: W / 2, align: "right" });
    doc.font("Helvetica").fontSize(10).fillColor(MUTED).text("Order " + (o.name || "") + "\n" + (o.created_at ? new Date(o.created_at).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" }) : ""), L + W / 2, 82, { width: W / 2, align: "right" });
    let y = 132;
    const a = o.shipping_address || {};
    doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text("SHIP TO", L, y, { characterSpacing: 0.8 });
    const lines = [a.name, a.company, a.address1, a.address2, [a.city, a.province_code, a.zip].filter(Boolean).join(", ").replace(/, (\S+)$/, " $1"), a.country_code && a.country_code !== "US" ? a.country : ""].map((x) => (x || "").trim()).filter(Boolean);
    doc.font("Helvetica").fontSize(11).fillColor(INK).text(lines.join("\n") || "—", L, y + 13, { width: W / 2, lineGap: 2 });
    const sl = (o.shipping_lines || [])[0];
    if (sl && sl.title) { doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text("SHIPPING", L + W / 2, y, { width: W / 2, align: "right", characterSpacing: 0.8 }); doc.font("Helvetica").fontSize(11).fillColor(INK).text(sl.title, L + W / 2, y + 13, { width: W / 2, align: "right" }); }
    y = Math.max(doc.y, y + 60) + 26;
    doc.rect(L, y, W, 22).fill(SOFT);
    doc.fillColor(MUTED).font("Helvetica-Bold").fontSize(8.5);
    doc.text("ITEM", L + 8, y + 7, { width: W * 0.5, characterSpacing: 0.6 });
    doc.text("SIZE", L + W * 0.55, y + 7, { width: W * 0.15, characterSpacing: 0.6 });
    doc.text("SKU", L + W * 0.7, y + 7, { width: W * 0.18, characterSpacing: 0.6 });
    doc.text("QTY", L + W * 0.88, y + 7, { width: W * 0.12 - 8, align: "right", characterSpacing: 0.6 });
    y += 30;
    let units = 0;
    (o.line_items || []).filter((li) => (Number(li.quantity) || 0) > 0).forEach((li) => {
      const qty = Number(li.quantity) || 0; units += qty;
      doc.fillColor(INK).font("Helvetica").fontSize(10.5).text(li.title || "Item", L + 8, y, { width: W * 0.5 - 8 });
      const h = doc.y - y;
      doc.text(li.variant_title || "—", L + W * 0.55, y, { width: W * 0.15 });
      doc.fillColor(MUTED).fontSize(9.5).text(li.sku || "—", L + W * 0.7, y + 1, { width: W * 0.18 });
      doc.fillColor(INK).font("Helvetica-Bold").fontSize(10.5).text(String(qty), L + W * 0.88, y, { width: W * 0.12 - 8, align: "right" });
      y += Math.max(h, 14) + 10;
      doc.moveTo(L, y - 5).lineTo(R, y - 5).strokeColor(LINE).lineWidth(0.7).stroke();
    });
    doc.fillColor(MUTED).font("Helvetica").fontSize(9.5).text(units + " item" + (units === 1 ? "" : "s") + " in this package", L, y + 4, { width: W, align: "right" });
    y += 40;
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(12).text("Thank you for choosing Safewave.", L, y, { width: W });
    doc.font("Helvetica").fontSize(10).fillColor(MUTED).text("Charge your band fully before first use, then pair it in the Safewave app. Questions or a return? Write to sales@safewavetech.com or visit safewavetech.com.", L, doc.y + 4, { width: W, lineGap: 2 });
    doc.moveTo(L, doc.page.height - 70).lineTo(R, doc.page.height - 70).strokeColor(WAVE).lineWidth(1.5).stroke();
    doc.fillColor(MUTED).fontSize(8.5).text("Safewave Technology · vibration alerts for the Deaf & hard-of-hearing · safewavetech.com", L, doc.page.height - 60, { width: W, align: "center" });
    doc.end();
  });
}

exports.syncShopifyOrders = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to sync orders.");
  await loadShopifyKeys();
  if (!shopifyCreds().ok) {
    throw new HttpsError("failed-precondition",
      "Shopify isn't connected yet — a super admin connects it from Stock → Connect Shopify.");
  }
  try {
    const by = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const synced = await pullShopifyOrders({ backfill: !!(request.data && request.data.backfill), by: by });
    await refreshShipments().catch((e) => logger.warn("shipment refresh skipped", e && e.message));
    await computeSalesVelocity().catch((e) => logger.warn("velocity skipped", e && e.message));
    try { await pullShopifyStock(); } catch (e) { logger.warn("Shopify stock mirror skipped", e && e.message); }
    const s = await db.collection("settings").doc("shopify").get();
    return { synced: synced, lastSyncAt: (s.exists && s.data().lastSyncAt) || null };
  } catch (e) {
    logger.error("syncShopifyOrders failed", e && e.message);
    throw new HttpsError("internal", "Sync failed — " + ((e && e.message) || "check the Shopify token"));
  }
});

// Scheduled reconcile: pulls the most-recent page every 15 minutes so new
// orders and fulfilment/tracking changes land even if a webhook was missed.
exports.scheduledShopifySync = onSchedule({ schedule: "every 15 minutes", region: REGION }, async () => {
  await sweepPush().catch((e) => logger.warn("push sweep failed", e && e.message)); // alerts that missed their instant push
  await pollInbox().catch((e) => logger.warn("inbox poll failed", e && e.message)); // sales@ email → tickets
  await loadShopifyKeys();
  if (!shopifyCreds().ok) { logger.info("scheduledShopifySync skipped — Shopify not configured"); return; }
  try {
    const n = await pullShopifyOrders({ backfill: false, by: "schedule" });
    logger.info("scheduledShopifySync upserted " + n + " orders");
    await refreshShipments().catch((e) => logger.warn("shipment refresh skipped", e && e.message));
    await computeSalesVelocity().catch((e) => logger.warn("velocity skipped", e && e.message));
  } catch (e) {
    logger.error("scheduledShopifySync failed", e && e.message);
  }
  // Stock mirror is separate so a token without inventory scopes can't
  // break order sync.
  try { await pullShopifyStock(); } catch (e) { logger.warn("Shopify stock mirror skipped", e && e.message); }
});

/* ------------------------------------------------------------------ *
 * SHOPIFY WRITE-BACK — the Command Center is where bands actually get
 * packed, so it tells Shopify when an order ships (tracking number +
 * customer email from Shopify) and mirrors what Shopify thinks is in
 * stock at the shipping location, so an oversold size surfaces on Today.
 * Uses the GraphQL Admin API. App scopes needed on top of read_orders:
 *   read/write_merchant_managed_fulfillment_orders  (mark shipped)
 *   read_products, read_inventory, read_locations    (stock mirror)
 * Optional SHOPIFY_LOCATION_ID pins the shipping location; otherwise the
 * location named like "Office"/"Covington" (or the first active) is used.
 * ------------------------------------------------------------------ */
const SHOPIFY_GQL_VERSION = "2026-10";
async function shopifyGql(query, variables) {
  const c = shopifyCreds();
  const token = await shopifyToken();
  const r = await fetch("https://" + c.domain + "/admin/api/" + SHOPIFY_GQL_VERSION + "/graphql.json", {
    method: "POST",
    headers: { "X-Shopify-Access-Token": token, "content-type": "application/json" },
    body: JSON.stringify({ query: query, variables: variables || {} }),
  });
  const text = await r.text();
  let d = {};
  try { d = text ? JSON.parse(text) : {}; } catch (e) { d = {}; }
  if (!r.ok || (d.errors && d.errors.length)) {
    const msg = d.errors ? (typeof d.errors === "string" ? d.errors : (d.errors[0] && d.errors[0].message) || JSON.stringify(d.errors)) : r.statusText;
    const e = new Error("Shopify " + r.status + " " + msg);
    e.status = r.status;
    if (/access denied|scope/i.test(msg)) e.status = 403;
    throw e;
  }
  return d.data || {};
}
function userErr(payload) {
  const ue = payload && payload.userErrors;
  return ue && ue.length ? ue.map((u) => u.message).join("; ") : "";
}

// USPS / DHL are what Safewave ships with; anything else is left for
// Shopify to auto-detect from the number.
function guessCarrier(num) {
  const n = String(num || "").replace(/\s+/g, "").toUpperCase();
  if (!n) return "";
  if (/^\d{10}$/.test(n) || /^JD\d{18}$/.test(n)) return "DHL Express";
  if (/^(94|93|92|95|91)\d{18,20}$/.test(n) || /^\d{20,22}$/.test(n) || /^[A-Z]{2}\d{9}US$/.test(n)) return "USPS";
  if (/^1Z[0-9A-Z]{16}$/.test(n)) return "UPS";
  return "";
}

async function shopifyShipLocationId() {
  if (process.env.SHOPIFY_LOCATION_ID) {
    const v = String(process.env.SHOPIFY_LOCATION_ID);
    return v.indexOf("gid://") === 0 ? v : "gid://shopify/Location/" + v;
  }
  const d = await shopifyGql("{ locations(first: 25) { nodes { id name isActive } } }");
  const locs = ((d.locations && d.locations.nodes) || []).filter((l) => l.isActive !== false);
  const pick = locs.find((l) => /office|covington/i.test(l.name || "")) || locs[0];
  return pick ? pick.id : null;
}

const ORDER_FULFIL_FIELDS = "id name displayFulfillmentStatus " +
  "fulfillmentOrders(first: 10) { nodes { id status supportedActions { action } } } " +
  "fulfillments(first: 10) { id status }";

// Find the Shopify order for a Command Center order. orders/{id} uses the
// numeric Shopify id as its doc id; otherwise search by order name.
async function findShopifyOrder(orderName, orderId) {
  let id = orderId && /^\d+$/.test(String(orderId)) ? String(orderId) : null;
  if (!id && orderName) {
    const q = await db.collection("orders").where("n", "==", orderName).limit(1).get();
    if (!q.empty && /^\d+$/.test(q.docs[0].id)) id = q.docs[0].id;
  }
  if (id) {
    const d = await shopifyGql("query($id: ID!) { order(id: $id) { " + ORDER_FULFIL_FIELDS + " } }", { id: "gid://shopify/Order/" + id });
    if (d.order) return d.order;
  }
  const name = String(orderName || "").replace(/"/g, "");
  if (!name) return null;
  const d = await shopifyGql("query($q: String!) { orders(first: 1, query: $q) { nodes { " + ORDER_FULFIL_FIELDS + " } } }", { q: "name:" + name });
  return (d.orders && d.orders.nodes && d.orders.nodes[0]) || null;
}

exports.shopifyFulfillOrder = onCall({ region: REGION, timeoutSeconds: 60 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to fulfil orders.");
  await loadShopifyKeys();
  if (!shopifyCreds().ok) {
    throw new HttpsError("failed-precondition", "Shopify isn't connected yet — a super admin connects it from Stock → Connect Shopify.");
  }
  const data = request.data || {};
  const orderName = String(data.orderName || "").slice(0, 40);
  const tracking = String(data.tracking || "").trim().slice(0, 60);
  const carrier = String(data.carrier || "").trim().slice(0, 40) || guessCarrier(tracking);
  const by = (request.auth.token && request.auth.token.email) || request.auth.uid;
  if (!orderName || /^DEMO-/i.test(orderName)) throw new HttpsError("invalid-argument", "Not a Shopify order.");
  const fdoc = db.collection("fulfillments").doc(orderName.replace(/\//g, "-"));
  try {
    const order = await findShopifyOrder(orderName, data.orderId);
    if (!order) throw new HttpsError("not-found", "Couldn't find " + orderName + " in Shopify.");
    const open = ((order.fulfillmentOrders && order.fulfillmentOrders.nodes) || []).filter((f) =>
      ["OPEN", "IN_PROGRESS", "SCHEDULED"].indexOf(f.status) >= 0 &&
      (f.supportedActions || []).some((a) => a.action === "CREATE_FULFILLMENT"));
    const trackingInfo = tracking ? { number: tracking } : null;
    if (trackingInfo && carrier) trackingInfo.company = carrier;
    let result = "created", fulfillmentId = null;
    if (open.length) {
      const input = { lineItemsByFulfillmentOrder: open.map((f) => ({ fulfillmentOrderId: f.id })), notifyCustomer: true };
      if (trackingInfo) input.trackingInfo = trackingInfo;
      const d = await shopifyGql("mutation($f: FulfillmentInput!) { fulfillmentCreate(fulfillment: $f) { fulfillment { id status } userErrors { field message } } }", { f: input });
      const err = userErr(d.fulfillmentCreate);
      if (err) throw new Error(err);
      fulfillmentId = d.fulfillmentCreate.fulfillment && d.fulfillmentCreate.fulfillment.id;
    } else {
      // Already fulfilled in Shopify (e.g. marked by hand) — just attach tracking.
      const last = (order.fulfillments || []).filter((f) => f.status !== "CANCELLED").pop();
      if (last && trackingInfo) {
        const d = await shopifyGql("mutation($id: ID!, $t: FulfillmentTrackingInput!) { fulfillmentTrackingInfoUpdate(fulfillmentId: $id, trackingInfoInput: $t, notifyCustomer: true) { fulfillment { id } userErrors { field message } } }", { id: last.id, t: trackingInfo });
        const err = userErr(d.fulfillmentTrackingInfoUpdate);
        if (err) throw new Error(err);
        result = "tracking_updated";
      } else {
        result = "already_fulfilled";
      }
      fulfillmentId = last ? last.id : null;
    }
    const at = new Date().toISOString();
    const numericId = String(order.id).split("/").pop();
    const ord = { ful: "FULFILLED" };
    if (tracking) { ord.tracking = tracking; ord.carrier = carrier || ""; }
    await db.collection("orders").doc(numericId).set(ord, { merge: true });
    await fdoc.set({ shopify: { status: result, at: at, by: by, fulfillmentId: fulfillmentId || null, carrier: carrier || "" } }, { merge: true });
    return { status: result, carrier: carrier || "" };
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    logger.error("shopifyFulfillOrder failed", orderName, e && e.message);
    const scope = e && (e.status === 401 || e.status === 403);
    await fdoc.set({ shopify: { status: "failed", at: new Date().toISOString(), by: by, error: String((e && e.message) || "").slice(0, 200) } }, { merge: true }).catch(() => {});
    throw new HttpsError(scope ? "permission-denied" : "internal",
      scope ? "The Shopify app can't mark orders shipped yet — add the fulfillment scopes." : "Shopify said: " + ((e && e.message) || "unknown error"));
  }
});

// Default band package (editable per order via data.pkg). A small padded box.
const LABEL_PKG_DEFAULT = { weightOz: 6, pkgWeightOz: 2, l: 9, w: 6, h: 2, type: "BOX" };

// Buy a Shopify Shipping label for an order, poll until ready, return the
// printable label URL + tracking. The purchase itself fulfils the order and
// (notifyCustomer) emails the customer their tracking, so Command Center does
// the whole shipping step — no detour into the Shopify admin.
exports.buyShippingLabel = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to buy a label.");
  await loadShopifyKeys();
  if (!shopifyCreds().ok) throw new HttpsError("failed-precondition", "Shopify isn't connected yet — a super admin connects it from Stock → Connect Shopify.");
  const data = request.data || {};
  const orderName = String(data.orderName || "").slice(0, 40);
  const by = (request.auth.token && request.auth.token.email) || request.auth.uid;
  if (!orderName || /^DEMO-/i.test(orderName)) throw new HttpsError("invalid-argument", "Not a Shopify order.");
  const pkg = Object.assign({}, LABEL_PKG_DEFAULT, data.pkg || {});
  const fdoc = db.collection("fulfillments").doc(orderName.replace(/\//g, "-"));
  try {
    const order = await findShopifyOrder(orderName, data.orderId);
    if (!order) throw new HttpsError("not-found", "Couldn't find " + orderName + " in Shopify.");
    const fo = ((order.fulfillmentOrders && order.fulfillmentOrders.nodes) || [])
      .find((f) => ["OPEN", "SCHEDULED", "IN_PROGRESS"].indexOf(f.status) >= 0);
    if (!fo) throw new HttpsError("failed-precondition", orderName + " has no open fulfillment in Shopify — buy the label before completing fulfillment (or unfulfill it in Shopify first).");
    const input = {
      fulfillmentOrderId: fo.id,
      shippingDatetime: new Date(Date.now() + 120000).toISOString(),
      totalWeight: { value: pkg.weightOz, unit: "OUNCES" },
      packageInfo: { customPackage: {
        weight: { value: pkg.pkgWeightOz, unit: "OUNCES" },
        dimensions: { length: pkg.l, width: pkg.w, height: pkg.h, unit: "INCHES" },
        type: pkg.type } },
      notifyCustomer: true,
    };
    const m = await shopifyGql(
      "mutation($s: ShippingLabelPurchaseInput!){ shippingLabelPurchase(shippingLabelPurchase: $s){ shippingLabelPurchaseResult { id status } userErrors { field code message } } }",
      { s: input });
    const err = userErr(m.shippingLabelPurchase);
    if (err) throw new Error(err);
    const resId = m.shippingLabelPurchase.shippingLabelPurchaseResult && m.shippingLabelPurchase.shippingLabelPurchaseResult.id;
    if (!resId) throw new Error("Shopify returned no purchase id.");
    const deadline = Date.now() + 75000;
    let status = "PENDING_PURCHASE", labels = null, perr = null;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2500));
      const q = await shopifyGql(
        "query($id: ID!){ node(id: $id){ ... on ShippingLabelPurchaseResult { status errors { code message } shippingLabels { trackingInfo { number company url } shippingDocuments { documentType format url } } } } }",
        { id: resId });
      const nd = q.node || {};
      status = nd.status || status;
      if (status === "PURCHASED") { labels = nd.shippingLabels || []; break; }
      if (status === "PURCHASE_FAILED") { perr = (nd.errors && nd.errors[0] && nd.errors[0].message) || "The label purchase failed."; break; }
    }
    if (status !== "PURCHASED") throw new Error(perr || ("Label not ready yet (status " + status + ") — try again in a moment."));
    const lab = (labels && labels[0]) || {};
    const ti = lab.trackingInfo || {};
    const doc = (lab.shippingDocuments || []).find((d) => /label/i.test(d.documentType || "")) || (lab.shippingDocuments || [])[0] || {};
    const labelUrl = doc.url || "";
    const tracking = ti.number || "";
    const carrier = ti.company || "";
    const at = new Date().toISOString();
    const numericId = String(order.id).split("/").pop();
    const ord = { ful: "FULFILLED" };
    if (tracking) { ord.tracking = tracking; ord.carrier = carrier || ""; }
    if (ti.url) ord.trackingUrl = ti.url;
    await db.collection("orders").doc(numericId).set(ord, { merge: true });
    await fdoc.set({ shopify: { status: "label", at: at, by: by, carrier: carrier, tracking: tracking,
      label: { url: labelUrl, format: doc.format || "", tracking: tracking, carrier: carrier } } }, { merge: true });
    return { labelUrl: labelUrl, format: doc.format || "", tracking: tracking, carrier: carrier, trackingUrl: ti.url || "" };
  } catch (e) {
    if (e instanceof HttpsError) throw e;
    const msg = String((e && e.message) || "");
    logger.error("buyShippingLabel failed", orderName, msg);
    await fdoc.set({ shopify: { status: "label_failed", at: new Date().toISOString(), by: by, error: msg.slice(0, 200) } }, { merge: true }).catch(() => {});
    const scope = (e && (e.status === 401 || e.status === 403)) || /scope|permission|terms of service|buy_shipping|not authorized/i.test(msg);
    if (scope) throw new HttpsError("permission-denied", "Shopify won't sell the label yet — confirm Shopify Shipping Terms of Service are accepted, the app has write_orders + write_merchant_managed_fulfillment_orders, and you have the buy_shipping_labels permission.");
    throw new HttpsError("internal", "Shopify said: " + (msg || "unknown error"));
  }
});

// Shopify stock per band size at the shipping location: available (what the
// store can still sell), on_hand (what's on the shelf) and committed (held for
// unshipped orders), plus each size's inventory item so counts can be pushed back.
async function readShopifyStockLevels() {
  const loc = await shopifyShipLocationId();
  if (!loc) return null;
  const d = await shopifyGql("query($id: ID!) { location(id: $id) { id name inventoryLevels(first: 250) { nodes { " +
    "quantities(names: [\"available\", \"on_hand\", \"committed\"]) { name quantity } " +
    "item { id variant { title selectedOptions { name value } product { title status } } } } } } }", { id: loc });
  const levels = (d.location && d.location.inventoryLevels && d.location.inventoryLevels.nodes) || [];
  const sizes = { S: { available: 0, onHand: 0, committed: 0, items: [] }, M: { available: 0, onHand: 0, committed: 0, items: [] }, L: { available: 0, onHand: 0, committed: 0, items: [] } };
  let matched = 0;
  levels.forEach((lv) => {
    const v = lv.item && lv.item.variant;
    if (!v || !v.product || !/band/i.test(v.product.title || "") || v.product.status === "ARCHIVED") return;
    const label = [v.title].concat((v.selectedOptions || []).map((o) => o.value)).join(" ");
    const m = label.match(/\b(small|medium|large|s|m|l)\b/i);
    if (!m) return;
    const z = m[1][0].toUpperCase();
    const q = (n) => Number(((lv.quantities || []).find((x) => x.name === n) || {}).quantity || 0);
    sizes[z].available += q("available"); sizes[z].onHand += q("on_hand"); sizes[z].committed += q("committed");
    sizes[z].items.push({ id: lv.item.id, onHand: q("on_hand") });
    matched++;
  });
  if (!matched) return null;
  return { locationId: (d.location && d.location.id) || loc, locationName: (d.location && d.location.name) || "", sizes };
}
// Mirror Shopify's stock into settings/shopify. Notifies everyone the moment a
// size goes oversold (available below zero), not on every 15-minute pass.
async function pullShopifyStock() {
  const r = await readShopifyStockLevels();
  if (!r) return null;
  const pick = (k) => ({ S: r.sizes.S[k], M: r.sizes.M[k], L: r.sizes.L[k] });
  const stock = pick("available");
  const ref = db.collection("settings").doc("shopify");
  const prev = (await ref.get()).data() || {};
  const prevStock = prev.stock || {};
  const newlyOver = Object.keys(stock).filter((z) => stock[z] < 0 && !(Number(prevStock[z]) < 0));
  await ref.set({ stock: stock, stockOnHand: pick("onHand"), stockCommitted: pick("committed"), stockAt: new Date().toISOString(), stockLocation: r.locationName }, { merge: true });
  if (newlyOver.length) {
    const names = { S: "Small", M: "Medium", L: "Large" };
    await addNotification({
      to: "all", title: "Shopify oversold: " + newlyOver.map((z) => names[z] + " (" + stock[z] + ")").join(", "),
      body: "Customers bought more than the store shows in stock. Send the Covington counts to Shopify from Stock, or pause the size.",
      link: "s-stock:inventory", by: "Shopify", at: admin.firestore.FieldValue.serverTimestamp(),
    });
  }
  return stock;
}
// Make Shopify's shelf count (on hand) at the shipping location match the
// Command Center's Covington counts. Orders already placed stay reserved, so
// Shopify's "available" = Covington minus what's held for unshipped orders.
// Each size is compare-and-swap guarded and idempotent.
exports.pushStockToShopify = onCall({ region: REGION, timeoutSeconds: 60 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  // Jared (otherwise view-only) may update inventory counts.
  const me = await db.collection("users").doc(request.auth.uid).get();
  if (!me.exists) throw new HttpsError("permission-denied", "Not on the team roster.");
  const by = (me.data().name) || request.auth.token.email || "Teammate";
  await loadShopifyKeys();
  if (!shopifyCreds().ok) throw new HttpsError("failed-precondition", "Shopify isn't connected.");
  const inv = await db.collection("inventory").doc("main").get();
  const cov = (inv.exists && inv.data().locations && inv.data().locations.covington) || {};
  let r;
  try { r = await readShopifyStockLevels(); } catch (e) { throw new HttpsError("internal", "Couldn't read Shopify stock: " + ((e && e.message) || "")); }
  if (!r) throw new HttpsError("failed-precondition", "No band sizes found in Shopify at the shipping location.");
  const names = { S: "Small", M: "Medium", L: "Large" };
  const changes = [], skipped = [], quantities = [];
  ["S", "M", "L"].forEach((z) => {
    const target = Math.max(0, Math.round(Number(cov[z]) || 0));
    const s = r.sizes[z];
    if (s.items.length !== 1) { skipped.push(names[z] + (s.items.length ? " has more than one Shopify variant" : " isn't stocked at this location in Shopify")); return; }
    if (s.onHand === target) return;
    changes.push({ size: z, from: s.onHand, to: target, availableAfter: target - s.committed });
    quantities.push({ inventoryItemId: s.items[0].id, locationId: r.locationId, quantity: target, changeFromQuantity: s.onHand });
  });
  if (quantities.length) {
    const key = require("crypto").randomUUID();
    let d;
    try {
      d = await shopifyGql("mutation($input: InventorySetQuantitiesInput!, $key: String!) { inventorySetQuantities(input: $input) @idempotent(key: $key) { inventoryAdjustmentGroup { changes { name delta } } userErrors { code field message } } }",
        { key, input: { name: "on_hand", reason: "correction", referenceDocumentUri: "safewave://command-center/stock/" + Date.now(), quantities } });
    } catch (e) {
      const scope = e && (e.status === 401 || e.status === 403);
      throw new HttpsError(scope ? "permission-denied" : "internal", scope ? "The Shopify app needs the write_inventory permission. Add it in the Shopify app's settings, then try again." : "Shopify said: " + ((e && e.message) || "unknown error"));
    }
    const errs = (d.inventorySetQuantities && d.inventorySetQuantities.userErrors) || [];
    if (errs.length) throw new HttpsError("aborted", /change.?from|compare|changed/i.test(errs[0].message || "") ? "Shopify's stock changed while sending. Try again." : "Shopify said: " + errs[0].message);
  }
  const stock = await pullShopifyStock().catch(() => null);
  await db.collection("inventory").doc("main").set({ lastShopifyPush: { at: new Date().toISOString(), by, changes, skipped } }, { merge: true });
  return { changes, skipped, stock };
});

function bandSizeOf(label) { const m = String(label || "").match(/\b(small|medium|large|s|m|l)\b/i); return m ? m[1][0].toUpperCase() : null; }

// An order shipped from Shopify itself (not through the Command Center's
// Fulfill flow): take its bands off Covington and leave a fulfilment record,
// so the shelf count here keeps matching Shopify's. Runs once per order: the
// fulfilment record is the guard, and an order the Command Center fulfilled
// already has one.
async function deductShopifyShipment(orderId, n, name) {
  if (!n || !/^\d+$/.test(String(orderId))) return null;
  const fref = db.collection("fulfillments").doc(String(n).replace(/\//g, "-"));
  if ((await fref.get()).exists) return null;
  const d = await shopifyGql("query($id: ID!) { order(id: $id) { fulfillments(first: 10) { status fulfillmentLineItems(first: 50) { nodes { quantity lineItem { title variantTitle product { title } } } } } } }",
    { id: "gid://shopify/Order/" + orderId });
  const items = { S: 0, M: 0, L: 0 };
  let total = 0;
  ((d.order && d.order.fulfillments) || []).filter((f) => f.status === "SUCCESS").forEach((f) => {
    ((f.fulfillmentLineItems && f.fulfillmentLineItems.nodes) || []).forEach((li) => {
      const l = li.lineItem || {};
      if (!/band/i.test((l.product && l.product.title) || l.title || "")) return;
      const z = bandSizeOf(l.variantTitle) || bandSizeOf(l.title);
      const q = Number(li.quantity) || 0;
      if (z && q > 0) { items[z] += q; total += q; }
    });
  });
  if (!total) return null;
  const invRef = db.collection("inventory").doc("main");
  const at = new Date().toISOString();
  const ok = await db.runTransaction(async (tx) => {
    const f = await tx.get(fref);
    if (f.exists) return false;
    const iv = await tx.get(invRef);
    const cov = (iv.exists && iv.data().locations && iv.data().locations.covington) || {};
    const next = {};
    ["S", "M", "L"].forEach((z) => { next[z] = Math.max(0, (Number(cov[z]) || 0) - items[z]); });
    tx.set(invRef, { locations: { covington: next }, updatedAt: at }, { merge: true });
    tx.set(fref, { order: n, name: name || "", size: ["S", "M", "L"].find((z) => items[z]), items, status: "fulfilled", source: "shopify", signoffBy: "Shopify", signoffAt: at, stockDeducted: true });
    return true;
  });
  if (ok) logger.info("Covington -" + total + " for " + n + " (shipped in Shopify)");
  return ok ? items : null;
}

// Stock moved in the Command Center that Shopify can't see — a return put back
// on the shelf, a Pace transfer received into Covington, a hand edit of the
// Covington count, or a non-Shopify order shipped. Apply the same change to
// Shopify's count at the shipping location. Shopify orders shipped through
// Fulfill aren't sent here: Shopify takes those off itself when it's told the
// order shipped. The client passes a key per move, so a retry can't double it.
exports.adjustShopifyStock = onCall({ region: REGION, timeoutSeconds: 60 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  // Jared (otherwise view-only) may update inventory counts.
  const me = await db.collection("users").doc(request.auth.uid).get();
  if (!me.exists) throw new HttpsError("permission-denied", "Not on the team roster.");
  const by = (me.data().name) || request.auth.token.email || "Teammate";
  const data = request.data || {};
  const deltas = {};
  ["S", "M", "L"].forEach((z) => { const v = Math.round(Number((data.deltas || {})[z]) || 0); if (v && Math.abs(v) <= 1000) deltas[z] = v; });
  if (!Object.keys(deltas).length) return { changes: [] };
  const reasons = { transfer: "received", return: "restock", edit: "correction", ship: "correction" };
  const kind = reasons[data.kind] ? data.kind : "edit";
  const key = /^[\w-]{8,80}$/.test(String(data.key || "")) ? String(data.key) : require("crypto").randomUUID();
  await loadShopifyKeys();
  if (!shopifyCreds().ok) return { changes: [], skipped: ["Shopify isn't connected"] };
  let r;
  try { r = await readShopifyStockLevels(); } catch (e) { throw new HttpsError("internal", "Couldn't read Shopify stock: " + ((e && e.message) || "")); }
  if (!r) throw new HttpsError("failed-precondition", "No band sizes found in Shopify at the shipping location.");
  const names = { S: "Small", M: "Medium", L: "Large" };
  const changes = [], skipped = [], adj = [];
  Object.keys(deltas).forEach((z) => {
    const s = r.sizes[z];
    if (s.items.length !== 1) { skipped.push(names[z] + (s.items.length ? " has more than one Shopify variant" : " isn't stocked at this location in Shopify")); return; }
    changes.push({ size: z, delta: deltas[z], from: s.onHand, to: s.onHand + deltas[z] });
    adj.push({ inventoryItemId: s.items[0].id, locationId: r.locationId, delta: deltas[z], changeFromQuantity: null });
  });
  if (adj.length) {
    let d;
    try {
      d = await shopifyGql("mutation($input: InventoryAdjustQuantitiesInput!, $key: String!) { inventoryAdjustQuantities(input: $input) @idempotent(key: $key) { inventoryAdjustmentGroup { changes { name delta } } userErrors { field message } } }",
        { key, input: { name: "available", reason: reasons[kind], referenceDocumentUri: "safewave://command-center/stock/" + kind + "/" + String(data.ref || Date.now()).replace(/[^\w-]/g, "").slice(0, 60), changes: adj } });
    } catch (e) {
      const scope = e && (e.status === 401 || e.status === 403);
      throw new HttpsError(scope ? "permission-denied" : "internal", scope ? "The Shopify app needs the write_inventory permission. Add it in the Shopify app's settings, then try again." : "Shopify said: " + ((e && e.message) || "unknown error"));
    }
    const errs = (d.inventoryAdjustQuantities && d.inventoryAdjustQuantities.userErrors) || [];
    if (errs.length) throw new HttpsError("aborted", "Shopify said: " + errs[0].message);
  }
  const stock = await pullShopifyStock().catch(() => null);
  if (changes.length) await db.collection("inventory").doc("main").set({ lastShopifyPush: { at: new Date().toISOString(), by, kind, changes, skipped } }, { merge: true });
  return { changes, skipped, stock };
});

/* ------------------------------------------------------------------ *
 * COMPLIANCE STANDARD-WATCH — monthly (and on-demand) web check for
 * changes to the standards Safewave certifies against: SOC 2 (the AICPA
 * Trust Services Criteria) and HIPAA (HHS Security & Privacy Rules,
 * 45 CFR Part 164). Uses the Anthropic Messages API with the web-search
 * tool, appends the result to compliance/updates, and notifies admins
 * when a standard has actually changed. No Drata / third-party GRC vendor.
 * ------------------------------------------------------------------ */
const COMPLIANCE_LOG_CAP = 24;

// Pull the first balanced JSON object out of a model reply (tolerates
// ```json fences and any prose the model adds around it).
function firstJsonObject(s) {
  if (!s) return null;
  const fenced = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : s;
  const start = body.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  for (let i = start; i < body.length; i++) {
    const c = body[i];
    if (c === "{") depth++;
    else if (c === "}") { depth--; if (depth === 0) { try { return JSON.parse(body.slice(start, i + 1)); } catch (e) { return null; } } }
  }
  return null;
}

function normStd(x) {
  x = x && typeof x === "object" ? x : {};
  return {
    changed: !!x.changed,
    summary: ("" + (x.summary || "")).slice(0, 600),
    asOf: ("" + (x.asOf || "")).slice(0, 80),
    sources: (Array.isArray(x.sources) ? x.sources : []).filter((u) => typeof u === "string").slice(0, 5),
  };
}

async function runComplianceCheck(by) {
  const key = process.env.ANTHROPIC_API_KEY || "";
  if (!key) { const err = new Error("no-key"); err.code = "no-key"; throw err; }
  const today = new Date().toISOString().slice(0, 10);
  const sys =
    "You are a GRC compliance analyst for Safewave Technology (maker of the Safewave Band, a life-safety wearable " +
    "for people who are Deaf or hard of hearing). Your job: determine whether the two standards this company is " +
    "certifying against have had any published updates, revisions, errata, or notable regulatory changes recently.\n" +
    "  1. SOC 2 — the AICPA Trust Services Criteria (TSC).\n" +
    "  2. HIPAA — the HHS Security Rule and Privacy Rule, 45 CFR Part 164 (including any NPRM / final rules).\n" +
    "Use web search against authoritative sources (aicpa-cima.com, hhs.gov, federalregister.gov). Today is " + today + ".\n" +
    "Respond with ONLY a JSON object, no prose and no markdown fences, of exactly this shape:\n" +
    '{"soc2":{"changed":boolean,"summary":"1-2 sentences","asOf":"date or revision label","sources":["url"]},' +
    '"hipaa":{"changed":boolean,"summary":"1-2 sentences","asOf":"date or revision label","sources":["url"]},' +
    '"headline":"one short line summarising both"}\n' +
    "Set changed:true ONLY for a genuine change to the standard itself (not vendor blog chatter). If nothing has " +
    "changed, changed:false and the summary should state the current in-force revision and that no change was found.";
  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: "claude-sonnet-5",
      max_tokens: 1500,
      system: sys,
      messages: [{ role: "user", content: "Run the standards check for SOC 2 and HIPAA now. Search the web for the latest status of each, then return the JSON." }],
      tools: [{ type: "web_search_20260209", name: "web_search", max_uses: 6 }],
    }),
  });
  if (!resp.ok) {
    const b = await resp.text();
    logger.error("compliance check Anthropic error", resp.status, b.slice(0, 400));
    const err = new Error("api-" + resp.status); err.code = "api"; throw err;
  }
  const data = await resp.json();
  const text = (data && Array.isArray(data.content) ? data.content : [])
    .filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
  const parsed = firstJsonObject(text) || {};
  const rec = {
    at: new Date().toISOString(),
    by: by || "system",
    model: "claude-sonnet-5",
    soc2: normStd(parsed.soc2),
    hipaa: normStd(parsed.hipaa),
    headline: ("" + (parsed.headline || "Standards check completed.")).slice(0, 300),
  };

  const ref = db.collection("compliance").doc("updates");
  const snap = await ref.get();
  const log = (snap.exists && Array.isArray(snap.data().log)) ? snap.data().log : [];
  log.unshift(rec);
  await ref.set({ log: log.slice(0, COMPLIANCE_LOG_CAP), lastCheckAt: rec.at, lastCheckBy: rec.by }, { merge: true });

  if (rec.soc2.changed || rec.hipaa.changed) {
    try {
      const admins = await db.collection("users").where("role", "in", ["admin", "superadmin"]).get();
      const now = admin.firestore.FieldValue.serverTimestamp();
      const batch = db.batch();
      admins.forEach((u) => {
        batch.set(db.collection("notifications").doc(), {
          to: u.id, title: "Compliance: standard updated", body: rec.headline.slice(0, 140),
          link: "s-comply", by: "Standard watch", at: now,
        });
      });
      await batch.commit(); await sweepPush().catch(() => {});
    } catch (e) { logger.error("compliance notify failed", e && e.message); }
  }
  return rec;
}

// Callable: "Check for standard updates" button on the Comply screen.
exports.checkComplianceUpdates = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in to run the compliance check.");
  try {
    const by = (request.auth.token && request.auth.token.email) || request.auth.uid;
    const rec = await runComplianceCheck(by);
    return { ok: true, rec: rec };
  } catch (e) {
    if (e && e.code === "no-key") {
      throw new HttpsError("failed-precondition",
        "The standard-watch needs the assistant — add an ANTHROPIC_API_KEY secret to enable the web check.");
    }
    logger.error("checkComplianceUpdates failed", e && e.message);
    throw new HttpsError("internal", "Standard check failed — try again in a moment.");
  }
});

// Scheduled: the 1st of every month, quietly re-check the standards.
exports.scheduledComplianceCheck = onSchedule({ schedule: "1 of month 09:00", region: REGION }, async () => {
  if (!process.env.ANTHROPIC_API_KEY) { logger.info("scheduledComplianceCheck skipped — ANTHROPIC_API_KEY not set"); return; }
  try {
    const rec = await runComplianceCheck("schedule");
    logger.info("scheduledComplianceCheck: soc2 changed=" + rec.soc2.changed + " hipaa changed=" + rec.hipaa.changed);
  } catch (e) {
    logger.error("scheduledComplianceCheck failed", e && e.message);
  }
});

/* ------------------------------------------------------------------ *
 * RELEASE QC SAFETY NET — daily scan that makes sure no release slips
 * out the door untested and nothing sits half-tested forever. The soak
 * test itself runs in the tester's browser (Web Bluetooth / Web Serial
 * to a real band); this backend job is the memory so the process isn't
 * "we think it works": it flags releases that are testing but have no
 * passing run, or were released without a passing soak, and nudges
 * leadership. Read-only over releases/qc_runs; writes only notifications.
 * ------------------------------------------------------------------ */
exports.scanReleaseTesting = onSchedule({ schedule: "every day 14:00", region: REGION }, async () => {
  const now = Date.now();
  const rels = await db.collection("releases").get();
  if (rels.empty) { logger.info("scanReleaseTesting: no releases"); return null; }

  // Which releases have a passing soak run for their current version?
  const passByRelease = {};
  const runs = await db.collection("qc_runs").where("verdict", "==", "pass").get();
  runs.forEach((r) => { const d = r.data() || {}; if (d.releaseId) passByRelease[d.releaseId + "@" + (d.version || "")] = true; });

  const flags = [];
  rels.forEach((doc) => {
    const r = doc.data() || {};
    const key = doc.id + "@" + (r.version || "");
    const passed = !!passByRelease[key];
    const label = (r.product || "build") + " " + (r.version || "");
    if (r.status === "released" && !passed) {
      flags.push({ sev: "gap", title: "Released without a passing soak", body: label + " is marked Released but has no passing QC run." });
    } else if (r.status === "testing") {
      const started = Date.parse(r.testingSince || r.createdAt || "") || now;
      const days = Math.floor((now - started) / 864e5);
      if (!passed && days >= 3) flags.push({ sev: "warn", title: "Release stuck in testing", body: label + " has been in QC " + days + " days with no passing run." });
    } else if (r.status === "failed") {
      flags.push({ sev: "warn", title: "Release failed QC", body: label + " failed its last soak test — needs a fix + re-test." });
    }
  });

  await db.collection("nudges").doc("releaseQc").set({
    at: new Date().toISOString(), count: flags.length, flags: flags.slice(0, 20),
  }, { merge: true });

  if (flags.length) {
    try {
      const leads = await db.collection("users").where("role", "in", ["admin", "manager", "superadmin"]).get();
      const stamp = admin.firestore.FieldValue.serverTimestamp();
      const batch = db.batch();
      const top = flags[0];
      leads.forEach((u) => {
        batch.set(db.collection("notifications").doc(), {
          to: u.id, title: "Release QC: " + top.title, body: top.body + (flags.length > 1 ? " (+" + (flags.length - 1) + " more)" : ""),
          link: "s-qc", by: "Release QC", at: stamp,
        });
      });
      await batch.commit(); await sweepPush().catch(() => {});
    } catch (e) { logger.error("scanReleaseTesting notify failed", e && e.message); }
  }
  logger.info("scanReleaseTesting: " + flags.length + " flag(s)");
  return null;
});

/* ------------------------------------------------------------------ *
 * RUN CAMPAIGNS  →  send next due step of each active campaign
 * ------------------------------------------------------------------ */
exports.runCampaigns = onSchedule({ schedule: "every day 15:00", region: REGION }, async () => {
  const now = Date.now();

  const camps = {};
  (await db.collection("campaigns").get()).forEach((d) => { camps[d.id] = d.data(); });
  if (!Object.keys(camps).length) { logger.info("runCampaigns: no campaigns"); return null; }

  const senderCache = {}; // uid -> {creds, sender} | null
  async function resolveSender(uid) {
    if (uid in senderCache) return senderCache[uid];
    const creds = await getCreds(uid);
    senderCache[uid] = creds ? { creds, sender: senderFrom(creds, await getProfile(uid)) } : null;
    return senderCache[uid];
  }

  // Sales accounts and investors (investors live in their own finance-gated collection).
  const accs = { docs: [...(await db.collection("crm_accounts").get()).docs, ...(await db.collection("investors").get()).docs] };
  let sent = 0;
  for (const doc of accs.docs) {
    if (sent >= CAMPAIGN_SENDS_PER_RUN) break;
    const a = doc.data();
    if (a.archived) continue; // archived accounts never get campaign mail
    const en = a.campaign;
    if (!en || en.status !== "active") continue;
    if (en.nextAt && Date.parse(en.nextAt) > now) continue;

    const camp = camps[en.id];
    if (!camp || camp.status !== "active") continue;
    const steps = camp.steps || [];
    const idx = en.step || 0;
    if (idx >= steps.length) { await setEnrollment(doc.ref, en, { status: "completed" }); continue; }

    const to = a.email || (a.contacts && a.contacts[0] && a.contacts[0].email) || "";
    if (!to) { await setEnrollment(doc.ref, en, { status: "no-email" }); continue; }

    const owner = await resolveSender(camp.ownerUid || en.ownerUid);
    if (!owner) { await setEnrollment(doc.ref, en, { status: "no-sender" }); continue; }

    const ctx = mergeCtx(a);
    const step = steps[idx];
    const subject = renderTemplate(step.subject, ctx);
    const text = renderTemplate(step.body, ctx);
    try {
      await deliver(owner.creds, owner.sender, { to, subject, text });
      sent++;
    } catch (e) {
      logger.error("campaign send failed", e && e.message);
      continue; // leave enrollment as-is; retry next run
    }

    const note = { user: owner.creds.email, at: stamp(), text: `🤖 Campaign "${camp.name}" · step ${idx + 1} → ${to}: ${text.slice(0, 200)}` };
    let patch;
    if (idx + 1 < steps.length) {
      const gap = Math.max(0, (steps[idx + 1].day || 0) - (step.day || 0));
      patch = { step: idx + 1, nextAt: new Date(now + gap * 86400000).toISOString(), lastSentAt: new Date(now).toISOString() };
    } else {
      patch = { step: idx + 1, status: "completed", lastSentAt: new Date(now).toISOString() };
    }
    const notes = (a.notes || []).slice(); notes.unshift(note);
    await doc.ref.set({ notes, campaign: Object.assign({}, en, patch) }, { merge: true });
  }
  logger.info(`runCampaigns: ${sent} emails sent`);
  return null;
});

/* ------------------------------------------------------------------ *
 * SCAN OVERDUE  →  nudges/summary
 * ------------------------------------------------------------------ */
/* ================= INVOICES (PDF + email) =================
   Invoices live in `invoices/{id}` (written by the app). The PDF is drawn here,
   on the server, so the downloaded copy and the emailed copy are identical.
   Company details and payment instructions come from `settings/invoicing`. */
// INVOICE-PDF-BEGIN
const INV_TERMS = { receipt: "Due on receipt", net15: "Net 15", net30: "Net 30", net45: "Net 45", net60: "Net 60" };
function invNum(v) { const n = Number(String(v == null ? "" : v).replace(/[^0-9.-]/g, "")); return isFinite(n) ? n : 0; }
function invMoney(n) { n = Math.round(invNum(n) * 100) / 100; return (n < 0 ? "-$" : "$") + Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function invTotals(inv) {
  const items = (inv.items || []).filter((i) => i && (i.desc || invNum(i.qty) || invNum(i.price)));
  const subtotal = items.reduce((s, i) => s + invNum(i.qty) * invNum(i.price), 0);
  const discount = Math.min(invNum(inv.discount), subtotal);
  const tax = (subtotal - discount) * invNum(inv.taxRate) / 100;
  const shipping = invNum(inv.shipping);
  const total = Math.round((subtotal - discount + tax + shipping) * 100) / 100;
  const paid = Math.round((inv.payments || []).reduce((s, p) => s + invNum(p.amount), 0) * 100) / 100;
  return { items, subtotal, discount, tax, shipping, total, paid, balance: Math.round((total - paid) * 100) / 100 };
}
function invDate(ymd) {
  if (!ymd) return "";
  const d = new Date(String(ymd).slice(0, 10) + "T12:00:00Z");
  return isNaN(d) ? String(ymd) : d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}
function invLogoBuffer(s) {
  try {
    const m = String((s && s.logo) || "").match(/^data:image\/(png|jpe?g);base64,(.+)$/);
    if (m) return Buffer.from(m[2], "base64");
  } catch (e) { /* fall through to the bundled logo */ }
  try { return require("fs").readFileSync(require("path").join(__dirname, "assets", "safewave-logo.png")); } catch (e) { return null; }
}
function renderInvoicePdf(inv, s, remit) {
  const PDFDocument = require("pdfkit");
  s = s || {}; remit = remit || {};
  const T = invTotals(inv);
  const WAVE = "#0a8fa6", INK = "#14212b", MUTED = "#5b6b78", LINE = "#dfe6ea", SOFT = "#f3f7f9";
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "LETTER", margin: 50, info: { Title: "Invoice " + (inv.number || ""), Author: s.company || "Safewave Technology" } });
    const out = []; doc.on("data", (c) => out.push(c)); doc.on("end", () => resolve(Buffer.concat(out))); doc.on("error", reject);
    const L = 50, R = doc.page.width - 50, W = R - L, bottom = () => doc.page.height - 70;
    // Header: logo (or wordmark) + INVOICE
    const logo = invLogoBuffer(s);
    let logoOk = false;
    if (logo) { try { doc.image(logo, L, 44, { fit: [170, 54] }); logoOk = true; } catch (e) { logoOk = false; } }
    if (logoOk) doc.fillColor(INK).font("Helvetica-Bold").fontSize(10).text(s.company || "Safewave Technology", L, 104, { width: W / 2 });
    else doc.fillColor(WAVE).font("Helvetica-Bold").fontSize(20).text(s.company || "Safewave Technology", L, 50, { width: W / 2 });
    doc.fillColor(MUTED).font("Helvetica").fontSize(9);
    const fromLines = [].concat(String(s.address || "").split("\n"), [s.email || "", s.phone || "", s.website || "safewavetech.com"]).map((x) => x.trim()).filter(Boolean);
    doc.text(fromLines.join("\n"), L, doc.y + 3, { width: W / 2, lineGap: 1.5 });
    const leftEnd = doc.y;
    doc.fillColor(INK).font("Helvetica-Bold").fontSize(26).text(inv.status === "void" ? "INVOICE · VOID" : "INVOICE", L + W / 2, 48, { width: W / 2, align: "right" });
    const meta = [["Invoice #", inv.number || "Draft"], ["Issued", invDate(inv.issueDate)], ["Terms", INV_TERMS[inv.terms] || inv.terms || ""], ["Due", invDate(inv.dueDate)]];
    if (inv.poNumber) meta.push(["Customer PO", inv.poNumber]);
    let my = 84;
    meta.filter((m) => m[1]).forEach(([k, v]) => {
      doc.font("Helvetica").fontSize(9).fillColor(MUTED).text(k, L + W / 2, my, { width: W / 4 - 6, align: "right" });
      doc.font("Helvetica-Bold").fillColor(INK).text(String(v), L + (3 * W) / 4, my, { width: W / 4, align: "right" });
      my += 14;
    });
    let y = Math.max(leftEnd, my) + 22;
    // Bill to / Ship to
    const b = inv.billTo || {}, sh = inv.shipTo || {};
    const block = (title, o, x, w) => {
      doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text(title.toUpperCase(), x, y, { width: w, characterSpacing: 0.8 });
      const attn = (o.name || "").trim();
      const lines = [o.company, attn ? (/^(attn|attention)\b/i.test(attn) ? attn : "Attn: " + attn) : "", ...(String(o.address || "").split("\n")), o.email, o.phone].map((x) => (x || "").trim()).filter(Boolean);
      doc.font("Helvetica").fontSize(10).fillColor(INK).text(lines.join("\n") || "—", x, y + 13, { width: w, lineGap: 1.5 });
      return doc.y;
    };
    const hasShip = sh && (sh.address || sh.name || sh.company);
    const e1 = block("Bill to", b, L, W / 2 - 10);
    const e2 = hasShip ? block("Ship to", sh, L + W / 2, W / 2) : y;
    y = Math.max(e1, e2) + 22;
    // Line items
    const cQ = L + W * 0.58, cP = L + W * 0.70, cA = L + W * 0.84;
    const head = () => {
      doc.rect(L, y, W, 22).fill(SOFT);
      doc.fillColor(MUTED).font("Helvetica-Bold").fontSize(8.5);
      doc.text("DESCRIPTION", L + 8, y + 7, { width: cQ - L - 16, characterSpacing: 0.6 });
      doc.text("QTY", cQ, y + 7, { width: cP - cQ - 8, align: "right", characterSpacing: 0.6 });
      doc.text("UNIT PRICE", cP, y + 7, { width: cA - cP - 8, align: "right", characterSpacing: 0.6 });
      doc.text("AMOUNT", cA, y + 7, { width: R - cA - 8, align: "right", characterSpacing: 0.6 });
      y += 28;
    };
    head();
    T.items.forEach((it) => {
      doc.font("Helvetica").fontSize(10);
      const h = Math.max(doc.heightOfString(it.desc || "—", { width: cQ - L - 16 }), 12);
      if (y + h + 10 > bottom()) { doc.addPage(); y = 50; head(); }
      doc.font("Helvetica").fontSize(10).fillColor(INK).text(it.desc || "—", L + 8, y, { width: cQ - L - 16 });
      const q = invNum(it.qty);
      doc.text(String(Number.isInteger(q) ? q : q.toFixed(2)), cQ, y, { width: cP - cQ - 8, align: "right" });
      doc.text(invMoney(it.price), cP, y, { width: cA - cP - 8, align: "right" });
      doc.font("Helvetica-Bold").text(invMoney(invNum(it.qty) * invNum(it.price)), cA, y, { width: R - cA - 8, align: "right" });
      y += h + 8;
      doc.moveTo(L, y - 3).lineTo(R, y - 3).lineWidth(0.6).strokeColor(LINE).stroke();
    });
    // Totals
    const rows = [["Subtotal", invMoney(T.subtotal)]];
    if (T.discount) rows.push(["Discount", "-" + invMoney(T.discount)]);
    if (invNum(inv.taxRate)) rows.push(["Tax (" + invNum(inv.taxRate) + "%)", invMoney(T.tax)]);
    if (T.shipping) rows.push(["Shipping", invMoney(T.shipping)]);
    rows.push(["Total", invMoney(T.total)]);
    if (T.paid) rows.push(["Paid", "-" + invMoney(T.paid)]);
    if (y + rows.length * 18 + 40 > bottom()) { doc.addPage(); y = 50; }
    y += 8;
    const tx = L + W * 0.55;
    rows.forEach(([k, v]) => {
      const strong = k === "Total";
      doc.font(strong ? "Helvetica-Bold" : "Helvetica").fontSize(10).fillColor(strong ? INK : MUTED).text(k, tx, y, { width: W * 0.25, align: "right" });
      doc.fillColor(INK).text(v, cA, y, { width: R - cA - 8, align: "right" });
      y += 17;
    });
    y += 4;
    doc.rect(tx + 10, y, R - tx - 10, 30).fill(inv.status === "void" ? SOFT : WAVE);
    doc.font("Helvetica-Bold").fontSize(12).fillColor(inv.status === "void" ? MUTED : "#ffffff")
      .text(inv.status === "void" ? "Void — nothing due" : (T.balance <= 0 && T.total > 0 ? "Paid in full" : "Balance due"), tx + 20, y + 9, { width: W * 0.25 });
    if (inv.status !== "void" && !(T.balance <= 0 && T.total > 0)) doc.text(invMoney(T.balance), cA, y + 9, { width: R - cA - 8, align: "right" });
    y += 50;
    // Payment instructions + notes
    const para = (title, body) => {
      if (!body) return;
      doc.font("Helvetica").fontSize(9.5);
      const h = doc.heightOfString(body, { width: W }) + 18;
      if (y + h > bottom()) { doc.addPage(); y = 50; }
      doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text(title.toUpperCase(), L, y, { characterSpacing: 0.8 });
      doc.font("Helvetica").fontSize(9.5).fillColor(INK).text(body, L, y + 13, { width: W, lineGap: 1.5 });
      y = doc.y + 16;
    };
    // How to pay: ACH (bank details live server-side only), check, optional card link.
    const ways = [];
    if (remit.routing && remit.account) ways.push(["ACH / bank transfer", [[remit.bankName ? "Bank: " + remit.bankName : "", "Account name: " + (remit.accountName || s.company || "Safewave Technology")].filter(Boolean).join("   ·   "), "Routing (ABA): " + remit.routing + "   ·   Account: " + remit.account, remit.swift ? "SWIFT (international wires): " + remit.swift : ""].filter(Boolean).join("\n")]);
    if (s.checkAddress) ways.push(["Check", "Payable to " + (s.checkPayable || s.company || "Safewave Technology") + ", mailed to: " + String(s.checkAddress).split("\n").map((x) => x.trim()).filter(Boolean).join(", ")]);
    if (s.payLink) ways.push(["Pay online by card", String(s.payLink)]);
    if (ways.length) {
      const bodyH = ways.reduce((h, w) => h + doc.font("Helvetica").fontSize(9.5).heightOfString(w[1], { width: W - 140 }) + 8, 0) + 44;
      if (y + bodyH > bottom()) { doc.addPage(); y = 50; }
      doc.rect(L, y, W, bodyH).fill(SOFT);
      doc.font("Helvetica-Bold").fontSize(8).fillColor(MUTED).text("HOW TO PAY", L + 12, y + 10, { characterSpacing: 0.8 });
      let py = y + 26;
      ways.forEach(([k, v]) => {
        doc.font("Helvetica-Bold").fontSize(9.5).fillColor(INK).text(k, L + 12, py, { width: 120 });
        const isLink = k === "Pay online by card";
        doc.font("Helvetica").fontSize(9.5).fillColor(isLink ? WAVE : INK).text(v, L + 128, py, { width: W - 140, link: isLink ? v : undefined, underline: isLink });
        py = doc.y + 8;
      });
      doc.font("Helvetica").fontSize(8.5).fillColor(MUTED).text("Please include invoice " + (inv.number || "") + " with your payment.", L + 12, py - 2, { width: W - 24 });
      y = y + bodyH + 14;
      if (remit.routing) {
        doc.font("Helvetica").fontSize(8).fillColor(MUTED).text("Our bank details never change by email. If you receive a request to pay a different account, call us to confirm first.", L, y, { width: W });
        y = doc.y + 12;
      }
    }
    para(ways.length ? "Payment note" : "How to pay", s.paymentInstructions || "");
    para("Notes", inv.notes || "");
    // Footer (inside the bottom margin, so it never spills onto a blank page)
    doc.page.margins.bottom = 0;
    doc.font("Helvetica").fontSize(8.5).fillColor(MUTED)
      .text((s.footer || "Thank you for supporting accessibility and safety for the Deaf and hard-of-hearing community.") + "  ·  " + (s.website || "safewavetech.com"),
        L, doc.page.height - 50, { width: W, align: "center", lineBreak: false });
    doc.end();
  });
}
// INVOICE-PDF-END
async function invoiceSettings() { const s = await db.collection("settings").doc("invoicing").get(); return s.exists ? s.data() : {}; }
// Bank details for ACH. Kept server-only (server_keys has no client access);
// the app sees only the last 4 digits via settings/invoicing.remit.
async function invoiceRemit() { const s = await db.collection("server_keys").doc("invoice_remit").get(); return s.exists ? s.data() : {}; }
function abaValid(r) { if (!/^\d{9}$/.test(r)) return false; const d = r.split("").map(Number); return (3 * (d[0] + d[3] + d[6]) + 7 * (d[1] + d[4] + d[7]) + (d[2] + d[5] + d[8])) % 10 === 0; }
async function requireFinanceGroup(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const email = String((request.auth.token && request.auth.token.email) || "").toLowerCase();
  if (email === "jared@safewavetech.com") throw new HttpsError("permission-denied", "View-only.");
  const me = await db.collection("users").doc(request.auth.uid).get();
  if (me.exists && me.data().role === "superadmin") return email;
  if (email === "trevon@safewavetech.com") return email;
  const fin = await db.collection("settings").doc("finance").get();
  const list = ((fin.exists && fin.data().emails) || []).map((e) => String(e || "").toLowerCase());
  if (email && list.includes(email)) return email;
  throw new HttpsError("permission-denied", "Only the finance group can change payment details.");
}
// Save (or clear) the ACH details printed on invoices.
exports.saveInvoiceRemit = onCall({ region: REGION }, async (request) => {
  const by = await requireFinanceGroup(request);
  const d = request.data || {};
  if (d.clear) {
    await db.collection("server_keys").doc("invoice_remit").delete();
    await db.collection("settings").doc("invoicing").set({ remit: { hasAch: false, updatedAt: new Date().toISOString(), updatedBy: by } }, { merge: true });
    return { ok: true };
  }
  const routing = String(d.routing || "").replace(/\D/g, ""), account = String(d.account || "").replace(/[^\dA-Za-z]/g, "");
  if (!abaValid(routing)) throw new HttpsError("invalid-argument", "That routing number doesn't check out. It should be the 9-digit ABA number for ACH.");
  if (!/^[\dA-Za-z]{4,17}$/.test(account)) throw new HttpsError("invalid-argument", "Account number should be 4 to 17 digits.");
  const rec = { bankName: String(d.bankName || "").slice(0, 80), accountName: String(d.accountName || "").slice(0, 120), routing, account, swift: String(d.swift || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 11), updatedAt: new Date().toISOString(), updatedBy: by };
  await db.collection("server_keys").doc("invoice_remit").set(rec);
  await db.collection("settings").doc("invoicing").set({ remit: { hasAch: true, bankName: rec.bankName, accountName: rec.accountName, routingLast4: routing.slice(-4), accountLast4: account.slice(-4), swift: !!rec.swift, updatedAt: rec.updatedAt, updatedBy: by } }, { merge: true });
  return { ok: true };
});
async function loadInvoice(id) {
  const snap = await db.collection("invoices").doc(String(id || "")).get();
  if (!snap.exists) throw new HttpsError("not-found", "Invoice not found.");
  return Object.assign({ id: snap.id }, snap.data());
}
function invoiceFileName(inv) { return "Safewave-" + String(inv.number || "invoice").replace(/[^\w-]/g, "") + ".pdf"; }
// The invoice as a PDF, for download (any signed-in teammate can read invoices).
exports.invoicePdf = onCall({ region: REGION, memory: "512MiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const inv = await loadInvoice((request.data || {}).id);
  const pdf = await renderInvoicePdf(inv, await invoiceSettings(), await invoiceRemit());
  return { name: invoiceFileName(inv), pdf: pdf.toString("base64") };
});
// Email the invoice (PDF attached) from sales@ when it's connected, otherwise
// from the sender's own connected mailbox. Marks a draft as sent.
exports.sendInvoice = onCall({ region: REGION, memory: "512MiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  if (request.auth.token.email === "jared@safewavetech.com") throw new HttpsError("permission-denied", "View-only.");
  const d = request.data || {};
  const to = String(d.to || "").split(/[,;\s]+/).map((x) => x.trim()).filter((x) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(x));
  if (!to.length) throw new HttpsError("invalid-argument", "Add the customer's email address.");
  const inv = await loadInvoice(d.id);
  if (inv.status === "void") throw new HttpsError("failed-precondition", "This invoice is void.");
  const s = await invoiceSettings();
  let creds = null, via = "";
  const ib = await inboxCreds();
  if (ib && d.fromInbox !== false) { creds = { email: ib.email, pass: ib.pass, smtp: ib.smtpHost, port: ib.smtpPort }; via = "sales@"; }
  else { creds = await getCreds(request.auth.uid); via = "own"; }
  if (!creds) throw new HttpsError("failed-precondition", "Connect the sales@ inbox (Support → Connect) or your own email (Account → Connect email) first.");
  const prof = await getProfile(request.auth.uid);
  const sender = senderFrom(creds, prof);
  if (via === "sales@") sender.name = (prof.name || "Safewave") + " · Safewave";
  const T = invTotals(inv);
  let text = String(d.message || "").trim() || ("Hello,\n\nPlease find attached invoice " + inv.number + " for " + invMoney(T.balance) + ", due " + (invDate(inv.dueDate) || "on receipt") + ".\n\nThank you!");
  if (s.payLink && text.indexOf(s.payLink) < 0) text += "\n\nPay online by card: " + s.payLink + "\n(ACH and check details are on the attached invoice.)";
  const pdf = await renderInvoicePdf(inv, s, await invoiceRemit());
  try {
    await deliver(creds, sender, { to: to.join(", "), subject: "Invoice " + inv.number + " from " + (s.company || "Safewave Technology"), text, attachments: [{ filename: invoiceFileName(inv), content: pdf, contentType: "application/pdf" }] });
  } catch (e) {
    logger.error("sendInvoice failed", e && e.message);
    throw new HttpsError("internal", "Send failed — check the mailbox connection.");
  }
  const now = new Date().toISOString();
  const patch = { sentAt: now, sentTo: to.join(", "), sentBy: prof.name || creds.email, history: admin.firestore.FieldValue.arrayUnion({ at: now, by: prof.name || creds.email, text: "Emailed to " + to.join(", ") + " from " + creds.email }) };
  if (!inv.status || inv.status === "draft") patch.status = "sent";
  await db.collection("invoices").doc(inv.id).set(patch, { merge: true });
  if (inv.accountId) await logNote(inv.accountId, { user: creds.email, at: stamp(), text: "🧾 Invoice " + inv.number + " (" + invMoney(T.total) + ") emailed to " + to.join(", ") }).catch(() => {});
  return { ok: true, from: creds.email };
});
// Daily: alert whoever raised an invoice once it goes past due unpaid.
async function scanOverdueInvoices() {
  const today = new Date().toISOString().slice(0, 10);
  const qs = await db.collection("invoices").where("status", "==", "sent").get();
  let n = 0;
  for (const doc of qs.docs) {
    const inv = doc.data();
    if (!inv.dueDate || inv.dueDate >= today || inv.overdueAlertAt) continue;
    const T = invTotals(inv);
    if (T.balance <= 0) continue;
    await addNotification({ to: inv.createdByUid || "all", title: "Invoice overdue: " + (inv.number || ""), body: ((inv.billTo && (inv.billTo.company || inv.billTo.name)) || "") + " · " + invMoney(T.balance) + " was due " + invDate(inv.dueDate), link: "s-invoices:inv:" + doc.id, by: "Invoices", at: admin.firestore.FieldValue.serverTimestamp() });
    await doc.ref.set({ overdueAlertAt: new Date().toISOString() }, { merge: true });
    n++;
  }
  return n;
}

exports.scanOverdue = onSchedule({ schedule: "every day 13:00", region: REGION }, async () => {
  const now = Date.now();

  const accs = await db.collection("crm_accounts").get();
  const staleAccounts = [];
  accs.forEach((d) => {
    const a = d.data();
    if (a.archived || a.stage === "Won" || a.stage === "Lost") return;
    const last = lastActivity(a);
    if (last == null || (now - last) / 86400000 > STALE_DAYS) {
      staleAccounts.push({ id: d.id, name: a.name || "", owner: a.owner || "Unassigned", stage: a.stage || "New" });
    }
  });

  const tix = await db.collection("tickets").where("status", "==", "open").get();
  const breached = [];
  tix.forEach((d) => {
    const t = d.data();
    const hrs = (now - Date.parse(t.created || 0)) / 3600000;
    if (hrs > (SLA_HOURS[t.sev] || 24)) breached.push({ id: d.id, title: t.title || "", sev: t.sev || "medium" });
  });

  await db.collection("nudges").doc("summary").set({
    updatedAt: new Date().toISOString(),
    staleAccounts: staleAccounts.slice(0, 100),
    breachedTickets: breached.slice(0, 100),
    staleCount: staleAccounts.length,
    breachedCount: breached.length,
  });
  const overdueInv = await scanOverdueInvoices().catch((e) => { logger.warn("invoice scan failed", e && e.message); return 0; });
  const overdueTasks = await scanOverdueTasks().catch((e) => { logger.warn("task scan failed", e && e.message); return 0; });
  // Investor data room portal: sweep old codes / sessions / file tickets (see cleanupDataroomPortal).
  try { const swept = await cleanupDataroomPortal(); if (swept) logger.info(`scanOverdue: swept ${swept} old data room portal records`); }
  catch (e) { logger.warn("data room portal cleanup failed", e && e.message); }
  logger.info(`scanOverdue: ${overdueTasks} tasks newly overdue`);
  logger.info(`scanOverdue: ${staleAccounts.length} stale, ${breached.length} breached, ${overdueInv} invoices newly overdue`);
  return null;
});

// Tell the assignee once when a Build task or a Fundraising task passes its due
// date (kind "overdue": people on "focused" alerts don't get these). A task is
// flagged again only if its due date moves and it goes overdue again.
async function scanOverdueTasks() {
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const users = await db.collection("users").get();
  const byName = {};
  users.forEach((d) => { const u = d.data(); if (u.name) byName[String(u.name).toLowerCase()] = d.id; });
  const FV = admin.firestore.FieldValue;
  let n = 0;
  const bt = await db.collection("build_tasks").get();
  for (const d of bt.docs) {
    const t = d.data();
    const due = String(t.due || "").slice(0, 10);
    if (!t.assignee || !due || due >= today || t.status === "done" || t.doneAt || t.archived || t.overdueNotified === due) continue;
    const uid = byName[String(t.assignee).toLowerCase()];
    if (!uid) continue;
    await addNotification({ to: uid, kind: "overdue", title: "Overdue: " + String(t.title || "task").slice(0, 80), body: "Was due " + due, link: "s-build:task:" + d.id, by: "Command Center", at: FV.serverTimestamp() });
    await d.ref.set({ overdueNotified: due }, { merge: true });
    n++;
  }
  const rt = await db.collection("raise_tasks").where("status", "==", "open").get();
  for (const d of rt.docs) {
    const t = d.data();
    const due = String(t.due || "").slice(0, 10);
    if (!t.owner || !due || due >= today || t.overdueNotified === due) continue;
    // Generic wording: notifications are readable team-wide, raise tasks can name investors.
    await addNotification({ to: t.owner, kind: "overdue", title: "A Fundraising task is overdue", body: "Was due " + due, link: "s-raise", by: "Command Center", at: FV.serverTimestamp() });
    await d.ref.set({ overdueNotified: due }, { merge: true });
    n++;
  }
  return n;
}

/* ------------------------------------------------------------------ *
 * helpers
 * ------------------------------------------------------------------ */
async function getCreds(uid) {
  const snap = await db.collection("mail_credentials").doc(uid).get();
  const c = snap.exists ? snap.data() : null;
  return c && c.email && c.pass && c.smtp ? c : null;
}
async function getProfile(uid) {
  try { const s = await db.collection("users").doc(uid).get(); return s.exists ? (s.data() || {}) : {}; }
  catch (e) { return {}; }
}
function senderFrom(creds, prof) {
  return { email: creds.email, name: (prof && prof.name) || creds.email.split("@")[0], title: (prof && prof.title) || "", phone: (prof && prof.phone) || creds.phone || "" };
}
function mailTransport(creds) {
  const nodemailer = require("nodemailer");
  return nodemailer.createTransport({
    host: creds.smtp,
    port: Number(creds.port) || 587,
    secure: Number(creds.port) === 465,
    auth: { user: creds.email, pass: creds.pass },
  });
}
async function deliver(creds, sender, { to, subject, text, threadHeaders, attachments, icalEvent }) {
  const transport = mailTransport(creds);
  await transport.sendMail({
    ...(threadHeaders || {}),
    from: `"${(sender.name || "").replace(/"/g, "")}" <${creds.email}>`,
    to,
    subject: subject || "(no subject)",
    text: (text || "") + signatureText(sender),
    html: buildBrandedEmail(text || "", sender),
    ...(attachments && attachments.length ? { attachments } : {}),
    ...(icalEvent ? { icalEvent } : {}),
  });
}
async function logNote(accountId, note) {
  let acc = await db.collection("crm_accounts").doc(accountId).get();
  if (!acc.exists) acc = await db.collection("investors").doc(accountId).get();
  if (!acc.exists) return;
  const notes = (acc.data().notes || []).slice();
  notes.unshift(note);
  await acc.ref.set({ notes }, { merge: true });
}
function setEnrollment(ref, en, patch) {
  return ref.set({ campaign: Object.assign({}, en, patch) }, { merge: true });
}
function stamp() {
  return new Date().toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric" });
}
function renderTemplate(s, ctx) {
  return String(s == null ? "" : s).replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (ctx[k] != null ? ctx[k] : ""));
}
function serverDisplayName(a) {
  let n = (a.name || "").trim();
  if (/^https?:\/\//i.test(n) || /^www\./i.test(n)) {
    try { return new URL(/^https?:/i.test(n) ? n : "https://" + n).hostname.replace(/^www\./, ""); }
    catch (e) { return n.replace(/^https?:\/\//i, "").replace(/^www\./, "").replace(/\/.*$/, ""); }
  }
  return n;
}
function mergeCtx(a) {
  const contact = a.contact || (a.contacts && a.contacts[0] && a.contacts[0].name) || "";
  const first = (contact.trim().split(/\s+/)[0]) || "there";
  return { firstName: first, contact: contact || "there", company: serverDisplayName(a) || "your team", city: (a.location || "").split(",")[0] || "" };
}

function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function signatureText(c) {
  let s = "\n\n--\n" + (c.name || c.email);
  s += c.title ? "\n" + c.title + " · Safewave Technology" : "\nSafewave Technology";
  if (c.phone) s += "\n" + c.phone;
  s += "\n" + c.email + "\nsafewavetech.com";
  return s;
}
function buildBrandedEmail(body, c) {
  const name = esc(c.name || c.email);
  const bodyHtml = esc(body).replace(/\n/g, "<br>");
  const titleLine = c.title ? esc(c.title) + " &nbsp;·&nbsp; Safewave Technology" : "Safewave Technology";
  const contact = [
    c.phone ? esc(c.phone) : "",
    '<a href="mailto:' + esc(c.email) + '" style="color:#0aa5bd;text-decoration:none">' + esc(c.email) + "</a>",
    '<a href="https://safewavetech.com" style="color:#0aa5bd;text-decoration:none">safewavetech.com</a>',
  ].filter(Boolean).join(" &nbsp;·&nbsp; ");
  return (
    '<div style="margin:0;padding:24px 0;background:#f4f6f8">' +
      '<div style="max-width:600px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.6;color:#1a1d22">' +
        // The header is one image with its dark background and cyan rule baked in:
        // dark-mode mail apps (Gmail) recolor backgrounds but never image pixels,
        // so the white "Safe" lettering always sits on dark.
        '<div style="background:#0B0C0E;line-height:0;font-size:0">' +
          '<img src="https://safewave-command-center.web.app/brand/email-header.png" alt="Safewave" width="600" height="102" style="display:block;border:0;outline:none;width:100%;max-width:600px;height:auto">' +
        "</div>" +
        '<div style="padding:28px 28px 4px 28px">' + bodyHtml + "</div>" +
        '<div style="padding:0 28px 26px 28px"><div style="margin-top:22px;padding-top:16px;border-top:2px solid #4FD8EC">' +
          '<div style="font-weight:700;font-size:15px;color:#0B0C0E">' + name + "</div>" +
          '<div style="font-size:13px;color:#555">' + titleLine + "</div>" +
          '<div style="font-size:12px;color:#888;margin-top:6px">' + contact + "</div>" +
        "</div></div>" +
        '<div style="background:#f4f6f8;padding:14px 28px;font-size:11px;color:#9aa2ab">Safewave Technology — vibration alerts for the Deaf &amp; hard-of-hearing. <a href="https://safewavetech.com" style="color:#9aa2ab">safewavetech.com</a></div>' +
      "</div>" +
    "</div>"
  );
}
function pDate(s) { if (!s) return null; const d = Date.parse(s); return isNaN(d) ? null : d; }
function lastActivity(a) {
  const ds = [];
  (a.notes || []).forEach((n) => { const d = pDate(n.at); if (d) ds.push(d); });
  const dd = pDate(a.date);
  if (dd) ds.push(dd);
  // Stage changes, creation and restores count as activity too.
  ["stageChangedAt", "createdAt", "restoredAt"].forEach((k) => { const v = a[k] ? Date.parse(a[k]) : NaN; if (!isNaN(v)) ds.push(v); });
  return ds.length ? Math.max.apply(null, ds) : null;
}

/* ============================================================================
 * FIELD MONITOR — cross-project telemetry mirror
 * ----------------------------------------------------------------------------
 * The mobile app lives in a SEPARATE Firebase project (default: safewave-371716).
 * This scheduled function reads that project's telemetry with a read-only-in-
 * practice service account (APP_FIREBASE_SA — the JSON key, injected at deploy)
 * and mirrors it into THIS project so the super-admin Field Monitor can review
 * every wearer's band + app activity in one place.
 *   - Incremental: a cursor (field_sync/cursor) tracks the last-seen timestamp
 *     for activity_logs and history so each run only pulls new rows.
 *   - Idempotent: mirror doc id = "<srcCollection>_<srcId>", so re-runs upsert.
 *   - Bounded: caps rows/users/bands per run to stay within function limits.
 * If APP_FIREBASE_SA isn't set the function no-ops (safe before the secret is
 * provisioned). Never writes to the app project.
 * ==========================================================================*/
let _appDb = null;
function appProjectDb() {
  if (_appDb) return _appDb;
  // The app-project service-account key, provided as base64 of the JSON key file
  // (APP_FIREBASE_SA_B64) so a multi-line key survives the .env round-trip. A raw
  // single-line JSON in APP_FIREBASE_SA is also accepted as a fallback.
  let raw = "";
  if (process.env.APP_FIREBASE_SA_B64) {
    try { raw = Buffer.from(process.env.APP_FIREBASE_SA_B64, "base64").toString("utf8"); } catch (e) { raw = ""; }
  } else {
    raw = process.env.APP_FIREBASE_SA || "";
  }
  if (!raw) return null;
  let sa;
  try { sa = JSON.parse(raw); } catch (e) { logger.error("APP_FIREBASE_SA(_B64) is not valid JSON"); return null; }
  try {
    const app = admin.initializeApp(
      { credential: admin.credential.cert(sa), projectId: sa.project_id },
      "appProject"
    );
    _appDb = app.firestore();
    return _appDb;
  } catch (e) {
    // Re-init guard: if the named app already exists (warm instance), reuse it.
    try { _appDb = admin.app("appProject").firestore(); return _appDb; } catch (_) {}
    logger.error("appProjectDb init failed", e);
    return null;
  }
}

// Normalize an app-project activity_logs doc into a Field Monitor event.
function normActivity(id, d) {
  const m = d.metadata || {};
  const ms = d.timestamp && d.timestamp.toMillis ? d.timestamp.toMillis() : 0;
  return {
    src: "activity_logs", srcId: id,
    kind: d.type || "event",
    userId: d.userId || null,
    userEmail: d.userEmail || null,
    bandName: m.bandName || null,
    platform: d.devicePlatform || null,
    reason: m.reason || null,
    bleErrorCode: (m.bleErrorCode !== undefined ? m.bleErrorCode : null),
    bleReason: (m.bleReason !== undefined ? m.bleReason : null),
    firmwareVersion: m.firmwareVersion || null,
    batteryLevel: (m.batteryLevel !== undefined ? m.batteryLevel : null),
    missingPermissions: m.missingPermissions || null,
    ts: ms, mirroredAt: Date.now(),
  };
}
// Normalize an app-project history doc (a delivered notification) into an event.
function normHistory(id, d) {
  const ms = d.date && d.date.toMillis ? d.date.toMillis() : 0;
  const ackMs = d.acknowledgedAt && d.acknowledgedAt.toMillis ? d.acknowledgedAt.toMillis() : null;
  return {
    src: "history", srcId: id,
    kind: "alert",
    userId: d.userId || null,
    appName: d.appName || null,
    bundleIdentifier: d.bundleIdentifier || null,
    message: d.message || null,
    acknowledged: !!d.acknowledged,
    acknowledgedAt: ackMs,
    ts: ms, mirroredAt: Date.now(),
  };
}

exports.mirrorFieldTelemetry = onSchedule(
  { schedule: "every 5 minutes", region: REGION, timeoutSeconds: 300 },
  async () => {
    const src = appProjectDb();
    if (!src) { logger.info("mirrorFieldTelemetry skipped — APP_FIREBASE_SA not set"); return; }

    const curRef = db.collection("field_sync").doc("cursor");
    const curSnap = await curRef.get();
    const cur = curSnap.exists ? (curSnap.data() || {}) : {};
    let actMs = Number(cur.activityMs || 0);
    let histMs = Number(cur.historyMs || 0);
    const LIMIT = 500;
    let events = 0;

    // ---- activity_logs (connect/disconnect/permission/battery events) ----
    try {
      const snap = await src.collection("activity_logs")
        .where("timestamp", ">", admin.firestore.Timestamp.fromMillis(actMs))
        .orderBy("timestamp", "asc").limit(LIMIT).get();
      let batch = db.batch(), n = 0;
      for (const doc of snap.docs) {
        const ev = normActivity(doc.id, doc.data());
        batch.set(db.collection("field_events").doc("activity_logs_" + doc.id), ev, { merge: true });
        if (ev.ts > actMs) actMs = ev.ts;
        events++; if (++n >= 450) { await batch.commit(); batch = db.batch(); n = 0; }
      }
      if (n) await batch.commit();
    } catch (e) { logger.error("mirror activity_logs failed", e); }

    // ---- history (delivered notifications + button-ack) ----
    try {
      const snap = await src.collection("history")
        .where("date", ">", admin.firestore.Timestamp.fromMillis(histMs))
        .orderBy("date", "asc").limit(LIMIT).get();
      let batch = db.batch(), n = 0;
      for (const doc of snap.docs) {
        const ev = normHistory(doc.id, doc.data());
        batch.set(db.collection("field_events").doc("history_" + doc.id), ev, { merge: true });
        if (ev.ts > histMs) histMs = ev.ts;
        events++; if (++n >= 450) { await batch.commit(); batch = db.batch(); n = 0; }
      }
      if (n) await batch.commit();
    } catch (e) { logger.error("mirror history failed", e); }

    // ---- roster: mirror users + live band status (full bounded snapshot) ----
    let users = 0, bands = 0;
    try {
      const snap = await src.collection("users").limit(2000).get();
      let batch = db.batch(), n = 0;
      for (const doc of snap.docs) {
        const u = doc.data() || {};
        batch.set(db.collection("field_users").doc(doc.id), {
          userId: doc.id,
          name: u.name || u.displayName || null,
          email: u.email || null,
          bandName: u.bandName || (Array.isArray(u.bands) ? (u.bands[0] || null) : null),
          organizationId: u.organizationId || null,
          mirroredAt: Date.now(),
        }, { merge: true });
        users++; if (++n >= 450) { await batch.commit(); batch = db.batch(); n = 0; }
      }
      if (n) await batch.commit();
    } catch (e) { logger.error("mirror users failed", e); }
    try {
      const snap = await src.collection("bands").limit(2000).get();
      let batch = db.batch(), n = 0;
      for (const doc of snap.docs) {
        const b = doc.data() || {};
        batch.set(db.collection("field_bands").doc(doc.id), {
          bandId: doc.id,
          name: b.name || doc.id,
          assignedUserId: b.assignedUserId || null,
          isConnected: (b.isConnected !== undefined ? b.isConnected : null),
          batteryLevel: (b.batteryLevel !== undefined ? b.batteryLevel : null),
          ancsStatus: (b.ancsStatus !== undefined ? b.ancsStatus : null),
          firmwareVersion: b.firmwareVersion || null,
          lastConnected: b.lastConnected && b.lastConnected.toMillis ? b.lastConnected.toMillis() : null,
          lastDisconnected: b.lastDisconnected && b.lastDisconnected.toMillis ? b.lastDisconnected.toMillis() : null,
          mirroredAt: Date.now(),
        }, { merge: true });
        bands++; if (++n >= 450) { await batch.commit(); batch = db.batch(); n = 0; }
      }
      if (n) await batch.commit();
    } catch (e) { logger.error("mirror bands failed", e); }

    await curRef.set({ activityMs: actMs, historyMs: histMs, lastRunAt: Date.now(), lastCounts: { events, users, bands } }, { merge: true });
    logger.info("mirrorFieldTelemetry done", { events, users, bands });
  }
);

/* ------------------------------------------------------------------ *
 * TEAM SIGN-INS — when each teammate first signed in, last signed in
 * and was last active, from Firebase Auth's own records. Super admin and
 * the oversight accounts only (the same people who see the Users screen).
 * lastRefreshTime moves roughly hourly while someone has the app open, so
 * it is the best "last active" for the time before the app logged sessions.
 * ------------------------------------------------------------------ */
const SIGNIN_VIEWERS = ["jared@safewavetech.com", "trevon@safewavetech.com"];
exports.teamSignIns = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const me = await db.collection("users").doc(request.auth.uid).get();
  const email = String(request.auth.token.email || "").toLowerCase();
  const ok = (me.exists && me.data().role === "superadmin") || SIGNIN_VIEWERS.includes(email);
  if (!ok) throw new HttpsError("permission-denied", "Super admin only.");
  const out = [];
  let page;
  do {
    page = await admin.auth().listUsers(1000, page && page.pageToken);
    page.users.forEach((u) => out.push({
      uid: u.uid,
      email: u.email || "",
      created: u.metadata.creationTime || null,
      lastSignIn: u.metadata.lastSignInTime || null,
      lastActive: u.metadata.lastRefreshTime || null,
      disabled: !!u.disabled,
    }));
  } while (page.pageToken);
  return { users: out };
});

/* ------------------------------------------------------------------ *
 * VIDEO VIEWS — who watched the training video, for how long, and which
 * chapters. The /training/ page is public (no sign-in), so it reports
 * here instead of writing Firestore itself:
 *  - a teammate signed in to Command Center in the same browser sends
 *    their ID token, and the view is tied to their account;
 *  - anyone else is a guest, identified only by the name they typed.
 * Each viewing session is one video_views/{id} doc. Counters only move
 * forward and watched time is capped by real elapsed time, so a replayed
 * or forged beacon cannot inflate a view. Read by super admin + oversight
 * (Users screen); written only here.
 * ------------------------------------------------------------------ */
const VIDEO_CHAPTERS = {
  training: ["overview", "setup", "people", "alerts", "phone", "aware", "messaging", "health", "wrap-up"],
};
const VIEW_ORIGINS = ["https://safewave-command-center.web.app", "https://safewave-command-center.firebaseapp.com"];
function viewDevice(ua) {
  ua = String(ua || "");
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Mac OS X/.test(ua) ? "Mac" : /Windows/.test(ua) ? "Windows" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux" : "Other";
  const br = /Edg\//.test(ua) ? "Edge" : /CriOS|Chrome\//.test(ua) ? "Chrome" : /FxiOS|Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "";
  return br ? os + " · " + br : os;
}
/* ------------------------------------------------------------------ *
 * SAFEWAVE VIDEO — guests. Video calls run browser-to-browser (WebRTC); the
 * team signals through Firestore (call_rooms/{meetingId}/peers + msgs). People
 * outside the company have no account, so their browser signals through this
 * endpoint instead, holding only the meeting's guest key (from their invite
 * link) and a per-guest token. Guests never touch Firestore directly and can
 * see nothing but the room they were invited to.
 * ------------------------------------------------------------------ */
function meetRoomOpen(m) {
  if (!m || m.status === "cancelled") return false;
  const start = Date.parse(m.start), end = start + (Number(m.durMin) || 60) * 60000;
  if (m.instant) return Date.now() < end + 4 * 3600e3;
  return Date.now() > start - 60 * 60000 && Date.now() < end + 4 * 3600e3;
}
exports.meetGuest = onRequest({ region: REGION, maxInstances: 20, memory: "512MiB" }, async (req, res) => {
  const origin = req.get("Origin") || "";
  if (VIEW_ORIGINS.includes(origin)) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); }
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Content-Type"); res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).send("POST only"); return; }
  if (origin && !VIEW_ORIGINS.includes(origin)) { res.status(403).send("origin"); return; }
  let b = req.body;
  try { if (typeof b === "string") b = JSON.parse(b); else if (Buffer.isBuffer(b)) b = JSON.parse(b.toString("utf8")); } catch (e) { res.status(400).json({ error: "json" }); return; }
  b = b || {};
  const mid = String(b.m || "").replace(/[^\w-]/g, "").slice(0, 64);
  const key = String(b.k || "");
  if (!mid || !key) { res.status(400).json({ error: "link" }); return; }
  const msnap = await db.collection("meetings").doc(mid).get();
  const m = msnap.exists ? msnap.data() : null;
  if (!m || !m.roomKey || m.roomKey.length !== key.length || !crypto.timingSafeEqual(Buffer.from(m.roomKey), Buffer.from(key))) { res.status(403).json({ error: "This meeting link isn't valid." }); return; }
  const room = db.collection("call_rooms").doc(mid);
  const now = Date.now();
  const a = String(b.a || "");
  if (a === "info") { res.json({ title: m.title || "Meeting", start: m.start, durMin: m.durMin || 60, tz: m.tz || "", open: meetRoomOpen(m), lobby: m.lobby !== false, cancelled: m.status === "cancelled" }); return; }
  if (!meetRoomOpen(m)) { res.status(409).json({ error: m.status === "cancelled" ? "This meeting was cancelled." : "This meeting room opens an hour before the start time." }); return; }
  if (a === "join") {
    const name = String(b.name || "").replace(/[<>]/g, "").trim().slice(0, 60);
    if (!name) { res.status(400).json({ error: "Enter your name." }); return; }
    const live = await room.collection("peers").where("lastSeen", ">", now - 40000).get();
    if (live.size >= 12) { res.status(429).json({ error: "This meeting is full." }); return; }
    const pid = "g" + crypto.randomBytes(6).toString("hex");
    const tok = crypto.randomBytes(18).toString("hex");
    await room.collection("peers").doc(pid).set({ name, kind: "guest", status: m.lobby === false ? "in" : "waiting", joinedAt: now, lastSeen: now, tokHash: crypto.createHash("sha256").update(tok).digest("hex") });
    await room.set({ meetingId: mid, title: m.title || "", lastActive: now }, { merge: true });
    res.json({ peerId: pid, token: tok, title: m.title || "Meeting" });
    return;
  }
  // Everything else needs the guest's own token.
  const pid = String(b.p || "").replace(/[^\w-]/g, "").slice(0, 40);
  const pref = room.collection("peers").doc(pid);
  const ps = await pref.get();
  if (!ps.exists || ps.data().kind !== "guest" || ps.data().tokHash !== crypto.createHash("sha256").update(String(b.t || "")).digest("hex")) { res.status(403).json({ error: "session" }); return; }
  if (ps.data().status === "removed") { res.json({ status: "removed" }); return; }
  if (a === "send") {
    if (ps.data().status !== "in") { res.status(403).json({ error: "waiting" }); return; }
    const to = String(b.to || "").replace(/[^\w-]/g, "").slice(0, 40);
    const type = String(b.type || "");
    const data = b.data == null ? null : b.data;
    if (!to || !["offer", "answer", "ice", "bye"].includes(type)) { res.status(400).json({ error: "msg" }); return; }
    if (JSON.stringify(data || "").length > 60000) { res.status(413).json({ error: "size" }); return; }
    await room.collection("msgs").add({ from: pid, to, type, data, at: now });
    res.json({ ok: true });
    return;
  }
  if (a === "leave") { await pref.set({ lastSeen: 0, status: "left" }, { merge: true }); res.json({ ok: true }); return; }
  // A guest's own transcript lines and chat messages, for the meeting notes.
  if (a === "log") {
    if (ps.data().status !== "in") { res.status(403).json({ error: "waiting" }); return; }
    if ((ps.data().logs || 0) > 4000) { res.status(429).json({ error: "limit" }); return; }
    const kind = b.kind === "chat" ? "chat" : "speech";
    const text = String(b.text || "").slice(0, 2000);
    const files = meetFiles(b.files);
    if (!text.trim() && !files.length) { res.status(400).json({ error: "empty" }); return; }
    await room.collection("log").add({ kind, text, files, name: ps.data().name || "Guest", pid, guest: true, at: now });
    await Promise.all([pref.set({ logs: admin.firestore.FieldValue.increment(1) }, { merge: true }), room.set({ lastLogAt: now, lastActive: now }, { merge: true })]);
    res.json({ ok: true });
    return;
  }
  // A file or photo a guest attaches in the call chat (they have no Storage access of their own).
  if (a === "upload") {
    if (ps.data().status !== "in") { res.status(403).json({ error: "waiting" }); return; }
    if ((ps.data().uploads || 0) >= 30) { res.status(429).json({ error: "You've shared the most files allowed in one call." }); return; }
    let buf;
    try { buf = Buffer.from(String(b.data || ""), "base64"); } catch (e) { buf = null; }
    if (!buf || !buf.length) { res.status(400).json({ error: "empty" }); return; }
    if (buf.length > 7 * 1024 * 1024) { res.status(413).json({ error: "Files from guests can be up to 7 MB." }); return; }
    const url = await meetSaveFile(mid, String(b.name || "file"), String(b.type || "application/octet-stream"), buf);
    await pref.set({ uploads: admin.firestore.FieldValue.increment(1) }, { merge: true });
    res.json({ url });
    return;
  }
  if (a === "poll") {
    await pref.set({ lastSeen: now }, { merge: true });
    const [peers, msgs] = await Promise.all([room.collection("peers").where("lastSeen", ">", now - 40000).get(), room.collection("msgs").where("to", "==", pid).get()]);
    const out = msgs.docs.map((d) => Object.assign({ id: d.id }, d.data())).sort((x, y) => (x.at || 0) - (y.at || 0));
    if (msgs.size) { const batch = db.batch(); msgs.docs.forEach((d) => batch.delete(d.ref)); await batch.commit(); }
    // Someone still in the lobby sees nobody until they're let in.
    res.json({ status: ps.data().status, peers: ps.data().status !== "in" ? [] : peers.docs.filter((d) => d.id !== pid).map((d) => { const x = d.data(); return { id: d.id, name: x.name, kind: x.kind, status: x.status, joinedAt: x.joinedAt }; }), msgs: out });
    return;
  }
  res.status(400).json({ error: "action" });
});

// Files shared in a call's chat live in Storage under meet/<meetingId>/ and
// travel as download links (the token in the link is what lets guests open them).
function meetFiles(list) {
  return (Array.isArray(list) ? list : []).slice(0, 6).map((f) => ({
    name: String((f && f.name) || "file").slice(0, 120), type: String((f && f.type) || "").slice(0, 80),
    size: Number(f && f.size) || 0, url: String((f && f.url) || ""),
  })).filter((f) => /^https:\/\/firebasestorage\.googleapis\.com\//.test(f.url));
}
async function meetSaveFile(mid, name, type, buf) {
  const bucket = admin.storage().bucket();
  const safe = name.replace(/[^\w.\- ]+/g, "_").slice(-100) || "file";
  const path = "meet/" + mid + "/" + crypto.randomBytes(6).toString("hex") + "/" + safe;
  const token = crypto.randomUUID();
  await bucket.file(path).save(buf, { resumable: false, metadata: { contentType: type.slice(0, 100), metadata: { firebaseStorageDownloadTokens: token } } });
  return "https://firebasestorage.googleapis.com/v0/b/" + bucket.name + "/o/" + encodeURIComponent(path) + "?alt=media&token=" + token;
}

/* ------------------------------------------------------------------ *
 * MEETING NOTES — every call keeps a log (call_rooms/{id}/log): each
 * person's own live-caption lines and chat messages (with shared files).
 * When the meeting ends (someone taps End for everyone, the last teammate
 * leaves, or the room sits empty a few minutes — sweepCalls), the log is
 * summarized (the AI model when ANTHROPIC_API_KEY is set, built-in rules
 * otherwise), saved on the meeting (meetings/{id}.callNotes) and emailed to
 * the participants with the action items and the full transcript attached.
 * ------------------------------------------------------------------ */
function callTime(ms, tz) { return new Date(ms).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: tz || "America/New_York" }); }
function callTranscript(m, lines, tz) {
  const head = (m.title || "Meeting") + " — " + new Date(lines.length ? lines[0].at : Date.now()).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: tz }) + "\n" +
    "Transcript from the call's captions (CC) plus the call chat.\n\n";
  return head + lines.map((l) => "[" + callTime(l.at, tz) + "] " + (l.kind === "chat" ? "(chat) " : "") + (l.name || "Someone") + ": " + (l.text || "") +
    (l.files && l.files.length ? (l.text ? " " : "") + l.files.map((f) => "[file: " + f.name + " " + f.url + "]").join(" ") : "")).join("\n") + "\n";
}
async function aiMeetingNotes(m, people, transcript) {
  const key = process.env.ANTHROPIC_API_KEY || "";
  if (!key) return null;
  const sys = "You write meeting notes for Safewave Technology (maker of the Safewave Band, a vibration-alert wristband for people who are Deaf or hard of hearing).\n" +
    "The transcript comes from live captions: each participant's browser captioned their own microphone, so expect mis-heard words, missing punctuation and occasional duplicated lines (a mic can pick up someone else). Lines marked (chat) were typed in the call chat. Merge sensibly and never invent facts, names, numbers or commitments that aren't there.\n" +
    "Reply with ONLY a JSON object: {\"summary\": 2-5 plain sentences on what was discussed and where things landed, \"decisions\": [short strings], \"actions\": [{\"task\": a clear next step starting with a verb, \"owner\": the participant's name who took it on or was asked (\"Unassigned\" if unclear), \"due\": the deadline as said (\"\" if none)}], \"topics\": [2-6 short topic labels]}. Use empty arrays when there's nothing.";
  const usr = "Meeting: " + (m.title || "Meeting") + (m.acctName ? " (with " + m.acctName + ")" : "") + "\nParticipants: " + people.join(", ") + (m.notes ? "\nAgenda: " + String(m.notes).slice(0, 2000) : "") + "\n\n" + transcript.slice(-150000);
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 2000, system: sys, messages: [{ role: "user", content: usr }] }) });
  if (!r.ok) { logger.warn("aiMeetingNotes http " + r.status); return null; }
  const j = await r.json();
  const txt = ((j.content || []).find((c) => c.type === "text") || {}).text || "";
  const mm = txt.match(/\{[\s\S]*\}/);
  if (!mm) return null;
  const o = JSON.parse(mm[0]);
  if (!o.summary) return null;
  return {
    summary: String(o.summary).slice(0, 2000),
    decisions: (Array.isArray(o.decisions) ? o.decisions : []).slice(0, 12).map((x) => String(x).slice(0, 300)),
    actions: (Array.isArray(o.actions) ? o.actions : []).slice(0, 20).map((x) => ({ task: String((x && x.task) || "").slice(0, 300), owner: String((x && x.owner) || "Unassigned").slice(0, 80), due: String((x && x.due) || "").slice(0, 60) })).filter((x) => x.task),
    topics: (Array.isArray(o.topics) ? o.topics : []).slice(0, 6).map((x) => String(x).slice(0, 60)),
    by: "ai",
  };
}
function ruleMeetingNotes(m, people, lines, durMin) {
  const said = lines.filter((l) => l.text);
  const actRe = /\b(i'll|i will|we'll|we will|we need to|we should|let's|let us|action item|follow up|follow-up|to-do|todo|can you|could you|please|send (over|you|me)|by (monday|tuesday|wednesday|thursday|friday|next week|end of|eod|tomorrow))\b/i;
  const decRe = /\b(we decided|decided to|we agreed|agreed to|let's go with|we're going with|going forward)\b/i;
  const seen = {};
  const actions = [];
  said.forEach((l) => {
    if (!actRe.test(l.text) || l.text.length < 12) return;
    const k = l.text.toLowerCase().slice(0, 60); if (seen[k]) return; seen[k] = 1;
    actions.push({ task: l.text.slice(0, 300), owner: /\b(i'll|i will)\b/i.test(l.text) ? (l.name || "Unassigned") : "Unassigned", due: ((l.text.match(/\bby ([a-z]+( [a-z]+)?)\b/i) || [])[1] || "") });
  });
  const decisions = said.filter((l) => decRe.test(l.text)).map((l) => l.text.slice(0, 300)).slice(0, 8);
  const spoken = lines.filter((l) => l.kind === "speech").length, chats = lines.filter((l) => l.kind === "chat").length;
  return {
    summary: people.length + " " + (people.length === 1 ? "person" : "people") + " met for about " + durMin + " min (" + people.join(", ") + "). " +
      spoken + " captioned lines and " + chats + " chat message" + (chats === 1 ? "" : "s") + " were recorded. These notes pull out likely action items and decisions automatically — the full caption transcript is attached.",
    decisions, actions: actions.slice(0, 15), topics: [], by: "rules",
  };
}
function meetingNotesText(m, rec, when, durMin, people, files) {
  const out = [];
  out.push("Meeting notes — " + (m.title || "Meeting"));
  out.push(when + " · about " + durMin + " min" + (m.acctName ? " · " + m.acctName : ""));
  out.push("Attended: " + people.join(", "));
  out.push("");
  out.push("SUMMARY");
  out.push(rec.summary);
  if (rec.decisions.length) { out.push(""); out.push("DECISIONS"); rec.decisions.forEach((d) => out.push("• " + d)); }
  out.push(""); out.push("ACTION ITEMS");
  if (rec.actions.length) rec.actions.forEach((a) => out.push("• " + a.task + " — " + (a.owner || "Unassigned") + (a.due ? " (due " + a.due + ")" : "")));
  else out.push("• None captured");
  if (files.length) { out.push(""); out.push("FILES SHARED"); files.forEach((f) => out.push("• " + f.name + ": " + f.url)); }
  out.push("");
  out.push("The full transcript and chat are attached. Notes are made automatically from live captions, so double-check anything important.");
  return out.join("\n");
}
async function summarizeCall(mid, why) {
  const roomRef = db.collection("call_rooms").doc(mid);
  const now = Date.now();
  const claim = await db.runTransaction(async (tx) => {
    const r = await tx.get(roomRef);
    const d = r.exists ? r.data() : {};
    if (d.summarizingAt && now - d.summarizingAt < 5 * 60e3) return null;
    if (!((d.lastLogAt || 0) > (d.lastSummaryAt || 0))) return null;
    tx.set(roomRef, { summarizingAt: now }, { merge: true });
    return { since: d.lastSummaryAt || 0 };
  });
  if (!claim) return { skipped: true };
  try {
    const [ms, logs, peers] = await Promise.all([db.collection("meetings").doc(mid).get(), roomRef.collection("log").orderBy("at").limit(6000).get(), roomRef.collection("peers").get()]);
    const m = ms.exists ? ms.data() : { title: "Meeting" };
    const lines = logs.docs.map((d) => d.data()).filter((l) => (l.text && String(l.text).trim()) || (l.files && l.files.length));
    const upto = lines.length ? lines[lines.length - 1].at : now;
    const fresh = lines.filter((l) => l.at > claim.since).length;
    // A trickle of late lines after notes went out (someone's last caption) isn't worth a second email.
    if (!lines.length || (claim.since && fresh < 5)) { await roomRef.set({ lastSummaryAt: upto, summarizingAt: 0 }, { merge: true }); return { skipped: true }; }
    const tz = m.tz || "America/New_York";
    const ps = peers.docs.map((d) => d.data()).filter((p) => p.status !== "waiting" && p.name);
    const people = [];
    ps.concat(lines).forEach((p) => { const n = String(p.name || "").trim(); if (n && people.indexOf(n) < 0) people.push(n); });
    const t0 = Math.min.apply(null, ps.map((p) => p.joinedAt || upto).concat([lines[0].at]));
    const durMin = Math.max(1, Math.round((upto - t0) / 60000));
    const transcript = callTranscript(m, lines, tz);
    let rec = null;
    try { rec = await aiMeetingNotes(m, people, transcript); } catch (e) { logger.warn("aiMeetingNotes failed", e && e.message); }
    if (!rec) rec = ruleMeetingNotes(m, people, lines, durMin);
    const files = [];
    lines.forEach((l) => (l.files || []).forEach((f) => { if (!files.some((x) => x.url === f.url)) files.push({ name: f.name, url: f.url }); }));
    const when = new Date(t0).toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: tz, timeZoneName: "short" });
    const text = meetingNotesText(m, rec, when, durMin, people, files);
    // Who gets it: teammates who joined or were invited; outside guests who were invited, when a guest took part.
    const users = await db.collection("users").get();
    const byUid = {}, byName = {};
    users.forEach((u) => { const x = u.data() || {}; if (x.email) { byUid[u.id] = { name: x.name || "", email: String(x.email).toLowerCase(), uid: u.id }; if (x.name) byName[String(x.name).toLowerCase()] = byUid[u.id]; } });
    const to = [], teamUids = [];
    const add = (p) => { if (p && p.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email) && to.indexOf(String(p.email).toLowerCase()) < 0) to.push(String(p.email).toLowerCase()); if (p && p.uid && teamUids.indexOf(p.uid) < 0) teamUids.push(p.uid); };
    ps.forEach((p) => { if (p.uid) add(byUid[p.uid]); });
    (m.attendeeUids || []).forEach((u) => add(byUid[u]));
    (m.attendees || []).forEach((n) => add(byName[String(n).toLowerCase()]));
    if (ps.some((p) => p.kind === "guest" && p.status !== "removed")) (m.guests || []).forEach((g) => add({ email: g.email }));
    let sentTo = 0, via = "";
    const ib = await inboxCreds();
    let mail = ib ? { creds: { email: ib.email, pass: ib.pass, smtp: ib.smtpHost, port: ib.smtpPort }, sender: { email: ib.email, name: "Safewave", title: "", phone: "" } } : await digestSender();
    if (mail && to.length) {
      try {
        await deliver(mail.creds, mail.sender, { to: to.join(", "), subject: (claim.since ? "Updated meeting notes: " : "Meeting notes: ") + (m.title || "Meeting"), text,
          attachments: [{ filename: "transcript.txt", content: transcript, contentType: "text/plain; charset=utf-8" }] });
        sentTo = to.length; via = mail.creds.email;
      } catch (e) { logger.error("meeting notes email failed", e && e.message); }
    }
    const recap = Object.assign({}, rec, { at: now, durMin, people, files, lines: lines.length, sentTo, via, emailed: sentTo > 0, text });
    if (ms.exists) await db.collection("meetings").doc(mid).set({ callNotes: recap }, { merge: true });
    for (const u of teamUids) {
      await addNotification({ to: u, title: "Meeting notes: " + (m.title || "Meeting"), body: rec.actions.length ? rec.actions.length + " action item" + (rec.actions.length === 1 ? "" : "s") + (sentTo ? " · emailed to participants" : "") : "Summary and transcript are ready", link: "s-calendar:meet:" + mid, kind: "task", by: "Safewave video", at: admin.firestore.FieldValue.serverTimestamp() }).catch(() => {});
    }
    await roomRef.set({ lastSummaryAt: upto, summarizingAt: 0, summarizedAt: now }, { merge: true });
    return { sent: sentTo, actions: rec.actions.length, by: rec.by };
  } catch (e) {
    await roomRef.set({ summarizingAt: 0 }, { merge: true }).catch(() => {});
    throw e;
  }
}
// End for everyone (or the last teammate leaving): write and send the notes now.
exports.finishMeeting = onCall({ region: REGION, timeoutSeconds: 180, memory: "512MiB" }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const id = String((request.data || {}).id || "").replace(/[^\w-]/g, "").slice(0, 64);
  const ms = await db.collection("meetings").doc(id).get();
  if (!ms.exists) throw new HttpsError("not-found", "Meeting not found.");
  const m = ms.data();
  if (m.restricted && !(m.attendeeUids || []).includes(request.auth.uid)) {
    const prof = await getProfile(request.auth.uid);
    if (prof.role !== "superadmin") throw new HttpsError("permission-denied", "Not on this meeting.");
  }
  if ((request.data || {}).end) {
    await db.collection("call_rooms").doc(id).set({ endedAt: Date.now() }, { merge: true });
    await ms.ref.set({ endedAt: new Date().toISOString() }, { merge: true });
  }
  // Give everyone's last captions a moment to land.
  await new Promise((r) => setTimeout(r, 5000));
  return await summarizeCall(id, "finish");
});
// Rooms that went quiet without anyone tapping End: once nobody has been in
// for 3 minutes, send the notes.
exports.sweepCalls = onSchedule({ schedule: "every 5 minutes", region: REGION, timeoutSeconds: 300, memory: "512MiB" }, async () => {
  const now = Date.now();
  const rooms = await db.collection("call_rooms").where("lastActive", ">=", now - 24 * 3600e3).get();
  for (const r of rooms.docs) {
    const d = r.data();
    const live = await r.ref.collection("peers").where("lastSeen", ">", now - 3 * 60e3).get();
    if (live.docs.some((p) => p.data().status === "in")) continue;
    // An instant call ("Meet now") is over once nobody's in it: it drops off Upcoming.
    if (!d.endedAt) {
      const m = await db.collection("meetings").doc(r.id).get().catch(() => null);
      if (m && m.exists && m.data().instant && !m.data().endedAt) { await m.ref.set({ endedAt: new Date().toISOString() }, { merge: true }); await r.ref.set({ endedAt: now }, { merge: true }); }
    }
    if (!((d.lastLogAt || 0) > (d.lastSummaryAt || 0))) continue;
    try { await summarizeCall(r.id, "sweep"); } catch (e) { logger.error("sweepCalls", r.id, e && e.message); }
  }
});

exports.videoView = onRequest({ region: REGION }, async (req, res) => {
  const origin = req.get("Origin") || "";
  if (VIEW_ORIGINS.includes(origin)) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); }
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Content-Type"); res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).send("POST only"); return; }
  if (origin && !VIEW_ORIGINS.includes(origin)) { res.status(403).send("origin"); return; }
  let b = req.body;
  try { if (typeof b === "string") b = JSON.parse(b); else if (Buffer.isBuffer(b)) b = JSON.parse(b.toString("utf8")); } catch (e) { res.status(400).send("json"); return; }
  b = b || {};
  const id = String(b.id || "");
  const video = String(b.video || "");
  const chapterIds = VIDEO_CHAPTERS[video];
  if (!/^[a-z0-9]{16,40}$/.test(id) || !chapterIds) { res.status(400).send("bad view"); return; }
  const duration = Math.max(0, Math.min(Number(b.duration) || 0, 4 * 3600));
  const cap = (duration || 7200) * 3; // nobody watches one session more than three times over
  const watched = Math.max(0, Math.min(Number(b.watched) || 0, cap));
  const position = Math.max(0, Math.min(Number(b.position) || 0, duration || cap));
  const chapters = {};
  if (b.chapters && typeof b.chapters === "object") {
    chapterIds.forEach((c) => { const v = Number(b.chapters[c]); if (v > 0) chapters[c] = Math.min(v, cap); });
  }

  let uid = null, email = "", name = "";
  if (b.token) {
    try {
      const t = await admin.auth().verifyIdToken(String(b.token));
      uid = t.uid; email = String(t.email || "");
      const u = await db.collection("users").doc(uid).get();
      name = (u.exists && (u.data().name || "")) || t.name || email.split("@")[0] || "";
    } catch (e) { uid = null; }
  }
  if (!uid) name = String(b.guest || "").replace(/\s+/g, " ").trim().slice(0, 60);

  const ref = db.collection("video_views").doc(id);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const now = Date.now();
      const old = snap.exists ? snap.data() : null;
      if (old && old.uid && uid && old.uid !== uid) throw new Error("owner");
      if (old && old.uid && !uid) { uid = old.uid; email = old.email || ""; name = old.name || ""; } // a token that lapsed mid-view keeps the view's owner
      const started = old && old.startedAt && old.startedAt.toMillis ? old.startedAt.toMillis() : now;
      const elapsed = Math.max(0, (now - started) / 1000);
      const allow = elapsed * 2.2 + 30; // playback at up to 2x, plus a little slack
      const merged = Object.assign({}, (old && old.chapters) || {});
      Object.keys(chapters).forEach((c) => { merged[c] = Math.max(merged[c] || 0, Math.min(chapters[c], allow)); });
      const doc = {
        video, uid: uid || null, email: uid ? email : "", name: name || (old && old.name) || "",
        guest: !uid,
        watchedSeconds: Math.max((old && old.watchedSeconds) || 0, Math.min(watched, allow)),
        furthestSeconds: Math.max((old && old.furthestSeconds) || 0, position),
        durationSeconds: duration || (old && old.durationSeconds) || 0,
        chapters: merged,
        completed: !!((old && old.completed) || b.ended === true || (duration && position >= duration - 20)),
        device: viewDevice(req.get("User-Agent")),
        lastAt: admin.firestore.FieldValue.serverTimestamp(),
        beats: admin.firestore.FieldValue.increment(1),
      };
      if (!old) doc.startedAt = admin.firestore.FieldValue.serverTimestamp();
      if (old && (old.beats || 0) > 2000) throw new Error("too many");
      tx.set(ref, doc, { merge: true });
    });
  } catch (e) {
    res.status(e && e.message === "owner" ? 403 : 429).send("rejected"); return;
  }
  res.status(204).send("");
});

/* ------------------------------------------------------------------ *
 * TICKET INTAKE  →  tickets/{id}
 * Support messages from the Safewave phone app and the customer dashboard
 * (Firebase project safewave-371716, collection contact_submissions) are
 * forwarded here by that project's forwardSupportToCommandCenter function,
 * so every complaint lands on one Support board.
 *
 * No shared secret: the caller sends a Google-signed ID token for its own
 * service account. We check it with Google (signature, expiry, audience) and
 * only accept the app project's service accounts.
 * ------------------------------------------------------------------ */
const INTAKE_AUDIENCE = "https://us-central1-safewave-command-center.cloudfunctions.net/ticketIntake";
const INTAKE_CALLERS = [
  "393568702648-compute@developer.gserviceaccount.com", // safewave-371716 default compute SA (Cloud Functions v2)
  "safewave-371716@appspot.gserviceaccount.com",
];
const SAFETY_WORDS = /\b(fire|smoke|alarm (didn'?t|did not|never)|missed (an )?alert|didn'?t (buzz|vibrate|alert)|no (buzz|vibration)|overheat|hot|burn|swell|battery (swell|bulg)|injur|emergency)\b/i;

async function verifyCaller(req) {
  const h = req.get("authorization") || "";
  const tok = h.startsWith("Bearer ") ? h.slice(7) : "";
  if (!tok) return null;
  const r = await fetch("https://oauth2.googleapis.com/tokeninfo?id_token=" + encodeURIComponent(tok));
  if (!r.ok) return null;
  const c = await r.json();
  if (c.aud !== INTAKE_AUDIENCE) return null;
  if (String(c.email_verified) !== "true") return null;
  if (!INTAKE_CALLERS.includes(c.email)) return null;
  if (Number(c.exp) * 1000 < Date.now()) return null;
  return c.email;
}

const clip = (v, n) => (v === undefined || v === null || v === "") ? null : String(v).slice(0, n || 60);
function intakeDevice(d) {
  if (!d || typeof d !== "object") return null;
  const o = { platform: clip(d.platform, 20), osVersion: clip(d.osVersion, 30), deviceModel: clip(d.deviceModel, 60), appVersion: clip(d.appVersion, 30), appBuild: clip(d.appBuild, 30), source: clip(d.source, 12) };
  Object.keys(o).forEach((k) => { if (o[k] === null) delete o[k]; });
  return Object.keys(o).length ? o : null;
}
// Safewave Aware context from the forwarder: the app's live status and a
// 7-day detection summary. Labels and counts only.
function intakeAware(a) {
  if (!a || typeof a !== "object") return null;
  const out = {};
  if (a.status && typeof a.status === "object") {
    const st = {};
    ["state", "since", "updatedAt", "appState", "platform", "recognizer", "mic", "engineRunning", "buffersLastMinute", "bandConnected",
      "awareMinutes", "awareHits", "awareBuzzes", "awareBelowThreshold", "awareDeduped", "awareNotEnabled", "awareNotDelivered", "awareSilentMinutes"]
      .forEach((k) => { const v = a.status[k]; if (v !== undefined && v !== null && v !== "") st[k] = String(v).slice(0, 60); });
    if (Object.keys(st).length) out.status = st;
  }
  if (a.detections7d && typeof a.detections7d === "object") {
    const d = a.detections7d, n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    out.detections7d = { total: n(d.total), buzzed: n(d.buzzed), belowThreshold: n(d.belowThreshold), markedWrong: n(d.markedWrong), lastAt: n(d.lastAt) || null, topTypes: clip(d.topTypes, 240) };
  }
  return Object.keys(out).length ? out : null;
}
function intakeAppUser(u, site) {
  if (!u || typeof u !== "object") return null;
  const bands = (Array.isArray(u.bands) ? u.bands : []).slice(0, 4).map((b) => {
    const o = { name: clip(b && b.name, 60), serial: clip(b && b.serial, 60), firmware: clip(b && b.firmware, 30),
      battery: Number.isFinite(Number(b && b.battery)) ? Math.max(0, Math.min(100, Math.round(Number(b.battery)))) : null,
      connected: (b && typeof b.connected === "boolean") ? b.connected : null,
      lastConnected: Number.isFinite(Number(b && b.lastConnected)) ? Number(b.lastConnected) : null };
    Object.keys(o).forEach((k) => { if (o[k] === null) delete o[k]; });
    return o;
  }).filter((o) => Object.keys(o).length);
  const o = { userId: clip(u.userId, 128), organizationName: clip(site, 120),
    lastOnline: Number.isFinite(Number(u.lastOnline)) && u.lastOnline ? Number(u.lastOnline) : null,
    appOpen: typeof u.appOpen === "boolean" ? u.appOpen : null };
  if (bands.length) o.bands = bands;
  Object.keys(o).forEach((k) => { if (o[k] === null) delete o[k]; });
  return Object.keys(o).length ? o : null;
}
const LOG_KEYS = ["bandName", "reason", "wasConnected", "batteryLevel", "bleErrorCode", "bleReason", "firmwareVersion",
  "missingPermissions", "osVersion", "healthConnected", "healthNotifPermission", "healthNotificationListener",
  "healthBatteryOptimization", "healthStrictOEM", "healthAncsStatus", "healthBandBattery", "healthFirmwareUpdateAvailable",
  "healthWarnings", "otaFromVersion", "otaToVersion", "otaPhase", "otaAttempts", "otaError", "appVersion",
  "otaAttempt", "otaMaxAttempts", "otaProgressPct", "otaLegacy", "otaAcked",
  "bleMessage", "connectedForSec", "lastRssi", "lastRssiAgeSec", "minRssi", "appState", "otaRunning", "downSec",
  "awareEvent", "awareDetail", "awareEngineRunning", "awareRecognizer", "awareMic", "awareEnabledCount", "awareMinutes",
  "awareHits", "awareBuzzes", "awareBelowThreshold", "awareDeduped", "awareNotEnabled", "awareNotDelivered",
  "awareSilentMinutes", "awareType", "awareConfidence", "awareThreshold", "awareSource", "awarePassed", "awareBuzzed",
  "awareStopReason"];
function intakeLogs(arr) {
  if (!Array.isArray(arr)) return [];
  return arr.slice(0, 60).map((l) => {
    const m = {};
    LOG_KEYS.forEach((k) => { const v = l && l.m && l.m[k]; if (v !== undefined && v !== null && v !== "") m[k] = typeof v === "boolean" ? v : String(v).slice(0, 300); });
    return { type: clip(l && l.type, 40) || "event", at: Number(l && l.at) || 0, platform: clip(l && l.platform, 12), m };
  }).filter((l) => l.at);
}

/* ------------------------------------------------------------------ *
 * TICKET DIAGNOSIS — "why is this customer having this problem?"
 * Built-in rules read the app's own signals (firmware update results, health
 * snapshot warnings, disconnect reasons, battery, permissions) and write a
 * likely cause, the evidence, next steps and a draft reply. When the AI model
 * is connected it reasons over the same data and the rules' answer as a hint.
 * The team reviews it in the ticket and decides what to send — nothing is
 * sent to the customer automatically.
 * ------------------------------------------------------------------ */
const WARN_TEXT = {
  bluetooth: ["Bluetooth is off on the phone", "Turn Bluetooth back on (Settings → Bluetooth)."],
  connection: ["The band isn't connected to the app", "Open the Safewave app with the band nearby and wait for it to reconnect; if it doesn't, place the band on its charger for a few seconds and try again."],
  ancs: ["iPhone notifications aren't reaching the band (Bluetooth notification sharing is off)", "Settings → Bluetooth → tap ⓘ next to the band → turn on Share System Notifications. If it isn't there, Forget the band and pair it again, tapping Allow when asked."],
  notifPermission: ["Notifications are turned off for the Safewave app", "Settings → Notifications → Safewave → Allow Notifications."],
  listener: ["Android notification access is off for Safewave", "Settings → Notifications → Device & app notifications (Notification access) → turn on Safewave."],
  battopt: ["Android battery optimization can stop Safewave in the background", "Settings → Apps → Safewave → Battery → Unrestricted."],
  autostart: ["This phone's maker blocks apps from running in the background", "Allow Safewave to auto-start / run in the background in the phone's battery or app-launch settings."],
  bandBattery: ["The band's battery is low", "Charge the band to at least 40%."],
  firmware: ["A firmware update is available for the band", "Update from the app (Account → Firmware update) with the band charged above 40% and the phone close by."],
};
function firstName(t) { return String(t.customer || "").split(" · ")[0].split(" ")[0] || "there"; }
// Old band firmware (0.0.x, e.g. 0.0.37 = the "217" build): updates from an iPhone don't finish
// reliably yet, so the app holds back its update prompt for these bands and support drafts must too.
// Accepts "0.0.37", "65591" or "0x10037" (bit 16 is a marker; the top BCD nibble is the major version).
function legacyBandFirmware(fw) {
  const s = String(fw == null ? "" : fw).trim();
  if (!s) return false;
  if (/^\d+\.\d+(\.\d+)?$/.test(s)) return Number(s.split(".")[0]) === 0;
  const n = /^0x[0-9a-f]+$/i.test(s) ? parseInt(s, 16) : /^\d+$/.test(s) ? Number(s) : NaN;
  if (!Number.isFinite(n) || n <= 0) return false;
  return ((n & 0xffff) >> 12) === 0;
}
const LEGACY_FW_REPLY = (hi) => "Hi " + hi + ",\n\nThanks for letting us know. Your band is on an older firmware version, and updates from that version aren't finishing reliably in the app yet. That's on our side, not anything you did. Your band keeps working normally on its current firmware, so there's no need to keep trying the update.\n\nWe're working on a fix and will reach out as soon as it's ready.";
function ruleDiagnosis(t, logs) {
  const text = String((t.desc || "") + " " + (t.title || "")).toLowerCase();
  const L = (logs || []).slice().sort((a, b) => b.at - a.at);
  const ago = (ms) => { const h = (Date.now() - ms) / 3.6e6; return h < 1 ? "under an hour ago" : h < 48 ? Math.round(h) + "h ago" : Math.round(h / 24) + " days ago"; };
  const ev = [], steps = [];
  let cause = "", conf = "low", reply = "";
  const hi = firstName(t);
  const health = L.find((l) => l.type === "health_snapshot");
  let warnings = Array.from(new Set([].concat((t.health && t.health.warnings) || [], health && health.m.healthWarnings ? String(health.m.healthWarnings).split(",") : []).filter(Boolean)));
  const band = (t.appUser && t.appUser.bands && t.appUser.bands[0]) || null;
  const otaFrom = (L.find((l) => l.type === "firmware_update_failed" || l.type === "firmware_update_attempt_failed") || { m: {} }).m.otaFromVersion;
  const legacyFw = legacyBandFirmware(band && band.firmware) || legacyBandFirmware(otaFrom);
  // Don't nudge older-firmware bands to update (the app holds that prompt back too).
  if (legacyFw) warnings = warnings.filter((w) => w !== "firmware");
  if (band) ev.push("Band " + (band.name || "") + (band.firmware ? " on firmware " + band.firmware : "") + (band.battery != null ? ", battery " + band.battery + "%" : "") + (band.connected === true ? ", connected" : band.connected === false ? ", not connected" : "") + ".");
  if (t.device && (t.device.platform || t.device.osVersion)) ev.push("Phone: " + [t.device.deviceModel, (t.device.platform === "ios" ? "iOS " : t.device.platform === "android" ? "Android " : "") + (t.device.osVersion || ""), t.device.appVersion ? "app " + t.device.appVersion : ""].filter((x) => x && x.trim()).join(", ") + ".");
  const otaFail = L.find((l) => l.type === "firmware_update_failed");
  // Per-attempt failures (the app retries on its own): how many in the last day and how far the best one got.
  const tries = L.filter((l) => l.type === "firmware_update_attempt_failed" && l.at > Date.now() - 864e5);
  if (tries.length) {
    const best = Math.max(...tries.map((l) => Number(l.m.otaProgressPct) || 0));
    const drops = tries.filter((l) => /not connected|disconnect/i.test(String(l.m.otaError || ""))).length;
    ev.push(tries.length + " update attempt" + (tries.length === 1 ? "" : "s") + " failed in the last day" + (best ? "; the furthest reached " + best + "%" : "") + (drops ? "; " + drops + " lost the Bluetooth link mid-transfer" : "") + ".");
  }
  const otaOk = L.find((l) => l.type === "firmware_update_succeeded");
  const aboutUpdate = /firm ?ware|update|updat|\bota\b/.test(text);
  // What the customer actually wrote about. A band that keeps losing Bluetooth
  // is the bigger problem (no alerts) and also stops an update from finishing,
  // so when both come up the connection leads.
  const aboutConn = /dis ?connect|blue ?tooth|\bble\b|searching|can'?t (find|connect|see)|won'?t (connect|pair|find)|not connect|no connection|lost connection|los(es|ing) (the )?connection|drop(s|ping|ped)? (the )?connection|keeps? (dropping|losing)|re-?pair|unpair|not pairing/.test(text);
  const aboutAlerts = /(not|n'?t|never|stopped) (buzz|vibrat)|no (alerts|notifications|vibration)|(alerts|notifications) (don'?t|aren'?t|not|stopped)|miss(ed|ing) (alerts|notifications|calls)/.test(text);
  if (otaFail && (!otaOk || otaOk.at < otaFail.at)) {
    const err = String(otaFail.m.otaError || "");
    ev.unshift("Firmware update failed " + ago(otaFail.at) + (otaFail.m.otaPhase ? " during \"" + otaFail.m.otaPhase + "\"" : "") + ": \"" + err.slice(0, 160) + "\"" + (otaFail.m.otaAttempts ? " after " + otaFail.m.otaAttempts + " attempt(s)" : "") + ".");
    if (legacyFw && !(/battery/i.test(err) && /40/.test(err))) {
      cause = "This band is on older firmware (0.0.x, the \"217\" build), where updates from an iPhone don't finish reliably yet. It's a known issue on our side, not this customer's setup."; conf = "high";
      steps.push("Don't ask the customer to keep retrying. The band works normally on its current firmware.", "Tag the band's serial for the 217 update fix and follow up when a TestFlight build has finished an update on a 217 band.");
      reply = LEGACY_FW_REPLY(hi);
    } else if (/battery/i.test(err) && /40/.test(err)) {
      cause = "The band's battery was too low to update — the app needs at least 40% before it will start."; conf = "high";
      steps.push("Charge the band to 40% or more (about 30 minutes on the charger).", "Open the app with the band close by and run the update again.");
      reply = "Hi " + hi + ",\n\nThanks for reaching out. The update stopped because the band's battery was under 40% — the app won't start a firmware update below that, so the band can't run flat partway through.\n\nPlease charge the band for about 30 minutes, then open the Safewave app with the band next to your phone and tap Update again. Let me know if it still gives you trouble.";
    } else if (/^(handshake|discovery)$/i.test(String(otaFail.m.otaPhase || "")) || /(handshake|discovery) phase/i.test(err)) {
      // The band never answered the app's first update request (NVDS_TYPE), so no firmware was sent.
      // Retrying closer to the phone doesn't help: this band's firmware isn't answering the updater
      // (seen on older factory/Pace builds). It needs a wired flash, not another try.
      cause = "The band never answered the app's update request, so no firmware was sent" + (otaFail.m.otaFromVersion ? " (band reports firmware " + otaFail.m.otaFromVersion + ")" : "") + ". This is the band's firmware not responding to the updater, not a weak connection; retrying won't fix it."; conf = "high";
      steps.push("Restart the band once (a few seconds on the charger) and try one more time.", "If it fails at handshake again, the band needs a wired (J-Link) firmware flash. Don't ship it; promote this ticket to Build with the band's serial.");
      reply = "Hi " + hi + ",\n\nThanks for letting us know. Your band didn't respond when the app tried to start the update, so nothing was changed. The band keeps working on its current firmware.\n\nThis one needs a quick update on our side rather than another try in the app. We'll follow up with how to get it updated (or swapped) — no need to keep retrying.";
    } else if (/not connected|disconnect|connection|gatt|133|timed out/i.test(err)) {
      cause = "The band lost its Bluetooth connection partway through the update."; conf = "high";
      steps.push("Place the band on its charger for a few seconds to restart it.", "Keep the phone right next to the band, keep the app open and the screen on during the update.", "Run the update again — the app restarts the transfer automatically.");
      reply = "Hi " + hi + ",\n\nThanks for letting us know. The update was interrupted because the band lost its Bluetooth connection partway through. Nothing is damaged — the band keeps its current firmware until an update finishes.\n\nPlease place the band on its charger for a few seconds to restart it, then keep your phone right next to it with the Safewave app open and run the update again. Let me know how it goes.";
    } else if (/download|fetch|network|internet/i.test(err)) {
      cause = "The firmware file couldn't be downloaded — a phone internet problem, not the band."; conf = "medium";
      steps.push("Make sure the phone has Wi-Fi or a good cell signal.", "Try the update again.");
      reply = "Hi " + hi + ",\n\nThanks for reaching out. The update couldn't download, which usually means the phone's internet connection dropped. Please connect to Wi-Fi or a strong signal and tap Update again — let me know if you still see the error.";
    } else {
      cause = "The firmware update failed with: \"" + err.slice(0, 120) + "\"."; conf = "medium";
      steps.push("Restart the band (a few seconds on the charger) and try once more with the phone close by.", "If it fails again, promote this ticket to Build with the error above.");
    }
  } else if (aboutConn) {
    const wk0 = Date.now() - 7 * 864e5;
    const drops0 = L.filter((l) => l.type === "band_disconnected" && l.at >= wk0 && (l.m.reason || "") !== "user_initiated").length;
    const btWarn = warnings.some((w) => ["bluetooth", "connection", "battopt", "autostart", "listener"].includes(w));
    const searching = /searching/.test(text);
    cause = "The band keeps losing its Bluetooth connection to the phone" + (searching ? " (the app is stuck on \"searching\" for the band)" : "") + "." +
      (aboutUpdate ? " That is most likely also why the update won't finish: a firmware update needs a steady connection the whole way through." : "");
    conf = drops0 >= 3 || btWarn ? "medium" : "low";
    if (!L.length) ev.push("No app activity on file for this customer, so this is read from their message: ask which phone they use.");
    steps.push("Restart the band: a few seconds on its charger (and make sure it's charged).",
      "Check Bluetooth is on and Safewave is allowed to use it. Android: allow Nearby devices and set Safewave's battery to Unrestricted.",
      "Keep the phone within about 30 ft of the band.",
      "Still searching? Forget the band in the app and pair it again.");
    if (aboutUpdate) steps.push("Once it stays connected, run the update with the band next to the phone and the app open.");
    steps.push("Ask which phone and app version they have if it keeps dropping.");
    reply = "Hi " + hi + ",\n\nThanks for reaching out, and I'm sorry the band keeps disconnecting. When the app keeps searching for the band, these steps fix it in most cases:\n\n" +
      "1. Put the band on its charger for a few seconds to restart it, and make sure it's charged.\n" +
      "2. Check that Bluetooth is on and the Safewave app is allowed to use it. On Android, also allow \"Nearby devices\" and set Safewave's battery setting to Unrestricted.\n" +
      "3. Keep your phone within about 30 feet of the band.\n" +
      "4. If it still can't find the band, forget the band in the Safewave app and pair it again.\n\n" +
      (aboutUpdate ? "Once it stays connected, the update should go through too. Keep the band right next to your phone with the app open while it runs.\n\n" : "") +
      "If it still drops after that, could you tell me which phone you're using? We'll dig in from there.";
  } else if (aboutUpdate && !L.some((l) => /^firmware_update/.test(l.type))) {
    cause = "Firmware update error — but this customer's app version doesn't report update errors yet, so the exact error isn't in the logs."; conf = band && band.battery != null && band.battery < 40 ? "medium" : "low";
    if (band && band.battery != null && band.battery < 40) { ev.push("The band was last seen at " + band.battery + "% — updates need at least 40%."); cause = "Most likely the band's battery is below 40%, which blocks firmware updates (the app doesn't report the exact error on this version)."; }
    steps.push("Ask which error they see (a screenshot helps).", "Have them charge the band above 40%, keep it next to the phone, and retry.", "If it still fails, restart the band on its charger and try again.");
    reply = "Hi " + hi + ",\n\nThanks for reaching out, and sorry about the trouble with the update. Two quick things usually fix it:\n\n1. Charge the band to at least 40% — the app won't start an update below that.\n2. Keep the band right next to your phone with the Safewave app open until it finishes.\n\nIf you still see the error, could you send a screenshot of it? That tells us exactly what's going on.";
  }
  // Safewave Aware (sound recognition)
  const aboutAware = /\baware\b|sound|smoke|alarm|doorbell|\bhear|heard|microphone|\bmic\b/.test(text) || !!(t.auto && /^aware/.test(String(t.auto.issue || "")));
  const aw = t.aware || {}, ast = aw.status || {}, ad = aw.detections7d || null;
  const awLogs = L.filter((l) => /^aware_/.test(l.type));
  if (aboutAware && (ast.state || ad || awLogs.length)) {
    if (ast.state) ev.push("Aware status " + (ast.updatedAt ? ago(Date.parse(ast.updatedAt)) : "") + ": " + ast.state + (ast.appState ? ", app " + ast.appState : "") +
      (ast.buffersLastMinute !== undefined ? ", audio buffers last minute " + ast.buffersLastMinute : "") + (ast.mic ? ", mic " + ast.mic : "") + (ast.bandConnected !== undefined ? ", band " + (ast.bandConnected === "true" ? "connected" : "not connected") : "") + ".");
    if (ad) ev.push("Aware, last 7 days: " + ad.total + " detection" + (ad.total === 1 ? "" : "s") + ", " + ad.buzzed + " buzzed, " + ad.belowThreshold + " under the certainty level" + (ad.markedWrong ? ", " + ad.markedWrong + " marked wrong" : "") + (ad.topTypes ? " (" + ad.topTypes + ")" : "") + ".");
    const notDel = awLogs.filter((l) => l.type === "aware_alert_not_delivered");
    const silent = awLogs.filter((l) => l.type === "aware_audio_event" && l.m.awareEvent === "went_silent");
    const startL = awLogs.find((l) => l.type === "aware_listening_started");
    const interrupts = awLogs.filter((l) => l.type === "aware_audio_event" && /interrupted|engine_stopped|restart_failed/.test(l.m.awareEvent || "")).length;
    if (notDel.length) ev.push(notDel.length + " Aware alert" + (notDel.length === 1 ? "" : "s") + " didn't reach the band (latest: " + (notDel[0].m.awareType || "sound") + ", " + (notDel[0].m.awareDetail || "no detail") + ").");
    if (silent.length) ev.push("The microphone went silent " + silent.length + " time" + (silent.length === 1 ? "" : "s") + " while Aware was on" + (silent.some((l) => l.m.appState && l.m.appState !== "active") ? ", with the app in the background" : "") + ".");
    if (interrupts) ev.push("iOS interrupted or stopped Aware's audio " + interrupts + " time" + (interrupts === 1 ? "" : "s") + " (calls, Siri, other apps, audio route changes).");
    if (!cause) {
      if ((startL && startL.m.awareMic === "denied") || ast.mic === "denied") {
        cause = "Microphone permission is off for Safewave, so Aware can't hear anything."; conf = "high";
        steps.push("iPhone: Settings → Safewave → turn on Microphone. Then open Aware and start listening again.");
        reply = "Hi " + hi + ",\n\nThanks for reaching out. Aware needs the microphone to hear sounds, and it's currently turned off for Safewave. On your iPhone, go to Settings → Safewave and turn on Microphone, then open Aware in the app and start listening again.";
      } else if ((startL && startL.m.awareRecognizer === "start_failed") || ast.recognizer === "start_failed") {
        cause = "Aware's sound recognizer failed to start" + (startL && startL.m.awareDetail ? ": " + startL.m.awareDetail : "") + "."; conf = "medium";
        steps.push("Have them close and reopen the app, then start Aware again.", "If it fails again, promote to Build with the error above and the phone model.");
      } else if (notDel.length) {
        cause = "Aware heard the sound but the band didn't buzz" + (/not connected/.test(notDel[0].m.awareDetail || "") ? " because the band wasn't connected." : "."); conf = "high";
        steps.push("Get the band connected and staying connected (see the drop evidence above).", "Ask them to test Aware with the app open and the band connected.");
        reply = "Hi " + hi + ",\n\nThanks for letting us know. Aware did hear the sound, but your band wasn't connected to the app at that moment, so it couldn't buzz. Please open the Safewave app next to the band and make sure it shows as connected. If it keeps disconnecting, put the band on its charger for a few seconds and try again.";
      } else if (silent.length || (ast.buffersLastMinute === "0")) {
        cause = "Aware stopped hearing: the microphone went silent while Aware was on" + (silent.some((l) => l.m.appState && l.m.appState !== "active") ? ", which happens when the app is in the background or the phone locks." : "."); conf = "medium";
        steps.push("Known limit: the iPhone app doesn't keep the microphone on in the background yet. Aware only hears while the app is open on screen.", "Ask whether the app was open when the sound was missed.");
        reply = "Hi " + hi + ",\n\nThanks for reaching out. Right now Aware can only listen while the Safewave app is open on your screen. When the phone locks or you switch to another app, iPhone pauses the microphone. We're working on keeping Aware listening in the background. Until then, keeping the app open is the way to make sure it hears.";
      } else if (ad && ad.total && ad.belowThreshold >= Math.max(2, ad.total / 2)) {
        cause = "Aware is hearing these sounds, but most fall under the customer's certainty level, so the band doesn't buzz."; conf = "medium";
        steps.push("Lower the certainty level for that sound in Aware (Sound details), then test again.");
        reply = "Hi " + hi + ",\n\nThanks for reaching out. Aware is hearing these sounds, but not confidently enough to pass the certainty level set for them, so the band doesn't buzz. In the Safewave app, open Aware, tap the sound, and lower its certainty level a step. Then try it again.";
      } else if (!ast.state || ast.state === "off") {
        cause = "Aware wasn't listening" + (ast.updatedAt ? " (last turned off " + ago(Date.parse(ast.updatedAt)) + ")" : "") + "."; conf = "low";
        steps.push("Ask them to open Aware and tap Start listening, then test with the sound.");
      }
    }
  }
  // Setup warnings from the health snapshot
  warnings.forEach((w) => { if (WARN_TEXT[w]) ev.push(WARN_TEXT[w][0] + (health ? " (health check " + ago(health.at) + ")" : "") + "."); });
  if (!cause && warnings.length) {
    const top = ["bluetooth", "notifPermission", "ancs", "listener", "connection", "battopt", "autostart", "bandBattery", "firmware"].find((w) => warnings.includes(w));
    if (top) { cause = WARN_TEXT[top][0] + "."; conf = "medium"; warnings.forEach((w) => { if (WARN_TEXT[w]) steps.push(WARN_TEXT[w][1]); });
      reply = "Hi " + hi + ",\n\nThanks for reaching out. From what your app reports, here's what to check:\n\n" + warnings.filter((w) => WARN_TEXT[w]).map((w, i) => (i + 1) + ". " + WARN_TEXT[w][1]).join("\n") + "\n\nLet me know if that sorts it out."; }
  }
  if (!cause && aboutAlerts && !warnings.length) {
    cause = "Alerts aren't reaching the band. The usual cause is a phone setting (notification sharing or battery limits), but this customer's app hasn't reported which."; conf = "low";
    steps.push("iPhone: Settings → Bluetooth → the band (ⓘ) → turn on Share System Notifications.", "Android: allow Safewave notification access and set its battery to Unrestricted.", "Check the app is connected to the band (not searching).");
    reply = "Hi " + hi + ",\n\nThanks for reaching out. When the band stops buzzing for alerts, it's almost always a phone setting:\n\n1. On iPhone: go to Settings → Bluetooth, tap the ⓘ next to your Safewave band, and turn on Share System Notifications.\n2. On Android: allow Safewave notification access, and set its battery setting to Unrestricted.\n3. Make sure the Safewave app shows the band as connected.\n\nLet me know if alerts still don't come through and which phone you're using.";
  }
  // Connection stability
  const wk = Date.now() - 7 * 864e5;
  const drops = L.filter((l) => l.type === "band_disconnected" && l.at >= wk && (l.m.reason || "") !== "user_initiated");
  if (drops.length >= 3) {
    const reasons = {}; drops.forEach((d) => { const r = d.m.bleReason || d.m.reason || "unknown"; reasons[r] = (reasons[r] || 0) + 1; });
    ev.push("Band disconnected " + drops.length + " times in the last 7 days (" + Object.entries(reasons).map(([r, n]) => r + " ×" + n).join(", ") + ").");
    // Link context the newer app sends with each drop: signal strength, app in background, link age.
    const withRssi = drops.filter((d) => Number.isFinite(Number(d.m.lastRssi)));
    if (withRssi.length) {
      const vals = withRssi.map((d) => Number(d.m.lastRssi)).sort((a, b) => a - b), med = vals[Math.floor(vals.length / 2)];
      ev.push("Signal before the drops: median " + med + " dBm (weakest " + vals[0] + ")" + (med <= -85 ? " — weak, the band is likely at the edge of range." : med >= -70 ? " — strong, so these aren't range drops." : "."));
    }
    const bg = drops.filter((d) => d.m.appState && d.m.appState !== "active").length;
    if (drops.some((d) => d.m.appState)) ev.push(bg + " of " + drops.filter((d) => d.m.appState).length + " drops happened with the app in the background.");
    const short = drops.filter((d) => Number(d.m.connectedForSec) > 0 && Number(d.m.connectedForSec) < 60).length;
    if (short) ev.push(short + " drop" + (short === 1 ? "" : "s") + " came within a minute of connecting.");
    if (!cause) { cause = "The band keeps dropping its Bluetooth connection."; conf = "medium"; steps.push("Keep the phone within about 30 ft of the band.", "Check battery optimization / background limits on the phone.", "If it continues, restart the band on its charger and update firmware."); }
  }
  const lowBat = L.filter((l) => l.type === "low_battery" && l.at >= wk).length;
  if (lowBat) ev.push("Low band battery reported " + lowBat + " time(s) this week.");
  const perm = L.find((l) => l.type === "permission_regressed");
  if (perm) ev.push("Permissions turned off " + ago(perm.at) + ": " + (perm.m.missingPermissions || "unknown") + ".");
  if (!cause && t.auto && t.auto.issue === "offline") { cause = "The band hasn't connected to the app for days, even though the app is being used."; conf = "medium";
    steps.push("Ask whether the band is charged and being worn.", "Have them open the app next to the band; if it won't connect, place the band on its charger for a few seconds, then Forget and re-pair it in the app.");
    reply = "Hi " + hi + ",\n\nThis is the Safewave team — our app noticed your band hasn't connected for a few days, so we wanted to check in. Could you put the band on its charger for a few minutes, then open the Safewave app next to it? It should reconnect on its own. If it doesn't, reply here and we'll help you get it paired again."; }
  if (!cause) {
    cause = L.length ? "Nothing in the app's recent activity points to a clear cause." : "No app activity on file for this customer, so there's nothing to diagnose from yet.";
    conf = "low";
    steps.push("Ask for a short description of what happens and a screenshot.", "Check the band is charged and near the phone with the app open.");
  }
  if (!reply && t.auto) reply = "Hi " + hi + ",\n\nThis is the Safewave team — our app flagged something with your band and we wanted to check in. Is everything working as expected? If the band isn't buzzing for your alerts, reply here and we'll walk you through a quick fix.";
  if (!reply) reply = "Hi " + hi + ",\n\nThanks for reaching out — we're looking into this. Could you tell me a bit more about what happens (and send a screenshot if there's an error on screen)? In the meantime, please make sure the band is charged and close to your phone with the Safewave app open.";
  // Proactive tickets: the customer didn't write in, so the draft opens with what we noticed.
  if (t.auto) reply = reply.replace(/Thanks for (reaching out|letting us know)(, and sorry about the trouble with the update)?\.( From what your app reports, here's what to check:)?/, (m0, a, b2, c) => "This is the Safewave team — our app flagged " + (t.auto.issue === "firmware" ? "a firmware update on your band that didn't finish" : t.auto.issue === "alerts" ? "a setting that can stop alerts from reaching your band" : t.auto.issue === "disconnects" ? "that your band has been dropping its connection" : t.auto.issue === "offline" ? "that your band hasn't connected for a few days" : "something with your band") + ", so we wanted to help right away." + (c ? " Here's what to check:" : ""));
  return { cause, confidence: conf, evidence: ev.slice(0, 8), steps: steps.slice(0, 6), reply, by: "rules", logCount: L.length, at: Date.now() };
}
async function aiDiagnosis(t, logs, hint) {
  const key = process.env.ANTHROPIC_API_KEY || "";
  if (!key) return null;
  const data = { ticket: { title: t.title, message: (t.desc || "").slice(0, 3000), channel: t.channel, customerFirstName: firstName(t), proactive: !!t.auto, note: t.auto ? "The customer did NOT write in: the app detected this. The reply is a friendly first outreach that says what we noticed." : undefined }, device: t.device || null, appUser: t.appUser || null, health: t.health || null, aware: t.aware || null, recentAppActivity: (logs || []).slice(0, 40).map((l) => ({ type: l.type, at: new Date(l.at).toISOString(), platform: l.platform, ...l.m })) };
  const sys = "You are Safewave's support engineer. Safewave makes the Safewave Band, a vibration-alert wristband for people who are Deaf or hard of hearing, paired over Bluetooth to the Safewave phone app.\n" +
    "Diagnose the most likely cause of the customer's ticket from the app telemetry provided. Facts: firmware updates need the band at >= 40% battery; Safewave Aware is on-phone sound recognition that buzzes the band: on iPhone it only hears while the app is open on screen (the mic pauses when the phone locks or the app is in the background), needs microphone permission, only buzzes when the band is connected and the detection clears that sound's certainty level; aware.status and aware_* logs show its state, a heartbeat of 0 audio buffers means the mic went silent; bands on older firmware 0.0.x (e.g. 0.0.37, the \"217\" build, raw version 65591) can't be updated reliably from an iPhone yet, so never tell those customers to update or keep retrying: say it's a known issue on our side, the band works normally on its current firmware, and we'll reach out when a fix is ready; a band that stops answering mid-update is fixed by a few seconds on its charger; iPhone notifications reach the band only with 'Share System Notifications' on for the band in iOS Bluetooth settings; Android needs notification access and unrestricted battery for Safewave.\n" +
    "Be honest about uncertainty: if the data doesn't show the cause, say so and say what to ask. Never invent log entries.\n" +
    "Read the customer's own words first: lead with the main problem they describe, and if they mention more than one, cover each (a band that keeps losing Bluetooth also can't finish a firmware update).\n" +
    "Reply with ONLY a JSON object: {\"cause\": one sentence, \"confidence\": \"high\"|\"medium\"|\"low\", \"evidence\": [short strings citing the data], \"steps\": [short next steps for the team], \"reply\": a warm, plain-language email reply to the customer (first name greeting, no sign-off, under 140 words)}.";
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-5", max_tokens: 1200, system: sys,
      messages: [{ role: "user", content: "Built-in rules suggested (may be incomplete): " + JSON.stringify({ cause: hint.cause, confidence: hint.confidence, evidence: hint.evidence }) + "\n\nData:\n" + JSON.stringify(data).slice(0, 60000) }] }) });
  if (!r.ok) { logger.warn("aiDiagnosis http " + r.status); return null; }
  const j = await r.json();
  const txt = ((j.content || []).find((c) => c.type === "text") || {}).text || "";
  const m = txt.match(/\{[\s\S]*\}/);
  if (!m) return null;
  const o = JSON.parse(m[0]);
  if (!o.cause || !o.reply) return null;
  return { cause: String(o.cause).slice(0, 400), confidence: ["high", "medium", "low"].includes(o.confidence) ? o.confidence : "low",
    evidence: (Array.isArray(o.evidence) ? o.evidence : []).slice(0, 8).map((x) => String(x).slice(0, 300)),
    steps: (Array.isArray(o.steps) ? o.steps : []).slice(0, 6).map((x) => String(x).slice(0, 300)),
    reply: String(o.reply).slice(0, 2000), by: "ai", logCount: (logs || []).length, at: Date.now() };
}
async function diagnoseTicket(t, logs) {
  const rules = ruleDiagnosis(t, logs);
  try { const ai = await aiDiagnosis(t, logs, rules); if (ai) return ai; } catch (e) { logger.warn("aiDiagnosis failed", e && e.message); }
  return rules;
}
// Re-run (or run for the first time) from the ticket screen.
exports.diagnoseTicket = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  if (request.auth.token.email === "jared@safewavetech.com") throw new HttpsError("permission-denied", "View-only.");
  const id = String((request.data && request.data.id) || "").replace(/[^\w-]/g, "");
  if (!id) throw new HttpsError("invalid-argument", "Missing ticket.");
  const ref = db.collection("tickets").doc(id);
  const s = await ref.get();
  if (!s.exists) throw new HttpsError("not-found", "No such ticket.");
  const dg = await db.collection("ticket_diag").doc(id).get();
  const diagnosis = await diagnoseTicket(s.data(), dg.exists ? (dg.data().logs || []) : []);
  await ref.set({ diagnosis }, { merge: true });
  return { diagnosis };
});

exports.ticketIntake = onRequest({ region: REGION }, async (req, res) => {
  if (req.method !== "POST") { res.status(405).send("POST only"); return; }
  let caller;
  try { caller = await verifyCaller(req); } catch (e) { caller = null; }
  if (!caller) { res.status(403).send("Forbidden"); return; }

  const b = req.body || {};
  const srcId = String(b.id || "").replace(/[^A-Za-z0-9_-]/g, "").slice(0, 64);
  if (!srcId) { res.status(400).send("Missing id"); return; }
  const message = String(b.message || "").slice(0, 5000);
  const name = String(b.name || "").slice(0, 120);
  const email = String(b.email || "").slice(0, 200);
  const site = String(b.organizationName || b.organizationId || "").slice(0, 120);
  const fromDashboard = !!b.organizationId;
  const firstLine = (message.split(/\n/)[0] || "Support request").trim();
  const title = (firstLine.length > 80 ? firstLine.slice(0, 77) + "…" : firstLine) || "Support request";
  const safety = SAFETY_WORDS.test(message);

  // Proactive (auto-detected) tickets: one per customer + issue. A repeat
  // signal refreshes the open ticket quietly; if the ticket was resolved more
  // than a day ago and the problem is back, it reopens and the team is alerted.
  const auto = (b.auto && typeof b.auto === "object" && /^[a-f0-9]{6,20}$/.test(String(b.auto.key || ""))) ? {
    issue: clip(b.auto.issue, 20) || "issue", key: String(b.auto.key), summary: clip(b.auto.summary, 100) || "Problem detected by the app",
    sev: ["high", "medium", "low"].includes(b.auto.sev) ? b.auto.sev : "medium" } : null;
  if (auto) {
    const ps = await db.collection("settings").doc("support").get().catch(() => null);
    if (ps && ps.exists && ps.data().autoTickets === false) { res.json({ ok: true, paused: true }); return; }
  }
  const id = auto ? "AUTO-" + auto.key.toUpperCase() : "APP-" + srcId.slice(-10).toUpperCase();
  const ref = db.collection("tickets").doc(id);
  const existing = await ref.get();
  if (existing.exists && !auto) { res.json({ ok: true, id, duplicate: true }); return; }
  if (existing.exists && auto) {
    const e = existing.data() || {};
    const nowIso = new Date().toISOString();
    const reopen = e.status === "closed" && (!e.closedAt || Date.now() - Date.parse(e.closedAt) > 864e5);
    const patch = { autoLastSeen: nowIso, autoCount: (Number(e.autoCount) || 1) + 1, desc: message || e.desc };
    const au2 = intakeAppUser(b.appUser, site); if (au2) patch.appUser = au2;
    const aw2 = intakeAware(b.aware); if (aw2) patch.aware = aw2;
    const dv2 = intakeDevice(b.device); if (dv2) patch.device = dv2;
    const lg2 = intakeLogs(b.logs);
    if (lg2.length) await db.collection("ticket_diag").doc(id).set({ logs: lg2, at: Date.now() }).catch(() => {});
    if (reopen) Object.assign(patch, { status: "open", reopenedAt: nowIso, replies: (e.replies || []).concat([{ by: "App monitoring", text: "Detected again: " + (message || auto.summary), at: nowIso, via: "auto" }]) });
    try { patch.diagnosis = await diagnoseTicket(Object.assign({}, e, patch, { auto: e.auto || auto }), lg2); } catch (err) { /* keep the old one */ }
    await ref.set(patch, { merge: true });
    if (reopen) await addNotification({ to: "all", title: "Problem back: " + auto.summary, body: e.customer || "", link: "s-support:" + id, by: "App monitoring", at: admin.firestore.FieldValue.serverTimestamp() });
    res.json({ ok: true, id, refreshed: true, reopened: reopen });
    return;
  }

  const t = {
    id, title: auto ? auto.summary : title,
    customer: [name, site].filter(Boolean).join(" · ") || email || "App user",
    email,
    channel: auto ? "Auto-detected" : fromDashboard ? "Dashboard" : "In-app",
    product: auto ? "Band" : fromDashboard ? "Dashboard" : "App",
    sev: auto ? auto.sev : safety ? "safety" : "medium",
    desc: message,
    assignee: "",
    due: "",
    status: "open",
    created: new Date().toISOString(),
    by: auto ? "App monitoring" : fromDashboard ? (site || "Customer dashboard") : "Phone app",
    source: { project: "safewave-371716", collection: auto ? "activity_logs" : "contact_submissions", id: srcId, organizationId: b.organizationId || null },
  };
  if (auto) Object.assign(t, { auto: { issue: auto.issue, key: auto.key }, autoCount: 1, autoLastSeen: t.created });
  // Optional context the app / forwarder can send with the message: the phone
  // and app version, and the customer's band(s) as the app saw them.
  const dv = intakeDevice(b.device);
  if (dv) t.device = dv;
  const au = intakeAppUser(b.appUser, site);
  if (au) t.appUser = au;
  const aw = intakeAware(b.aware);
  if (aw) t.aware = aw;
  const logs = intakeLogs(b.logs);
  const health = (b.health && Array.isArray(b.health.warnings)) ? { warnings: b.health.warnings.slice(0, 12).map((w) => String(w).slice(0, 40)) } : null;
  if (health) t.health = health;
  await ref.set(t);
  // The app's recent activity for this customer lives beside the ticket (it can
  // be long), then the ticket gets a first diagnosis for the team to review.
  if (logs.length) await db.collection("ticket_diag").doc(id).set({ logs, at: Date.now() }).catch((e) => logger.warn("ticket_diag write", e && e.message));
  try { await ref.set({ diagnosis: await diagnoseTicket(t, logs) }, { merge: true }); } catch (e) { logger.warn("diagnose at intake failed", e && e.message); }
  await addNotification({
    to: "all",
    title: auto ? "Detected: " + auto.summary : (safety ? "⚠ Safety ticket: " : "New ticket: ") + title,
    body: t.customer,
    link: "s-support:" + id, // opens this ticket directly
    by: t.by,
    at: admin.firestore.FieldValue.serverTimestamp(),
  });
  logger.info(`ticketIntake: ${id} from ${caller} (${t.channel}${safety ? ", safety" : ""})`);
  res.json({ ok: true, id });
});

/* ------------------------------------------------------------------ *
 * DAILY ACTION EMAIL  (7:00 am Eastern, every day)
 * Each teammate gets ONLY their own items: overdue, due today, due this
 * week — from action items, build tasks, tickets and CRM next steps — plus a
 * one-line company context. Nobody with nothing due gets an email. Sent from
 * the super admin's connected mailbox; without one it falls back to an
 * in-app notification. sendMyDigest lets anyone send theirs now (preview).
 * ------------------------------------------------------------------ */
const APP_URL = "https://safewave-command-center.web.app";
function ymdET(ms) { return new Date(ms).toLocaleDateString("en-CA", { timeZone: "America/New_York" }); }
function nameMatches(who, user) {
  if (!who || !user) return false;
  const w = String(who).toLowerCase().trim();
  const me = String(user.name || "").toLowerCase().trim();
  const first = me.split(" ")[0];
  if (user.uid && w === String(user.uid).toLowerCase()) return true;
  return (me && w === me) || (first.length > 1 && w.indexOf(first) >= 0) || (user.email && w === String(user.email).toLowerCase());
}
async function digestData() {
  const dayStart = Date.now() - 6 * 3600e3, dayEnd = Date.now() + 36 * 3600e3;
  const meetSnap = await db.collection("meetings").where("start", ">=", new Date(dayStart).toISOString()).get().catch(() => ({ docs: [] }));
  const meetings = meetSnap.docs.map((d) => d.data()).filter((m) => m.status !== "cancelled" && Date.parse(m.start) <= dayEnd);
  const [acts, build, tix, crm, rtasks, investors, dataroom] = await Promise.all([
    db.collection("actions").where("status", "==", "open").get(),
    db.collection("build_tasks").get(),
    db.collection("tickets").where("status", "==", "open").get(),
    db.collection("crm_accounts").get(),
    db.collection("raise_tasks").where("status", "==", "open").get(),
    db.collection("investors").get(),
    db.collection("dataroom").get(),
  ]);
  const items = [];
  acts.forEach((d) => { const a = d.data(); items.push({ who: a.ownerName || a.owner || "", whoUid: a.owner || "", title: a.title, due: a.due || "", kind: "Action" }); });
  build.forEach((d) => { const t = d.data(); if (t.status === "done") return; items.push({ who: t.assignee || "", title: t.title, due: t.due || "", kind: "Build" }); });
  tix.forEach((d) => { const t = d.data(); items.push({ who: t.assignee || "", title: `${t.sev === "safety" ? "SAFETY ticket" : "Ticket"}: ${t.title}`, due: t.due || "", kind: "Ticket" }); });
  crm.forEach((d) => { const a = d.data(); if (a.archived || !a.dueAt || a.stage === "Won" || a.stage === "Lost") return; items.push({ who: a.owner || "", title: (a.nextStep ? a.nextStep + " — " : "Follow up: ") + (a.name || "account"), due: String(a.dueAt).slice(0, 10), kind: "CRM" }); });
  // The raise. Each person only receives their own items, and only the
  // finance group is ever assigned these.
  rtasks.forEach((d) => { const x = d.data(); items.push({ who: x.ownerName || "", whoUid: x.owner || "", title: "Raise: " + x.title + (x.investorName ? " — " + x.investorName : ""), due: x.due || "", kind: "Raise" }); });
  investors.forEach((d) => { const a = d.data(); if (!a.dueAt || a.commitStatus === "wired" || a.commitStatus === "passed") return; items.push({ who: a.owner || "", title: "Raise: " + (a.nextStep ? a.nextStep + " — " : "Investor follow-up: ") + (a.name || "investor"), due: String(a.dueAt).slice(0, 10), kind: "Raise" }); });
  const DR_EMAILS = { brad: ["brad.herald@safewavetech.com"], trey: ["trevon@safewavetech.com"], both: ["brad.herald@safewavetech.com", "trevon@safewavetech.com"] };
  dataroom.forEach((d) => { const it = d.data(); if ((it.files || []).length || !it.due) return; (DR_EMAILS[it.who] || DR_EMAILS.trey).forEach((em) => items.push({ who: "", whoEmail: em, title: "Data room: " + (it.title || d.id), due: it.due, kind: "Raise" })); });
  return { meetings, items, openTickets: tix.size };
}
function digestFor(user, data, todayStr) {
  const weekStr = ymdET(Date.now() + 7 * 864e5);
  const em = String(user.email || "").toLowerCase();
  const mine = data.items.filter((x) => (x.whoUid && x.whoUid === user.uid) || (x.whoEmail && em && x.whoEmail === em) || nameMatches(x.who, user));
  const overdue = mine.filter((x) => x.due && x.due < todayStr).sort((a, b) => a.due.localeCompare(b.due));
  const today = mine.filter((x) => x.due === todayStr);
  const week = mine.filter((x) => x.due > todayStr && x.due <= weekStr).sort((a, b) => a.due.localeCompare(b.due));
  const meets = (data.meetings || []).filter((m) => (m.attendeeUids || []).includes(user.uid) || (m.attendees || []).some((n) => nameMatches(n, user)) || nameMatches(m.organizer || "", user))
    .filter((m) => ymdET(Date.parse(m.start)) === todayStr).sort((a, b) => String(a.start).localeCompare(String(b.start)));
  return { overdue, today, week, meets, count: overdue.length + today.length + week.length + meets.length };
}
function digestText(user, g, data) {
  const fmt = (x) => `• ${x.title}${x.due ? " (" + new Date(x.due + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric" }) + ")" : ""}`;
  const first = String(user.name || "there").split(" ")[0];
  let t = `Good morning ${first}, here's what's yours today.\n\n`;
  if (g.meets && g.meets.length) t += `MEETINGS TODAY (${g.meets.length})\n${g.meets.map((m) => `• ${new Date(m.start).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: "America/New_York" })} ET — ${m.title}${m.acctName ? " (" + m.acctName + ")" : ""}${m.link ? "\n  Join: " + m.link : ""}`).join("\n")}\n\n`;
  if (g.overdue.length) t += `OVERDUE (${g.overdue.length})\n${g.overdue.map(fmt).join("\n")}\n\n`;
  if (g.today.length) t += `DUE TODAY (${g.today.length})\n${g.today.map(fmt).join("\n")}\n\n`;
  if (g.week.length) t += `THIS WEEK (${g.week.length})\n${g.week.map(fmt).join("\n")}\n\n`;
  t += `Company: ${data.openTickets} open support ticket${data.openTickets === 1 ? "" : "s"}.\n\nOpen the Command Center: ${APP_URL}`;
  return t;
}
async function digestSender() {
  const supers = await db.collection("users").where("role", "==", "superadmin").get();
  for (const s of supers.docs) {
    const creds = await getCreds(s.id);
    if (creds) return { creds, sender: senderFrom(creds, s.data() || {}) };
  }
  return null;
}
/* ------------------------------------------------------------------ *
 * CALENDAR INVITES — one meeting record (meetings/{id}) emailed as a real
 * calendar invite (.ics, METHOD:REQUEST / CANCEL) so it lands in Outlook,
 * Gmail or Apple Calendar with Accept/Decline. Same UID every time and a
 * rising SEQUENCE, so a reschedule updates the event instead of adding a
 * second one, and a cancellation removes it. Sent from sales@ when that inbox
 * is connected, otherwise from the caller's own connected mailbox.
 * who: "auto" (participants if inviteTeam, guests if inviteGuests),
 * "all" (both), "team" or "guests".
 * ------------------------------------------------------------------ */
function icsEsc(v) { return String(v || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n"); }
function icsDate(ms) { return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, ""); }
function icsFold(line) { const out = []; let l = line; while (l.length > 74) { out.push(l.slice(0, 74)); l = " " + l.slice(74); } out.push(l); return out.join("\r\n"); }
function meetingIcs(m, id, method, seq, organizerEmail, organizerName, people) {
  const start = Date.parse(m.start), end = start + (Number(m.durMin) || 60) * 60000;
  const desc = [m.link ? "Join: " + m.link : "", m.acctName ? "Account: " + m.acctName : "", m.notes ? "\n" + m.notes : "", "\nScheduled in the Safewave Command Center"].filter(Boolean).join("\n");
  const lines = ["BEGIN:VCALENDAR", "PRODID:-//Safewave//Command Center//EN", "VERSION:2.0", "CALSCALE:GREGORIAN", "METHOD:" + method, "BEGIN:VEVENT",
    "UID:" + id + "@safewave-command-center", "SEQUENCE:" + seq, "DTSTAMP:" + icsDate(Date.now()), "DTSTART:" + icsDate(start), "DTEND:" + icsDate(end),
    "SUMMARY:" + icsEsc(m.title), "DESCRIPTION:" + icsEsc(desc), m.link ? "LOCATION:" + icsEsc(m.link) : "", m.link ? "URL:" + icsEsc(m.link) : "",
    "ORGANIZER;CN=" + icsEsc(organizerName || "Safewave") + ":mailto:" + organizerEmail,
    ...people.map((p) => "ATTENDEE;CN=" + icsEsc(p.name || p.email) + ";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:" + p.email),
    "STATUS:" + (method === "CANCEL" ? "CANCELLED" : "CONFIRMED"), "BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", "DESCRIPTION:" + icsEsc(m.title), "END:VALARM", "END:VEVENT", "END:VCALENDAR"].filter(Boolean);
  return lines.map(icsFold).join("\r\n") + "\r\n";
}
exports.sendMeetingInvite = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  if (request.auth.token.email === "jared@safewavetech.com") throw new HttpsError("permission-denied", "View-only.");
  const d = request.data || {};
  const id = String(d.id || "").replace(/[^\w-]/g, "");
  if (!id) throw new HttpsError("invalid-argument", "Which meeting?");
  const ref = db.collection("meetings").doc(id);
  const snap = await ref.get();
  if (!snap.exists) throw new HttpsError("not-found", "Meeting not found.");
  const m = snap.data();
  const cancel = d.action === "cancel";
  const who = ["all", "team", "guests"].includes(d.who) ? d.who : "auto";
  const wantTeam = who === "all" || who === "team" || (who === "auto" && m.inviteTeam !== false);
  const wantGuests = who === "all" || who === "guests" || (who === "auto" && (!!m.inviteGuests || (cancel && !!m.invitedGuests)));
  // Team members' addresses come from their profiles.
  const users = await db.collection("users").get();
  const byName = {}, byUid = {};
  users.forEach((u) => { const x = u.data() || {}; if (x.email) { byUid[u.id] = { name: x.name || x.email, email: String(x.email).toLowerCase() }; if (x.name) byName[String(x.name).toLowerCase()] = byUid[u.id]; } });
  const people = [], team = [], guests = [];
  const ok = (p) => p && p.email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(p.email);
  const add = (p, list) => { if (ok(p) && !people.some((q) => q.email === String(p.email).toLowerCase())) { const x = { name: p.name || "", email: String(p.email).toLowerCase() }; people.push(x); list.push(x); } };
  if (wantTeam) { (m.attendeeUids || []).forEach((u) => add(byUid[u], team)); (m.attendees || []).forEach((n) => add(byName[String(n).toLowerCase()], team)); }
  if (wantGuests) (m.guests || []).forEach((g) => add(g, guests));
  if (!people.length) return { sent: 0 };
  let creds = null, via = "";
  const ib = await inboxCreds();
  if (ib) { creds = { email: ib.email, pass: ib.pass, smtp: ib.smtpHost, port: ib.smtpPort }; via = "sales@"; }
  else { creds = await getCreds(request.auth.uid); via = creds ? creds.email : ""; }
  if (!creds) throw new HttpsError("failed-precondition", "Connect the sales@ inbox (Support → Connect) or your own email (Account → Connect email) to send invites.");
  const caller = await getProfile(request.auth.uid);
  const orgName = m.organizer || caller.name || "Safewave";
  const seq = (Number(m.icsSeq) || 0) + 1;
  const when = new Date(m.start).toLocaleString("en-US", { weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: m.tz || "America/New_York", timeZoneName: "short" });
  const subject = (cancel ? "Cancelled: " : (m.icsSeq ? "Updated invitation: " : "Invitation: ")) + m.title + " — " + when;
  const sender = senderFrom(creds, { name: orgName });
  // A Safewave video room has a team link (sign-in) and a guest link (carries
  // the room key) — each group gets its own email with its own link.
  const roomLink = (guest) => m.video && m.roomKey ? APP_URL + "/meet/?m=" + encodeURIComponent(id) + (guest ? "&k=" + encodeURIComponent(m.roomKey) : "") : (m.link || "");
  const sendTo = async (list, guest) => {
    if (!list.length) return;
    const link = roomLink(guest);
    const mm = Object.assign({}, m, { link });
    const ics = meetingIcs(mm, id, cancel ? "CANCEL" : "REQUEST", seq, creds.email, orgName, people);
    const text = cancel
      ? `This meeting has been cancelled.\n\n${m.title}\n${when}`
      : `You're invited.\n\n${m.title}\n${when}${m.durMin ? " (" + m.durMin + " min)" : ""}${link ? "\n\nJoin: " + link + (m.video ? (guest ? "\n(Opens in your browser — no download or account needed. Allow your camera and microphone when asked.)" : "\n(Safewave video — opens in the Command Center.)") : "") : ""}${m.acctName && !guest ? "\nWith: " + m.acctName : ""}${m.notes ? "\n\nAgenda:\n" + m.notes : ""}\n\nOrganizer: ${orgName}\nThe calendar invite is attached — accept it to add the meeting to your calendar.`;
    await deliver(creds, sender, { to: list.map((p) => p.email).join(", "), subject, text,
      icalEvent: { method: cancel ? "CANCEL" : "REQUEST", filename: "invite.ics", content: ics },
      attachments: [{ filename: "invite.ics", content: ics, contentType: "text/calendar; charset=utf-8; method=" + (cancel ? "CANCEL" : "REQUEST") }] });
  };
  await sendTo(team, false);
  await sendTo(guests, true);
  const upd = { icsSeq: seq, invitedAt: new Date().toISOString(), invitedCount: people.length, invitedVia: via };
  if (wantGuests && (m.guests || []).some((g) => g.email)) upd.invitedGuests = true;
  await ref.set(upd, { merge: true });
  return { sent: people.length, via };
});

async function sendDigests(onlyUid) {
  const todayStr = ymdET(Date.now());
  const data = await digestData();
  const users = await db.collection("users").get();
  const mail = await digestSender();
  let sent = 0, notified = 0;
  for (const u of users.docs) {
    if (onlyUid && u.id !== onlyUid) continue;
    const user = Object.assign({ uid: u.id }, u.data() || {});
    if (!user.email || user.digestOff) continue;
    const g = digestFor(user, data, todayStr);
    if (!g.count && !onlyUid) continue;
    const subject = g.count
      ? `Today: ${g.meets && g.meets.length ? g.meets.length + " meeting" + (g.meets.length === 1 ? "" : "s") + ", " : ""}${g.overdue.length ? g.overdue.length + " overdue, " : ""}${g.today.length} due today, ${g.week.length} this week`
      : "Today: nothing due — you're clear";
    const text = digestText(user, g, data);
    if (mail) {
      try { await deliver(mail.creds, mail.sender, { to: user.email, subject, text }); sent++; continue; }
      catch (e) { logger.error("digest send failed", user.email, e && e.message); }
    }
    await addNotification({ to: u.id, title: subject, body: "Open Home for your Today list", link: "s-pulse", by: "Daily email", at: admin.firestore.FieldValue.serverTimestamp() });
    notified++;
  }
  logger.info(`dailyDigest: ${sent} emailed, ${notified} in-app${mail ? "" : " (no connected super-admin mailbox)"}`);
  return { sent, notified, mailbox: mail ? mail.creds.email : null };
}
exports.dailyDigest = onSchedule({ schedule: "every day 07:00", timeZone: "America/New_York", region: REGION }, async () => {
  await sendDigests(null);
});
exports.sendMyDigest = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  return sendDigests(request.auth.uid);
});

/* ------------------------------------------------------------------ *
 * WEEKLY RAISE ROLLOUT — Monday 7:30 am ET to the raise leadership (the
 * finance group: super admins, Trey and the finance allow-list) plus
 * observers (Jared — informed, no decision rights), or whoever is set in
 * settings/raise.rolloutTo. Summarises the
 * round, the latest raise-sync minutes and decisions, every action item
 * and raise task (overdue / open / done this week), data room progress and
 * the next meeting.
 * ------------------------------------------------------------------ */
// Observers get the rollout (they stay informed) but can't send it.
const RAISE_OBSERVERS = ["jared@safewavetech.com"];
async function raiseRolloutRecipients() {
  const raise = (await db.collection("settings").doc("raise").get()).data() || {};
  let list = Array.isArray(raise.rolloutTo) && raise.rolloutTo.length ? raise.rolloutTo : null;
  if (!list) {
    const fin = (await db.collection("settings").doc("finance").get()).data() || {};
    const supers = await db.collection("users").where("role", "==", "superadmin").get();
    list = [...(fin.emails || []), ...supers.docs.map((d) => (d.data() || {}).email).filter(Boolean), "trevon@safewavetech.com", ...RAISE_OBSERVERS];
  }
  return [...new Set(list.map((e) => String(e || "").toLowerCase().trim()).filter((e) => /@/.test(e)))];
}
function nextRaiseMeeting(raise, fromMs) {
  const day = Number.isInteger(raise.meetDay) ? raise.meetDay : null;
  if (day == null) return null;
  const anchor = raise.meetAnchor ? Date.parse(raise.meetAnchor + "T12:00:00Z") : null;
  for (let i = 0; i < 21; i++) {
    const d = new Date(fromMs + i * 864e5);
    const ymd = ymdET(d.getTime());
    const dow = new Date(ymd + "T12:00:00Z").getUTCDay();
    if (dow !== day) continue;
    if (raise.meetCadence === "biweekly" && anchor) {
      const weeks = Math.round((Date.parse(ymd + "T12:00:00Z") - anchor) / (7 * 864e5));
      if (((weeks % 2) + 2) % 2 !== 0) continue;
    }
    return ymd;
  }
  return null;
}
const fmtUSD = (n) => { const v = Math.round(Number(n) || 0); return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US"); };
const fmtDay = (ymd) => ymd ? new Date(ymd + "T12:00:00").toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" }) : "";
async function raiseRolloutText() {
  const now = Date.now(), today = ymdET(now), weekAgo = now - 7 * 864e5;
  const [raiseDoc, invs, tasks, meetings, dr] = await Promise.all([
    db.collection("settings").doc("raise").get(),
    db.collection("investors").get(),
    db.collection("raise_tasks").get(),
    db.collection("raise_meetings").orderBy("date", "desc").limit(3).get(),
    db.collection("dataroom").get(),
  ]);
  const finDoc = await db.collection("finance").doc("main").get().catch(() => null);
  const raise = raiseDoc.data() || {};
  let committed = 0, wired = 0, active = 0;
  invs.forEach((d) => { const a = d.data(); const c = Number(a.commit) || 0;
    if (a.commitStatus === "wired") { wired += c; committed += c; } else if (a.commitStatus === "hard") committed += c;
    if (a.commitStatus !== "passed") active++; });
  let t = `Weekly raise rollout — week of ${fmtDay(today)}\n\n`;
  t += `ROUND\n${raise.round || "Round"}: ${fmtUSD(committed)} committed${raise.target ? " of " + fmtUSD(raise.target) : ""} (${fmtUSD(wired)} wired) · ${active} investor${active === 1 ? "" : "s"} in play\n\n`;
  // 13-week cash headline, as last saved from Financials → 13-week cash.
  const c13 = finDoc && finDoc.exists ? ((finDoc.data() || {}).cash13 || {}).summary : null;
  if (c13 && c13.at) {
    t += `CASH — NEXT 13 WEEKS
${fmtUSD(c13.cash)} today${c13.asOf ? " (bank balance " + fmtDay(c13.asOf) + ")" : ""} · lowest ${fmtUSD(c13.low)} week of ${fmtDay(c13.lowWeek)} · ${fmtUSD(c13.end)} in 13 weeks
`;
    t += c13.below ? `Below the ${fmtUSD(c13.buffer)} buffer for ${c13.below} week${c13.below === 1 ? "" : "s"}, starting the week of ${fmtDay(c13.firstBelowWeek)}.

` : `Stays above the ${fmtUSD(c13.buffer)} buffer all 13 weeks.

`;
  }
  const all = tasks.docs.map((d) => Object.assign({ id: d.id }, d.data()));
  const byId = {}; all.forEach((x) => { byId[x.id] = x; });
  const line = (x) => `• ${x.title}${x.investorName ? " — " + x.investorName : ""} (${x.ownerName || "unassigned"}${x.due ? ", due " + fmtDay(x.due) : ""})`;
  const m = meetings.docs.length ? meetings.docs[0].data() : null;
  if (m) {
    t += `LAST RAISE SYNC — ${fmtDay(m.date)}${(m.attendees || []).length ? " (" + m.attendees.join(", ") + ")" : ""}\n`;
    if (m.minutes) t += `Minutes:\n${String(m.minutes).slice(0, 2500)}\n`;
    if (m.decisions) t += `Decisions:\n${String(m.decisions).slice(0, 1200)}\n`;
    const acts = (m.actions || []).map((a) => Object.assign({}, a, byId[a.id] || {}));
    if (acts.length) t += `Action items:\n${acts.map((a) => (a.status === "done" ? "✓ " : "") + line(a).slice(2)).map((x) => "• " + x).join("\n")}\n`;
    t += "\n";
  } else {
    t += "LAST RAISE SYNC\nNo meeting logged yet.\n\n";
  }
  const open = all.filter((x) => x.status === "open");
  const overdue = open.filter((x) => x.due && x.due < today);
  const doneWk = all.filter((x) => x.status === "done" && x.doneAt && Date.parse(x.doneAt) >= weekAgo);
  t += `RAISE TASKS\n`;
  if (overdue.length) t += `Overdue (${overdue.length}):\n${overdue.map(line).join("\n")}\n`;
  const rest = open.filter((x) => !(x.due && x.due < today)).sort((a, b) => (a.due || "9").localeCompare(b.due || "9"));
  if (rest.length) t += `Open (${rest.length}):\n${rest.slice(0, 15).map(line).join("\n")}\n`;
  if (doneWk.length) t += `Done this week (${doneWk.length}):\n${doneWk.map(line).join("\n")}\n`;
  if (!open.length && !doneWk.length) t += "Nothing open.\n";
  const items = dr.docs.map((d) => d.data());
  const ready = items.filter((i) => (i.files || []).length).length;
  const weekOut = ymdET(now + 7 * 864e5);
  const dueSoon = items.filter((i) => !(i.files || []).length && i.due && i.due <= weekOut);
  t += `\nDATA ROOM\n${ready} of ${items.length} ready.${dueSoon.length ? " Due by " + fmtDay(weekOut) + ":\n" + dueSoon.map((i) => `• ${i.title} (${i.who === "brad" ? "Brad" : i.who === "both" ? "Brad + Trey" : "Trey"}${i.due < today ? ", overdue" : ""})`).join("\n") : ""}\n`;
  const next = nextRaiseMeeting(raise, now);
  t += `\nNEXT RAISE SYNC\n${next ? fmtDay(next) + (raise.meetTime ? " at " + raise.meetTime : "") + (raise.meetCadence === "biweekly" ? " (every 2 weeks)" : " (weekly)") : "Not scheduled — set it on Fundraise → Meetings."}\n`;
  return { subject: `Raise rollout: ${fmtUSD(committed)}${raise.target ? " of " + fmtUSD(raise.target) : ""} · ${overdue.length} overdue · ${open.length} open`, text: t };
}
async function sendRaiseRollout() {
  const to = await raiseRolloutRecipients();
  const { subject, text } = await raiseRolloutText();
  const mail = await digestSender();
  let sent = 0, notified = 0;
  for (const em of to) {
    if (mail) {
      try { await deliver(mail.creds, mail.sender, { to: em, subject, text }); sent++; continue; }
      catch (e) { logger.error("rollout send failed", em, e && e.message); }
    }
    const u = await db.collection("users").where("email", "==", em).limit(1).get();
    if (!u.empty) { await addNotification({ to: u.docs[0].id, title: "Weekly raise rollout is ready", body: "Open Fundraise → Meetings", link: "s-raise:meetings", by: "Weekly email", at: admin.firestore.FieldValue.serverTimestamp() }); notified++; }
  }
  await db.collection("settings").doc("raise").set({ lastRolloutAt: new Date().toISOString() }, { merge: true });
  logger.info(`raise rollout: ${sent} emailed, ${notified} in-app`);
  return { sent, notified, recipients: to.length, mailbox: mail ? mail.creds.email : null };
}
exports.weeklyRaiseRollout = onSchedule({ schedule: "every monday 07:30", timeZone: "America/New_York", region: REGION }, async () => {
  await sendRaiseRollout();
});
// Callable: preview (returns the text) or send now. Finance group only.
exports.raiseRollout = onCall({ region: REGION, timeoutSeconds: 120 }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const em = String((request.auth.token && request.auth.token.email) || "").toLowerCase();
  const me = (await db.collection("users").doc(request.auth.uid).get()).data() || {};
  const allowed = (await raiseRolloutRecipients()).includes(em) || me.role === "superadmin";
  if (!allowed) throw new HttpsError("permission-denied", "The raise rollout is for the finance group.");
  if (request.data && request.data.preview) {
    const r = await raiseRolloutText();
    return Object.assign(r, { recipients: await raiseRolloutRecipients() });
  }
  if (RAISE_OBSERVERS.includes(em)) throw new HttpsError("permission-denied", "View-only — Brad or Trey send the rollout.");
  return sendRaiseRollout();
});

/* ------------------------------------------------------------------ *
 * INVESTOR DATA ROOM PORTAL — secure external sharing.
 *
 * The finance group shares chosen data room documents with one investor at a
 * time (Fundraising → Data room → Share). Each share is a grant in
 * `dr_grants/{grantId}` (server-written only; the finance group and Jared can
 * read it for the audit trail). The investor gets a link to /portal/ holding
 * the grant id and a random token; only the token's sha256 is stored, so the
 * link can't be rebuilt from the database.
 *
 * Opening the portal takes three steps, all through `dataroomPortal` (a
 * hosting rewrite at /portal/api):
 *   info   → link is valid? (welcome name + masked email only)
 *   code   → emails a 6-digit code from sales@ if the typed email matches
 *            (identical reply either way, so emails can't be probed)
 *   verify → code ok → a 12-hour session token (sessionStorage in the browser)
 * With a session, `open` mints a one-time, 60-second ticket and the browser
 * fetches /portal/file?k=<ticket> (`dataroomFile`), which streams the file from
 * Storage. Storage paths and URLs never reach the investor's browser, and the
 * grant is re-read on every request, so revoke / expiry / doc changes take
 * effect at once. Every step lands in dr_grants/{id}/events.
 *
 * Server-only collections (no client access in firestore.rules):
 *   dr_codes/{grantId}        code hash, expiry, attempts, recent sends
 *   dr_sessions/{sha256(tok)} grantId, expiresAt (ms)
 *   dr_tickets/{sha256(tik)}  one-time file ticket
 * Old ones are swept daily by scanOverdue (cleanupDataroomPortal).
 * ------------------------------------------------------------------ */
const DR_PORTAL_URL = "https://safewave-command-center.web.app/portal/";
const DR_EXPIRY_DAYS = [7, 30, 90];
const DR_SESSION_MS = 12 * 3600e3;
const DR_CODE_MS = 10 * 60e3;
const DR_TICKET_MS = 60e3;
const DR_CODES_PER_HOUR = 5;
const DR_CODE_TRIES = 5;
const DR_CONTACT = "sales@safewavetech.com";

function drHash(s) { return crypto.createHash("sha256").update(String(s)).digest("hex"); }
// Constant-time compare of a presented token against a stored sha256 hex.
function drTokenOk(token, storedHash) {
  if (!token || !storedHash) return false;
  const a = Buffer.from(drHash(token), "hex"), b = Buffer.from(String(storedHash), "hex");
  return a.length === b.length && a.length === 32 && crypto.timingSafeEqual(a, b);
}
function drNewToken(bytes) { return crypto.randomBytes(bytes || 24).toString("base64url"); }
function drLink(grantId, token) { return DR_PORTAL_URL + "?g=" + encodeURIComponent(grantId) + "&t=" + encodeURIComponent(token); }
function drValidEmail(e) { return /^[^@\s<>,;"]+@[^@\s<>,;"]+\.[^@\s<>,;"]+$/.test(e); }
// "jane@example.com" → "j***@ex***.com"
function drMaskEmail(email) {
  const e = String(email || "");
  const at = e.lastIndexOf("@");
  if (at < 1) return "***";
  const local = e.slice(0, at), domain = e.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const host = dot > 0 ? domain.slice(0, dot) : domain, tld = dot > 0 ? domain.slice(dot) : "";
  return local.slice(0, 1) + "***@" + host.slice(0, Math.min(2, host.length)) + "***" + tld;
}
function drFirstName(name) { return String(name || "").trim().split(/\s+/)[0] || "there"; }
// 'active' | 'expired' | 'revoked' — always computed here, never trusted from a client.
function drGrantState(g, now) {
  if (!g) return "revoked";
  if (g.status === "revoked") return "revoked";
  if (g.expiresAt) { const t = Date.parse(g.expiresAt); if (isNaN(t) || t <= (now ?? Date.now())) return "expired"; }
  return "active";
}
// expiresDays: 7 | 30 | 90, or null with noExpiryConfirmed === true → ISO string | null.
function drExpiry(expiresDays, noExpiryConfirmed, now) {
  if (expiresDays === null || expiresDays === undefined || expiresDays === "" || expiresDays === 0) {
    if (noExpiryConfirmed === true) return null;
    throw new HttpsError("invalid-argument", "Pick how long access lasts (7, 30 or 90 days), or confirm sharing with no expiry.");
  }
  const n = Number(expiresDays);
  if (!DR_EXPIRY_DAYS.includes(n)) throw new HttpsError("invalid-argument", "Access can last 7, 30 or 90 days.");
  return new Date((now ?? Date.now()) + n * 86400e3).toISOString();
}
function drFileTime(f) { const v = f && f.at; if (typeof v === "number") return v; if (v && typeof v.toMillis === "function") return v.toMillis(); const t = Date.parse(v || ""); return isNaN(t) ? 0 : t; }
// The approved primary version of a data room item: the newest file marked
// role 'current'; for older items with no roles at all, the newest file that
// has no role. Drafts, history, supporting and archived files never qualify.
function drCurrentFile(files) {
  const list = (Array.isArray(files) ? files : []).filter((f) => f && f.path);
  const newest = (arr) => arr.slice().sort((a, b) => drFileTime(b) - drFileTime(a))[0] || null;
  const cur = list.filter((f) => f.role === "current");
  if (cur.length) return newest(cur);
  return newest(list.filter((f) => !f.role));
}
// Validate the docs being shared against the live data room → grant doc entries.
async function drResolveDocs(docs) {
  if (!Array.isArray(docs) || !docs.length) throw new HttpsError("invalid-argument", "Choose at least one document to share.");
  if (docs.length > 60) throw new HttpsError("invalid-argument", "Share at most 60 documents at a time.");
  const out = [], seen = new Set();
  for (const d of docs) {
    const itemId = String((d && d.itemId) || "").slice(0, 128), path = String((d && d.path) || "");
    if (!itemId || !path || /[\/]/.test(itemId)) throw new HttpsError("invalid-argument", "A document in the list is missing.");
    if (seen.has(itemId)) continue;
    const snap = await db.collection("dataroom").doc(itemId).get();
    if (!snap.exists) throw new HttpsError("not-found", "A document in the list is no longer in the data room.");
    const it = snap.data() || {};
    const files = Array.isArray(it.files) ? it.files : [];
    const f = files.find((x) => x && x.path === path);
    if (!f) throw new HttpsError("not-found", "“" + (it.title || itemId) + "”: that file is no longer in the data room.");
    const cur = drCurrentFile(files);
    if (!cur || cur.path !== path) throw new HttpsError("failed-precondition", "“" + (it.title || itemId) + "”: only the approved current version can be shared (not drafts, history, supporting or archived files).");
    seen.add(itemId);
    out.push({ itemId, title: String(it.title || f.name || "Document").slice(0, 200), path, name: String(f.name || "document").slice(0, 200), type: String(f.type || "").slice(0, 100), size: Number(f.size) || 0 });
  }
  return out;
}
async function drEvent(grantId, ev) {
  try { await db.collection("dr_grants").doc(grantId).collection("events").add(Object.assign({ at: new Date().toISOString() }, ev)); }
  catch (e) { logger.warn("dataroom event failed", e && e.message); }
}
async function drCaller(request) {
  let email;
  try { email = await requireFinanceGroup(request); }
  catch (e) {
    if (e && e.code === "permission-denied") throw new HttpsError("permission-denied", "Only the finance group can share the data room.");
    throw e;
  }
  const prof = await getProfile(request.auth.uid);
  return { email, uid: request.auth.uid, name: prof.name || email, prof };
}
function drExpiryText(iso) {
  if (!iso) return "no set expiry";
  return new Date(iso).toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric", timeZone: "America/New_York" });
}
function drDlText(allow) { return allow ? "view & download" : "view only"; }
function drDocsSummary(docs) { return (docs || []).map((d) => d.title).join(", "); }
// Mail for the share email: sales@ when connected, else the sharer's own mailbox.
async function drShareMailer(uid, prof) {
  const ib = await inboxCreds();
  if (ib && ib.email && ib.pass) {
    const creds = { email: ib.email, pass: ib.pass, smtp: ib.smtpHost, port: ib.smtpPort };
    const sender = senderFrom(creds, prof);
    sender.name = (prof.name || "Safewave") + " · Safewave";
    return { creds, sender };
  }
  const own = await getCreds(uid);
  return own ? { creds: own, sender: senderFrom(own, prof) } : null;
}
async function drSendShareEmail(grant, link, caller, message) {
  const mail = await drShareMailer(caller.uid, caller.prof);
  if (!mail) return { emailed: false, emailError: "No mailbox connected — connect sales@ (Support → Connect) or your own email, or copy the link instead." };
  const first = drFirstName(grant.name);
  const lines = [];
  lines.push("Hi " + first + ",");
  lines.push("");
  lines.push(String(message || "").trim() || "Thank you for your interest in Safewave Technology. As promised, here is secure access to our investor data room.");
  lines.push("");
  lines.push("Open the data room:");
  lines.push(link);
  lines.push("");
  lines.push("For security, you'll confirm this email address (" + grant.email + ") with a one-time code before the documents open. The link is personal to you — please don't forward it.");
  lines.push("");
  lines.push("Documents shared with you:");
  grant.docs.forEach((d) => lines.push("  • " + d.title));
  lines.push("");
  lines.push(grant.expiresAt ? "Access is available until " + drExpiryText(grant.expiresAt) + "." : "Access stays open until we close it.");
  lines.push(grant.allowDownload ? "You can view and download the documents." : "The documents are view-only.");
  try {
    await deliver(mail.creds, mail.sender, { to: grant.email, subject: "Safewave Technology — your investor data room access", text: lines.join("\n") });
    return { emailed: true, from: mail.creds.email };
  } catch (e) {
    logger.error("dataroom share email failed", e && e.message);
    return { emailed: false, emailError: "The email didn't send — check the mailbox connection, or copy the link instead." };
  }
}

exports.createDataroomGrant = onCall({ region: REGION }, async (request) => {
  const me = await drCaller(request);
  const d = request.data || {};
  const name = String(d.name || "").replace(/[<>]/g, "").trim().slice(0, 120);
  const email = String(d.email || "").trim().toLowerCase();
  if (!name) throw new HttpsError("invalid-argument", "Add the recipient's name.");
  if (!drValidEmail(email) || email.length > 200) throw new HttpsError("invalid-argument", "Add a valid email address for the recipient.");
  let investorId = d.investorId ? String(d.investorId).slice(0, 128) : null;
  let investorName = String(d.investorName || "").slice(0, 160);
  if (investorId) {
    const inv = await db.collection("investors").doc(investorId).get();
    if (!inv.exists) throw new HttpsError("not-found", "That investor record wasn't found.");
    if (!investorName) investorName = String((inv.data() || {}).name || "").slice(0, 160);
  }
  const docs = await drResolveDocs(d.docs);
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const expiresAt = drExpiry(d.expiresDays, d.noExpiryConfirmed, nowMs);
  const token = drNewToken(24);
  const ref = db.collection("dr_grants").doc();
  const grant = {
    investorId, investorName, name, email, docs, allowDownload: d.allowDownload === true, expiresAt, status: "active",
    tokenHash: drHash(token), createdBy: me.name, createdByUid: me.uid, createdAt: now, updatedAt: now,
    verifiedAt: null, lastViewAt: null, viewCount: 0, docViews: {}, revokedAt: null, revokedBy: null, revokeReason: null,
    history: [{ at: now, by: me.name, text: "Shared " + docs.length + " document" + (docs.length === 1 ? "" : "s") + " with " + name + " (" + email + ") · " + drDlText(d.allowDownload === true) + " · " + (expiresAt ? "expires " + drExpiryText(expiresAt) : "no expiry") }],
  };
  await ref.set(grant);
  await drEvent(ref.id, { type: "granted", by: me.name, detail: drDocsSummary(docs) });
  const link = drLink(ref.id, token);
  let mail = { emailed: false };
  if (d.sendEmail) {
    mail = await drSendShareEmail(grant, link, me, d.message);
    if (mail.emailed) {
      await drEvent(ref.id, { type: "emailed", by: me.name, detail: "Link emailed to " + email + " from " + mail.from });
      await ref.update({ history: admin.firestore.FieldValue.arrayUnion({ at: new Date().toISOString(), by: me.name, text: "Emailed the link from " + mail.from }) });
    }
  }
  return Object.assign({ grantId: ref.id, link, expiresAt }, d.sendEmail ? mail : {});
});

exports.updateDataroomGrant = onCall({ region: REGION }, async (request) => {
  const me = await drCaller(request);
  const d = request.data || {};
  const grantId = String(d.grantId || "").replace(/[^\w-]/g, "").slice(0, 64);
  const ref = db.collection("dr_grants").doc(grantId || "_");
  const snap = await ref.get();
  if (!grantId || !snap.exists) throw new HttpsError("not-found", "That share wasn't found.");
  const g = snap.data();
  if (g.status === "revoked") throw new HttpsError("failed-precondition", "This access was revoked. Share again to give new access.");
  const patch = {}, changes = [];
  if (d.docs !== undefined) {
    const docs = await drResolveDocs(d.docs);
    const before = new Set((g.docs || []).map((x) => x.itemId + "|" + x.path)), after = new Set(docs.map((x) => x.itemId + "|" + x.path));
    const added = docs.filter((x) => !before.has(x.itemId + "|" + x.path)).map((x) => x.title);
    const removed = (g.docs || []).filter((x) => !after.has(x.itemId + "|" + x.path)).map((x) => x.title);
    if (added.length || removed.length) {
      patch.docs = docs;
      changes.push("Documents: " + [added.length ? "added " + added.join(", ") : "", removed.length ? "removed " + removed.join(", ") : ""].filter(Boolean).join("; "));
    }
  }
  if (typeof d.allowDownload === "boolean" && d.allowDownload !== !!g.allowDownload) {
    patch.allowDownload = d.allowDownload;
    changes.push("Downloads: " + drDlText(!!g.allowDownload) + " → " + drDlText(d.allowDownload));
  }
  if (d.expiresDays !== undefined || d.noExpiryConfirmed === true) {
    const exp = drExpiry(d.expiresDays === undefined ? null : d.expiresDays, d.noExpiryConfirmed, Date.now());
    if (exp !== (g.expiresAt || null)) {
      patch.expiresAt = exp;
      changes.push("Expiry: " + (g.expiresAt ? drExpiryText(g.expiresAt) : "none") + " → " + (exp ? drExpiryText(exp) : "none"));
    }
  }
  let link = null;
  if (d.regenerateLink === true) {
    const token = drNewToken(24);
    patch.tokenHash = drHash(token);
    link = drLink(grantId, token);
    changes.push("New link issued (the old link and open sessions stopped working)");
  }
  if (!changes.length) return { ok: true, changed: false };
  const now = new Date().toISOString();
  patch.updatedAt = now;
  patch.history = admin.firestore.FieldValue.arrayUnion({ at: now, by: me.name, text: changes.join(" · ") });
  await ref.update(patch);
  if (link) await drEndAccess(grantId, false);
  await drEvent(grantId, { type: "updated", by: me.name, detail: changes.join(" · ") });
  return link ? { ok: true, changed: true, link } : { ok: true, changed: true };
});

// Delete a grant's sessions and unused file tickets (and any pending code).
async function drEndAccess(grantId, includeCode) {
  const dels = [];
  const [ss, ts] = await Promise.all([
    db.collection("dr_sessions").where("grantId", "==", grantId).get(),
    db.collection("dr_tickets").where("grantId", "==", grantId).get(),
  ]);
  ss.forEach((d) => dels.push(d.ref));
  ts.forEach((d) => { if (!d.data().used) dels.push(d.ref); });
  if (includeCode) dels.push(db.collection("dr_codes").doc(grantId));
  for (let i = 0; i < dels.length; i += 400) { const b = db.batch(); dels.slice(i, i + 400).forEach((r) => b.delete(r)); await b.commit(); }
  return dels.length;
}

exports.revokeDataroomGrant = onCall({ region: REGION }, async (request) => {
  const me = await drCaller(request);
  const d = request.data || {};
  const grantId = String(d.grantId || "").replace(/[^\w-]/g, "").slice(0, 64);
  const reason = String(d.reason || "").trim().slice(0, 500);
  const ref = db.collection("dr_grants").doc(grantId || "_");
  const snap = await ref.get();
  if (!grantId || !snap.exists) throw new HttpsError("not-found", "That share wasn't found.");
  if (snap.data().status === "revoked") return { ok: true, already: true };
  const now = new Date().toISOString();
  await ref.update({ status: "revoked", revokedAt: now, revokedBy: me.name, revokeReason: reason || null, updatedAt: now, history: admin.firestore.FieldValue.arrayUnion({ at: now, by: me.name, text: "Revoked access" + (reason ? " — " + reason : "") }) });
  const ended = await drEndAccess(grantId, true);
  await drEvent(grantId, { type: "revoked", by: me.name, detail: reason || "" });
  return { ok: true, endedSessions: ended };
});

// The investor's doc list — titles and file names only, never paths or URLs.
function drPublicDocs(g) { return (g.docs || []).map((x) => ({ i: x.itemId, title: x.title, name: x.name, type: x.type })); }
function drBody(req) {
  let b = req.body;
  if (typeof b === "string") b = JSON.parse(b); else if (Buffer.isBuffer(b)) b = JSON.parse(b.toString("utf8"));
  return b && typeof b === "object" ? b : {};
}
// Grant + link token check. null = invalid (caller answers with a generic 403).
async function drGrantFromLink(b) {
  const g = String(b.g || "").replace(/[^\w-]/g, "").slice(0, 64), t = String(b.t || "").slice(0, 200);
  if (!g || !t) return null;
  const snap = await db.collection("dr_grants").doc(g).get();
  if (!snap.exists || !drTokenOk(t, snap.data().tokenHash)) return null;
  return { id: g, ref: snap.ref, g: snap.data() };
}
async function drGrantFromSession(s) {
  s = String(s || "").slice(0, 200);
  if (!s) return null;
  const ss = await db.collection("dr_sessions").doc(drHash(s)).get();
  if (!ss.exists) return null;
  const sd = ss.data();
  if (!(sd.expiresAt > Date.now())) return null;
  const snap = await db.collection("dr_grants").doc(String(sd.grantId)).get();
  if (!snap.exists) return null;
  return { id: snap.id, ref: snap.ref, g: snap.data(), session: sd };
}
const DR_INVALID = "This link isn't valid.";
const DR_STATE_MSG = { expired: "This access has expired.", revoked: "This access is no longer available." };

exports.dataroomPortal = onRequest({ region: REGION, maxInstances: 20 }, async (req, res) => {
  const origin = req.get("Origin") || "";
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  if (VIEW_ORIGINS.includes(origin)) { res.set("Access-Control-Allow-Origin", origin); res.set("Vary", "Origin"); }
  if (req.method === "OPTIONS") { res.set("Access-Control-Allow-Methods", "POST"); res.set("Access-Control-Allow-Headers", "Content-Type"); res.status(204).send(""); return; }
  if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return; }
  if (origin && !VIEW_ORIGINS.includes(origin)) { res.status(403).json({ error: "origin" }); return; }
  let b;
  try { b = drBody(req); } catch (e) { res.status(400).json({ error: "Bad request." }); return; }
  const a = String(b.a || "");
  const device = viewDevice(req.get("User-Agent"));
  try {
    if (a === "info" || a === "code" || a === "verify") {
      const G = await drGrantFromLink(b);
      if (!G) { res.status(403).json({ error: DR_INVALID, state: "invalid" }); return; }
      const state = drGrantState(G.g);
      if (a === "info") { res.json({ state, firstName: drFirstName(G.g.name), maskedEmail: drMaskEmail(G.g.email) }); return; }
      if (state !== "active") { res.status(410).json({ error: DR_STATE_MSG[state], state }); return; }

      if (a === "code") {
        const typed = String(b.email || "").trim().toLowerCase().slice(0, 200);
        const ib = await inboxCreds();
        if (!ib || !ib.email || !ib.pass) { res.status(503).json({ error: "We can't send verification codes right now. Please contact Safewave at " + DR_CONTACT + "." }); return; }
        const cref = db.collection("dr_codes").doc(G.id);
        const nowMs = Date.now();
        const match = typed && typed.length === G.g.email.length && crypto.timingSafeEqual(Buffer.from(typed), Buffer.from(G.g.email));
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
        // Requests count toward the hourly limit whether or not the email matched.
        const limited = await db.runTransaction(async (t) => {
          const cs = await t.get(cref);
          const cd = cs.exists ? cs.data() : {};
          const recent = (cd.sentAt || []).filter((x) => x > nowMs - 3600e3);
          if (recent.length >= DR_CODES_PER_HOUR) return true;
          recent.push(nowMs);
          const patch = { sentAt: recent, updatedAt: nowMs };
          if (match) Object.assign(patch, { codeHash: drHash(G.id + code), expiresAt: nowMs + DR_CODE_MS, attempts: 0 });
          t.set(cref, patch, { merge: true });
          return false;
        });
        if (limited) { res.status(429).json({ error: "Too many codes requested. Please wait an hour and try again." }); return; }
        if (!match) {
          await drEvent(G.id, { type: "denied", detail: "Code requested with an email that doesn't match (" + drMaskEmail(typed) + ")", device });
          res.json({ ok: true });
          return;
        }
        const creds = { email: ib.email, pass: ib.pass, smtp: ib.smtpHost, port: ib.smtpPort };
        const sender = { email: ib.email, name: "Safewave Technology", title: "", phone: "" };
        try {
          await deliver(creds, sender, { to: G.g.email, subject: "Your Safewave Data Room code: " + code, text: "Your Safewave Data Room code: " + code + " — expires in 10 minutes.\n\nIf you didn't ask for this code, you can ignore this email." });
        } catch (e) {
          logger.error("dataroom code email failed", e && e.message);
          res.status(502).json({ error: "We couldn't send the code. Please try again in a minute, or contact Safewave at " + DR_CONTACT + "." });
          return;
        }
        await drEvent(G.id, { type: "code_sent", detail: "Code emailed to " + drMaskEmail(G.g.email), device });
        res.json({ ok: true });
        return;
      }

      // verify
      const code = String(b.code || "").replace(/\D/g, "").slice(0, 6);
      const cref = db.collection("dr_codes").doc(G.id);
      const nowMs = Date.now();
      const result = await db.runTransaction(async (t) => {
        const cs = await t.get(cref);
        const cd = cs.exists ? cs.data() : null;
        if (!cd) return "none";
        if ((cd.attempts || 0) >= DR_CODE_TRIES) return "locked";
        if (!cd.codeHash || !(cd.expiresAt > nowMs)) return "none";
        const ok = code.length === 6 && drTokenOk(G.id + code, cd.codeHash);
        if (ok) { t.set(cref, { codeHash: admin.firestore.FieldValue.delete(), expiresAt: admin.firestore.FieldValue.delete(), attempts: 0, updatedAt: nowMs }, { merge: true }); return "ok"; }
        const attempts = (cd.attempts || 0) + 1;
        if (attempts >= DR_CODE_TRIES) t.set(cref, { codeHash: admin.firestore.FieldValue.delete(), attempts, updatedAt: nowMs }, { merge: true });
        else t.set(cref, { attempts, updatedAt: nowMs }, { merge: true });
        return attempts >= DR_CODE_TRIES ? "locked" : "wrong";
      });
      if (result !== "ok") {
        await drEvent(G.id, { type: "denied", detail: result === "wrong" ? "Wrong code entered" : result === "locked" ? "Too many wrong codes" : "Expired or missing code", device });
        const msg = result === "wrong" ? "That code isn't right. Check the email and try again." : result === "locked" ? "Too many tries. Request a new code." : "That code has expired. Request a new code.";
        res.status(400).json({ error: msg, needNewCode: result !== "wrong" });
        return;
      }
      const session = drNewToken(32);
      const gExp = G.g.expiresAt ? Date.parse(G.g.expiresAt) : Infinity;
      const sExp = Math.min(nowMs + DR_SESSION_MS, gExp);
      await db.collection("dr_sessions").doc(drHash(session)).set({ grantId: G.id, expiresAt: sExp, createdAt: nowMs });
      await G.ref.update({ verifiedAt: new Date(nowMs).toISOString() });
      await drEvent(G.id, { type: "verified", device });
      res.json({ session, firstName: drFirstName(G.g.name), docs: drPublicDocs(G.g), allowDownload: !!G.g.allowDownload, expiresAt: G.g.expiresAt || null, sessionExpiresAt: new Date(sExp).toISOString() });
      return;
    }

    if (a === "docs" || a === "open") {
      const S = await drGrantFromSession(b.s);
      if (!S) { res.status(401).json({ error: "Your session has ended. Verify your email again to continue.", state: "session" }); return; }
      const state = drGrantState(S.g);
      if (state !== "active") { res.status(410).json({ error: DR_STATE_MSG[state], state }); return; }
      if (a === "docs") { res.json({ firstName: drFirstName(S.g.name), docs: drPublicDocs(S.g), allowDownload: !!S.g.allowDownload, expiresAt: S.g.expiresAt || null }); return; }
      // open
      const itemId = String(b.i || "").slice(0, 128);
      const doc = (S.g.docs || []).find((x) => x.itemId === itemId);
      if (!doc) { res.status(404).json({ error: "That document is no longer shared with you." }); return; }
      const download = b.download === true;
      if (download && !S.g.allowDownload) {
        await drEvent(S.id, { type: "denied", itemId, docTitle: doc.title, detail: "Download not allowed", device });
        res.status(403).json({ error: "This document is view-only." });
        return;
      }
      // If the team pulled or archived this exact file in the data room, stop serving it.
      const item = await db.collection("dataroom").doc(itemId).get();
      const live = item.exists && (item.data().files || []).find((f) => f && f.path === doc.path);
      if (!live || live.role === "archived") {
        await drEvent(S.id, { type: "denied", itemId, docTitle: doc.title, detail: "File no longer in the data room", device });
        res.status(404).json({ error: "This document is no longer available. Please contact Safewave." });
        return;
      }
      const ticket = drNewToken(24);
      const nowMs = Date.now();
      await db.collection("dr_tickets").doc(drHash(ticket)).set({ grantId: S.id, itemId, path: doc.path, name: doc.name, type: doc.type || "", download, expiresAt: nowMs + DR_TICKET_MS, used: false, createdAt: nowMs });
      const FV = admin.firestore.FieldValue;
      await S.ref.update("viewCount", FV.increment(1), new admin.firestore.FieldPath("docViews", itemId), FV.increment(1), "lastViewAt", new Date(nowMs).toISOString());
      await drEvent(S.id, { type: download ? "downloaded" : "viewed", itemId, docTitle: doc.title, device });
      res.json({ url: "/portal/file?k=" + encodeURIComponent(ticket) });
      return;
    }
    res.status(400).json({ error: "Bad request." });
  } catch (e) {
    logger.error("dataroomPortal failed", a, e && e.message);
    res.status(500).json({ error: "Something went wrong. Please try again." });
  }
});

// Types a browser may show inline from our origin. Anything else (HTML, SVG,
// scripts…) is sent as an opaque attachment so it can never run on this origin.
const DR_INLINE_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/gif", "image/webp", "text/plain", "text/csv", "video/mp4"];
function drSafeFileName(name) {
  const n = String(name || "document").replace(/[\r\n"\\\/]/g, "").replace(/[^\w .()\-]/g, "_").trim().slice(0, 150);
  return n || "document";
}
function drContentDisposition(name, download) {
  return (download ? "attachment" : "inline") + '; filename="' + drSafeFileName(name) + "\"; filename*=UTF-8''" + encodeURIComponent(String(name || "document").replace(/[\r\n]/g, "").slice(0, 150));
}
function drFileGone(res, code) {
  res.status(code || 410).set("Content-Type", "text/html; charset=utf-8").send(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Link expired · Safewave</title>' +
    '<style>body{margin:0;font-family:Inter,system-ui,-apple-system,sans-serif;background:#EDF1F5;color:#161B22;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}' +
    '.c{max-width:420px;background:#fff;border:1px solid #DCE3EB;border-radius:14px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{margin:0;color:#586471;line-height:1.5}' +
    '@media (prefers-color-scheme:dark){body{background:#191C22;color:#EEF1F4}.c{background:#242932;border-color:#3A414E}p{color:#A2AAB6}}</style></head>' +
    '<body><div class="c"><h1>This link has expired.</h1><p>Go back to the data room and open the document again.</p></div></body></html>');
}

exports.dataroomFile = onRequest({ region: REGION, maxInstances: 20, memory: "512MiB", timeoutSeconds: 300 }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  res.set("X-Frame-Options", "DENY");
  if (req.method !== "GET" && req.method !== "HEAD") { drFileGone(res, 405); return; }
  const k = String(req.query.k || "").slice(0, 200);
  if (!k) { drFileGone(res, 403); return; }
  try {
    const tref = db.collection("dr_tickets").doc(drHash(k));
    const tk = await db.runTransaction(async (t) => {
      const s = await t.get(tref);
      if (!s.exists) return null;
      const d = s.data();
      if (d.used || !(d.expiresAt > Date.now())) return null;
      t.update(tref, { used: true, usedAt: Date.now() });
      return d;
    });
    if (!tk) { drFileGone(res, 410); return; }
    const gs = await db.collection("dr_grants").doc(String(tk.grantId)).get();
    if (!gs.exists || drGrantState(gs.data()) !== "active") { drFileGone(res, 410); return; }
    const g = gs.data();
    if (!(g.docs || []).some((x) => x.itemId === tk.itemId && x.path === tk.path)) { drFileGone(res, 410); return; }
    if (tk.download && !g.allowDownload) { drFileGone(res, 403); return; }
    const file = admin.storage().bucket().file(String(tk.path));
    const [meta] = await file.getMetadata();
    const type = String(tk.type || meta.contentType || "").toLowerCase().split(";")[0].trim();
    const inlineOk = DR_INLINE_TYPES.includes(type);
    const download = tk.download || !inlineOk;
    res.set("Content-Type", inlineOk ? (type.startsWith("text/") ? type + "; charset=utf-8" : type) : "application/octet-stream");
    res.set("Content-Disposition", drContentDisposition(tk.name || meta.name, download));
    if (meta.size) res.set("Content-Length", String(meta.size));
    if (type !== "application/pdf") res.set("Content-Security-Policy", "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
    if (req.method === "HEAD") { res.status(200).end(); return; }
    await new Promise((resolve) => {
      const rs = file.createReadStream();
      rs.on("error", (e) => {
        logger.error("dataroomFile stream failed", e && e.message);
        if (!res.headersSent) { res.removeHeader("Content-Disposition"); res.removeHeader("Content-Length"); res.removeHeader("Content-Security-Policy"); drFileGone(res, 410); }
        else res.destroy();
        resolve();
      });
      rs.on("end", resolve);
      res.on("close", resolve);
      rs.pipe(res);
    });
  } catch (e) {
    logger.error("dataroomFile failed", e && e.message);
    if (!res.headersSent) { res.removeHeader("Content-Disposition"); res.removeHeader("Content-Length"); res.removeHeader("Content-Security-Policy"); drFileGone(res, 410); }
  }
});

// Daily sweep (from scanOverdue): drop portal codes, sessions and file tickets
// more than a day past their expiry.
async function cleanupDataroomPortal() {
  const cutoff = Date.now() - 86400e3;
  let n = 0;
  for (const [col, field] of [["dr_tickets", "expiresAt"], ["dr_sessions", "expiresAt"], ["dr_codes", "updatedAt"]]) {
    const qs = await db.collection(col).where(field, "<", cutoff).limit(450).get();
    if (qs.empty) continue;
    const b = db.batch();
    qs.forEach((d) => b.delete(d.ref));
    await b.commit();
    n += qs.size;
  }
  return n;
}

/* ------------------------------------------------------------------ *
 * PLAYBOOKS (Resources → Playbooks)
 *
 * Internal operating documents (PDFs) with an access level: "everyone" (any
 * signed-in teammate) or "leadership" (the decision group, super admins and
 * the observer, i.e. the same people firestore.rules' canSeeRaise() lets in).
 * Files live in Storage under playbooks/<docId>/<versionId>/ and NO client
 * can read that prefix (storage.rules): the only way to a file is a short
 * link from playbookLink, which re-checks the caller's access level here.
 * The link lasts two minutes and serves a handful of requests (Safari's PDF
 * viewer may fetch twice), so a forwarded copy goes dead almost at once.
 *   playbook_tickets/{sha256(k)}  { uid, docId, verId, path, name, download, expiresAt, uses }
 * ------------------------------------------------------------------ */
const PB_TICKET_MS = 2 * 60 * 1000;
const PB_TICKET_USES = 6;
async function pbIsLeadership(uid, email) {
  email = String(email || "").toLowerCase();
  if (email === "jared@safewavetech.com" || email === "trevon@safewavetech.com") return true;
  const me = await db.collection("users").doc(uid).get();
  if (me.exists && me.data().role === "superadmin") return true;
  const fin = await db.collection("settings").doc("finance").get();
  const list = ((fin.exists && fin.data().emails) || []).map((e) => String(e || "").toLowerCase());
  return !!(email && list.includes(email));
}
async function pbCanRead(uid, email, doc) {
  if (!doc) return false;
  if ((doc.access || "leadership") === "everyone") return true;
  return pbIsLeadership(uid, email);
}
exports.playbookLink = onCall({ region: REGION }, async (request) => {
  if (!request.auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const d = request.data || {};
  const docId = String(d.id || "").slice(0, 120), verId = String(d.ver || "").slice(0, 120);
  if (!docId) throw new HttpsError("invalid-argument", "Which document?");
  const snap = await db.collection("playbooks").doc(docId).get();
  const pb = snap.exists ? snap.data() : null;
  if (!pb || !(await pbCanRead(request.auth.uid, request.auth.token.email, pb))) throw new HttpsError("permission-denied", "You don't have access to this document.");
  const vers = Array.isArray(pb.versions) ? pb.versions : [];
  const v = vers.find((x) => x && x.id === (verId || pb.currentId)) || null;
  if (!v || !String(v.path || "").startsWith("playbooks/" + docId + "/")) throw new HttpsError("not-found", "That version isn't available.");
  // The client SDK stamps a download token on upload; drop it so the only way
  // in stays this access-checked link (fire-and-forget, idempotent).
  admin.storage().bucket().file(String(v.path)).setMetadata({ metadata: { firebaseStorageDownloadTokens: null } }).catch(() => {});
  const k = crypto.randomBytes(24).toString("hex");
  const now = Date.now();
  await db.collection("playbook_tickets").doc(drHash(k)).set({
    uid: request.auth.uid, email: String(request.auth.token.email || "").toLowerCase(), docId, verId: v.id, path: v.path,
    name: String(v.name || (pb.title || "document") + ".pdf"), download: !!d.download, expiresAt: now + PB_TICKET_MS, uses: 0, createdAt: now,
  });
  // Tidy tickets that expired more than an hour ago.
  db.collection("playbook_tickets").where("expiresAt", "<", now - 3600e3).limit(50).get()
    .then((qs) => { if (qs.empty) return; const b = db.batch(); qs.forEach((x) => b.delete(x.ref)); return b.commit(); })
    .catch(() => {});
  const project = process.env.GCLOUD_PROJECT || (admin.app().options && admin.app().options.projectId) || "safewave-command-center";
  return { url: "https://" + REGION + "-" + project + ".cloudfunctions.net/playbookFile?k=" + k, expiresAt: now + PB_TICKET_MS };
});
function pbGone(res, code) {
  res.status(code || 410).set("Content-Type", "text/html; charset=utf-8").send(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>Link expired · Safewave</title>' +
    '<style>body{margin:0;font-family:Inter,system-ui,-apple-system,sans-serif;background:#EDF1F5;color:#161B22;display:flex;min-height:100vh;align-items:center;justify-content:center;padding:16px}' +
    '.c{max-width:420px;background:#fff;border:1px solid #DCE3EB;border-radius:14px;padding:24px}h1{font-size:18px;margin:0 0 8px}p{margin:0;color:#586471;line-height:1.5}' +
    '@media (prefers-color-scheme:dark){body{background:#191C22;color:#EEF1F4}.c{background:#242932;border-color:#3A414E}p{color:#A2AAB6}}</style></head>' +
    '<body><div class="c"><h1>This link has expired.</h1><p>Open the document again from Resources → Playbooks in the Command Center.</p></div></body></html>');
}
exports.playbookFile = onRequest({ region: REGION, maxInstances: 20, memory: "512MiB", timeoutSeconds: 300 }, async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.set("X-Content-Type-Options", "nosniff");
  res.set("Referrer-Policy", "no-referrer");
  if (req.method !== "GET" && req.method !== "HEAD") { pbGone(res, 405); return; }
  const k = String(req.query.k || "").slice(0, 200);
  if (!k) { pbGone(res, 403); return; }
  try {
    const tref = db.collection("playbook_tickets").doc(drHash(k));
    const tk = await db.runTransaction(async (t) => {
      const s = await t.get(tref);
      if (!s.exists) return null;
      const d = s.data();
      if (!(d.expiresAt > Date.now()) || (d.uses || 0) >= PB_TICKET_USES) return null;
      t.update(tref, { uses: (d.uses || 0) + 1 });
      return d;
    });
    if (!tk) { pbGone(res, 410); return; }
    // Re-check at fetch time: the document may have been restricted since.
    const snap = await db.collection("playbooks").doc(String(tk.docId)).get();
    const pb = snap.exists ? snap.data() : null;
    if (!pb || !(pb.versions || []).some((v) => v && v.id === tk.verId && v.path === tk.path)) { pbGone(res, 410); return; }
    if (!(await pbCanRead(tk.uid, tk.email, pb))) { pbGone(res, 403); return; }
    const file = admin.storage().bucket().file(String(tk.path));
    const [meta] = await file.getMetadata();
    res.set("Content-Type", "application/pdf");
    res.set("Content-Disposition", drContentDisposition(tk.name || meta.name, !!tk.download));
    if (meta.size) res.set("Content-Length", String(meta.size));
    if (req.method === "HEAD") { res.status(200).end(); return; }
    await new Promise((resolve) => {
      const rs = file.createReadStream();
      rs.on("error", (e) => {
        logger.error("playbookFile stream failed", e && e.message);
        if (!res.headersSent) { res.removeHeader("Content-Disposition"); res.removeHeader("Content-Length"); pbGone(res, 410); } else res.destroy();
        resolve();
      });
      rs.on("end", resolve);
      res.on("close", resolve);
      rs.pipe(res);
    });
  } catch (e) {
    logger.error("playbookFile failed", e && e.message);
    if (!res.headersSent) { res.removeHeader("Content-Disposition"); res.removeHeader("Content-Length"); pbGone(res, 410); }
  }
});

/* ---------------------------------------------------------------------------
 * ARGUS INTAKE — receives meeting notes and actions pushed from the Argus
 * meeting-admin app (Brad's other command center), every 15 minutes.
 *
 * Auth: Bearer key. Only the SHA-256 hash of the key is stored, in
 *   server_keys/argus (firestore.rules denies all client access). The raw key
 *   is shown to Brad once and lives only inside Argus. Rotate by overwriting
 *   server_keys/argus.keyHash.
 * Upsert by id so the same item can arrive again (e.g. an action re-sent as
 *   "done"). Actions land in the existing `actions` collection (doc id = the
 *   Argus id) tagged source:"argus" + argusId, matching the app's action
 *   shape (title, ownerName, owner=uid, due, status). Meeting notes land in
 *   `meeting_notes/{id}`, linked from actions by meetingId.
 * GET ?argusIds=a,b returns { ok, statuses:{id:status} } so Argus can poll
 *   whether an action it created was later closed in Safewave.
 * ------------------------------------------------------------------------- */
async function argusAuthOK(req) {
  try {
    const m = String(req.get("authorization") || "").match(/^Bearer\s+(.+)$/i);
    if (!m) return false;
    const presented = crypto.createHash("sha256").update(m[1].trim()).digest("hex");
    const snap = await db.collection("server_keys").doc("argus").get();
    const stored = snap.exists ? String(snap.data().keyHash || "") : "";
    if (!stored || stored.length !== presented.length) return false;
    return crypto.timingSafeEqual(Buffer.from(stored), Buffer.from(presented));
  } catch (e) { return false; }
}
let ARGUS_TEAM = null, ARGUS_TEAM_AT = 0;
async function argusUidForName(name) {
  if (!name) return "";
  try {
    if (!ARGUS_TEAM || Date.now() - ARGUS_TEAM_AT > 300000) {
      const s = await db.collection("users").get();
      const m = {}; s.forEach((d) => { const nm = String((d.data() || {}).name || "").toLowerCase().trim(); if (nm) m[nm] = d.id; });
      ARGUS_TEAM = m; ARGUS_TEAM_AT = Date.now();
    }
    return ARGUS_TEAM[String(name).toLowerCase().trim()] || "";
  } catch (e) { return ""; }
}
const argusStr = (v, n) => String(v == null ? "" : v).slice(0, n);
const argusArr = (v, n, each) => (Array.isArray(v) ? v.slice(0, n).map((x) => argusStr(x, each)) : []);

exports.argusIntake = onRequest({ region: REGION, timeoutSeconds: 60 }, async (req, res) => {
  // Status read-back for Argus's optional poll.
  if (req.method === "GET") {
    if (!(await argusAuthOK(req))) { res.status(401).json({ ok: false, error: "unauthorized" }); return; }
    const ids = String(req.query.argusIds || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 200);
    const statuses = {};
    await Promise.all(ids.map(async (aid) => {
      try { const d = await db.collection("actions").doc(aid).get(); if (d.exists) statuses[aid] = String(d.data().status || "open"); } catch (e) { /* skip */ }
    }));
    res.status(200).json({ ok: true, statuses });
    return;
  }
  if (req.method !== "POST") { res.status(405).json({ ok: false, error: "POST only" }); return; }
  if (!(await argusAuthOK(req))) { res.status(401).json({ ok: false, error: "unauthorized" }); return; }

  const body = req.body || {};
  const items = Array.isArray(body.items) ? body.items.slice(0, 500) : [];
  try {
    const now = admin.firestore.FieldValue.serverTimestamp();
    let meetings = 0, actions = 0, skipped = 0;
    for (const it of items) {
      const id = argusStr(it && it.id, 120).trim();
      if (!id || !/^[\w-]{1,120}$/.test(id)) { skipped++; continue; }
      if (it.kind === "meeting") {
        await db.collection("meeting_notes").doc(id).set({
          source: "argus", argusId: id,
          title: argusStr(it.title, 300),
          date: argusStr(it.date, 20),
          attendees: argusArr(it.attendees, 60, 120),
          bottomLine: argusStr(it.bottomLine, 4000),
          decisions: argusArr(it.decisions, 80, 600),
          openQuestions: argusArr(it.openQuestions, 80, 600),
          notesMarkdown: argusStr(it.notesMarkdown, 40000),
          at: Number(it.at) || Date.now(),
          updatedAt: now,
        }, { merge: true });
        meetings++;
      } else if (it.kind === "action") {
        const status = argusStr(it.status, 10).toLowerCase() === "done" ? "done" : "open";
        const ownerName = argusStr(it.ownerName, 120);
        await db.collection("actions").doc(id).set({
          source: "argus", argusId: id,
          title: argusStr(it.title, 300),
          ownerName: ownerName,
          owner: await argusUidForName(ownerName),
          due: argusStr(it.due, 20),
          status: status,
          meetingId: argusStr(it.meetingId, 120),
          at: Number(it.at) || Date.now(),
          updatedAt: now,
        }, { merge: true });
        actions++;
      } else { skipped++; }
    }
    res.status(200).json({ ok: true, meetings: meetings, actions: actions, skipped: skipped });
  } catch (e) {
    logger.error("argusIntake failed", e && e.message);
    res.status(500).json({ ok: false, error: "server" });
  }
});
