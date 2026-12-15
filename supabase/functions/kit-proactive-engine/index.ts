// kit-proactive-engine — Proactive Kit back-office engine.
//
// Makes Kit ACTUALLY DO the work, not just wait to be asked.
// Runs on schedule (cron), processes each active business:
// On demand: Kit's Workspace suggestion buttons call this same function
// with { mode: "draft_suggestions", businessId, quotes, invoices } and an
// owner/admin JWT (or the internal job key) — it runs the SAME per-item
// draft logic below for just the tapped items (cap 5 per kind), so the
// buttons can never produce a draft the hourly path wouldn't.
//
// 1. Overdue quote follow-ups — quotes sent >7 days ago, no response
//    → AI drafts a personalized follow-up, creates owner approval task
// 2. Late invoice nudges — invoices overdue >14 days
//    → AI drafts a personalized payment reminder, owner reviews before send
// 3. Daily digest — AI writes a natural morning briefing for the owner
//
// HARD RULES:
// - NEVER sends customer-facing messages without owner approval
// - NEVER moves money
// - All actions logged to business_proof_log with [ai:kit] tag
// - Respects per-tenant AI settings (ai_config.can_do_autonomously)
// - Respects $20/month per-business AI cap (falls back to template drafts)
// - Idempotent: won't create duplicate drafts for the same quote/invoice
//   within 7 days (any status, not just pending)
// - EXAMPLES ARE NOT WORK (Rick, 2026-12-15): demo/sandbox tenants and
//   test/example records in real tenants never get proactive drafts or
//   digests. Kit was drafting follow-ups for months-old E2E/demo quotes
//   and those counts were reported as real customer work. Never again.

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "jsr:@supabase/supabase-js@2";

const BUILD = "20261215-kit-no-examples-1";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const MUSE_SPARK_API_KEY = Deno.env.get("MUSE_SPARK_API_KEY") || "";
const MUSE_MODEL = "muse-spark-1.1";

// AI cost accounting (matches the per-tenant usage system)
const AI_MONTHLY_CAP_USD = 20;
const AI_COST_IN_PER_M = 1.25;
const AI_COST_OUT_PER_M = 4.25;

// Thresholds (days)
const QUOTE_FOLLOWUP_DAYS = 7;
const INVOICE_NUDGE_DAYS = 14;
const DRAFT_DEDUPE_DAYS = 7; // Don't re-draft for the same quote/invoice within this window

// Kit's actor ID for proof log (from MEMORY.md: Kit's Office account)
const KIT_ACTOR_ID = "ccf25333-47cd-42ca-a20b-cdbc63a8a695";
const KIT_TAG = "[ai:kit]";

interface Business {
  id: string;
  business_key: string;
  display_name: string;
  status: string;
  brand_config?: Record<string, unknown> | null;
  module_config?: Record<string, unknown> | null;
}

// ---- Example/test exclusion (2026-12-15) ----
// The fleet is mostly example tenants: the Clearwater demo, 15 trade-show
// demo tenants, and the Build Sandbox, next to 2 real businesses. The
// hourly sweep must only ever work real tenants. Identification is
// layered so a renamed demo still cannot slip through: known IDs, the
// demo/sandbox business_key shapes, and the demo flags the seeders stamp
// into brand_config/module_config.
const EXAMPLE_BUSINESS_IDS = new Set([
  "00028c9b-84a2-420f-895e-1ef9ec4c7c5b", // Clearwater demo
  "d44d32de-dd95-4f6e-81e8-ff5592979d68", // H38 Build Sandbox
]);

function isExampleBusiness(business: Business): boolean {
  if (EXAMPLE_BUSINESS_IDS.has(business.id)) return true;
  const key = String(business.business_key || "").toLowerCase();
  if (key === "demo" || key.startsWith("demo-") || key === "build-sandbox" ||
      key.endsWith("-sandbox")) return true;
  const brand = business.brand_config || {};
  const mod = business.module_config || {};
  if (brand.demo === true || brand.demoTenant === true || mod.demo === true) {
    return true;
  }
  if (/^\[demo\]/i.test(String(business.display_name || ""))) return true;
  return false;
}

// Test/example records that live inside REAL tenants (seeded E2E quotes
// in the H38 tenant, fixture customers, simulated quote numbers).
// Conservative on purpose: only the markers our own test tooling stamps,
// matched as whole tokens/prefixes, so a real customer quote still works.
const EXAMPLE_RECORD_RE =
  /(\be2e\b|e2eflow|\btest\b|phased\d|\bfixture\b|^sim-|^demo-|\bsim-[a-z]+-q-)/i;

function isExampleRecord(...fields: Array<string | undefined | null>): boolean {
  return fields.some((f) => !!f && EXAMPLE_RECORD_RE.test(String(f)));
}

// Titles get only the strong markers — a real quote can legitimately say
// "pressure test" and must not be skipped for it.
const EXAMPLE_TITLE_RE = /(\be2e\b|e2eflow|phased\d|\bfixture\b|^sim-|^demo-)/i;

interface Quote {
  id: string;
  customer_id: string;
  quote_number: string;
  title: string;
  amount: number;
  status: string;
  created_at: string;
  updated_at: string;
}

interface Invoice {
  id: string;
  customer_id: string;
  invoice_number: string;
  amount: number;
  amount_due: number;
  status: string;
  due_date: string;
  created_at: string;
}

function daysAgo(dateStr: string): number {
  const d = new Date(dateStr);
  const now = new Date();
  return Math.floor((now.getTime() - d.getTime()) / (1000 * 60 * 60 * 24));
}

function money(n: number): string {
  return `$${Number(n || 0).toFixed(2)}`;
}

