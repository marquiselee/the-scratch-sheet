// The Scratch Sheet — "match-report" Edge Function.
// Writes a locked match's headline, summary, highlights and lowlights with Claude and saves them
// to public.match_reports. Also writes the season-so-far update on the Stats tab (action "season")
// and previews of upcoming matches (action "preview"). The Anthropic key lives only here, as the ANTHROPIC_API_KEY secret.
//
// Deploy: Supabase → Edge Functions → Deploy a new function → Via Editor → name it match-report,
// paste this file, Deploy. Then turn OFF "Verify JWT with legacy secret" in its settings
// (this function checks the caller itself). Add the secret ANTHROPIC_API_KEY under Edge Functions → Secrets.

import { createClient } from "npm:@supabase/supabase-js@2.110.9";

const MODEL = Deno.env.get("REPORT_MODEL") || "claude-haiku-5-5";
const MAX_WRITES_PER_MATCH = 10;   // for team admins; owners and league admins have no limit
// one optional web search per write-up for something current to joke about (about $0.01 each); set REPORT_WEB_SEARCH=off to disable
const SEARCH = (Deno.env.get("REPORT_WEB_SEARCH") || "on") !== "off";
const SEARCH_TOOL = Deno.env.get("REPORT_SEARCH_TOOL") || "web_search_20250305";   // first write + a few rewrites; protects the API bill

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });

// Prompts live in the private ai_prompts table (see migration 013); only plain fallbacks are kept here.
const FALLBACK_VOICES: { name: string; style: string }[] = [{ name: "a witty sports columnist", style: "clear, lively and good-natured" }];
const FALLBACK_REPORT = `You write a short, fun match report for a recreational 8-ball doubles pool league team, shared in the team's group chat.
Use only the facts given; never invent players, scores or events. Keep it friendly and never vulgar or offensive.
Reply with one JSON object and nothing else:
{"angle": string, "headline": string, "summary": string, "highs": string[], "lows": string[]}
- headline: at most 44 characters, no trailing period.
- summary: 2 or 3 sentences, at most 250 characters.
- highs and lows: up to 2 each, each at most 80 characters, based on facts.highlights, facts.lowlights, facts.comments and facts.storylines. If facts.mustLowlight is present it must be the first lowlight with the player's name and scratch count kept exactly.
- Plain text only.`;
const FALLBACK_VOICE_NOTE = `\n\nWrite in the voice of {name}: {style}.`;
const FALLBACK_SCHEDULE = `Read the pool league schedule below (one spreadsheet row per line, cells as COLUMNROW=value) and reply with one JSON object only:
{"year": number, "venue": string|null, "games": [{"date": "YYYY-MM-DD", "time": "HH:MM" or null, "home": string, "away": string, "table": string or null, "week": string or null, "playoff": boolean, "round": string or null}]}
Copy team names exactly. Never invent matches.`;
const FALLBACK_SEASON = `You write a short season-so-far update for a recreational 8-ball doubles pool league team. It sits at the top of the team's season stats page and is rewritten after each locked match.
Use only the facts given; never invent players, scores, streaks or numbers. Keep it friendly and never vulgar or offensive.
Reply with one JSON object and nothing else: {"headline": string, "summary": string}
- headline: at most 48 characters, no trailing period.
- summary: 3 or 4 sentences, at most 480 characters: where the season stands, what changed with the latest match, who or what is driving it, and what's next.
- Plain text only.`;
let promptCache: { at: number; map: Record<string, string> } | null = null;
async function prompts(url: string, service: string) {
  if (promptCache && Date.now() - promptCache.at < 300000) return promptCache.map;
  const map: Record<string, string> = {};
  try {
    const admin = createClient(url, service, { auth: { persistSession: false } });
    const { data } = await admin.from("ai_prompts").select("key,body");
    (data || []).forEach((r: any) => { if (r.body) map[r.key] = r.body; });
  } catch (e) { console.error("prompts", e); }
  promptCache = { at: Date.now(), map };
  return map;
}
async function voicesList(url: string, service: string) {
  try { const v = JSON.parse((await prompts(url, service)).report_voices || "[]"); if (Array.isArray(v) && v.length && v.every((x: any) => x?.name && x?.style)) return v as { name: string; style: string }[]; } catch { /* fall back */ }
  return FALLBACK_VOICES;
}






const STATES: Record<string, string> = { AL: "Alabama", AK: "Alaska", AZ: "Arizona", AR: "Arkansas", CA: "California", CO: "Colorado", CT: "Connecticut", DE: "Delaware", DC: "District of Columbia", FL: "Florida", GA: "Georgia", HI: "Hawaii", ID: "Idaho", IL: "Illinois", IN: "Indiana", IA: "Iowa", KS: "Kansas", KY: "Kentucky", LA: "Louisiana", ME: "Maine", MD: "Maryland", MA: "Massachusetts", MI: "Michigan", MN: "Minnesota", MS: "Mississippi", MO: "Missouri", MT: "Montana", NE: "Nebraska", NV: "Nevada", NH: "New Hampshire", NJ: "New Jersey", NM: "New Mexico", NY: "New York", NC: "North Carolina", ND: "North Dakota", OH: "Ohio", OK: "Oklahoma", OR: "Oregon", PA: "Pennsylvania", RI: "Rhode Island", SC: "South Carolina", SD: "South Dakota", TN: "Tennessee", TX: "Texas", UT: "Utah", VT: "Vermont", VA: "Virginia", WA: "Washington", WV: "West Virginia", WI: "Wisconsin", WY: "Wyoming" };
const WX: [number, string][] = [[0, "clear skies"], [1, "mostly clear"], [2, "partly cloudy"], [3, "overcast"], [48, "foggy"], [57, "drizzly"], [67, "rainy"], [77, "snowy"], [82, "rain showers"], [86, "snow showers"], [99, "thunderstorms"]];
const wxText = (c: number) => (WX.find(([max]) => c <= max) || [0, ""])[1];

