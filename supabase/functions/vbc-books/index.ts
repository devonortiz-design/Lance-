// VBC Books gateway. Checks the bookkeeping passcode, then reads and writes
// the church's bookkeeping tables with the service role. Nothing else passes.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SERVICE = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const svc = { apikey: SERVICE, Authorization: `Bearer ${SERVICE}` };
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-books-key, x-client-info",
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

const INCOME = ["Tithes & Offerings", "Love Gifts", "Missions (Incoming)", "Events Income", "Transfer In", "Deposit", "Other Income"];
const EXPENSE = ["Facility / Rent", "Payroll", "Staff Payments", "Honorariums", "Ministry Expenses", "Missions (Outgoing)", "Eating Out", "Events", "Gas", "Reimbursements", "Transfer Out", "Personal Expenses", "Insurance", "Subscriptions", "Other Expense"];

let keyHash: string | null = null, keyAt = 0;
async function wantHash() {
  if (keyHash && Date.now() - keyAt < 60_000) return keyHash;
  const r = await fetch(`${SB_URL}/rest/v1/lance_keys?id=eq.books&select=key_hash`, { headers: svc });
  const rows = r.ok ? await r.json() : [];
  keyHash = rows[0]?.key_hash ?? null; keyAt = Date.now();
  return keyHash;
}
async function sha256(s: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function same(a: string, b: string) {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function rest(path: string, init: RequestInit = {}) {
  const r = await fetch(`${SB_URL}/rest/v1/${path}`, { ...init, headers: { ...svc, "Content-Type": "application/json", ...(init.headers || {}) } });
  const text = await r.text();
  if (!r.ok) throw new Error(`Database error ${r.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const norm = (s: string) => String(s || "").replace(/\s+/g, " ").trim().toLowerCase();
const keyOf = (t: { date: string; amount: number | string; type: string; description: string }) =>
  `${t.date}|${Number(t.amount).toFixed(2)}|${t.type}|${norm(t.description)}`;

async function categorize(rows: { id: string; description: string; amount: number; date: string }[]) {
  const out = new Map<string, { category: string; review: boolean }>();
  for (let i = 0; i < rows.length; i += 40) {
    const batch = rows.slice(i, i + 40);
    try {
      const r = await fetch(`${SB_URL}/functions/v1/categorize-transactions`, {
        method: "POST", headers: { ...svc, "Content-Type": "application/json" },
        body: JSON.stringify({ transactions: batch }),
      });
      const res = r.ok ? await r.json() : [];
      if (Array.isArray(res)) for (const c of res) out.set(String(c.id), { category: c.category, review: !!c.review });
    } catch { /* left for review below */ }
  }
  return out;
}

/* ---------- bank feed (Plaid, read-only: the transactions product only) ---------- */
const PLAID = Deno.env.get("PLAID_BASE") || "https://production.plaid.com";
const REDIRECT = "https://calendar.vbcfremont.org/books.html";
const plaidReady = () => !!(Deno.env.get("PLAID_CLIENT_ID") && Deno.env.get("PLAID_SECRET"));
class PlaidError extends Error { constructor(public code: string, message: string) { super(message); } }
async function plaid(path: string, body: Record<string, unknown>) {
  const r = await fetch(PLAID + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "PLAID-CLIENT-ID": Deno.env.get("PLAID_CLIENT_ID")!.trim(), "PLAID-SECRET": Deno.env.get("PLAID_SECRET")!.trim() },
    body: JSON.stringify(body),
  });
  const d = await r.json().catch(() => ({}));
  if (!r.ok) throw new PlaidError(d.error_code || `HTTP_${r.status}`, d.error_message || "The bank connection service didn't answer.");
  return d;
}
const rpc = (fn: string, args: unknown) => rest(`rpc/${fn}`, { method: "POST", body: JSON.stringify(args) });
const patchLink = (id: string, patch: unknown) => rest(`vbc_bank_links?item_id=eq.${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch), headers: { Prefer: "return=minimal" } });
const LINK_COLS = "item_id,institution,accounts,account_ids,start_date,status,error_code,last_synced_at,bank_updated_at";
const shiftDay = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const amtKey = (r: any) => `${r.date}|${Math.abs(Number(r.amount)).toFixed(2)}|${r.type}`;
const isNear = (r: any, pool: any[]) => pool.some(e => e.type === r.type && Math.abs(Number(e.amount)).toFixed(2) === Math.abs(r.amount).toFixed(2) && Math.abs(Date.parse(e.date) - Date.parse(r.date)) <= 2 * 864e5);

async function fileRows(fresh: any[], pool: any[]) {
  const cats = await categorize(fresh.map((r, i) => ({ id: String(i), description: r.description, amount: r.amount, date: r.date })));
  return fresh.map((r, i) => {
    const c = cats.get(String(i));
    const ok = c && (r.type === "Income" ? INCOME : EXPENSE).includes(c.category);
    return { date: r.date, type: r.type, category: ok ? c!.category : (r.type === "Income" ? "Other Income" : "Other Expense"),
      amount: Math.abs(r.amount), description: r.description, review: (ok ? c!.review : true) || isNear(r, pool), ...(r.plaid_id ? { plaid_id: r.plaid_id } : {}) };
  });
}

async function syncLink(link: any) {
  const id = encodeURIComponent(link.item_id);
  // One sync at a time: claim the link, or leave if another run holds it.
  const stale = new Date(Date.now() - 5 * 60_000).toISOString();
  const claimed = await rest(`vbc_bank_links?item_id=eq.${id}&or=(sync_started_at.is.null,sync_started_at.lt.${stale})`, {
    method: "PATCH", body: JSON.stringify({ sync_started_at: new Date().toISOString() }), headers: { Prefer: "return=representation" } });
  if (!claimed.length) return { added: 0, flagged: 0, busy: true };
  link = claimed[0];
  try {
    const access_token = await rpc("vbc_bank_token_read", { p_id: link.token_secret_id });
    let added: any[] = [], modified: any[] = [], removed: any[] = [], cursor = link.cursor, ready = "";
    for (let attempt = 0; ; attempt++) {
      added = []; modified = []; removed = []; cursor = link.cursor;
      try {
        for (let more = true; more;) {
          const d = await plaid("/transactions/sync", { access_token, count: 500, ...(cursor ? { cursor } : {}), options: { include_original_description: true } });
          added.push(...d.added); modified.push(...d.modified); removed.push(...d.removed);
          cursor = d.next_cursor; more = d.has_more; ready = d.transactions_update_status;
        }
        break;
      } catch (e) {
        if ((e as PlaidError).code === "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" && attempt < 2) continue;
        throw e;
      }
    }
    const want = new Set(link.account_ids);
    // Plaid counts money out as positive. The books count money in as positive.
    const shape = (t: any) => ({ plaid_id: t.transaction_id, date: t.date, amount: -Number(t.amount), type: t.amount < 0 ? "Income" : "Expense",
      description: String(t.original_description || t.name || t.merchant_name || "").slice(0, 500) });
    const usable = (t: any) => !t.pending && want.has(t.account_id) && t.date >= link.start_date && Number(t.amount) !== 0;
    const byId = new Map<string, any>();
    for (const t of [...added, ...modified].filter(usable)) byId.set(t.transaction_id, shape(t));
    const incoming = [...byId.values()];
    let nAdded = 0, nFlagged = 0;
    if (incoming.length) {
      const dates = incoming.map(r => r.date).sort();
      const have: any[] = [];
      for (let off = 0; ; off += 1000) {
        const page = await rest(`vbc_transactions?select=id,date,amount,type,plaid_id&date=gte.${shiftDay(dates[0], -15)}&date=lte.${shiftDay(dates[dates.length - 1], 15)}&order=id&limit=1000&offset=${off}`);
        have.push(...page); if (page.length < 1000) break;
      }
      const known = new Map(have.filter(h => h.plaid_id).map(h => [h.plaid_id, h]));
      const open = new Map<string, any[]>();
      for (const h of have.filter(h => !h.plaid_id)) { const k = amtKey(h); open.set(k, [...(open.get(k) || []), h]); }
      const fresh: any[] = [];
      for (const r of incoming) {
        const k = known.get(r.plaid_id);
        if (k) { // bank corrected a posted transaction: follow the bank, keep the category unless the direction flipped
          if (k.date !== r.date || Number(k.amount) !== Math.abs(r.amount) || k.type !== r.type)
            await rest(`vbc_transactions?id=eq.${k.id}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ date: r.date, amount: Math.abs(r.amount), review: true,
              ...(k.type !== r.type ? { type: r.type, category: r.type === "Income" ? "Other Income" : "Other Expense" } : {}) }) });
          continue;
        }
        const match = open.get(amtKey(r))?.shift();
        if (match) { // already in the books from a file: tie the two together instead of adding it again
          await rest(`vbc_transactions?id=eq.${match.id}&plaid_id=is.null`, { method: "PATCH", body: JSON.stringify({ plaid_id: r.plaid_id }), headers: { Prefer: "return=minimal" } });
          match.plaid_id = r.plaid_id;
        } else fresh.push(r);
      }
      const pool = have.filter(h => !h.plaid_id);
      const chunks: any[][] = [];
      for (let i = 0; i < fresh.length; i += 40) chunks.push(fresh.slice(i, i + 40));
      // Save as we go. If the run is cut off, the cursor stays put and the next run picks up the rest.
      for (let i = 0; i < chunks.length; i += 5) {
        await Promise.all(chunks.slice(i, i + 5).map(async c => {
          const rows = await fileRows(c, pool);
          await rest("vbc_transactions?on_conflict=plaid_id", { method: "POST", body: JSON.stringify(rows), headers: { Prefer: "resolution=ignore-duplicates,return=minimal" } });
          nAdded += rows.length; nFlagged += rows.filter(r => r.review).length;
        }));
      }
    }
    // A posted transaction the bank took back gets flagged, never silently deleted.
    for (let i = 0; i < removed.length; i += 50) {
      const ids = removed.slice(i, i + 50).map((x: any) => `"${x.transaction_id}"`).join(",");
      await rest(`vbc_transactions?plaid_id=in.(${encodeURIComponent(ids)})`, { method: "PATCH", body: JSON.stringify({ review: true }), headers: { Prefer: "return=minimal" } });
    }
    let bank_updated_at = link.bank_updated_at;
    try { bank_updated_at = (await plaid("/item/get", { access_token })).status?.transactions?.last_successful_update || bank_updated_at; } catch { /* keep the last known time */ }
    await patchLink(link.item_id, { cursor: cursor || null, status: "active", error_code: null, last_synced_at: new Date().toISOString(), bank_updated_at, sync_started_at: null });
    return { added: nAdded, flagged: nFlagged, preparing: ready === "NOT_READY" || ready === "INITIAL_UPDATE_COMPLETE" };
  } catch (e) {
    const code = e instanceof PlaidError ? e.code : "SYNC_FAILED";
    await patchLink(link.item_id, { status: "error", error_code: code, sync_started_at: null }).catch(() => {});
    throw e;
  }
}
async function syncAll() {
  const out = { added: 0, flagged: 0, preparing: false, failed: 0 };
  for (const l of await rest("vbc_bank_links?select=*&status=neq.choose")) {
    try { const r: any = await syncLink(l); out.added += r.added; out.flagged += r.flagged; out.preparing ||= !!r.preparing; }
    catch (e) { console.error("bank sync failed", (e as PlaidError).code || (e as Error).message); out.failed++; }
  }
  return out;
}
async function oneLink(id: unknown) {
  const rows = await rest(`vbc_bank_links?select=*&item_id=eq.${encodeURIComponent(String(id || ""))}`);
  if (!rows.length) throw new Error("That bank connection isn't here anymore.");
  return rows[0];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json(405, { error: "POST only" });

  // The scheduler carries its own token and gets one thing only: a sync.
  const cron = req.headers.get("x-cron-token");
  if (cron) {
    const rows = await rest("app_secrets?id=eq.books_cron_token&select=value").catch(() => []);
    if (!rows[0]?.value || !same(await sha256(cron), await sha256(rows[0].value))) return json(401, { error: "locked" });
    if (!plaidReady()) return json(200, { skipped: true });
    try { return json(200, await syncAll()); } catch { return json(500, { error: "Sync failed." }); }
  }

  const given = (req.headers.get("x-books-key") || "").trim().toLowerCase();
  const want = await wantHash();
  if (!given || !want || !same(await sha256(given), want)) {
    await new Promise(r => setTimeout(r, 1200));
    return json(401, { error: "locked", message: "That passcode didn't match." });
  }

  let body: any = {};
  try { body = await req.json(); } catch { return json(400, { error: "Send a JSON body." }); }

  try {
    switch (body.action) {
      case "check":
        return json(200, { ok: true, categories: { income: INCOME, expense: EXPENSE } });

      case "list": {
        const from = isDate(body.from) ? body.from : "1900-01-01";
        const to = isDate(body.to) ? body.to : "2999-12-31";
        const rows = await rest(`vbc_transactions?select=id,date,type,category,amount,description,review&date=gte.${from}&date=lte.${to}&order=date.desc,created_at.desc&limit=10000`);
        return json(200, { rows });
      }

      case "range": {
        const rows = await rest(`vbc_transactions?select=date&order=date.asc&limit=1`);
        const last = await rest(`vbc_transactions?select=date&order=date.desc&limit=1`);
        return json(200, { first: rows[0]?.date ?? null, last: last[0]?.date ?? null });
      }

      case "preview":
      case "import": {
        const incoming = Array.isArray(body.rows) ? body.rows : [];
        const clean = incoming
          .map((r: any) => ({ date: r.date, amount: Number(r.amount), description: String(r.description || "").slice(0, 500) }))
          .filter((r: any) => isDate(r.date) && isFinite(r.amount) && r.amount !== 0)
          .map((r: any) => ({ ...r, type: r.amount > 0 ? "Income" : "Expense" }));
        if (!clean.length) return json(200, { added: 0, duplicates: 0, newRows: [] });
        const dates = clean.map((r: any) => r.date).sort();
        const existing = await rest(`vbc_transactions?select=date,amount,type,description,plaid_id&date=gte.${shiftDay(dates[0], -2)}&date=lte.${shiftDay(dates[dates.length - 1], 2)}&limit=10000`);
        const fed = existing.filter((e: any) => e.plaid_id);
        const seen = new Map<string, number>();
        for (const e of existing) { const k = e.plaid_id ? amtKey(e) : keyOf(e); // the feed words descriptions differently, so match on day and amount
           seen.set(k, (seen.get(k) || 0) + 1); }
        const fresh: any[] = [];
        for (const r of clean) {
          const k = keyOf({ ...r, amount: Math.abs(r.amount) });
          const n = seen.get(k) || 0;
          const n2 = seen.get(amtKey(r)) || 0;
          if (n > 0) seen.set(k, n - 1); else if (n2 > 0) seen.set(amtKey(r), n2 - 1); else fresh.push(r);
        }
        if (body.action === "preview") return json(200, { added: fresh.length, duplicates: clean.length - fresh.length, newRows: fresh.slice(0, 500) });

        const rows = await fileRows(fresh, fed);
        for (let i = 0; i < rows.length; i += 500) {
          await rest("vbc_transactions", { method: "POST", body: JSON.stringify(rows.slice(i, i + 500)), headers: { Prefer: "return=minimal" } });
        }
        return json(200, { added: rows.length, duplicates: clean.length - rows.length, flagged: rows.filter(r => r.review).length });
      }

      case "update": {
        const id = String(body.id || "");
        if (!/^[0-9a-f-]{36}$/i.test(id)) return json(400, { error: "Missing transaction id." });
        const patch: Record<string, unknown> = {};
        if (typeof body.category === "string") {
          const isInc = INCOME.includes(body.category), isExp = EXPENSE.includes(body.category);
          if (!isInc && !isExp) return json(400, { error: "Pick a category from the list." });
          patch.category = body.category; patch.type = isInc ? "Income" : "Expense";
        }
        if (typeof body.review === "boolean") patch.review = body.review;
        if (!Object.keys(patch).length) return json(400, { error: "Nothing to change." });
        const out = await rest(`vbc_transactions?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(patch), headers: { Prefer: "return=representation" } });
        return json(200, { row: out[0] ?? null });
      }

      case "delete": {
        const id = String(body.id || "");
        if (!/^[0-9a-f-]{36}$/i.test(id)) return json(400, { error: "Missing transaction id." });
        await rest(`vbc_transactions?id=eq.${id}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
        return json(200, { ok: true });
      }

      case "summary": {
        const month = String(body.month || "");
        if (!/^\d{4}-\d{2}$/.test(month)) return json(400, { error: "Pick a month." });
        const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
        if (!apiKey) return json(500, { error: "The summary writer isn't set up on the server." });
        const [y, m] = month.split("-").map(Number);
        const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
        const startPrior = new Date(Date.UTC(y, m - 4, 1)).toISOString().slice(0, 10);
        const rows = await rest(`vbc_transactions?select=date,type,category,amount&date=gte.${startPrior}&date=lte.${end}&limit=20000`);
        const label = (yy: number, mm: number) => new Date(Date.UTC(yy, mm - 1, 1)).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
        const tally = (ym: string) => {
          const t = { income: 0, expenses: 0, transfersIn: 0, transfersOut: 0, flagged: 0, byCategory: {} as Record<string, number> };
          for (const r of rows.filter((r: any) => r.date.startsWith(ym))) {
            const a = Number(r.amount);
            if (r.category === "Transfer In") t.transfersIn += a;
            else if (r.category === "Transfer Out") t.transfersOut += a;
            else { if (r.type === "Income") t.income += a; else t.expenses += a; t.byCategory[`${r.type}: ${r.category}`] = (t.byCategory[`${r.type}: ${r.category}`] || 0) + a; }
          }
          const round = (n: number) => Math.round(n * 100) / 100;
          return { income: round(t.income), expenses: round(t.expenses), net: round(t.income - t.expenses), transfersIn: round(t.transfersIn), transfersOut: round(t.transfersOut),
            byCategory: Object.fromEntries(Object.entries(t.byCategory).sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, round(v)])) };
        };
        const thisMonth = tally(month);
        if (!thisMonth.income && !thisMonth.expenses) return json(200, { summary: "No transactions recorded for this month yet." });
        const prior: Record<string, unknown> = {};
        for (let k = 1; k <= 3; k++) {
          const d = new Date(Date.UTC(y, m - 1 - k, 1));
          const ym = d.toISOString().slice(0, 7);
          const t = tally(ym);
          if (t.income || t.expenses) prior[label(d.getUTCFullYear(), d.getUTCMonth() + 1)] = { income: t.income, expenses: t.expenses, net: t.net };
        }
        const prompt = `You write the monthly financial summary that Victory Baptist Church in Newark, California gives its deacons and church board.

Month: ${label(y, m)}
This month's figures (transfers between the church's own accounts are excluded from income and expenses):
${JSON.stringify(thisMonth, null, 2)}

Prior months available for comparison (only these; anything not listed is unknown):
${Object.keys(prior).length ? JSON.stringify(prior, null, 2) : "None on record."}

Write three short paragraphs of plain prose: what came in, what went out, and the net result with anything the board should notice. Compare only against the prior months listed above, and say nothing about trends, history, or averages beyond them. State figures exactly as given, rounded to whole dollars. Do not guess at causes. No headings, no bullet points, no markdown, no greeting, no sign-off. Close with one plain sentence on stewardship.`;
        const r = await fetch("https://api.anthropic.com/v1/messages", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
          body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 900, messages: [{ role: "user", content: prompt }] }),
        });
        const d = await r.json().catch(() => ({}));
        const text = d?.content?.[0]?.text?.trim();
        if (!r.ok || !text) return json(502, { error: "The summary writer didn't answer. Try again in a minute." });
        return json(200, { summary: text.replace(/^#+\s.*\n+/gm, "").replace(/\*\*/g, "").trim() });
      }

      case "bank_status":
        return json(200, { ready: plaidReady(), links: await rest(`vbc_bank_links?select=${LINK_COLS}&order=created_at`) });

      case "bank_link_token": {
        if (!plaidReady()) return json(400, { error: "The Plaid keys aren't saved yet." });
        const base: Record<string, unknown> = { client_name: "VBC Books", language: "en", country_codes: ["US"], user: { client_user_id: "vbc-books" } };
        if (body.item_id) base.access_token = await rpc("vbc_bank_token_read", { p_id: (await oneLink(body.item_id)).token_secret_id });
        else {
          const last = await rest("vbc_transactions?select=date&order=date.desc&limit=1");
          const gap = last[0] ? Math.ceil((Date.now() - Date.parse(last[0].date)) / 864e5) + 5 : 365;
          base.products = ["transactions"]; base.transactions = { days_requested: Math.min(730, Math.max(90, gap)) };
          base.account_filters = { depository: { account_subtypes: ["checking", "savings"] } };
        }
        try { return json(200, { link_token: (await plaid("/link/token/create", { ...base, redirect_uri: REDIRECT })).link_token }); }
        catch (e) { // return address not allowed in Plaid yet: computers still work through a pop-up
          if (!/redirect/i.test((e as Error).message)) throw e;
          return json(200, { link_token: (await plaid("/link/token/create", base)).link_token, desktopOnly: true });
        }
      }

      case "bank_connect": {
        const { access_token, item_id } = await plaid("/item/public_token/exchange", { public_token: String(body.public_token || "") });
        try {
          const acc = (await plaid("/accounts/get", { access_token })).accounts.map((a: any) => ({ id: a.account_id, name: a.official_name || a.name, mask: a.mask, kind: a.subtype }));
          const last = await rest("vbc_transactions?select=date&order=date.desc&limit=1");
          const token_secret_id = await rpc("vbc_bank_token_save", { p_item: item_id, p_token: access_token });
          await rest("vbc_bank_links", { method: "POST", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ item_id, token_secret_id, institution: String(body.institution || "Bank").slice(0, 80), accounts: acc,
            start_date: last[0]?.date || shiftDay(new Date().toISOString().slice(0, 10), -365) }) });
        } catch (e) { await plaid("/item/remove", { access_token }).catch(() => {}); throw e; }
        return json(200, { ok: true });
      }

      case "bank_start": {
        const link = await oneLink(body.item_id);
        if (link.status !== "choose") return json(400, { error: "This connection is already running." });
        const ids = (Array.isArray(body.account_ids) ? body.account_ids : []).filter((x: unknown) => link.accounts.some((a: any) => a.id === x));
        if (!ids.length) return json(400, { error: "Pick at least one church account." });
        await patchLink(link.item_id, { account_ids: ids, status: "active" });
        return json(200, await syncLink(link));
      }

      case "bank_sync":
        if (!plaidReady()) return json(400, { error: "The Plaid keys aren't saved yet." });
        return json(200, await syncAll());

      case "bank_disconnect": {
        const link = await oneLink(body.item_id);
        const access_token = await rpc("vbc_bank_token_read", { p_id: link.token_secret_id });
        try { await plaid("/item/remove", { access_token }); }
        catch (e) { if (!["ITEM_NOT_FOUND", "INVALID_ACCESS_TOKEN"].includes((e as PlaidError).code)) throw e; }
        await rpc("vbc_bank_token_drop", { p_id: link.token_secret_id });
        await rest(`vbc_bank_links?item_id=eq.${encodeURIComponent(link.item_id)}`, { method: "DELETE", headers: { Prefer: "return=minimal" } });
        // Plaid issues new ids on reconnect. Clearing the old ones lets the next connection match these rows.
        const left = await rest("vbc_bank_links?select=item_id&limit=1");
        if (!left.length) await rest("vbc_transactions?plaid_id=not.is.null", { method: "PATCH", body: JSON.stringify({ plaid_id: null }), headers: { Prefer: "return=minimal" } });
        return json(200, { ok: true });
      }

      default:
        return json(400, { error: "Unknown action." });
    }
  } catch (e) {
    return json(500, { error: String((e as Error).message || e) });
  }
});