// business_proof_log.entity_id is a uuid column, but callers pass entity
// references of varying shapes (a quote/invoice row uuid, or the digest's
// date string). A non-uuid value makes Postgres reject the whole insert
// (22P02 invalid input syntax for type uuid) — that is why digest proof
// rows silently never landed. Keep the raw reference in details.entityRef
// and leave entity_id null instead of losing the proof row entirely.
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Proof logging must never crash a run, but it must never fail silently
// either: failures are collected here and surfaced in the run response.
// The handler drains this at the start of each invocation.
const proofLogFailures: Array<Record<string, any>> = [];

async function logProof(
  supabase: any,
  businessId: string,
  actionType: string,
  entityType: string,
  entityId: string,
  details: Record<string, any>,
): Promise<void> {
  const isUuid = UUID_RE.test(entityId);
  const { error } = await supabase.from("business_proof_log").insert({
    business_id: businessId,
    actor_user_id: KIT_ACTOR_ID,
    action_type: actionType,
    entity_type: entityType,
    entity_id: isUuid ? entityId : null,
    result: "PASS",
    details: {
      ...details,
      ...(isUuid ? {} : { entityRef: entityId }),
      aiActor: KIT_TAG,
      ownerReviewRequired: true,
      automaticSend: false,
      externalActionOccurred: false,
    },
    external_action_occurred: false,
  });
  if (error) {
    console.error(
      `logProof failed (${actionType}/${entityType}/${entityId}): ${error.message}`,
    );
    proofLogFailures.push({
      actionType,
      entityType,
      entityId,
      error: String(error.message || error).substring(0, 200),
    });
  }
}

// ---- AI usage accounting (per-tenant $20/month cap) ----

const AI_MONTHLY_ACTION_LIMIT = 5000;
const AI_ACTION_ALERT_COUNT = 3750;

// One 75%-of-action-limit flag per business per month, best-effort: a
// business_records ai_config/ai_usage_alert_75 row plus a proof-log entry.
// Never throws — an alert failure must not break the AI call.
async function aiUsageAlert75(
  supabase: any,
  businessId: string,
  count: number,
): Promise<void> {
  try {
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    const ex = await supabase
      .from("business_records")
      .select("id,payload")
      .eq("business_id", businessId)
      .eq("collection", "ai_config")
      .eq("record_key", "ai_usage_alert_75")
      .maybeSingle();
    if (ex.error) return;
    const prev = ex.data?.payload as any;
    if (prev && prev.month === month) return;
    const payload = { month, level: 75, count, sentAt: now.toISOString() };
    if (ex.data) {
      await supabase.from("business_records")
        .update({ payload, updated_at: now.toISOString() })
        .eq("id", ex.data.id);
    } else {
      const own = await supabase
        .from("business_memberships")
        .select("auth_user_id")
        .eq("business_id", businessId)
        .eq("role", "owner")
        .eq("status", "active")
        .limit(1)
        .maybeSingle();
      const ownerId = own.data?.auth_user_id;
      if (!ownerId) return;
      const ins = await supabase.from("business_records").insert({
        business_id: businessId,
        collection: "ai_config",
        record_key: "ai_usage_alert_75",
        record_status: "active",
        payload,
        created_by: ownerId,
        updated_by: ownerId,
      });
      if (ins.error) return;
    }
    await logProof(supabase, businessId, "AI_USAGE_ALERT_75", "AI Usage", "", {
      month,
      level: 75,
      count,
    });
  } catch {
    // best-effort by design
  }
}

async function aiCapCheck(supabase: any, businessId: string): Promise<void> {
  const m = new Date();
  m.setUTCDate(1);
  m.setUTCHours(0, 0, 0, 0);
  const { data, error } = await supabase
    .from("ai_usage_log")
    .select("cost_estimate")
    .eq("business_id", businessId)
    .gte("created_at", m.toISOString());
  if (error) throw new Error(`AI usage check failed: ${error.message}`);
  const spend = (data || []).reduce(
    (t: number, x: any) => t + Number(x.cost_estimate || 0),
    0,
  );
  // 1 action = 1 ai_usage_log row in the current UTC month.
  const actions = (data || []).length;
  const ov = await supabase
    .from("business_records")
    .select("payload")
    .eq("business_id", businessId)
    .eq("collection", "ai_config")
    .eq("record_key", "ai_cap_override")
    .eq("record_status", "active")
    .maybeSingle();
  const override = !ov.error && ov.data &&
    (ov.data.payload as any)?.enabled === true;
  const tr = await supabase
    .from("business_trials")
    .select("trial_start, status")
    .eq("business_id", businessId)
    .maybeSingle();
  if (!tr.error && tr.data && tr.data.status !== "converted") {
    const tu = await supabase
      .from("ai_usage_log")
      .select("cost_estimate")
      .eq("business_id", businessId)
      .gte("created_at", new Date(tr.data.trial_start).toISOString());
    if (tu.error) throw new Error(`AI usage check failed: ${tu.error.message}`);
    const tActions = (tu.data || []).length;
    const tSpend = (tu.data || []).reduce(
      (t: number, x: any) => t + Number(x.cost_estimate || 0),
      0,
    );
    if (tActions >= 250 && !override) {
      throw new Error(
        "Trial AI allowance used — it resets in full when you keep the Office.",
      );
    }
    if (tSpend >= AI_MONTHLY_CAP_USD && !override) {
      throw new Error(
        `AI usage cap reached for this month ($${AI_MONTHLY_CAP_USD.toFixed(2)}).`,
      );
    }
    return;
  }
  if (actions >= AI_MONTHLY_ACTION_LIMIT && !override) {
    throw new Error(
      "AI action limit reached for this month (5,000). Usage resets on the 1st.",
    );
  }
  if (spend >= AI_MONTHLY_CAP_USD && !override) {
    throw new Error(
      `AI usage cap reached for this month ($${AI_MONTHLY_CAP_USD.toFixed(2)}).`,
    );
  }
  if (actions >= AI_ACTION_ALERT_COUNT) {
    await aiUsageAlert75(supabase, businessId, actions);
  }
}