async function getJSON(u: string) {
  const r = await fetch(u, { signal: AbortSignal.timeout(4000) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}
// "Philadelphia, PA" → place + that day's weather from Open-Meteo (free, no key). Best effort: null on any trouble.
async function placeAndWeather(city: string, date: string) {
  try {
    const [name, region = ""] = city.split(",").map(x => x.trim());
    if (!name) return null;
    const g = await getJSON(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(name)}&count=10&language=en`);
    const want = (STATES[region.toUpperCase()] || region).toLowerCase();
    const res: any[] = g.results || [];
    const hit = res.find(x => want && [x.admin1, x.country, x.country_code].some((v: string) => (v || "").toLowerCase() === want))
      || res.find(x => x.country_code === "US") || res[0];
    if (!hit) return null;
    const place = { city: hit.name, region: hit.admin1 || "", country: hit.country_code || "", timezone: hit.timezone || "" };
    let weather = null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      const q = `latitude=${hit.latitude}&longitude=${hit.longitude}&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum&temperature_unit=fahrenheit&precipitation_unit=inch&timezone=auto&start_date=${date}&end_date=${date}`;
      const w = await getJSON(`https://api.open-meteo.com/v1/forecast?${q}`).catch(() => getJSON(`https://archive-api.open-meteo.com/v1/archive?${q}`));
      const d = w?.daily;
      if (d?.temperature_2m_max?.[0] != null)
        weather = `${wxText(d.weather_code?.[0] ?? 0)}, high ${Math.round(d.temperature_2m_max[0])}°F, low ${Math.round(d.temperature_2m_min[0])}°F${d.precipitation_sum?.[0] > 0.05 ? `, ${d.precipitation_sum[0].toFixed(1)} in of precipitation` : ""}`;
    }
    return { place, weather };
  } catch { return null; }
}

// ---------- visits: one per device, team and day, with approximate location ----------
// Location is the US state for US visitors and only the country elsewhere. The IP address is used for
// the lookup and then discarded; it is never stored.
async function geoFor(req: Request) {
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || req.headers.get("cf-connecting-ip") || "";
  let country = (req.headers.get("cf-ipcountry") || "").toUpperCase(), region = "";
  const tryJson = async (u: string) => { try { const r = await fetch(u, { signal: AbortSignal.timeout(3000), headers: { "user-agent": "scratch-sheet" } }); return r.ok ? await r.json() : null; } catch { return null; } };
  if (ip && (!country || country === "US")) {
    const a = await tryJson(`https://ipapi.co/${encodeURIComponent(ip)}/json/`);
    if (a && !a.error && a.country_code) { country = String(a.country_code).toUpperCase(); region = a.region_code || ""; }
    else {
      const b = await tryJson(`https://ipwho.is/${encodeURIComponent(ip)}`);
      if (b && b.success !== false && b.country_code) { country = String(b.country_code).toUpperCase(); region = b.region_code || ""; }
    }
  }
  if (!/^[A-Z]{2}$/.test(country) || country === "XX" || country === "T1") return { country: null, region: null };
  return { country, region: country === "US" && /^[A-Z]{2}$/.test(region) ? region : null };
}
async function recordVisit(req: Request, body: any, asUser: any, url: string, service: string) {
  const device = String(body.device || ""), teamId = String(body.team || "");
  if (!/^[A-Za-z0-9-]{16,64}$/.test(device) || !/^[0-9a-f-]{36}$/i.test(teamId)) return json({ error: "Bad visit." }, 400);
  const { data: team } = await asUser.from("teams").select("id,league_id").eq("id", teamId).maybeSingle();   // row-level security: only teams the caller can open
  if (!team) return json({ error: "Team not found." }, 404);
  const admin = createClient(url, service, { auth: { persistSession: false } });
  const { data: u } = await asUser.auth.getUser();
  const { data: who } = u?.user ? await admin.from("admins").select("role").eq("user_id", u.user.id).maybeSingle() : { data: null };
  const role = who?.role || "member";
  const today = new Date().toISOString().slice(0, 10);
  const { error: de } = await admin.from("device_activity").insert({ device_id: device, day: today, team_id: team.id, league_id: team.league_id, role });
  if (de && de.code !== "23505") console.error("device_activity", de);
  if (de?.code === "23505") return json({ ok: true, repeat: true });   // already counted today
  const geo = await geoFor(req);
  const meta: Record<string, unknown> = {};
  if (["mobile", "tablet", "desktop"].includes(body.platform)) meta.platform = body.platform;
  if (/^(iOS|Android|Mac|Windows|Linux|ChromeOS|Other)$/.test(body.os || "")) meta.os = body.os;
  if (typeof body.standalone === "boolean") meta.standalone = body.standalone;
  const { error: ee } = await admin.from("events").insert({ type: "visit", league_id: team.league_id, team_id: team.id, device_id: device, role, meta, ...geo });
  if (ee) console.error("events", ee);
  await admin.rpc("stats_tick").then(() => {}, () => {});   // daily summaries + 100-day cleanup (no-op if already run today)
  return json({ ok: true });
}

// ---------- season progress summary: one per team and season, rewritten after each locked match ----------
const MAX_SEASON_REWRITES = 10;   // per locked match, for team admins and members; owners and league admins have no limit
async function writeSeason(body: any, uid: string, asUser: any, KEY: string, url: string, service: string) {
  const teamId = String(body.teamId || ""), seasonId = String(body.seasonId || ""), force = !!body.force, facts = body.facts || {};
  if (!/^[0-9a-f-]{36}$/i.test(teamId) || !/^[A-Za-z0-9_-]{1,64}$/.test(seasonId)) return json({ error: "Bad season." }, 400);
  // row-level security decides what the caller can see; the latest lock must match what the app sent
  const { data: rows, error: me } = await asUser.from("matches").select("id,sid:data->>seasonId,locked:data->>locked,lockedAt:data->>lockedAt,cancelled:data->>cancelled,cancelledAt:data->>cancelledAt").eq("team_id", teamId);
  if (me) return json({ error: "Couldn't read the matches." }, 500);
  // season events: locked matches and cancelled ones
  const locked = (rows || []).filter((r: any) => r.sid === seasonId).map((r: any) => ({ ...r, stamp: r.locked === "true" && Number(r.lockedAt) ? Number(r.lockedAt) : r.cancelled === "true" && Number(r.cancelledAt) ? Number(r.cancelledAt) : 0 })).filter((r: any) => r.stamp);
  if (!locked.length) return json({ error: "Lock a match first." }, 409);
  const asOf = Math.max(...locked.map((r: any) => r.stamp));
  if (Number(facts.asOf) !== asOf || Number(facts.lockedMatches) !== locked.length) return json({ error: "The season changed. Reopen the Stats tab." }, 409);

  const admin = createClient(url, service, { auth: { persistSession: false } });
  const { data: prev } = await admin.from("season_summaries").select("*").eq("team_id", teamId).eq("season_id", seasonId).maybeSingle();
  if (prev && Number(prev.as_of) >= asOf && !force) return json({ summary: prev });
  const [{ data: who }, { data: tm }] = await Promise.all([
    admin.from("admins").select("role,league_id").eq("user_id", uid).maybeSingle(),
    admin.from("teams").select("league_id").eq("id", teamId).maybeSingle(),
  ]);
  const unlimited = who?.role === "owner" || (who?.role === "league" && who.league_id === tm?.league_id);
  const same = prev && Number(prev.as_of) === asOf;
  if (force && same && !unlimited && prev.gen_count >= MAX_SEASON_REWRITES) return json({ summary: prev, error: "This update has been rewritten as many times as it can be." }, 429);

  // voice: rotate, avoiding the last few season updates and match reports
  const { data: recent } = await admin.from("match_reports").select("data").eq("team_id", teamId).order("updated_at", { ascending: false }).limit(4);
  const used = new Set([prev?.data?.voice, ...((prev?.history || []).slice(0, 3).map((h: any) => h?.data?.voice)), ...(recent || []).map((r: any) => r.data?.voice)].filter(Boolean));
  const P = await prompts(url, service), VOICES = await voicesList(url, service);
  const pool = VOICES.filter(v => !used.has(v.name));
  const voice = (pool.length ? pool : VOICES)[Math.floor(Math.random() * (pool.length || VOICES.length))];
  const system = (P.season_system || FALLBACK_SEASON) + (P.report_voice_note || FALLBACK_VOICE_NOTE).replaceAll("{name}", voice.name).replaceAll("{style}", voice.style);
  const earlier = [prev?.data, ...(prev?.history || []).map((h: any) => h?.data)].filter((d: any) => d?.summary).slice(0, 3).map((d: any) => ({ headline: d.headline, summary: d.summary }));
  const recentReports = (recent || []).filter((r: any) => r.data?.summary).map((r: any) => ({ headline: r.data.headline, summary: r.data.summary }));
  const { asOf: _a, lockedMatches: _l, ...seasonFacts } = facts;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 2000, system,
      messages: [{ role: "user", content: `Facts for the season update:\n${JSON.stringify({ ...seasonFacts, earlierUpdates: earlier, recentReports })}\n\nReply with the JSON object only.` }] }),
  });
  if (!res.ok) { const t = await res.text(); console.error("anthropic season", res.status, t.slice(0, 800)); let msg = t.slice(0, 200); try { msg = JSON.parse(t)?.error?.message || msg; } catch { /* plain */ } return json({ error: `Anthropic API ${res.status}: ${msg}` }, 502); }
  const out = await res.json();
  const txt = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").replace(/```(?:json)?/gi, "");
  let ai: any; try { ai = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch { console.error("unparsed season", out.stop_reason, txt.slice(0, 1500)); return json({ error: `Claude's reply wasn't readable (stop: ${out.stop_reason}).` }, 502); }
  const data = { headline: str(ai.headline, 60).replace(/[.!]+$/, ""), summary: str(ai.summary, 600), voice: voice.name, matches: locked.length, record: str(facts.record?.overall || facts.record?.season, 20) || undefined };
  if (!data.summary) return json({ error: "Claude's reply was missing the summary." }, 502);
  // keep the version being replaced, unless it's a rewrite of the same match
  const history = same ? (prev.history || []) : prev?.data?.summary ? [{ as_of: prev.as_of, data: prev.data, at: prev.updated_at }, ...(prev.history || [])].slice(0, 40) : (prev?.history || []);
  const rec = { team_id: teamId, season_id: seasonId, as_of: asOf, data, history, model: MODEL, gen_count: same ? (prev.gen_count || 0) + 1 : 1, updated_at: new Date().toISOString() };
  const { error: we } = await admin.from("season_summaries").upsert(rec);
  if (we) { console.error("save season", we); return json({ error: /season_summaries/.test(we.message || "") ? "The database is missing update 015." : "Couldn't save the season update." }, 500); }
  return json({ summary: rec });
}

// ---------- upcoming match preview: one per match, refreshed after another match in the season is locked ----------
const FALLBACK_PREVIEW = `You write a short preview for a recreational 8-ball doubles pool league team's upcoming match. It sits on the match card in the team's app.
Use only the facts given; never invent players, scores, records or history. Keep it friendly and never vulgar or offensive.
Reply with one JSON object and nothing else: {"headline": string, "summary": string}
- headline: at most 48 characters, no trailing period.
- summary: 3 or 4 sentences, at most 480 characters: what's at stake, the history with this opponent if any, who to watch, and a send-off for the team.
- Plain text only.`;
async function writePreview(body: any, uid: string, asUser: any, KEY: string, url: string, service: string) {
  const matchId = String(body.matchId || ""), force = !!body.force, facts = body.facts || {};
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(matchId)) return json({ error: "Bad match." }, 400);
  // row-level security decides whether the caller can see this match
  const { data: mt } = await asUser.from("matches").select("id,team_id,data").eq("id", matchId).maybeSingle();
  if (!mt) return json({ error: "Match not found." }, 404);
  const md = mt.data || {};
  if (md.locked || md.forfeit || md.official || (md.games || []).some((g: any) => g && g.result)) return json({ error: "This match has started; previews are for upcoming matches." }, 409);
  const { data: rows } = await asUser.from("matches").select("sid:data->>seasonId,locked:data->>locked,lockedAt:data->>lockedAt,cancelled:data->>cancelled,cancelledAt:data->>cancelledAt").eq("team_id", mt.team_id);
  const locks = (rows || []).filter((r: any) => r.sid === md.seasonId).map((r: any) => r.locked === "true" && Number(r.lockedAt) ? Number(r.lockedAt) : r.cancelled === "true" && Number(r.cancelledAt) ? Number(r.cancelledAt) : 0).filter(Boolean);
  const asOf = locks.length ? Math.max(...locks) : 0;
  const opponent = String(md.opponent || "");
  if (Number(facts.asOf) !== asOf || String(facts.match?.opponent ?? "") !== opponent) return json({ error: "The season changed. Reopen the match." }, 409);

  const admin = createClient(url, service, { auth: { persistSession: false } });
  const { data: prev } = await admin.from("match_previews").select("*").eq("match_id", matchId).maybeSingle();
  const current = prev && Number(prev.as_of) >= asOf && (prev.data?.opponent || "") === opponent && !!prev.data?.cancelled === !!md.cancelled;
  if (current && !force) return json({ preview: prev });
  const [{ data: who }, { data: tm }] = await Promise.all([
    admin.from("admins").select("role,league_id").eq("user_id", uid).maybeSingle(),
    admin.from("teams").select("league_id").eq("id", mt.team_id).maybeSingle(),
  ]);
  const unlimited = who?.role === "owner" || (who?.role === "league" && who.league_id === tm?.league_id);
  if (force && current && !unlimited && prev.gen_count >= MAX_SEASON_REWRITES) return json({ preview: prev, error: "This preview has been rewritten as many times as it can be." }, 429);

  // voice: rotate, avoiding the team's latest previews, match reports and season update
  const [{ data: rp }, { data: rr }, { data: ss }] = await Promise.all([
    admin.from("match_previews").select("data").eq("team_id", mt.team_id).order("updated_at", { ascending: false }).limit(4),
    admin.from("match_reports").select("data").eq("team_id", mt.team_id).order("updated_at", { ascending: false }).limit(3),
    admin.from("season_summaries").select("data").eq("team_id", mt.team_id).eq("season_id", String(md.seasonId || "")).maybeSingle(),
  ]);
  const used = new Set([...(rp || []), ...(rr || [])].map((r: any) => r.data?.voice).concat(ss?.data?.voice, prev?.data?.voice).filter(Boolean));
  const P = await prompts(url, service), VOICES = await voicesList(url, service);
  const pool = VOICES.filter(v => !used.has(v.name));
  const voice = (pool.length ? pool : VOICES)[Math.floor(Math.random() * (pool.length || VOICES.length))];
  const system = (P.preview_system || FALLBACK_PREVIEW) + (P.report_voice_note || FALLBACK_VOICE_NOTE).replaceAll("{name}", voice.name).replaceAll("{style}", voice.style);
  const pick = (d: any) => d?.summary ? { headline: d.headline, summary: d.summary } : null;
  const avoid = {
    earlierPreviewOfThisMatch: pick(prev?.data) || undefined,
    otherRecentPreviews: (rp || []).map((r: any) => pick(r.data)).filter(Boolean).slice(0, 3),
    recentReports: (rr || []).map((r: any) => pick(r.data)).filter(Boolean),
    seasonUpdate: pick(ss?.data) || undefined,
  };
  const { asOf: _a, ...matchFacts } = facts;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 2000, system,
      messages: [{ role: "user", content: `Facts for the match preview:\n${JSON.stringify({ ...matchFacts, alreadyWritten: avoid })}\n\nReply with the JSON object only.` }] }),
  });
  if (!res.ok) { const t = await res.text(); console.error("anthropic preview", res.status, t.slice(0, 800)); let msg = t.slice(0, 200); try { msg = JSON.parse(t)?.error?.message || msg; } catch { /* plain */ } return json({ error: `Anthropic API ${res.status}: ${msg}` }, 502); }
  const out = await res.json();
  const txt = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").replace(/```(?:json)?/gi, "");
  let ai: any; try { ai = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch { console.error("unparsed preview", out.stop_reason, txt.slice(0, 1500)); return json({ error: `Claude's reply wasn't readable (stop: ${out.stop_reason}).` }, 502); }
  const data = { headline: str(ai.headline, 60).replace(/[.!]+$/, ""), summary: str(ai.summary, 600), voice: voice.name, opponent, ...(md.cancelled ? { cancelled: true } : {}) };
  if (!data.summary) return json({ error: "Claude's reply was missing the preview." }, 502);
  const rec = { match_id: matchId, team_id: mt.team_id, as_of: asOf, data, model: MODEL, gen_count: current ? (prev.gen_count || 0) + 1 : 1, updated_at: new Date().toISOString() };
  const { error: we } = await admin.from("match_previews").upsert(rec);
  if (we) { console.error("save preview", we); return json({ error: /match_previews/.test(we.message || "") ? "The database is missing update 016." : "Couldn't save the preview." }, 500); }
  return json({ preview: rec });
}

// ---------- LeagueApps schedule sync (public schedule feed; no LeagueApps login) ----------
// A league admin saves the league's LeagueApps schedule link. "la_sync" reads the public feed, matches teams and
// games to the app, and either returns a summary (apply: false) or applies it as one undoable batch.
// "la_cron" runs it for every league with daily updates on (called once a day by the database scheduler).
// Rules: never duplicate or overwrite. New games are added; missing details, scores and cancellations are filled in;
// a moved game or a score that differs from the app's is flagged for a league admin (Update / Ignore).
type LaSide = { id: string; name: string; score: number | null; winner: boolean };
type LaGame = { id: string; date: string; time: string; type: string; playoff: boolean; status: "played" | "cancelled" | "forfeit" | "scheduled";
  away: LaSide | null; home: LaSide | null; table: string; note: string };
const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const unent = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#39;|&apos;|&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;|&#160;/g, " ").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/\s+/g, " ").trim();
const pick = (html: string, re: RegExp) => { const m = html.match(re); return m ? unent(m[1]) : ""; };
function to24(t: string) {
  const m = t.match(/(\d{1,2}):(\d{2})\s*([AP])M/i); if (!m) return "";
  let h = Number(m[1]) % 12; if (/p/i.test(m[3])) h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}