async function aiLogUsage(
  supabase: any,
  businessId: string,
  fn: string,
  usage: any,
  model: string,
): Promise<void> {
  try {
    const ti = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? 0);
    const to = Number(usage?.completion_tokens ?? usage?.output_tokens ?? 0);
    const cost =
      (ti / 1e6) * AI_COST_IN_PER_M + (to / 1e6) * AI_COST_OUT_PER_M;
    await supabase.from("ai_usage_log").insert({
      business_id: businessId,
      function_name: fn,
      tokens_in: ti,
      tokens_out: to,
      cost_estimate: Number(cost.toFixed(6)),
      model: model || MUSE_MODEL,
    });
  } catch (e) {
    console.warn("aiLogUsage failed:", e instanceof Error ? e.message : e);
  }
}

// ---- AI draft writer ----
// Returns { text, source } where source is "ai" or "template".
// Falls back to the template when the cap is hit, the key is missing,
// or the API errors — the engine keeps working either way.

async function aiDraft(
  supabase: any,
  businessId: string,
  systemPrompt: string,
  userPrompt: string,
  templateFallback: string,
): Promise<{ text: string; source: "ai" | "template" }> {
  if (!MUSE_SPARK_API_KEY) {
    console.warn("MUSE_SPARK_API_KEY not set — using template draft");
    return { text: templateFallback, source: "template" };
  }
  try {
    await aiCapCheck(supabase, businessId);
    const res = await fetch("https://api.meta.ai/v1/chat/completions", {
      method: "POST",
      headers: {
        authorization: `Bearer ${MUSE_SPARK_API_KEY}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: MUSE_MODEL,
        max_tokens: 2000,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(60000),
    });
    const payload = await res.json();
    if (!res.ok) {
      throw new Error(
        `Muse Spark error ${res.status}: ${JSON.stringify(payload).substring(0, 200)}`,
      );
    }
    const text: string = payload?.choices?.[0]?.message?.content || "";
    if (!text.trim()) throw new Error("Muse Spark returned empty draft.");
    await aiLogUsage(supabase, businessId, "kit-proactive-engine", payload?.usage, MUSE_MODEL);
    return { text: text.trim(), source: "ai" };
  } catch (e) {
    console.warn(
      "AI draft failed, using template:",
      e instanceof Error ? e.message : e,
    );
    return { text: templateFallback, source: "template" };
  }
}

function quoteFollowupSystem(businessName: string): string {
  return (
    `You are Kit, the office worker for ${businessName}, a home-services business. ` +
    `You write short, warm, human follow-up messages to customers — like a real person ` +
    `at the front desk would, not a robot and not a marketing email. ` +
    `Keep it under 3 sentences. Never use phrases like "I hope this message finds you well", ` +
    `"just bumping this", or "per my last email". Be specific about the work. ` +
    `End with one easy next step (reply, call, or ask questions).`
  );
}

function invoiceNudgeSystem(businessName: string): string {
  return (
    `You are Kit, the office worker for ${businessName}, a home-services business. ` +
    `You write polite, professional payment reminders — firm but friendly, never aggressive ` +
    `or guilt-tripping. Like a real office manager who values the relationship. ` +
    `Keep it under 3 sentences. Mention the invoice number and amount. ` +
    `Offer an easy next step (questions, payment options). Never threaten fees or collections.`
  );
}

function digestSystem(): string {
  return (
    `You are Kit, the office worker. Write a brief morning briefing for the business owner — ` +
    `like you'd say it walking into their office with coffee. Most urgent first. ` +
    `Conversational, specific with numbers, under 150 words. No bullet points, no headers, ` +
    `no "Dear" — just talk to them. If there's nothing urgent, say so plainly and keep it short.`
  );
}

async function checkAiEnabled(supabase: any, businessId: string): Promise<boolean> {
  // Check ai_config for this business — respects per-tenant settings
  const { data } = await supabase
    .from("business_records")
    .select("payload")
    .eq("business_id", businessId)
    .eq("collection", "ai_config")
    .eq("record_status", "active")
    .limit(1)
    .single();

  if (!data?.payload) return true; // Default: enabled if no config

  const config = data.payload;
  // Check if proactive actions are allowed
  if (config.proactive_enabled === false) return false;
  if (config.can_do_autonomously === false) return false;

  return true;
}

async function getCustomerName(
  supabase: any,
  customerId: string,
): Promise<string> {
  // The customer directory lives in customer_accounts (id = the uuid used
  // by customer_quotes/customer_invoices, customer_code = the business-
  // records "Customer ID"). The old `customers` table no longer exists —
  // querying it errored silently and every draft fell back to "there".
  if (!customerId) return "there";
  const byId = await supabase
    .from("customer_accounts")
    .select("display_name")
    .eq("id", customerId)
    .limit(1)
    .maybeSingle();
  if (byId.data?.display_name) return byId.data.display_name;
  const byCode = await supabase
    .from("customer_accounts")
    .select("display_name")
    .eq("customer_code", customerId)
    .limit(1)
    .maybeSingle();
  return byCode.data?.display_name || "there";
}

async function processQuoteFollowups(
  supabase: any,
  business: Business,
): Promise<{ count: number; ai: number; template: number; drafts: any[] }> {
  // Find quotes sent >7 days ago with no customer decision
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - QUOTE_FOLLOWUP_DAYS);

  const { data: quotes } = await supabase
    .from("customer_quotes")
    .select("id, customer_id, quote_number, title, amount, status, created_at, updated_at")
    .eq("business_id", business.id)
    .in("status", ["sent", "presented", "viewed"])
    .is("customer_decision", null)
    .lt("updated_at", cutoff.toISOString())
    .limit(20);

  if (!quotes?.length) return { count: 0, ai: 0, template: 0, drafts: [] };

  let processed = 0;
  let aiCount = 0;
  let templateCount = 0;
  const drafts: any[] = [];

  for (const quote of quotes as Quote[]) {
    const r = await createQuoteDraft(supabase, business, quote, {});
    if (r.outcome !== "created") continue;
    processed++;
    if (r.source === "ai") aiCount++;
    else templateCount++;
    drafts.push({
      business: business.display_name,
      business_key: business.business_key,
      type: "quote_followup",
      customer_name: r.customerName || "",
      number: quote.quote_number,
    });
  }

  return { count: processed, ai: aiCount, template: templateCount, drafts };
}

// Draft ONE quote follow-up and land it as an owner-review task. Shared by
// the hourly sweep and the on-demand Kit's Workspace mode
// (mode=draft_suggestions) so both paths produce identical drafts:
// same AI/template text rules, same payload shape, same 7-day dedupe.
// Dedupe matches on quote_id OR quote_number — the workspace identifies
// quotes by their business-records ID while this engine uses the
// customer_quotes uuid; the number is the bridge between the two.
async function createQuoteDraft(
  supabase: any,
  business: Business,
  quote: Quote,
  opts: { source?: string; customerName?: string },
): Promise<{
  outcome: "created" | "deduped" | "skipped_example";
  source: "ai" | "template";
  customerName?: string;
}> {
  // Example/test quote in a real tenant: never draft, never spend AI.
  if (isExampleRecord(quote.quote_number, opts.customerName) ||
      EXAMPLE_TITLE_RE.test(String(quote.title || ""))) {
    return { outcome: "skipped_example", source: "template" };
  }
  const dedupeCutoff = new Date();
  dedupeCutoff.setDate(dedupeCutoff.getDate() - DRAFT_DEDUPE_DAYS);

  const { data: recent } = await supabase
    .from("ai_handoff_tasks")
    .select("id, payload")
    .eq("business_id", business.id)
    .eq("task_type", "quote_followup_draft")
    .gte("created_at", dedupeCutoff.toISOString())
    .limit(50);
  const deduped = (recent || []).some((t: any) => {
    const p = t.payload || {};
    return (quote.id && String(p.quote_id || "") === String(quote.id)) ||
      (quote.quote_number && String(p.quote_number || "") === String(quote.quote_number));
  });
  if (deduped) return { outcome: "deduped", source: "template" };

  const customerName = opts.customerName ||
    await getCustomerName(supabase, quote.customer_id);
  if (isExampleRecord(customerName)) {
    return { outcome: "skipped_example", source: "template", customerName };
  }
  const firstName = customerName.split(" ")[0];
  const daysWaiting = daysAgo(quote.updated_at);

  // Template fallback (used when AI is capped/unavailable)
  const templateMessage =
    `Hi ${firstName}, just checking in on the quote I sent for "${quote.title}". ` +
    `Wanted to see if you had any questions or if you'd like to move forward. Let me know!`;

  const { text: draftMessage, source } = await aiDraft(
    supabase,
    business.id,
    quoteFollowupSystem(business.display_name),
    `Write a follow-up message for this customer:\n\n` +
      `Customer: ${customerName}\n` +
      `Quote: "${quote.title}" (#${quote.quote_number}), ${money(quote.amount)}\n` +
      `Sent ${daysWaiting} days ago, no response yet.\n\n` +
      `Write just the message, nothing else.`,
    templateMessage,
  );

  // Create an approval task (owner reviews before anything sends). It
  // starts pending; the handoff poller's quote_followup_draft worker
  // validates it into its done + owner_review_required review form.
  await supabase.from("ai_handoff_tasks").insert({
    business_id: business.id,
    task_type: "quote_followup_draft",
    payload: {
      quote_id: quote.id,
      quote_number: quote.quote_number,
      customer_id: quote.customer_id,
      customer_name: customerName,
      draft_message: draftMessage,
      draft_source: source,
      days_since_sent: daysWaiting,
      amount: quote.amount,
      ...(opts.source ? { source: opts.source } : {}),
    },
    status: "pending",
    created_by: KIT_ACTOR_ID,
  });

  // Log to proof log (shows in "While You Were Away")
  await logProof(supabase, business.id, "QUOTE_FOLLOWUP_DRAFTED", "quote", quote.id, {
    quoteNumber: quote.quote_number,
    customerName,
    daysSinceSent: daysWaiting,
    draftSource: source,
    draftPreview: draftMessage.substring(0, 100),
  });

  return { outcome: "created", source, customerName };
}

async function processInvoiceNudges(
  supabase: any,
  business: Business,
): Promise<{ count: number; ai: number; template: number; drafts: any[] }> {
  // Find invoices overdue >14 days
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - INVOICE_NUDGE_DAYS);

  // customer_invoices carries total/balance_due — there are no amount /
  // amount_due columns. Selecting them errored silently and this sweep
  // produced zero nudges fleet-wide; map the real columns here.
  const { data: rows } = await supabase
    .from("customer_invoices")
    .select("id, customer_id, invoice_number, total, balance_due, status, due_date, created_at")
    .eq("business_id", business.id)
    .in("status", ["sent", "viewed", "overdue"])
    .lt("due_date", cutoff.toISOString())
    .gt("balance_due", 0)
    .limit(20);

  if (!rows?.length) return { count: 0, ai: 0, template: 0, drafts: [] };

  const invoices = (rows as any[]).map((r) => ({
    ...r,
    amount: Number(r.total || 0),
    amount_due: Number(r.balance_due || 0),
  })) as Invoice[];

  let processed = 0;
  let aiCount = 0;
  let templateCount = 0;
  const drafts: any[] = [];

  for (const invoice of invoices) {
    const r = await createInvoiceDraft(supabase, business, invoice, {});
    if (r.outcome !== "created") continue;
    processed++;
    if (r.source === "ai") aiCount++;
    else templateCount++;
    drafts.push({
      business: business.display_name,
      business_key: business.business_key,
      type: "invoice_nudge",
      customer_name: r.customerName || "",
      number: invoice.invoice_number,
    });
  }

  return { count: processed, ai: aiCount, template: templateCount, drafts };
}

// Draft ONE invoice reminder and land it as an owner-review task. Shared
// by the hourly sweep and the on-demand Kit's Workspace mode, with the
// same text rules, payload shape, and 7-day dedupe (matched on
// invoice_id OR invoice_number, the bridge between the workspace's
// business-records IDs and the customer_invoices uuid).
//
// The task is inserted directly in its review form — status "done" with
// a result carrying owner_review_required — because the handoff poller
// has no invoice_nudge_draft worker: a pending row of this type is
// failed as an unknown task_type within a minute, before any owner can
// review it. "Done" here means the drafting work is done; the result is
// the review item, exactly the shape the poller's quote worker writes
// for quote_followup_draft. Nothing sends from here, ever.
async function createInvoiceDraft(
  supabase: any,
  business: Business,
  invoice: Invoice,
  opts: { source?: string; customerName?: string },
): Promise<{
  outcome: "created" | "deduped" | "skipped_example";
  source: "ai" | "template";
  customerName?: string;
}> {
  if (isExampleRecord(invoice.invoice_number, opts.customerName)) {
    return { outcome: "skipped_example", source: "template" };
  }
  const dedupeCutoff = new Date();
  dedupeCutoff.setDate(dedupeCutoff.getDate() - DRAFT_DEDUPE_DAYS);

  const { data: recent } = await supabase
    .from("ai_handoff_tasks")
    .select("id, payload")
    .eq("business_id", business.id)
    .eq("task_type", "invoice_nudge_draft")
    .gte("created_at", dedupeCutoff.toISOString())
    .limit(50);
  const deduped = (recent || []).some((t: any) => {
    const p = t.payload || {};
    return (invoice.id && String(p.invoice_id || "") === String(invoice.id)) ||
      (invoice.invoice_number && String(p.invoice_number || "") === String(invoice.invoice_number));
  });
  if (deduped) return { outcome: "deduped", source: "template" };

  const customerName = opts.customerName ||
    await getCustomerName(supabase, invoice.customer_id);
  if (isExampleRecord(customerName)) {
    return { outcome: "skipped_example", source: "template", customerName };
  }
  const firstName = customerName.split(" ")[0];
  const daysOverdue = daysAgo(invoice.due_date);

  // Template fallback (used when AI is capped/unavailable)
  const templateMessage =
    `Hi ${firstName}, just a friendly reminder that invoice ${invoice.invoice_number} ` +
    `for ${money(invoice.amount_due)} is now past due. ` +
    `Let me know if you have any questions or need to discuss payment options.`;

  const { text: draftMessage, source } = await aiDraft(
    supabase,
    business.id,
    invoiceNudgeSystem(business.display_name),
    `Write a payment reminder for this customer:\n\n` +
      `Customer: ${customerName}\n` +
      `Invoice: ${invoice.invoice_number}, ${money(invoice.amount_due)} due\n` +
      `${daysOverdue} days past due.\n\n` +
      `Write just the message, nothing else.`,
    templateMessage,
  );

  const payload = {
    invoice_id: invoice.id,
    invoice_number: invoice.invoice_number,
    customer_id: invoice.customer_id,
    customer_name: customerName,
    draft_message: draftMessage,
    draft_source: source,
    days_overdue: daysOverdue,
    amount_due: invoice.amount_due,
    ...(opts.source ? { source: opts.source } : {}),
  };

  await supabase.from("ai_handoff_tasks").insert({
    business_id: business.id,
    task_type: "invoice_nudge_draft",
    payload,
    status: "done",
    result: {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number,
      customer_id: invoice.customer_id,
      customer_name: customerName,
      draft_message: draftMessage,
      days_overdue: daysOverdue,
      amount_due: invoice.amount_due,
      owner_review_required: true,
      _kit: {
        business_id: business.id,
        processed_by: KIT_TAG,
        processed_at: new Date().toISOString(),
        via: "kit-proactive-engine",
      },
    },
    completed_at: new Date().toISOString(),
    created_by: KIT_ACTOR_ID,
  });

  await logProof(supabase, business.id, "INVOICE_NUDGE_DRAFTED", "invoice", invoice.id, {
    invoiceNumber: invoice.invoice_number,
    customerName,
    daysOverdue,
    amountDue: invoice.amount_due,
    draftSource: source,
  });

  return { outcome: "created", source, customerName };
}

async function processDailyDigest(
  supabase: any,
  business: Business,
): Promise<{ done: boolean; source: "ai" | "template" | null }> {
  // Check if we already created a digest today (idempotent)
  const today = new Date().toISOString().split("T")[0];

  const { data: existing } = await supabase
    .from("ai_handoff_tasks")
    .select("id")
    .eq("business_id", business.id)
    .eq("task_type", "daily_digest")
    .gte("created_at", `${today}T00:00:00Z`)
    .limit(1);

  if (existing?.length) return { done: false, source: null }; // Already did today's digest

  // Gather today's priorities
  const { data: overdueQuotes } = await supabase
    .from("customer_quotes")
    .select("id, updated_at, amount")
    .eq("business_id", business.id)
    .in("status", ["sent", "presented"])
    .is("customer_decision", null)
    .limit(50);

  const { data: overdueInvoices } = await supabase
    .from("customer_invoices")
    .select("id, balance_due")
    .eq("business_id", business.id)
    .in("status", ["sent", "viewed", "overdue"])
    .gt("balance_due", 0)
    .limit(50);

  const todayStr = new Date().toISOString().split("T")[0];
  const { count: jobsDue } = await supabase
    .from("customer_jobs")
    .select("id", { count: "exact", head: true })
    .eq("business_id", business.id)
    .lte("due_date", `${todayStr}T23:59:59Z`)
    .not("status", "in", "(completed,cancelled)");

  const quoteCount = overdueQuotes?.length || 0;
  const invoiceCount = overdueInvoices?.length || 0;
  const totalDue = (overdueInvoices || []).reduce(
    (t: number, inv: any) => t + Number(inv.balance_due || 0),
    0,
  );
  const oldestQuoteDays = (overdueQuotes || []).reduce(
    (m: number, q: any) => Math.max(m, daysAgo(q.updated_at)),
    0,
  );

  // Template fallback (used when AI is capped/unavailable)
  const templateSummary =
    `Good morning! Here's what needs your attention today: ${quoteCount} quotes waiting ` +
    `for follow-up, ${invoiceCount} invoices with balances due (${money(totalDue)} total).`;

  const { text: summary, source } = await aiDraft(
    supabase,
    business.id,
    digestSystem(),
    `Write today's morning briefing for the owner of ${business.display_name}:\n\n` +
      `- ${quoteCount} quotes waiting for follow-up` +
      (quoteCount ? ` (oldest waiting ${oldestQuoteDays} days)` : "") + `\n` +
      `- ${invoiceCount} invoices with balances due (${money(totalDue)} total)\n` +
      `- ${jobsDue || 0} jobs due today or overdue\n\n` +
      `Write just the briefing, nothing else.`,
    templateSummary,
  );

  // Create digest task
  await supabase.from("ai_handoff_tasks").insert({
    business_id: business.id,
    task_type: "daily_digest",
    payload: {
      date: today,
      overdue_quotes: quoteCount,
      overdue_invoices: invoiceCount,
      total_due: totalDue,
      jobs_due: jobsDue || 0,
      summary,
      summary_source: source,
    },
    status: "pending",
    created_by: KIT_ACTOR_ID,
  });

  await logProof(supabase, business.id, "DAILY_DIGEST_PREPARED", "digest", today, {
    date: today,
    overdueQuotes: quoteCount,
    overdueInvoices: invoiceCount,
    totalDue,
    jobsDue: jobsDue || 0,
    summarySource: source,
  });

  return { done: true, source };
}

// ---- Internal caller gate ----
// Same pattern as the other internal workers (h38-penny-nightly etc.):
// the caller must present the x-h38-nightly-key header matching the
// 'kit-proactive-engine' row in h38_internal_job_secrets. verify_jwt
// stays false because the scheduler (workspace cron runner) sends no
// user JWT — this header check is the authentication.
const JOB_SECRET_NAME = "kit-proactive-engine";

async function validSecret(req: Request, supabase: any): Promise<boolean> {
  const got = String(req.headers.get("x-h38-nightly-key") ?? "").trim();
  if (!got) return false;
  const { data } = await supabase
    .from("h38_internal_job_secrets")
    .select("secret_value")
    .eq("name", JOB_SECRET_NAME)
    .maybeSingle();
  return !!data?.secret_value && got === data.secret_value;
}

// ---- On-demand mode (Kit's Workspace suggestion buttons) ----
// Same auth pattern as h38-price-refresh: the internal job key OR an
// owner/administrator JWT for the ONE business being drafted for. The
// caller can never draft for a business they don't own/administer.

async function jwtUserId(req: Request): Promise<string> {
  const authz = req.headers.get("authorization") || "";
  const token = authz.toLowerCase().startsWith("bearer ") ? authz.slice(7) : "";
  if (!token) return "";
  const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
    headers: { apikey: SUPABASE_SERVICE_ROLE_KEY, Authorization: `Bearer ${token}` },
  });
  if (!res.ok) return "";
  const user = await res.json().catch(() => ({}));
  return String((user as { id?: string }).id || "");
}