function laSide(chunk: string): LaSide | null {
  const a = chunk.match(/href="[^"]*\/teams\/(\d+)[^"]*"[^>]*>([\s\S]*?)<\/a>/); if (!a) return null;
  const sc = pick(chunk, /<strong class="score">([\s\S]*?)<\/strong>/);
  return { id: a[1], name: unent(a[2]), score: /^\d+$/.test(sc) ? Number(sc) : null, winner: /class="[^"]*\bwinner\b/.test(chunk) };
}
function parseLeagueApps(raw: string): LaGame[] {
  const out: LaGame[] = [];
  // LeagueApps' markup breaks lines inside tags (<strong\n class="score">); collapse all whitespace first
  const html = raw.replace(/\s+/g, " ").replace(/<(\w+) +/g, "<$1 ").replace(/ +>/g, ">");
  // weeks carry the year ("Week 1 Thu, Oct 8 - Thu, Oct 8 2026"); games carry "Thu, Oct 8"
  const weeks = html.split(/<h4 class="schedule-week"/).slice(1);
  for (const wk of weeks) {
    const head = unent(wk.slice(0, wk.indexOf("</h4>")));
    const yEnd = Number((head.match(/(\d{4})\s*$/) || [])[1]) || new Date().getFullYear();
    const mEnd = MONTHS[((head.match(/-\s*\w+,\s*([A-Za-z]{3})/) || [])[1] || "").toLowerCase()] || 12;
    for (const g of wk.split(/<li id="game-/).slice(1)) {
      const id = (g.match(/^(\d+)/) || [])[1]; if (!id) continue;
      const dm = pick(g, /<span class="date">([\s\S]*?)<\/span>/).match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2})/);
      if (!dm) continue;   // unscheduled: no date yet
      const mo = MONTHS[dm[1].toLowerCase()]; if (!mo) continue;
      const yr = mo > mEnd ? yEnd - 1 : yEnd;
      const type = pick(g, /<span class="schedule-tag game-type">([\s\S]*?)<\/span>/);
      const title = (g.match(/<h3 class="event-title">([\s\S]*?)<\/h3>/) || [])[1] || "";
      const sides = title.split(/<span class="team-score/).slice(1).map(c => laSide("<span class=\"team-score" + c));
      let away: LaSide | null = null, home: LaSide | null = null;
      if (sides.length >= 2) { [away, home] = sides; }
      else {
        // playoff placeholder: "TBD at <a>Team</a>" or "<a>Team</a> at TBD"
        const parts = title.split(/\bat\b/);
        const side = (s: string) => /\/teams\//.test(s) ? laSide(s) : null;
        away = side(parts[0] || ""); home = side(parts.slice(1).join("at"));
      }
      if (!away && !home) continue;   // not a game between teams (an event)
      const st = pick(g, /<em class="game-meta">([\s\S]*?)<\/em>/).toLowerCase();
      const status = /cancel/.test(st) ? "cancelled" : /forfeit/.test(st) ? "forfeit" : /played/.test(st) ? "played" : "scheduled";
      const loc = pick(g, /<p class="event-details">[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/);
      out.push({ id, date: `${yr}-${String(mo).padStart(2, "0")}-${String(dm[2]).padStart(2, "0")}`, time: to24(pick(g, /<span class="time">([\s\S]*?)<\/span>/)),
        type, playoff: !!type && !/regular|practice|scrimmage|friendly/i.test(type), status, away, home,
        table: (loc.match(/\(([^)]*table[^)]*)\)/i) || [])[1]?.trim() || "", note: pick(g, /<span class="game-note-full">([\s\S]*?)<\/span>/) });
    }
  }
  return out;
}
function laLink(input: string): { site: string; program: string } | null {
  const s = String(input || "").trim();
  const m = s.match(/(?:https?:\/\/)?([a-z0-9-]+)\.leagueapps\.com\/(?:app\/)?(?:leagues|programs|events|tournaments|camps|clubteams)\/(\d+)/i);
  if (m) return { site: m[1].toLowerCase(), program: m[2] };
  return null;
}
async function fetchLeagueApps(site: string, program: string) {
  if (!/^[a-z0-9-]{1,63}$/.test(site) || !/^\d{1,12}$/.test(program)) throw new Error("That isn't a LeagueApps league link.");
  const res = await fetch(`https://${site}.leagueapps.com/ajax/loadSchedule?origin=site&scope=program&publishedOnly=0&itemType=games_events&programId=${program}`,
    { headers: { "user-agent": "TheScratchSheet/1.0 (league schedule sync)" }, redirect: "follow" });
  if (!res.ok) throw new Error(`LeagueApps answered ${res.status}.`);
  const html = await res.text();
  const games = parseLeagueApps(html);
  if (!games.length) throw new Error(/sign in/i.test(html) ? "LeagueApps wants a sign-in for this schedule now." : "No games found at that LeagueApps link. Check the link, or LeagueApps may have changed its page.");
  return games;
}

// --- matching ---
const nkey = (s: string) => (s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/&/g, " and ").replace(/^\s*the\s+/, "").replace(/[^a-z0-9]/g, "");
function lev(a: string, b: string) { const m = a.length, n = b.length; let p = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) { const c = [i]; for (let j = 1; j <= n; j++) c[j] = Math.min(p[j] + 1, c[j - 1] + 1, p[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); p = c; } return p[n]; }
const sim = (a: string, b: string) => { const x = nkey(a), y = nkey(b); if (!x || !y) return 0; if (x === y) return 1; return 1 - lev(x, y) / Math.max(x.length, y.length); };
const timeMin = (t?: string) => { const m = String(t || "").match(/^(\d{1,2}):(\d{2})/); return m ? Number(m[1]) * 60 + Number(m[2]) : 0; };
const canon = (v: any): string => v && typeof v === "object" ? "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canon(v[k])).join(",") + "}" : JSON.stringify(v);
const isTbd = (s: string) => !s || /^\s*(tbd|tba|opponent tbd)\s*$/i.test(s);
const resOf = (games: any[]) => { let w = 0, l = 0, any = false; for (const g of games || []) { if (!g) continue; if (g.result === "W") { w++; any = true; } else if (g.result === "L" || g.result === "FF") { l++; any = true; } } return any ? { w, l } : null; };
const sameScore = (a: any, b: any) => a && b && a.w === b.w && a.l === b.l;
const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 20);
const blankGames = () => Array.from({ length: 5 }, () => ({ p: ["", ""], opp: [], result: "" }));