async function ownerRole(supabase: any, businessId: string, uid: string): Promise<boolean> {
  if (!uid || !businessId) return false;
  const { data } = await supabase
    .from("business_memberships")
    .select("role")
    .eq("business_id", businessId)
    .eq("auth_user_id", uid)
    .eq("status", "active")
    .limit(1);
  const role = String((data && data[0])?.role || "").toLowerCase();
  return role === "owner" || role === "administrator";
}

interface SuggestionItem {
  id: string;
  number: string;
}

function cleanItems(raw: any): SuggestionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: SuggestionItem[] = [];
  for (const r of raw.slice(0, 5)) {
    if (!r || typeof r !== "object") continue;
    const id = String(r.id ?? "").trim().slice(0, 120);
    const number = String(r.number ?? "").trim().slice(0, 120);
    if (id || number) out.push({ id, number });
  }
  return out;
}

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Resolve one workspace-tapped quote to the engine's Quote shape, or
// null when it no longer qualifies. The normalized customer_quotes row
// (found by quote_number, the bridge between the two ID spaces) is the
// portal truth and wins when it exists; the business-records row the
// owner actually saw is the fallback for quotes the normalized store
// doesn't carry.
async function resolveQuoteItem(
  supabase: any,
  business: Business,
  item: SuggestionItem,
): Promise<{ quote: Quote; customerName?: string } | null> {
  if (item.number || UUID_SHAPE.test(item.id)) {
    let q = supabase
      .from("customer_quotes")
      .select("id, customer_id, quote_number, title, amount, status, created_at, updated_at, customer_decision")
      .eq("business_id", business.id);
    q = item.number ? q.eq("quote_number", item.number) : q.eq("id", item.id);
    const { data } = await q.limit(1);
    const row = data && data[0];
    if (row) {
      const eligible = ["sent", "presented", "viewed"].includes(String(row.status || "")) &&
        !row.customer_decision &&
        daysAgo(row.updated_at) >= QUOTE_FOLLOWUP_DAYS;
      if (!eligible) return null;
      return { quote: row as Quote };
    }
  }

  let bq = supabase
    .from("business_records")
    .select("record_key, payload")
    .eq("business_id", business.id)
    .eq("record_status", "active")
    .in("collection", ["quotes", "customerQuotes"]);
  bq = item.id ? bq.eq("record_key", item.id) : bq.eq("payload->>'Quote Number'", item.number);
  const { data: brows } = await bq.limit(1);
  const brow = brows && brows[0];
  if (!brow) return null;
  const p = (brow.payload || {}) as Record<string, any>;
  const status = String(p["Status"] || "").toUpperCase();
  if (!/SENT|PRESENTED|VIEWED|DELIVERED/.test(status)) return null;
  const upd = String(p["Updated Time"] || "");
  if (!upd || daysAgo(upd) < QUOTE_FOLLOWUP_DAYS) return null;
  const customerId = String(p["Customer ID"] || "");
  let customerName: string | undefined;
  if (customerId) {
    const { data: crows } = await supabase
      .from("business_records")
      .select("payload")
      .eq("business_id", business.id)
      .eq("record_status", "active")
      .eq("collection", "customers")
      .eq("record_key", customerId)
      .limit(1);
    const cp = crows && crows[0]?.payload as Record<string, any> | undefined;
    if (cp) {
      customerName = String(cp["Customer Name"] || "") ||
        [cp["First Name"], cp["Last Name"]].filter(Boolean).join(" ") || undefined;
    }
  }
  return {
    quote: {
      id: String(p["Quote ID"] || brow.record_key),
      customer_id: customerId,
      quote_number: String(p["Quote Number"] || item.number || ""),
      title: String(p["Project Title"] || p["Title"] || "your quote"),
      amount: Number(p["Total"] ?? p["Amount"] ?? 0),
      status: "sent",
      created_at: String(p["Created Time"] || upd),
      updated_at: upd,
    },
    customerName,
  };
}

async function resolveInvoiceItem(
  supabase: any,
  business: Business,
  item: SuggestionItem,
): Promise<{ invoice: Invoice; customerName?: string } | null> {
  if (item.number || UUID_SHAPE.test(item.id)) {
    let q = supabase
      .from("customer_invoices")
      .select("id, customer_id, invoice_number, total, balance_due, status, due_date, created_at")
      .eq("business_id", business.id);
    q = item.number ? q.eq("invoice_number", item.number) : q.eq("id", item.id);
    const { data } = await q.limit(1);
    const row = data && data[0];
    if (row) {
      const eligible = ["sent", "viewed", "overdue"].includes(String(row.status || "")) &&
        Number(row.balance_due || 0) > 0 &&
        daysAgo(row.due_date) >= INVOICE_NUDGE_DAYS;
      if (!eligible) return null;
      return {
        invoice: {
          ...row,
          amount: Number(row.total || 0),
          amount_due: Number(row.balance_due || 0),
        } as Invoice,
      };
    }
  }

  let bq = supabase
    .from("business_records")
    .select("record_key, payload")
    .eq("business_id", business.id)
    .eq("record_status", "active")
    .eq("collection", "invoices");
  bq = item.id ? bq.eq("record_key", item.id) : bq.eq("payload->>'Invoice Number'", item.number);
  const { data: brows } = await bq.limit(1);
  const brow = brows && brows[0];
  if (!brow) return null;
  const p = (brow.payload || {}) as Record<string, any>;
  const balance = Number(p["Balance"] ?? p["Amount Due"] ?? p["amount_due"] ?? 0);
  if (!(balance > 0)) return null;
  const status = String(p["Status"] || "").toUpperCase();
  if (/^(PAID|VOIDED|DELETED|DRAFT)/.test(status)) return null;
  const due = String(p["Due Date"] || "");
  if (!due || isNaN(Date.parse(due)) || daysAgo(due) < INVOICE_NUDGE_DAYS) return null;
  return {
    invoice: {
      id: String(p["Invoice ID"] || brow.record_key),
      customer_id: String(p["Customer ID"] || ""),
      invoice_number: String(p["Invoice Number"] || item.number || ""),
      amount: Number(p["Total"] ?? balance),
      amount_due: balance,
      status: "sent",
      due_date: due,
      created_at: String(p["Created Time"] || due),
    },
  };
}