type Plan = { teams: any[]; creates: any[]; fills: any[]; flags: any[]; summary: any; seeds: any[] };
// playoff notes like "A8 vs A1" (away vs home) or "C6/C3 winner vs C2": bracket letters + seed for each named side
const seedTok = (s: string) => { const m = String(s || "").trim().match(/^([A-Za-z]{0,3})\s*#?(\d{1,2})$/); return m ? { bracket: m[1].toUpperCase(), seed: Number(m[2]) } : null; };
function noteSeeds(g: LaGame) {
  const parts = String(g.note || "").split(/\s+vs\.?\s+/i); if (parts.length !== 2) return { away: null, home: null, bracket: "" };
  const a = seedTok(parts[0]), h = seedTok(parts[1]);
  const bracket = a?.bracket || h?.bracket || (parts.join(" ").match(/\b([A-Za-z]{1,3})\d/) || [])[1]?.toUpperCase() || "";
  return { away: g.away && a ? a : null, home: g.home && h ? h : null, bracket };
}
// teams: league teams with {id,name,aliases,la_team_id}; matches: this season's matches {id,team_id,data}; flagsPrev: existing flags
function planSync(games: LaGame[], teams: any[], matches: any[], flagsPrev: any[], seasonId: string, source: string): Plan {
  // 1) LeagueApps teams → app teams: saved id first, then name/alias match, else a new team
  const laTeams = new Map<string, string>();
  for (const g of games) for (const s of [g.away, g.home]) if (s) laTeams.set(s.id, s.name);
  const taken = new Set<string>(), teamPlan: any[] = [], appOf = new Map<string, string>();   // la id → team key
  const pickTeam = new Map<string, any>();
  // pass 1: saved LeagueApps id, then the best name/alias match (best pairs first, so close names don't steal)
  for (const [laId] of laTeams) { const t = teams.find(x => x.la_team_id === laId); if (t) { pickTeam.set(laId, t); taken.add(t.id); } }
  const pairs: { laId: string; x: any; s: number }[] = [];
  for (const [laId, name] of laTeams) if (!pickTeam.has(laId))
    for (const x of teams) if (!x.la_team_id) pairs.push({ laId, x, s: Math.max(sim(x.name, name), ...(x.aliases || []).map((a: string) => sim(a, name))) });
  for (const c of pairs.filter(c => c.s >= 0.85).sort((a, b) => b.s - a.s)) if (!pickTeam.has(c.laId) && !taken.has(c.x.id)) { pickTeam.set(c.laId, c.x); taken.add(c.x.id); }
  // pass 2: a renamed team ("Free Agent Team 2" → "Blues Cues") — match by schedule: same dates against the same opponents
  const laName = (laId: string) => pickTeam.get(laId)?.name || laTeams.get(laId) || "";
  for (const [laId] of laTeams) {
    if (pickTeam.has(laId)) continue;
    const mineLa = games.filter(g => g.away?.id === laId || g.home?.id === laId).map(g => ({ date: g.date, opp: g.away?.id === laId ? g.home : g.away }));
    if (mineLa.length < 3) continue;
    const scored = teams.filter(x => !x.la_team_id && !taken.has(x.id)).map(x => {
      const ms = matches.filter(m => m.team_id === x.id);
      const hits = mineLa.filter(g => g.opp && ms.some(m => m.data?.date === g.date && Math.max(sim(m.data?.opponent || "", laName(g.opp!.id)), sim(m.data?.opponent || "", g.opp!.name)) >= 0.8)).length;
      return { x, hits };
    }).filter(c => c.hits >= 3 && c.hits >= 0.6 * mineLa.length).sort((a, b) => b.hits - a.hits);
    if (scored[0] && (!scored[1] || scored[1].hits < scored[0].hits)) { pickTeam.set(laId, scored[0].x); taken.add(scored[0].x.id); }
  }
  for (const [laId, name] of laTeams) {
    const t = pickTeam.get(laId);
    const key = "la" + laId;
    teamPlan.push(t ? { key, existing_id: t.id, la_team_id: laId, name: t.name, la_name: name, link: t.la_team_id !== laId, aliases: nkey(t.name) === nkey(name) ? [] : [name] }
                    : { key, existing_id: null, la_team_id: laId, name, la_name: name, link: true, aliases: [] });
    appOf.set(laId, key);
  }
  const keyTeam = new Map(teamPlan.map(t => [t.key, t]));
  const nameOf = (laId?: string, fallback = "") => laId ? (keyTeam.get(appOf.get(laId)!)?.name || laTeams.get(laId) || fallback) : fallback;

  // 2) games → each team's match
  const creates: any[] = [], fills: any[] = [], flags: any[] = [];
  const byTeam = new Map<string, any[]>();
  for (const m of matches) { if (!byTeam.has(m.team_id)) byTeam.set(m.team_id, []); byTeam.get(m.team_id)!.push(m); }
  const used = new Set<string>();
  const flagSeen = (matchId: string, kind: string, la: any) => flagsPrev.some(f => f.match_id === matchId && f.kind === kind && (f.status === "ignored" || f.status === "open") && canon(f.la_value) === canon(la));
  const sorted = [...games].sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.id.localeCompare(b.id));
  // seeds: each team's first playoff game that names its seed
  const seeds = new Map<string, { bracket: string; seed: number }>();
  for (const g of sorted) { if (!g.playoff) continue; const ns = noteSeeds(g);
    if (ns.away && g.away && !seeds.has(g.away.id)) seeds.set(g.away.id, ns.away);
    if (ns.home && g.home && !seeds.has(g.home.id)) seeds.set(g.home.id, ns.home); }
  for (const g of sorted) {
    for (const [us, them] of [[g.home, g.away], [g.away, g.home]] as [LaSide | null, LaSide | null][]) {
      if (!us) continue;
      const tp = keyTeam.get(appOf.get(us.id)!)!;
      const opp = them ? nameOf(them.id, them.name) : "";
      const score = g.status === "cancelled" ? null : (us.score != null && them?.score != null && (g.status === "played" || g.status === "forfeit")) ? { w: us.score, l: them.score } : null;
      const la = { game: g.id, team: us.id, ...(them ? { opp: them.id } : {}) };
      const mine = tp.existing_id ? (byTeam.get(tp.existing_id) || []) : [];
      let hit = mine.find(m => m.data?.la?.game === g.id);
      if (!hit) {
        // first link: same date, best opponent match (or missing), not already linked to another game.
        // If that's the team's only match that day and its only LeagueApps game that day, link it even if the
        // opponent differs; the difference becomes a flag rather than a duplicate match.
        const day = mine.filter(m => !used.has(m.id) && !m.data?.la?.game && m.data?.date === g.date);
        const laDay = games.filter(x => x.date === g.date && (x.away?.id === us.id || x.home?.id === us.id)).length;
        hit = day.map(m => ({ m, s: isTbd(m.data?.opponent) || !opp ? 0.5 : Math.max(sim(m.data.opponent, opp), sim(m.data.opponent, them?.name || "")) }))
          .filter(c => c.s >= 0.5 || (day.length === 1 && laDay === 1))
          .sort((a, b) => b.s - a.s || Math.abs(timeMin(a.m.data?.time) - timeMin(g.time)) - Math.abs(timeMin(b.m.data?.time) - timeMin(g.time)))[0]?.m;
      }
      if (!hit) {
        creates.push({ id: uid(), team_key: tp.key, la_game: g.id, data: {
          date: g.date, ...(g.time ? { time: g.time } : {}), opponent: opp, ...(g.table ? { table: g.table } : {}),
          roster: [], games: blankGames(), comment: "", names: {}, created: Date.now() + creates.length, imported: "LeagueApps", la,
          ...(g.playoff ? { playoff: true, poRound: g.type } : {}), ...(g.note ? { laNote: g.note } : {}), ...(g.playoff && noteSeeds(g).bracket ? { laBracket: noteSeeds(g).bracket } : {}),
          ...(score ? { official: { ...score, src: "leagueapps", ...(g.status === "forfeit" ? { forfeit: true } : {}) } } : {}),
          ...(g.status === "cancelled" ? { cancelled: true, cancelledAt: Date.now() } : {}) } });
        continue;
      }
      used.add(hit.id);
      const d = hit.data || {}, set: any = {};
      if (d.la?.game !== g.id || d.la?.opp !== la.opp) set.la = la;
      // details: fill what's missing; a different date/time/opponent is a flag
      const moved: any = {};
      if (!d.date) set.date = g.date; else if (d.date !== g.date) moved.date = g.date;
      if (g.time) { if (!d.time) set.time = g.time; else if (d.time !== g.time) moved.time = g.time; }
      if (opp) { if (isTbd(d.opponent)) set.opponent = opp; else if (sim(d.opponent, opp) < 0.8 && sim(d.opponent, them?.name || "") < 0.8) moved.opponent = opp; }
      if (g.table && !d.table) set.table = g.table;
      if (g.playoff && !d.playoff) { set.playoff = true; if (!d.poRound) set.poRound = g.type; }
      if (g.note && g.note !== d.laNote) set.laNote = g.note;
      if (g.playoff) { const bk = noteSeeds(g).bracket; if (bk && bk !== d.laBracket) set.laBracket = bk; }
      if (Object.keys(moved).length) {
        const lv = moved, av = { date: d.date || "", time: d.time || "", opponent: d.opponent || "" };
        if (!flagSeen(hit.id, "moved", lv)) flags.push({ match_id: hit.id, team_key: tp.key, kind: "moved", la_game: g.id, app_value: av, la_value: lv });
      }
      // scores: fill if missing; a different score is a flag
      if (score) {
        const app = d.official?.override ? d.official : resOf(d.games) || d.official || null;
        if (!app) set.official = { ...score, src: "leagueapps", ...(g.status === "forfeit" ? { forfeit: true } : {}) };
        else if (!sameScore(app, score) && !flagSeen(hit.id, "score", score)) flags.push({ match_id: hit.id, team_key: tp.key, kind: "score", la_game: g.id, app_value: { w: app.w, l: app.l }, la_value: score });
      }
      // cancelled: mark it unless the team already played it, then ask
      if (g.status === "cancelled" && !d.cancelled) {
        if (!resOf(d.games) && !d.official && !d.locked) set.cancelled = true, set.cancelledAt = Date.now();
        else if (!flagSeen(hit.id, "cancelled", { cancelled: true })) flags.push({ match_id: hit.id, team_key: tp.key, kind: "cancelled", la_game: g.id, app_value: { cancelled: false }, la_value: { cancelled: true } });
      }
      if (Object.keys(set).length) fills.push({ id: hit.id, team_key: tp.key, set, date: g.date, opponent: opp || d.opponent || "", locked: !!d.locked });
    }
  }
  const realFill = (f: any) => Object.keys(f.set).some(k => k !== "la" && k !== "laNote" && k !== "laBracket");
  const summary = {
    games: games.length, source,
    teams_new: teamPlan.filter(t => !t.existing_id).map(t => t.name),
    teams_linked: teamPlan.filter(t => t.existing_id && t.link).map(t => ({ app: t.name, la: t.la_name })),
    matches_new: creates.length,
    new_list: creates.slice(0, 60).map(c => ({ team: keyTeam.get(c.team_key)?.name, date: c.data.date, opponent: c.data.opponent, cancelled: !!c.data.cancelled, score: c.data.official ? `${c.data.official.w}–${c.data.official.l}` : "" })),
    scores_filled: fills.filter(f => f.set.official).length + creates.filter(c => c.data.official).length,
    details_filled: fills.filter(f => ["date", "time", "opponent", "table", "playoff"].some(k => k in f.set)).length,
    cancelled: fills.filter(f => f.set.cancelled).length + creates.filter(c => c.data.cancelled).length,
    linked: fills.filter(f => f.set.la).length,
    fill_list: fills.filter(realFill).slice(0, 60).map(f => ({ team: keyTeam.get(f.team_key)?.name, date: f.date, opponent: f.opponent, what: Object.keys(f.set).filter(k => k !== "la" && k !== "laNote" && k !== "laBracket" && k !== "cancelledAt" && k !== "poRound") })),
    seeds: seeds.size,
    flags: flags.map(f => ({ team: keyTeam.get(f.team_key)?.name, kind: f.kind, app: f.app_value, la: f.la_value })),
  };
  return { teams: teamPlan, creates, fills, flags, summary, seeds: [...seeds].map(([la, v]) => ({ la, ...v })) };
}

async function laSync(admin: any, seasonId: string, apply: boolean, source: string, uidUser: string | null, cron = false) {
  const { data: sz } = await admin.from("league_seasons").select("id,name,league_id,la_site,la_program,la_auto").eq("id", seasonId).maybeSingle();
  if (!sz) return json({ error: "Season not found." }, 404);
  if (!sz.la_site || !sz.la_program) return json({ error: "Add this season's LeagueApps link first." }, 409);
  let games: LaGame[];
  try { games = await fetchLeagueApps(sz.la_site, sz.la_program); }
  catch (e) { const msg = (e as Error).message; await admin.from("league_seasons").update({ la_last_error: msg, la_last_sync: new Date().toISOString() }).eq("id", seasonId); return json({ error: msg }, 502); }
  // daily updates switch themselves off 3 weeks after the season's last game
  const last = games.map(g => g.date).sort().pop();
  if (cron && last && Date.now() - Date.parse(last + "T23:59:00Z") > 21 * 864e5) {
    await admin.from("league_seasons").update({ la_auto: false, la_auto_note: `Daily updates stopped on their own 3 weeks after the last game (${last}).`, la_last_sync: new Date().toISOString() }).eq("id", seasonId);
    return json({ ok: true, stopped: true });
  }
  // seasons are independent: only this season's teams, with this season's LeagueApps ids
  const { data: st } = await admin.from("season_teams").select("team_id,la_team_id").eq("season_id", seasonId);
  const tids = (st || []).map((x: any) => x.team_id);
  const { data: tm } = tids.length ? await admin.from("teams").select("id,name,aliases").in("id", tids) : { data: [] };
  const teams = (tm || []).map((t: any) => ({ ...t, la_team_id: (st || []).find((x: any) => x.team_id === t.id)?.la_team_id || null }));
  const { data: ms } = tids.length ? await admin.from("matches").select("id,team_id,data").in("team_id", tids) : { data: [] };
  const matches = (ms || []).filter((m: any) => m.data?.seasonId === seasonId);
  const { data: fl } = await admin.from("import_flags").select("match_id,kind,status,la_value").eq("league_id", sz.league_id);
  const plan = planSync(games, teams, matches, fl || [], seasonId, source);
  plan.summary.season = sz.name;
  if (!apply) return json({ summary: plan.summary });
  const nothing = !plan.creates.length && !plan.fills.length && !plan.flags.length && !plan.teams.some(t => !t.existing_id || t.link);
  // playoff seeds from LeagueApps: fill in, or flag where an admin's entry differs
  const applySeeds = async () => {
    if (!plan.seeds.length) return {};
    const { data: st2 } = await admin.from("season_teams").select("team_id,la_team_id").eq("season_id", seasonId);
    const byLa = new Map((st2 || []).filter((x: any) => x.la_team_id).map((x: any) => [x.la_team_id, x.team_id]));
    const seeds = plan.seeds.filter(x => byLa.has(x.la)).map(x => ({ team: byLa.get(x.la), bracket: x.bracket, seed: x.seed }));
    const { data, error } = await admin.rpc("la_apply_seeds", { p_season: seasonId, p_seeds: seeds });
    if (error) console.error("la_apply_seeds", error.message);   // before update 019: seeds are skipped
    return data || {};
  };
  if (nothing) { const sd = await applySeeds(); await admin.from("league_seasons").update({ la_last_sync: new Date().toISOString(), la_last_error: null }).eq("id", seasonId); return json({ summary: plan.summary, applied: { nothing: !sd.seeds_set && !sd.seed_flags, ...sd } }); }
  const { data: res, error } = await admin.rpc("la_apply", { p_league: sz.league_id, p_season: seasonId, p_source: source, p_user: uidUser,
    p_teams: plan.teams, p_creates: plan.creates, p_fills: plan.fills, p_flags: plan.flags, p_summary: plan.summary });
  if (error) { console.error("la_apply", error); return json({ error: /la_apply|import_batches|la_site|season_teams/.test(error.message || "") ? "The database is missing update 018." : error.message }, 500); }
  const sd = await applySeeds();
  return json({ summary: plan.summary, applied: { ...res, ...sd } });
}
async function laCron(url: string, service: string) {
  const admin = createClient(url, service, { auth: { persistSession: false } });
  // each league's current season only
  const { data: lgs } = await admin.from("leagues").select("id,current_season_id").not("current_season_id", "is", null);
  const out: any[] = [];
  for (const lg of lgs || []) {
    const { data: sz } = await admin.from("league_seasons").select("id,la_auto,la_program,la_last_sync").eq("id", lg.current_season_id).maybeSingle();
    if (!sz?.la_program || !sz.la_auto) continue;
    // at most once an hour per season, whoever calls
    if (sz.la_last_sync && Date.now() - Date.parse(sz.la_last_sync) < 3600e3) { out.push({ season: sz.id, skipped: "recent" }); continue; }
    const r = await laSync(admin, sz.id, true, "leagueapps-daily", null, true);
    out.push({ season: sz.id, status: r.status });
  }
  return json({ ok: true, seasons: out });
}

// ---------- per-team standings summary: one per team and season, rewritten after each completed round ----------
const FALLBACK_STANDINGS = `You write a short standings update for one team in a recreational 8-ball doubles pool league. It sits on the team's Standings page.
Use only the facts given; never invent teams, records or numbers. Keep it friendly and never vulgar or offensive.
Reply with one JSON object and nothing else: {"headline": string, "summary": string}
- headline: at most 48 characters, no trailing period.
- summary: 3 or 4 sentences, at most 480 characters: where the team stands, how it moved this round, the race around it, and what's next.
- Plain text only.`;
async function writeStandings(body: any, uid: string, asUser: any, KEY: string, url: string, service: string) {
  const teamId = String(body.teamId || ""), seasonId = String(body.seasonId || ""), roundKey = String(body.roundKey || "").slice(0, 40), force = !!body.force, facts = body.facts || {};
  if (!/^[0-9a-f-]{36}$/i.test(teamId) || !/^[A-Za-z0-9_-]{1,64}$/.test(seasonId) || !roundKey) return json({ error: "Bad request." }, 400);
  const { data: canSee } = await asUser.from("teams").select("id").eq("id", teamId).maybeSingle();   // row-level security
  if (!canSee) return json({ error: "Team not found." }, 404);
  const admin = createClient(url, service, { auth: { persistSession: false } });
  const { data: prev } = await admin.from("standings_summaries").select("*").eq("team_id", teamId).eq("season_id", seasonId).maybeSingle();
  const same = prev && prev.round_key === roundKey;
  if (same && !force) return json({ summary: prev });
  if (!force && prev && Date.now() - Date.parse(prev.updated_at) < 60e3) return json({ summary: prev });
  const [{ data: who }, { data: tm }] = await Promise.all([
    admin.from("admins").select("role,league_id").eq("user_id", uid).maybeSingle(),
    admin.from("teams").select("league_id").eq("id", teamId).maybeSingle(),
  ]);
  const unlimited = who?.role === "owner" || (who?.role === "league" && who.league_id === tm?.league_id);
  if (force && same && !unlimited && prev.gen_count >= MAX_SEASON_REWRITES) return json({ summary: prev, error: "This update has been rewritten as many times as it can be." }, 429);
  const P = await prompts(url, service), VOICES = await voicesList(url, service);
  const pool = VOICES.filter(v => v.name !== prev?.data?.voice);
  const voice = (pool.length ? pool : VOICES)[Math.floor(Math.random() * (pool.length || VOICES.length))];
  const system = (P.standings_system || FALLBACK_STANDINGS) + (P.report_voice_note || FALLBACK_VOICE_NOTE).replaceAll("{name}", voice.name).replaceAll("{style}", voice.style);
  const earlier = prev?.data?.summary ? { headline: prev.data.headline, summary: prev.data.summary } : undefined;
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 2000, system,
      messages: [{ role: "user", content: `Facts for the standings update:\n${JSON.stringify({ ...facts, earlierUpdate: earlier })}\n\nReply with the JSON object only.` }] }),
  });
  if (!res.ok) { const t = await res.text(); console.error("anthropic standings", res.status, t.slice(0, 800)); let msg = t.slice(0, 200); try { msg = JSON.parse(t)?.error?.message || msg; } catch { /* plain */ } return json({ error: `Anthropic API ${res.status}: ${msg}` }, 502); }
  const out = await res.json();
  const txt = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").replace(/```(?:json)?/gi, "");
  let ai: any; try { ai = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch { return json({ error: `Claude's reply wasn't readable (stop: ${out.stop_reason}).` }, 502); }
  const data = { headline: str(ai.headline, 60).replace(/[.!]+$/, ""), summary: str(ai.summary, 600), voice: voice.name, rank: facts.us?.rank, division: facts.us?.division || undefined, round: str(facts.round?.label, 40) || undefined };
  if (!data.summary) return json({ error: "Claude's reply was missing the summary." }, 502);
  const rec = { team_id: teamId, season_id: seasonId, round_key: roundKey, data, model: MODEL, gen_count: same ? (prev.gen_count || 0) + 1 : 1, updated_at: new Date().toISOString() };
  const { error: we } = await admin.from("standings_summaries").upsert(rec);
  if (we) { console.error("save standings", we); return json({ error: /standings_summaries/.test(we.message || "") ? "The database is missing update 018." : "Couldn't save the standings update." }, 500); }
  return json({ summary: rec });
}