async function draftSuggestions(
  supabase: any,
  business: Business,
  body: Record<string, any>,
): Promise<Record<string, any>> {
  const out: Record<string, any> = {
    quote_followups: { created: 0, deduped: 0, skipped: 0 },
    invoice_nudges: { created: 0, deduped: 0, skipped: 0 },
  };

  for (const item of cleanItems(body.quotes)) {
    const resolved = await resolveQuoteItem(supabase, business, item);
    if (!resolved) { out.quote_followups.skipped++; continue; }
    const r = await createQuoteDraft(supabase, business, resolved.quote, {
      source: "kits-workspace-suggestion",
      customerName: resolved.customerName,
    });
    out.quote_followups[r.outcome === "created" ? "created" : r.outcome === "skipped_example" ? "skipped" : "deduped"]++;
  }

  for (const item of cleanItems(body.invoices)) {
    const resolved = await resolveInvoiceItem(supabase, business, item);
    if (!resolved) { out.invoice_nudges.skipped++; continue; }
    const r = await createInvoiceDraft(supabase, business, resolved.invoice, {
      source: "kits-workspace-suggestion",
      customerName: resolved.customerName,
    });
    out.invoice_nudges[r.outcome === "created" ? "created" : r.outcome === "skipped_example" ? "skipped" : "deduped"]++;
  }

  return out;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-h38-nightly-key",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
};

function jsonResponse(body: Record<string, any>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  // Only allow POST (cron / workspace) or GET (cron)
  if (req.method !== "POST" && req.method !== "GET") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

  // On-demand mode: Kit's Workspace suggestion buttons. Auth is the
  // internal job key OR an owner/administrator JWT for the one business
  // in the body — tenant isolation is enforced before any drafting.
  if (req.method === "POST") {
    const body = await req.clone().json().catch(() => ({})) as Record<string, any>;
    if (body && body.mode === "draft_suggestions") {
      const businessId = String(body.businessId || "").trim();
      if (!businessId) return jsonResponse({ error: "businessId is required." }, 400);
      const viaKey = await validSecret(req, supabase);
      const uid = viaKey ? "" : await jwtUserId(req);
      if (!viaKey && !(await ownerRole(supabase, businessId, uid))) {
        return jsonResponse({ error: "Not authorized for this business." }, 401);
      }
      const { data: biz } = await supabase
        .from("businesses")
        .select("id, business_key, display_name, status, brand_config, module_config")
        .eq("id", businessId)
        .eq("status", "active")
        .limit(1);
      const business = biz && biz[0] as Business | undefined;
      if (!business) return jsonResponse({ error: "Business not found." }, 404);
      if (!cleanItems(body.quotes).length && !cleanItems(body.invoices).length) {
        return jsonResponse({ error: "No items to draft." }, 400);
      }
      proofLogFailures.length = 0;
      try {
        const aiEnabled = await checkAiEnabled(supabase, business.id);
        if (!aiEnabled) {
          return jsonResponse({ error: "AI drafting is turned off for this business." }, 403);
        }
        const counts = await draftSuggestions(supabase, business, body);
        const created = counts.quote_followups.created + counts.invoice_nudges.created;
        return jsonResponse({
          ok: true,
          build: BUILD,
          mode: "draft_suggestions",
          businessId,
          ...counts,
          created_total: created,
          proof_log_warnings: proofLogFailures.length,
        });
      } catch (e) {
        return jsonResponse({ error: String(e).substring(0, 300) }, 500);
      }
    }
  }

  if (!await validSecret(req, supabase)) {
    return jsonResponse({ error: "UNAUTHORIZED" }, 401);
  }

  // Batch window for the scheduled path (2026-11-22 fix): one invocation
  // processing every active business sequentially overran the platform's
  // 150s response limit at the digest hour — the work landed but the
  // response was lost (HTTP 504 IDLE_TIMEOUT), so runs reported as
  // failures. The runner now walks the business list in small batches via
  // { batchOffset, batchSize }; each invocation handles one slice and
  // answers well inside the limit. No batch params (or GET) keeps the
  // legacy all-businesses behavior. All per-item work is idempotent
  // (7-day draft dedupe, one digest per business per day), so batch
  // boundaries and re-runs cannot duplicate drafts or digests.
  let batchOffset = 0;
  let batchSize = 0; // 0 = all businesses (legacy single-call behavior)
  if (req.method === "POST") {
    const b = await req.json().catch(() => ({})) as Record<string, any>;
    const off = Number(b?.batchOffset);
    const size = Number(b?.batchSize);
    if (Number.isFinite(off) && off > 0) batchOffset = Math.floor(off);
    if (Number.isFinite(size) && size > 0) batchSize = Math.floor(size);
  }

  // Fresh slate for this invocation's proof-log failure tracking.
  proofLogFailures.length = 0;

  const results: Record<string, any> = {
    build: BUILD,
    businesses_processed: 0,
    quote_followups: 0,
    invoice_nudges: 0,
    digests: 0,
    ai_drafts: 0,
    template_drafts: 0,
    proof_log_warnings: 0,
    proof_log_failures: [],
    example_businesses_skipped: 0,
    drafts_created: [],
    skipped: [],
    errors: [],
  };

  try {
    // Get all active businesses. Stable id order so batch offsets mean
    // the same slice on every invocation.
    const { data: businesses, error: bizError } = await supabase
      .from("businesses")
      .select("id, business_key, display_name, status, brand_config, module_config")
      .eq("status", "active")
      .order("id", { ascending: true })
      .limit(100);

    if (bizError) throw bizError;
    if (!businesses?.length) {
      return new Response(JSON.stringify({ ...results, message: "No active businesses" }), {
        headers: { "Content-Type": "application/json" },
      });
    }

    const allBusinesses = businesses as Business[];
    const slice = batchSize > 0
      ? allBusinesses.slice(batchOffset, batchOffset + batchSize)
      : allBusinesses;
    results.batch = {
      offset: batchOffset,
      size: slice.length,
      total: allBusinesses.length,
      next_offset: batchSize > 0 && batchOffset + batchSize < allBusinesses.length
        ? batchOffset + batchSize
        : null,
    };

    for (const business of slice) {
      try {
        // Examples are not work: demo/sandbox tenants get no proactive
        // drafts and no digests, ever (2026-12-15).
        if (isExampleBusiness(business)) {
          results.example_businesses_skipped++;
          results.skipped.push({
            business: business.business_key,
            reason: "example/demo/sandbox tenant",
          });
          continue;
        }
        // Respect per-tenant AI settings
        const aiEnabled = await checkAiEnabled(supabase, business.id);
        if (!aiEnabled) {
          results.skipped.push({ business: business.business_key, reason: "AI disabled" });
          continue;
        }

        const followups = await processQuoteFollowups(supabase, business);
        const nudges = await processInvoiceNudges(supabase, business);
        const digest = await processDailyDigest(supabase, business);

        results.businesses_processed++;
        results.quote_followups += followups.count;
        results.invoice_nudges += nudges.count;
        results.drafts_created.push(...followups.drafts, ...nudges.drafts);
        if (digest.done) results.digests++;
        results.ai_drafts += followups.ai + nudges.ai + (digest.done && digest.source === "ai" ? 1 : 0);
        results.template_drafts += followups.template + nudges.template + (digest.done && digest.source === "template" ? 1 : 0);

      } catch (bizErr) {
        results.errors.push({
          business: business.business_key,
          error: String(bizErr).substring(0, 200),
        });
      }
    }

    results.proof_log_warnings = proofLogFailures.length;
    results.proof_log_failures = proofLogFailures.slice(0, 10);

    return new Response(JSON.stringify(results), {
      headers: { "Content-Type": "application/json" },
    });
    // Note: ai_drafts vs template_drafts show how many drafts used Muse Spark
    // vs the template fallback (cap hit, key missing, or API error).

  } catch (err) {
    results.proof_log_warnings = proofLogFailures.length;
    results.proof_log_failures = proofLogFailures.slice(0, 10);
    return new Response(JSON.stringify({
      ...results,
      error: String(err).substring(0, 500),
    }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
});