// ---------- league schedule reading (fallback for layouts the app can't parse itself) ----------


async function readSchedule(body: any, uid: string, KEY: string, url: string, service: string) {
  const admin = createClient(url, service, { auth: { persistSession: false } });
  const { data: who } = await admin.from("admins").select("role,league_id").eq("user_id", uid).maybeSingle();
  if (!(who?.role === "owner" || (who?.role === "league" && who.league_id === body.league))) return json({ error: "Only an admin of this league can import its schedule." }, 403);
  const text = String(body.text || "").slice(0, 60000);
  if (!text.trim()) return json({ error: "The file looks empty." }, 400);
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 16000, system: (await prompts(url, service)).schedule_system || FALLBACK_SCHEDULE,
      messages: [{ role: "user", content: `File name: ${str(body.fileName, 200)}\nToday: ${new Date().toISOString().slice(0, 10)}\n\n${text}\n\nReply with the JSON object only.` }] }),
  });
  if (!res.ok) { const t = await res.text(); console.error("anthropic schedule", res.status, t.slice(0, 500)); return json({ error: `Anthropic API ${res.status}` }, 502); }
  const out = await res.json();
  const txt = (out.content || []).filter((c: any) => c.type === "text").map((c: any) => c.text).join("").replace(/```(?:json)?/gi, "");
  let sc: any; try { sc = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1)); } catch { return json({ error: `the reply wasn't readable (stop: ${out.stop_reason})` }, 502); }
  const games = (Array.isArray(sc.games) ? sc.games : []).filter((g: any) => /^\d{4}-\d{2}-\d{2}$/.test(g?.date || "") && (g.home || g.away)).slice(0, 2000)
    .map((g: any) => ({ date: g.date, time: /^\d{1,2}:\d{2}$/.test(g.time || "") ? g.time : null, home: str(g.home, 80), away: str(g.away, 80), table: g.table ? str(g.table, 30) : null, week: g.week ? str(g.week, 60) : null, playoff: !!g.playoff, round: g.round ? str(g.round, 40) : null }));
  return json({ schedule: { year: Number(sc.year) || null, venue: sc.venue ? str(sc.venue, 200) : "", games } });
}

function count(games: any[]) {
  let w = 0, l = 0;
  for (const g of games || []) { if (g?.result === "W") w++; else if (g?.result === "L" || g?.result === "FF") l++; }
  return { w, l };
}
const str = (v: unknown, max: number) => typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "";
const list = (v: unknown, max: number) => Array.isArray(v) ? v.map(x => str(x, max)).filter(Boolean).slice(0, 2) : [];

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Use POST" }, 405);
  try {
    const KEY = Deno.env.get("ANTHROPIC_API_KEY");
    if (!KEY) return json({ error: "The ANTHROPIC_API_KEY secret isn't set." }, 500);
    const url = Deno.env.get("SUPABASE_URL")!;
    const anon = Deno.env.get("SUPABASE_ANON_KEY")!;
    const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const url0 = Deno.env.get("SUPABASE_URL")!, service0 = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    // the database scheduler's daily LeagueApps run (no user; does only that fixed job, at most hourly per league)
    if (new URL(req.url).searchParams.get("job") === "leagueapps-daily") return await laCron(url0, service0);
    const auth = req.headers.get("Authorization") || "";
    const jwt = auth.replace(/^Bearer\s+/i, "");
    if (!jwt) return json({ error: "Sign in first." }, 401);

    // who's calling, and can they see this match? (row-level security decides)
    const asUser = createClient(url, anon, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
    const { data: u, error: ue } = await asUser.auth.getUser(jwt);
    if (ue || !u?.user) return json({ error: "Your session ended. Sign in again." }, 401);

    const body = await req.json().catch(() => ({}));
    if (body.action === "schedule") return await readSchedule(body, u.user.id, KEY, url, service);
    if (body.action === "la_sync") {
      const seasonId = String(body.seasonId || "");
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(seasonId)) return json({ error: "Pick a season." }, 400);
      const admin = createClient(url, service, { auth: { persistSession: false } });
      const [{ data: who }, { data: sz }] = await Promise.all([admin.from("admins").select("role,league_id").eq("user_id", u.user.id).maybeSingle(), admin.from("league_seasons").select("league_id").eq("id", seasonId).maybeSingle()]);
      if (!sz) return json({ error: "Season not found." }, 404);
      if (!(who?.role === "owner" || (who?.role === "league" && who.league_id === sz.league_id))) return json({ error: "Only a site admin or this league's admin can refresh its schedule." }, 403);
      return await laSync(admin, seasonId, !!body.apply, "leagueapps", u.user.id);
    }
    if (body.action === "standings") return await writeStandings(body, u.user.id, asUser, KEY, url, service);
    if (body.action === "preview") return await writePreview(body, u.user.id, asUser, KEY, url, service);
    if (body.action === "season") return await writeSeason(body, u.user.id, asUser, KEY, url, service);
    if (body.action === "visit") return await recordVisit(req, body, asUser, url, service);
    const matchId = String(body.matchId || ""), force = !!body.force, facts = body.facts || {};
    if (!/^[A-Za-z0-9_-]{4,64}$/.test(matchId)) return json({ error: "Bad match id." }, 400);
    const { data: row } = await asUser.from("matches").select("id,team_id,data").eq("id", matchId).maybeSingle();
    if (!row) return json({ error: "Match not found." }, 404);
    const m = row.data || {};
    // a report is written for a locked match, or a cancelled one (stamped by when it was locked/cancelled)
    const stamp = m.locked ? m.lockedAt : m.cancelled ? m.cancelledAt : null;
    if (!stamp) return json({ error: "Lock the match first." }, 409);

    // the facts must describe this match as it's saved
    // an official score (from LeagueApps) counts when no games were entered, or when an admin chose it
    const gsc = count(m.games), sc = m.official && (m.official.override || gsc.w + gsc.l === 0) ? { w: Number(m.official.w) || 0, l: Number(m.official.l) || 0 } : gsc;
    if (facts.lockedAt !== stamp || (!m.cancelled && (facts.score?.us !== sc.w || facts.score?.them !== sc.l)))
      return json({ error: "The match changed. Reopen the report." }, 409);

    const admin = createClient(url, service, { auth: { persistSession: false } });
    const { data: prev } = await admin.from("match_reports").select("*").eq("match_id", matchId).maybeSingle();
    if (prev && prev.locked_at === stamp && !force) return json({ report: prev });
    // owners and this league's admins can rewrite without limit; everyone else is capped
    const [{ data: who }, { data: tm }] = await Promise.all([
      admin.from("admins").select("role,league_id").eq("user_id", u.user.id).maybeSingle(),
      admin.from("teams").select("league_id").eq("id", row.team_id).maybeSingle(),
    ]);
    const unlimited = who?.role === "owner" || (who?.role === "league" && who.league_id === tm?.league_id);
    if (!unlimited && prev && prev.gen_count >= MAX_WRITES_PER_MATCH) return json({ report: prev, error: "This report has been rewritten as many times as it can be." }, 429);

    const { data: recent } = await admin.from("match_reports").select("data").eq("team_id", row.team_id).order("updated_at", { ascending: false }).limit(8);
    const used = new Set((recent || []).map((r: any) => r.data?.voice).concat(prev?.data?.voice));
    const P = await prompts(url, service), VOICES = await voicesList(url, service);
    const pool = VOICES.filter(v => !used.has(v.name));
    const voice = (pool.length ? pool : VOICES)[Math.floor(Math.random() * (pool.length || VOICES.length))];
    const system = (P.report_system || FALLBACK_REPORT) + (P.report_voice_note || FALLBACK_VOICE_NOTE).replaceAll("{name}", voice.name).replaceAll("{style}", voice.style);

    // setting: the day, the city and that day's weather
    const city = str(facts.city, 80);
    const pw = city ? await placeAndWeather(city, String(facts.date || "")) : null;
    const day = /^\d{4}-\d{2}-\d{2}$/.test(facts.date || "") ? new Date(facts.date + "T12:00:00Z").toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" }) : "";
    // background only, and not every time, so the setting doesn't creep into every summary
    const context = { matchDay: day || undefined, city: pw?.place ? [pw.place.city, pw.place.region].filter(Boolean).join(", ") : city || undefined, weatherThatDay: Math.random() < 0.3 ? pw?.weather || undefined : undefined };
    const recentReports = (recent || []).filter((r: any) => r.data?.summary).slice(0, 5).map((r: any) => ({ headline: r.data.headline, summary: r.data.summary }));
    const { city: _c, ...matchFacts } = facts;
    const searchHint = SEARCH ? `\n\nOptional: if one moment of this match (a comeback, a collapse, a streak, a scratch-fest, a clutch finish) reminds you of something that might be in the news around ${day || "the match day"}${context.city ? ` or around ${context.city}` : ""}, you may run one web search to check it. Use it only if it fits that moment. Most reports won't need a search. Skip anything political or grim.` : "";
    const ask = (withSearch: boolean) => fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({
        model: MODEL, max_tokens: 3000,
        system,
        messages: [{ role: "user", content: `Facts for tonight's match report:\n${JSON.stringify({ ...matchFacts, context, recentReports })}${withSearch ? searchHint : ""}\n\nReply with the JSON object only.` }],
        ...(withSearch ? { tools: [{ type: SEARCH_TOOL, name: "web_search", max_uses: 1, ...(pw?.place?.country ? { user_location: { type: "approximate", city: pw.place.city, region: pw.place.region, country: pw.place.country, timezone: pw.place.timezone || undefined } } : {}) }] } : {}),
      }),
    });
    let res = await ask(SEARCH);
    if (SEARCH && !res.ok && res.status === 400) {   // web search not enabled for this Anthropic account: write without it
      console.error("web search refused", (await res.text()).slice(0, 300));
      res = await ask(false);
    }
    if (!res.ok) {
      const t = await res.text();
      console.error("anthropic", res.status, t.slice(0, 800));
      let msg = t.slice(0, 200); try { msg = JSON.parse(t)?.error?.message || msg; } catch { /* plain text */ }
      return json({ error: `Anthropic API ${res.status}: ${msg}` }, 502);
    }
    const out = await res.json();
    const blocks: any[] = out.content || [];
    const lastTool = blocks.map(c => c.type).lastIndexOf("web_search_tool_result");   // the answer comes after any search
    const text = blocks.slice(lastTool + 1).filter(c => c.type === "text").map(c => c.text).join("");
    const clean = text.replace(/```(?:json)?/gi, "");
    const a = clean.indexOf("{"), b = clean.lastIndexOf("}");
    let ai: any; try { ai = JSON.parse(clean.slice(a, b + 1)); } catch {
      console.error("unparsed reply", out.stop_reason, JSON.stringify(out.content).slice(0, 1500));
      return json({ error: `Claude's reply wasn't readable (stop: ${out.stop_reason}).` }, 502);
    }

    const want = (k: string) => Array.isArray(facts[k]) ? facts[k].length : 0;
    const highs = list(ai.highs, 100), lows = list(ai.lows, 100);
    const data = {
      headline: str(ai.headline, 56).replace(/[.!]+$/, ""),
      summary: str(ai.summary, 320),
      // Claude picks 0–2 of each; an empty pick when the scoresheet had something falls back to the app's own lines (null)
      highs: highs.length || !want("highlights") ? highs : null,
      lows: lows.length || !want("lowlights") ? lows : null,
      voice: voice.name,
      angle: str(ai.angle, 200) || undefined,
    };
    if (!data.headline || !data.summary) { console.error("missing pieces", text.slice(0, 1500)); return json({ error: "Claude's reply was missing the headline or summary." }, 502); }

    const rec = { match_id: matchId, team_id: row.team_id, locked_at: stamp, data, model: MODEL, gen_count: (prev?.gen_count || 0) + 1, updated_at: new Date().toISOString() };
    const { error: we } = await admin.from("match_reports").upsert(rec);
    if (we) { console.error("save", we); return json({ error: "Couldn't save the report." }, 500); }
    return json({ report: rec });
  } catch (e) {
    console.error(e);
    return json({ error: `Something went wrong writing the report: ${(e as Error)?.message || e}` }, 500);
  }
});
