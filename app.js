// The VajraDB web page: browses the tag tree, shows a tag, its trend and its recorded values,
// and, for a token that may write, saves readings entered by hand and notes on the trend, through the HTTP API only
// (docs/user/web.md). No framework and no build step.
"use strict";

const $ = (id) => document.getElementById(id);
const TOKEN_KEY = "vajradb-token";
let token = sessionStorage.getItem(TOKEN_KEY) || "";

// The data directory's time unit (the `vajradb-time-unit` header of `GET /tags`), and how a
// time in it relates to milliseconds: t = ms * mul / div. Times are kept and sent as exact
// whole numbers (BigInt), so a range in `us` or `ns` can be narrower than a millisecond;
// JavaScript dates, which the times shown come from, hold milliseconds.
let unit = "ms";
const UNITS = { s: [1n, 1000n], ms: [1n, 1n], us: [1000n, 1n], ns: [1000000n, 1n] };
const toUnit = (ms) => {
  const [mul, div] = UNITS[unit];
  return (BigInt(Math.floor(ms)) * mul) / div;
};
// Milliseconds, with a fraction for a finer unit.
const msOf = (t) => {
  const [mul, div] = UNITS[unit];
  const n = BigInt(t) * div;
  return Number(n / mul) + Number(n % mul) / Number(mul);
};
// The digits of `t` below a millisecond ("" in `s` and `ms`), shown after the milliseconds.
const subMs = (t) => {
  const mul = UNITS[unit][0];
  if (mul === 1n) return "";
  return (((BigInt(t) % mul) + mul) % mul).toString().padStart(mul.toString().length - 1, "0");
};
const nowUnit = () => toUnit(Date.now());
// Steps of the unit in a second (1, 1000, 10^6, 10^9), and so the digits after the second.
const perSecond = () => (1000n * UNITS[unit][0]) / UNITS[unit][1];

// What is on screen: the selected tag (its details, current value and recorded values), the
// tags on the trend (the selected one first) and their points, the range (in the directory's
// unit; `live`, its length, when it ends now and moves on) and the ranges before it, where the
// next page of recorded values starts, the drag and the time under the cursor.
const state = {
  tag: null, trend: [], series: [], notes: [], range: null, back: [], next: null, drag: null, hover: null,
  shown: 0, loads: 0, loading: false, axis: null, dirty: false, live: null,
};
const MAX_TREND = 6;

// --- Talking to the server ----------------------------------------------------------------

class HttpError extends Error {
  constructor(status, text) {
    super(text || "HTTP " + status);
    this.status = status;
  }
}

// GETs `path` (relative to the page) with the token, if there is one, or POSTs `body` (JSON
// text) to it, or sends it another `method`. A 401 asks for a token; any other refusal throws the server's message.
async function api(path, signal, body, method) {
  const headers = token ? { Authorization: "Bearer " + token } : {};
  const init = { headers, signal };
  if (method) init.method = method;
  if (body !== undefined) {
    init.method = "POST";
    init.body = body;
    headers["Content-Type"] = "application/json";
  }
  const r = await fetch(path, init);
  if (r.status === 401) {
    askToken(token ? "The server does not accept this token." : "This server needs a token.");
    throw new HttpError(401, "a token is needed");
  }
  if (!r.ok) throw new HttpError(r.status, await r.text());
  return r;
}

// An answer's JSON, each `"t"` in it (in order: one per point) and `next` as the exact whole
// numbers the server sent (a JavaScript number keeps only 53 bits, too few for nanoseconds).
async function exact(path) {
  const text = await (await api(path)).text();
  const value = JSON.parse(text);
  const times = (text.match(/"t":-?\d+/g) || []).map((m) => BigInt(m.slice(4)));
  const next = text.match(/"next":(-?\d+)/);
  return { value, times, next: next ? BigInt(next[1]) : null };
}

const enc = encodeURIComponent;

function say(text, error) {
  $("status").textContent = text;
  $("status").classList.toggle("error", !!error);
}

const fail = (e) => {
  if (!(e instanceof HttpError && e.status === 401)) say(e.message, true);
};

function askToken(why) {
  say(why, true);
  $("token-form").hidden = false;
  $("token").focus();
}

$("server").textContent = location.host;
const tokenState = () => ($("token-state").textContent = token ? "Token set" : "Token");
tokenState();

// Ctrl+K (or Cmd+K) goes to the tag search, as in most apps.
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    $("search").focus();
    $("search").select();
  }
});

$("token-button").onclick = () => {
  $("token-form").hidden = !$("token-form").hidden;
  if (!$("token-form").hidden) $("token").focus();
};
$("token-form").onsubmit = (e) => {
  e.preventDefault();
  token = $("token").value.trim();
  sessionStorage.setItem(TOKEN_KEY, token);
  $("token").value = "";
  $("token-form").hidden = true;
  tokenState();
  start();
};
$("token-forget").onclick = () => {
  token = "";
  writes = null;
  noteOn = [];
  deletes = false;
  myName = null;
  offerEntry();
  showNotes();
  sessionStorage.removeItem(TOKEN_KEY);
  tokenState();
  say("Token forgotten.");
};

// --- Little helpers -----------------------------------------------------------------------

function el(name, text, cls) {
  const e = document.createElement(name);
  if (text !== undefined) e.textContent = text;
  if (cls) e.className = cls;
  return e;
}

function severity(q) {
  if (q >= 0x80000000) return "bad";
  if (q >= 0x40000000) return "uncertain";
  return "good";
}
const isBad = (q) => q >= 0x80000000;

function qualityText(q) {
  const name = { good: "Good", uncertain: "Uncertain", bad: "Bad" }[severity(q)];
  return q === 0 ? name : name + " (0x" + q.toString(16).toUpperCase().padStart(8, "0") + ")";
}

// A local time, with `extra` digits after the milliseconds.
function timeText(ms, extra = "", o = {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", fractionalSecondDigits: 3,
}) {
  const parts = new Intl.DateTimeFormat(undefined, o).formatToParts(new Date(ms));
  return parts.map((p) => (p.type === "fractionalSecond" ? p.value + extra : p.value)).join("");
}
// A time in the directory's unit, to its last digit.
const fullTime = (t) => timeText(msOf(t), subMs(t));

// A time in the directory's unit as the From and To boxes show it: local, with the fraction
// of the second to the unit's last digit when there is one.
function inputTime(t) {
  const ps = perSecond();
  const frac = ((BigInt(t) % ps) + ps) % ps;
  const d = new Date(Number((BigInt(t) - frac) / ps) * 1000);
  const p = (n) => String(n).padStart(2, "0");
  const digits = ps.toString().length - 1;
  const f = frac ? "." + frac.toString().padStart(digits, "0") : "";
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}${f}`;
}

// The time a From or To box holds, exact in the directory's unit; throws if it is not one.
function parseTime(text) {
  const m = text.trim().match(/^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d)(?::(\d\d)(?:\.(\d+))?)?$/);
  if (!m) throw new Error("A time is YYYY-MM-DD HH:MM:SS, with a fraction of the second if wanted: " + text);
  const [, y, mo, d, h, mi, s = "0", f = ""] = m;
  const ms = new Date(+y, mo - 1, +d, +h, +mi, +s).getTime();
  const ps = perSecond();
  const digits = ps.toString().length - 1;
  if (f.replace(/0+$/, "").length > digits) {
    throw new Error("At most " + digits + " digits after the second in a directory in " + unit + ": " + text);
  }
  const frac = f ? BigInt(f.padEnd(digits, "0").slice(0, digits) || "0") : 0n;
  return (BigInt(ms / 1000) * ps) + frac;
}

// --- The tag tree and search ----------------------------------------------------------------

// A tag's entry: its name, which selects it, and + to add it to the trend.
function tagButton(t, label) {
  const b = el("button", label);
  b.type = "button";
  b.dataset.tag = t.tag;
  b.title = t.tag;
  b.onclick = () => selectTag(t);
  if (state.tag && state.tag.tag === t.tag) b.classList.add("selected");
  const add = el("button", "+", "add");
  add.type = "button";
  add.title = "Add " + t.tag + " to the trend";
  add.setAttribute("aria-label", add.title);
  add.onclick = () => addToTrend(t);
  const li = el("li", undefined, "tag");
  li.append(b, add);
  return li;
}

// Fills `ul` with what is directly beneath `path`; a folder loads its own when first opened.
async function loadTree(ul, path) {
  ul.replaceChildren(el("li", "Loading…", "info"));
  const b = await (await api("browse?limit=1000&path=" + enc(path))).json();
  ul.replaceChildren();
  const last = (p) => p.slice(p.lastIndexOf("/") + 1);
  for (const p of b.paths) {
    const li = el("li");
    const btn = el("button", last(p.path) + " ", "folder");
    btn.title = p.path;
    btn.type = "button";
    btn.dataset.path = p.path;
    btn.append(el("span", String(p.tags), "count"));
    btn.setAttribute("aria-expanded", "false");
    const sub = el("ul");
    sub.hidden = true;
    btn.onclick = () => {
      sub.hidden = !sub.hidden;
      btn.setAttribute("aria-expanded", String(!sub.hidden));
      if (!sub.hidden && !sub.dataset.loaded) {
        sub.dataset.loaded = "1";
        sub.loading = loadTree(sub, p.path).catch(fail);
      }
    };
    li.append(btn, sub);
    ul.append(li);
  }
  for (const t of b.tags) ul.append(tagButton(t, last(t.tag)));
  if (b.truncated) ul.append(el("li", "More here than shown: search to narrow.", "info"));
  if (!path && !b.paths.length && !b.tags.length) ul.append(el("li", "No tags yet.", "info"));
}

let searchTimer;
$("search").oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(search, 250);
};

async function search() {
  const text = $("search").value.trim();
  $("tree").hidden = !!text;
  $("results").hidden = !text;
  if (!text) return;
  try {
    const found = await (await api("tags?limit=100&search=" + enc(text))).json();
    if ($("search").value.trim() !== text) return; // typed on meanwhile
    $("results").replaceChildren(...found.tags.map((t) => tagButton(t, t.tag)));
    if (!found.tags.length) $("results").append(el("li", "No tag matches.", "info"));
    if (found.truncated) $("results").append(el("li", "More match than shown: type more.", "info"));
  } catch (e) {
    fail(e);
  }
}

// Opens the folders above a tag in the tree, so a linked tag shows where it is.
async function reveal(name) {
  const parts = name.split("/");
  for (let i = 1; i < parts.length; i++) {
    const path = parts.slice(0, i).join("/");
    const btn = [...$("tree").querySelectorAll("button.folder")].find((b) => b.dataset.path === path);
    if (!btn) return;
    if (btn.getAttribute("aria-expanded") !== "true") btn.click();
    await btn.nextElementSibling.loading;
  }
}

// --- A tag ----------------------------------------------------------------------------------

function selectTag(t, trend = [t]) {
  state.tag = t;
  state.trend = trend;
  state.axis = null;
  state.back = [];
  $("back").disabled = true;
  for (const b of document.querySelectorAll(".tags button[data-tag]")) {
    b.classList.toggle("selected", b.dataset.tag === t.tag);
  }
  $("empty").hidden = true;
  $("tag").hidden = false;
  $("note-form").hidden = true;
  const cut = t.tag.lastIndexOf("/");
  $("tag-path").textContent = cut < 0 ? "" : t.tag.slice(0, cut).split("/").join(" / ") + " /";
  $("tag-name").textContent = t.tag.slice(cut + 1);
  $("tag-name").title = t.tag;
  $("tag-description").textContent = t.description || "";
  $("tag-labels").replaceChildren(...Object.entries(t.labels || {}).map(([k, v]) => el("span", k + ": " + v)));
  const bound = t.codec === "lossless" || named(t) ? "" : " · ±" + t.dev + (t.unit ? " " + t.unit : "");
  $("tag-summary").textContent = t.codec + bound + " · Details";
  const info = $("tag-info");
  info.replaceChildren();
  const row = (k, v) => info.append(el("dt", k), el("dd", v));
  if (t.unit) row("Unit", t.unit);
  row("Codec", t.codec);
  if (t.states) row("States", t.states);
  if (t.codec !== "lossless" && !named(t)) row("Deviation", String(t.dev) + (t.unit ? " " + t.unit : ""));
  if (t.codec !== "lossless" && !named(t)) row("Step", String(t.step));
  row("Max gap", t.max_gap ? t.max_gap + " " + unit : "none");
  offerEntry();
  if (!state.range) state.range = liveRange(86400000);
  show();
}

// Adds a tag to the trend (or selects it, if none is shown), at most MAX_TREND of them.
function addToTrend(t) {
  if (!state.tag) return selectTag(t);
  if (state.trend.some((s) => s.tag === t.tag)) return;
  if (state.trend.length >= MAX_TREND) {
    say("At most " + MAX_TREND + " tags on the trend.", true);
    return;
  }
  state.trend.push(t);
  trendChanged();
}

function trendChanged() {
  legend();
  link();
  subscribe();
  loadTrend().catch(fail);
}

// The page's link: the trend's tags and its range, `#tag=a&tag=b&from=t&to=t` (times exact in
// the directory's unit) or `&last=length` for a range that ends now. openLinked reads it back.
function link() {
  const p = new URLSearchParams();
  for (const t of state.trend) p.append("tag", t.tag);
  const r = state.range;
  if (r.live) p.set("last", r.live);
  else {
    p.set("from", r.from);
    p.set("to", r.to);
  }
  const hash = "#" + p.toString();
  if (location.hash !== hash) history.replaceState(null, "", hash);
}

// The trend's tags, each in its colour; choosing one shows its value axis, and any but the
// selected one can be taken off.
function legend() {
  const box = $("legend");
  box.hidden = state.trend.length < 2;
  if (!state.trend.some((t) => t.tag === state.axis)) state.axis = state.trend[0].tag;
  box.replaceChildren(...state.trend.map((t, i) => {
    const s = el("span", undefined, "key");
    const name = el("button", t.tag, "name");
    name.type = "button";
    name.title = "Show the value axis of " + t.tag;
    name.setAttribute("aria-pressed", String(t.tag === state.axis));
    name.onclick = () => {
      state.axis = t.tag;
      legend();
      if (state.series.length) draw();
    };
    s.append(el("i", undefined, "s" + i), name);
    if (i > 0) {
      const x = el("button", "×");
      x.type = "button";
      x.title = "Take " + t.tag + " off the trend";
      x.setAttribute("aria-label", x.title);
      x.onclick = () => {
        state.trend = state.trend.filter((u) => u !== t);
        trendChanged();
      };
      s.append(x);
    }
    return s;
  }));
}

async function loadCurrent() {
  const tag = state.tag.tag;
  const out = $("current");
  try {
    // A Bad value is null: there is no value to show.
    const { value: p, times } = await exact("snapshot?bad=null&tag=" + enc(tag));
    if (state.tag.tag !== tag) return;
    showCurrent(p.v, p.q, times[0]);
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) throw e;
    out.replaceChildren(el("span", "No value yet.", "none"));
  }
}

function showCurrent(v, q, t) {
  const s = severity(q);
  const reading = el("div", undefined, "reading");
  reading.append(el("span", v === null ? "No value" : String(v), "value" + (v === null ? " none" : "")));
  if (v !== null && state.tag.unit) reading.append(el("span", state.tag.unit, "unit"));
  const age = el("span", "", "age");
  age.dataset.ms = msOf(t);
  const when = el("div", undefined, "when");
  when.title = fullTime(t);
  when.append(el("span", qualityText(q), "badge " + s), age);
  $("current").replaceChildren(reading, when);
  ages();
}

// How long ago the current value was read, kept up to date each second.
function ages() {
  for (const a of document.querySelectorAll("#current .age")) {
    const s = Math.max(0, Math.round((Date.now() - Number(a.dataset.ms)) / 1000));
    a.textContent = s < 60 ? s + " s ago" : s < 3600 ? Math.floor(s / 60) + " min ago"
      : s < 86400 ? Math.floor(s / 3600) + " h ago" : Math.floor(s / 86400) + " d ago";
  }
}

// Shows the range: its inputs, the current value, the trend and the first page of values.
function show() {
  showInputs();
  $("t-head").textContent = "t (" + unit + ")";
  say("");
  legend();
  link();
  subscribe();
  state.shown++;
  Promise.all([loadCurrent(), loadTrend(), loadRecorded(true)]).catch(fail);
}

// The preset matching the range, if it ends now, is shown pressed.
function showPresets() {
  for (const b of document.querySelectorAll("#presets button[data-ms]")) {
    const live = state.range && state.range.live;
    b.setAttribute("aria-pressed", String(!!live && live === (toUnit(Number(b.dataset.ms)) || 1n)));
  }
}

function showInputs() {
  showPresets();
  if ([$("from"), $("to")].includes(document.activeElement)) return; // being typed in
  $("from").value = inputTime(state.range.from);
  $("to").value = inputTime(state.range.to);
}

// The last `ms` milliseconds, moving on while the page is open.
function liveRange(ms) {
  const to = nowUnit();
  const live = toUnit(ms) || 1n;
  return { from: to - live, to, live };
}

function setRange(range) {
  if (!(range.to > range.from)) {
    say("The range must end after it starts.", true);
    return;
  }
  state.back.push(state.range);
  $("back").disabled = false;
  state.range = range;
  show();
}

for (const b of document.querySelectorAll("#presets button")) {
  b.onclick = () => setRange(liveRange(Number(b.dataset.ms)));
}
$("custom").onclick = () => {
  const form = $("range-form");
  form.hidden = !form.hidden;
  $("custom").setAttribute("aria-expanded", String(!form.hidden));
  if (!form.hidden) $("from").focus();
};
$("share").onclick = async () => {
  try {
    await navigator.clipboard.writeText(location.href);
    say("Link copied.");
  } catch {
    say("Copy the link from the address bar: it names this trend.");
  }
};
$("range-form").onsubmit = (e) => {
  e.preventDefault();
  try {
    setRange({ from: parseTime($("from").value), to: parseTime($("to").value), live: null });
  } catch (err) {
    say(err.message, true);
  }
};
$("back").onclick = () => {
  state.range = state.back.pop();
  $("back").disabled = !state.back.length;
  show();
};

// New readings of the trend's tags, from `GET /subscribe` (read with fetch, which can send
// the token as every request does): each moves the current value on, and a range that ends
// now is read again with it, at most once a second, and otherwise once a pixel's time has
// passed. Without a subscription (refused, or ended), the current value and a range that
// ends now are read again every 5 seconds, and it is tried again.
const REFRESH_MS = 5000;
let since = 0; // when a subscription was last tried or lost, or the values last read

function subscribe() {
  const tags = state.trend.map((t) => t.tag);
  const key = tags.join("\n");
  if (state.live && state.live.key === key) return;
  if (state.live) state.live.stop.abort();
  const live = { key, stop: new AbortController(), on: false };
  state.live = live;
  since = Date.now();
  listen(live, tags).catch((e) => {
    if (e.name !== "AbortError" && !(e instanceof HttpError && e.status === 401)) console.warn(e);
  }).finally(() => {
    live.on = false;
    since = Date.now();
    if (state.live === live) state.live = null;
  });
}

async function listen(live, tags) {
  const r = await api("subscribe?" + tags.map((t) => "tag=" + enc(t)).join("&"), live.stop.signal);
  live.on = true;
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    text += value;
    let end;
    while ((end = text.indexOf("\n\n")) >= 0) {
      const lines = text.slice(0, end).split("\n");
      text = text.slice(end + 2);
      const field = (name) => lines.filter((l) => l.startsWith(name + ":")).map((l) => l.slice(name.length + 1).trim()).join("\n");
      if (field("event") === "reading") received(field("data"));
      else if (field("event") === "dropped") return;
    }
  }
}

// A reading event: the current value if it is the selected tag's and not late, and a mark
// that the trend has new readings, if they fall in its range.
function received(data) {
  const r = JSON.parse(data);
  const t = BigInt(data.match(/"t":(-?\d+)/)[1]); // exact, as `exact` reads times
  if (state.tag && r.tag === state.tag.tag && !r.late) showCurrent(isBad(r.q) ? null : r.v, r.q, t);
  const range = state.range;
  if (range && (range.live || (t >= range.from && t <= range.to))) state.dirty = true;
}

setInterval(() => {
  const on = !!(state.live && state.live.on);
  $("live").classList.toggle("on", on);
  ages();
  if (!state.tag || document.hidden || state.drag) return;
  if (!on) {
    if (Date.now() - since < REFRESH_MS) return;
    since = Date.now();
    loadCurrent().catch(fail);
    if (!state.live) subscribe();
  }
  const { live, from, to } = state.range;
  const pixel = (to - from) / BigInt(Math.max(1, $("chart").clientWidth));
  const due = on ? state.dirty || (live && nowUnit() - to > pixel) : !!live;
  if (!due || state.loading) return;
  state.dirty = false;
  if (live) {
    const now = nowUnit();
    state.range = { from: now - live, to: now, live };
    showInputs();
  }
  loadTrend().catch(fail);
}, 1000);

// --- The trend ------------------------------------------------------------------------------

const MARGIN = { left: 64, right: 12, top: 10, bottom: 24 };

// Whether a tag's values are names (a state tag's states, a string tag's text), drawn as
// bands rather than a line, and held until the next.
const named = (t) => t.codec === "state" || t.codec === "string";
const held = (t) => t.codec === "deadband" || named(t);

// The value in force at `t` as a point at `t`, or null if there is none. /interpolated gives
// it between two stored points; after the last one, with `current`, the current value is in
// force if it is no later than `t`.
async function valueAt(tag, t, current) {
  const at = await exact("interpolated?tag=" + enc(tag) + "&start=" + t + "&end=" + t + "&interval=1");
  const p = at.value[0];
  if (p.q !== null) return { t, v: p.v, q: p.q };
  if (!current) return null;
  try {
    const now = await exact("snapshot?bad=null&tag=" + enc(tag));
    return now.times[0] <= t ? { t, v: now.value.v, q: now.value.q } : null;
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) return null;
    throw e;
  }
}

// A trend tag's points over `range`, their times as numbers counted from its start: the
// value in force at the start, /plot's points (one interval per pixel: at most four points
// each) and the value at the right edge (or now): interpolated, or for a held tag the last
// value, held.
async function loadSeries(t, range, width) {
  const q = "tag=" + enc(t.tag) + "&start=" + range.from + "&end=" + range.to;
  const now = nowUnit();
  const edge = range.to < now ? range.to : now;
  const [plot, first, last] = await Promise.all([
    exact("plot?" + q + "&intervals=" + width + "&bad=null"),
    valueAt(t.tag, range.from, true),
    edge > range.from ? valueAt(t.tag, edge, held(t)) : null,
  ]);
  const pts = plot.value.map((p, i) => ({ t: plot.times[i], v: p.v, q: p.q }));
  if (first && (!pts.length || pts[0].t > range.from)) pts.unshift(first);
  if (last && pts.length && pts[pts.length - 1].t < edge) pts.push(last);
  return { tag: t, pts: pts.map((p) => ({ t: Number(p.t - range.from), v: p.v, q: p.q })) };
}

async function loadTrend() {
  const n = ++state.loads;
  const range = state.range;
  const width = Math.max(1, Math.round($("chart").clientWidth - MARGIN.left - MARGIN.right));
  state.loading = true;
  try {
    const [series, notes] = await Promise.all([
      Promise.all(state.trend.map((t) => loadSeries(t, range, width))),
      loadNotes(state.trend, range),
    ]);
    if (n !== state.loads) return;
    state.series = series;
    state.notes = notes;
    draw();
    showNotes();
    loadStats(range).catch(fail);
  } finally {
    if (n === state.loads) state.loading = false;
  }
}

// The selected tag's statistics over the range, from /stats: minimum, time-weighted average,
// maximum and the share of the time that is Good.
async function loadStats(range) {
  const tag = state.tag.tag;
  if (named(state.tag)) {
    // States and text have no averages.
    $("stats").replaceChildren();
    return;
  }
  const { value } = await exact("stats?tag=" + enc(tag) + "&start=" + range.from + "&end=" + range.to);
  if (state.tag.tag !== tag || state.range !== range) return;
  const s = Array.isArray(value) ? value[0] : value;
  const n = (v) => (v === null || v === undefined ? "–" : String(+v.toPrecision(6)));
  const items = [["Min", n(s.min)], ["Avg", n(s.time_average)], ["Max", n(s.max)]];
  if (s.percent_good !== null) items.push(["Good", +s.percent_good.toFixed(1) + "%"]);
  $("stats").replaceChildren(...items.map(([k, v]) => {
    const d = el("div");
    d.append(el("dt", k), el("dd", v));
    return d;
  }));
}

// Round numbers between lo and hi, about n of them.
function ticks(lo, hi, n) {
  const raw = (hi - lo) / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw);
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(+v.toPrecision(12));
  return out;
}

const SECOND = 1000, MINUTE = 60 * SECOND, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const TIME_STEPS = [
  1, 2, 5, 10, 20, 50, 100, 200, 500,
  SECOND, 2 * SECOND, 5 * SECOND, 10 * SECOND, 15 * SECOND, 30 * SECOND,
  MINUTE, 2 * MINUTE, 5 * MINUTE, 10 * MINUTE, 15 * MINUTE, 30 * MINUTE,
  HOUR, 2 * HOUR, 3 * HOUR, 6 * HOUR, 12 * HOUR,
  DAY, 2 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 90 * DAY, 365 * DAY,
];

// Time ticks on round local times, about one per `px` pixels of `width`, each as its offset
// from the range's start (in the directory's unit) and its label.
function timeTicks(width, px) {
  const { from, to } = state.range;
  const span = Number(to - from);
  const perMs = Number(UNITS[unit][0]) / Number(UNITS[unit][1]);
  const fromMs = msOf(from), toMs = msOf(to);
  const out = [];
  if ((toMs - fromMs) / (width / px) < 1 && perMs > 1) {
    // Below a millisecond (`us`, `ns`): steps of 1, 2, 5 × 10^k in the unit.
    const raw = span / (width / px);
    const p = 10 ** Math.floor(Math.log10(raw));
    const step = BigInt(Math.max(1, [1, 2, 5, 10].map((m) => m * p).find((s) => s >= raw)));
    const o = { second: "2-digit", fractionalSecondDigits: 3 }; // the minute is on the inputs
    for (let t = ((from + step - 1n) / step) * step; t <= to; t += step) {
      out.push({ off: Number(t - from), label: timeText(msOf(t), subMs(t), o) });
    }
    return out;
  }
  const step = TIME_STEPS.find((s) => (toMs - fromMs) / s <= width / px) || 365 * DAY;
  // Local midnight, so day and hour ticks fall on round local times.
  const offset = -new Date(fromMs).getTimezoneOffset() * MINUTE;
  for (let t = Math.ceil((fromMs + offset) / step) * step - offset; t <= toMs; t += step) {
    out.push({ off: (t - fromMs) * perMs, label: timeLabel(t, step, toMs - fromMs) });
  }
  return out;
}

function timeLabel(t, step, length) {
  const d = new Date(t);
  if (step >= DAY) return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const o = { hour: "2-digit", minute: "2-digit" };
  if (step < MINUTE) o.second = "2-digit";
  if (step < SECOND) o.fractionalSecondDigits = 3;
  if (length > DAY) Object.assign(o, { month: "2-digit", day: "2-digit" });
  return d.toLocaleString(undefined, o);
}

// A series' value at `off` as it is drawn: its point there, else straight between the points
// either side, or the one before held; with the quality of the stretch. Null where none is.
function valueOn(pts, off, hold) {
  let i = -1;
  while (i + 1 < pts.length && pts[i + 1].t <= off) i++;
  if (i < 0) return null;
  const a = pts[i], b = pts[i + 1];
  if (a.t === off || (hold && b)) return { v: isBad(a.q) ? null : a.v, q: a.q };
  if (!b) return null;
  const q = Math.max(a.q, b.q);
  if (isBad(q) || a.v === null || b.v === null) return { v: null, q };
  return { v: a.v + ((b.v - a.v) * (off - a.t)) / (b.t - a.t), q };
}

// A colour of its own for each state or text: a hue from the text, so a state keeps its colour
// across tags and reloads.
function bandColor(v) {
  let h = 0;
  for (const ch of String(v)) h = (h * 31 + ch.codePointAt(0)) >>> 0;
  return "hsl(" + (h % 360) + " 60% 55%)";
}

// Diagonal stripes in `c`, for Bad stretches.
function hatch(g, c) {
  const tile = document.createElement("canvas");
  tile.width = tile.height = 8;
  const t = tile.getContext("2d");
  t.strokeStyle = c;
  t.lineWidth = 1.5;
  t.beginPath();
  for (const d of [-8, 0, 8]) {
    t.moveTo(d, 8);
    t.lineTo(d + 8, 0);
  }
  t.stroke();
  return g.createPattern(tile, "repeat");
}

function draw() {
  const c = $("chart");
  const W = c.clientWidth, H = c.clientHeight, dpr = window.devicePixelRatio || 1;
  c.width = Math.round(W * dpr);
  c.height = Math.round(H * dpr);
  const g = c.getContext("2d");
  g.scale(dpr, dpr);
  const css = getComputedStyle(document.documentElement);
  const color = (name) => css.getPropertyValue(name).trim();
  const span = Number(state.range.to - state.range.from);
  const several = state.series.length > 1;
  const H0 = H - MARGIN.top - MARGIN.bottom;

  // State and string tags beside other tags take a strip at the bottom, a lane each, which
  // the others' values stay above; alone, they take the whole height.
  const lanes = state.series.filter(({ tag }) => named(tag)).length;
  const mixed = lanes > 0 && lanes < state.series.length;
  const laneH = mixed ? Math.min(28, H0 / (lanes + 1)) : H0 / Math.max(lanes, 1);
  const H1 = mixed ? H0 - lanes * laneH : H0;

  // Each series scaled to its own values; the axis is the one chosen in the legend.
  const scales = state.series.map(({ tag, pts }) => {
    const values = named(tag) ? [] : pts.filter((p) => p.v !== null).map((p) => p.v);
    let lo = values.length ? Math.min(...values) : 0;
    let hi = values.length ? Math.max(...values) : 1;
    if (lo === hi) {
      const d = Math.abs(lo) * 0.05 || 1;
      lo -= d;
      hi += d;
    }
    const pad = (hi - lo) * 0.05;
    lo -= pad;
    hi += pad;
    return { lo, hi, y: (v) => MARGIN.top + ((hi - v) / (hi - lo)) * H1 };
  });

  // The value axis' labels, and a left margin wide enough for them.
  g.font = "12px system-ui, sans-serif";
  let a = state.series.findIndex((s) => s.tag.tag === state.axis && !named(s.tag));
  if (a < 0) a = state.series.findIndex((s) => !named(s.tag));
  const labels = a >= 0 ? ticks(scales[a].lo, scales[a].hi, Math.max(2, H1 / 50)) : [];
  a = Math.max(0, a);
  MARGIN.left = Math.max(64, ...labels.map((v) => g.measureText(String(v)).width + 12));
  const { left, right, top, bottom } = MARGIN;
  const pw = W - left - right, ph = H - top - bottom;
  const x = (off) => left + (off / span) * pw;

  // Grid and labels.
  g.strokeStyle = color("--grid");
  g.lineWidth = 1;
  if (labels.length) {
    const { y } = scales[a];
    g.fillStyle = color(several ? "--s" + a : "--muted");
    g.textAlign = "right";
    g.textBaseline = "middle";
    for (const v of labels) {
      g.beginPath();
      g.moveTo(left, Math.round(y(v)) + 0.5);
      g.lineTo(left + pw, Math.round(y(v)) + 0.5);
      g.stroke();
      g.fillText(String(v), left - 6, y(v));
    }
  }
  g.fillStyle = color("--muted");
  g.textAlign = "center";
  g.textBaseline = "top";
  for (const { off, label } of timeTicks(pw, 110)) {
    g.beginPath();
    g.moveTo(Math.round(x(off)) + 0.5, top);
    g.lineTo(Math.round(x(off)) + 0.5, top + ph);
    g.stroke();
    g.fillText(label, x(off), top + ph + 6);
  }

  g.save();
  g.beginPath();
  g.rect(left, top, pw, ph);
  g.clip();

  // Bad stretches, hatched: from a Bad point to the next point (or now).
  const now = Number(nowUnit() - state.range.from);
  g.fillStyle = hatch(g, color("--bad"));
  g.globalAlpha = several ? 0.5 : 0.8;
  for (const { pts } of state.series) {
    for (let i = 0; i < pts.length; i++) {
      if (!isBad(pts[i].q)) continue;
      const end = i + 1 < pts.length ? pts[i + 1].t : Math.min(span, now);
      const x0 = x(pts[i].t);
      g.fillRect(x0, top, Math.max(x(end) - x0, 2), ph);
    }
  }
  g.globalAlpha = 1;

  // Notes: a shaded stretch, or a line with a flag at an instant.
  g.fillStyle = g.strokeStyle = color("--note");
  for (const n of state.notes) {
    const x0 = x(n.from);
    if (n.instant) {
      g.fillRect(Math.round(x0) - 0.5, top, 1, ph);
      g.beginPath();
      g.moveTo(x0, top);
      g.lineTo(x0 + 9, top + 4.5);
      g.lineTo(x0, top + 9);
      g.fill();
      continue;
    }
    const w = Math.max(x(Math.min(n.to, span)) - x0, 2);
    g.globalAlpha = 0.13;
    g.fillRect(x0, top, w, ph);
    g.globalAlpha = 1;
    g.fillRect(x0, top, w, 3);
  }

  // State and string tags as bands: a span per value, coloured by the value, in a lane of
  // their own, its text where it fits.
  let lane = 0;
  g.font = "11px system-ui, sans-serif";
  g.textAlign = "left";
  g.textBaseline = "middle";
  for (const { tag, pts } of state.series) {
    if (!named(tag)) continue;
    const y0 = top + ph - (lane + 1) * laneH;
    lane++;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i];
      if (isBad(p.q) || p.v === null) continue;
      const end = i + 1 < pts.length ? pts[i + 1].t : Math.min(span, now);
      const x0 = x(p.t), w = Math.max(x(end) - x0, 1);
      g.fillStyle = bandColor(p.v);
      g.globalAlpha = severity(p.q) === "good" ? 0.55 : 0.3;
      g.fillRect(x0, y0 + 1, w, laneH - 2);
      g.globalAlpha = 1;
      const label = String(p.v);
      if (g.measureText(label).width + 8 < w) {
        g.fillStyle = color("--fg");
        g.fillText(label, x0 + 4, y0 + laneH / 2);
      }
    }
  }

  // One tag: a fill under its line where it is drawn, fading down.
  if (!several && state.series.length && !named(state.series[0].tag)) {
    const { tag, pts } = state.series[0];
    const y = scales[0].y;
    const hold = held(tag);
    // Our colours are #rrggbb, so an alpha can be appended.
    const fade = g.createLinearGradient(0, top, 0, top + ph);
    fade.addColorStop(0, color("--s0") + "38");
    fade.addColorStop(1, color("--s0") + "00");
    g.fillStyle = fade;
    g.beginPath();
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = pts[i], b = pts[i + 1];
      if (isBad(a.q) || isBad(b.q)) continue;
      g.moveTo(x(a.t), top + ph);
      g.lineTo(x(a.t), y(a.v));
      g.lineTo(x(b.t), y(hold ? a.v : b.v));
      g.lineTo(x(b.t), top + ph);
      g.closePath();
    }
    g.fill();
  }

  // Lines, as each tag is read: straight between points, or each value held (deadband).
  // A stretch takes the worse quality of its two ends (a held one its first): dashed if
  // Uncertain, none if Bad.
  state.series.forEach(({ tag, pts }, s) => {
    if (named(tag)) return;
    const y = scales[s].y;
    const hold = held(tag);
    g.strokeStyle = g.fillStyle = color("--s" + s);
    g.lineWidth = 1.5;
    for (const kind of ["good", "uncertain"]) {
      g.setLineDash(kind === "good" ? [] : [5, 4]);
      g.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const a = pts[i], b = pts[i + 1];
        const joined = (p, n) => n && !isBad(p.q) && !isBad(n.q);
        if (!joined(a, b)) {
          // A point joined to neither neighbour is drawn as a dot.
          if (!isBad(a.q) && !(i > 0 && joined(pts[i - 1], a)) && severity(a.q) === kind) {
            g.moveTo(x(a.t) + 2, y(a.v));
            g.arc(x(a.t), y(a.v), 2, 0, 2 * Math.PI);
          }
          continue;
        }
        const q = hold ? a.q : Math.max(a.q, b.q);
        if (severity(q) !== kind) continue;
        g.moveTo(x(a.t), y(a.v));
        if (hold) {
          g.lineTo(x(b.t), y(a.v));
          g.lineTo(x(b.t), y(b.v));
        } else {
          g.lineTo(x(b.t), y(b.v));
        }
      }
      g.stroke();
    }
    g.setLineDash([]);
  });

  if (!state.series.some(({ pts }) => pts.length)) {
    g.fillStyle = color("--muted");
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("No values in this range", left + pw / 2, top + ph / 2);
  }

  // The stretch being dragged across.
  if (state.drag && state.drag.x1 !== undefined) {
    g.fillStyle = color("--s0");
    g.globalAlpha = 0.15;
    const a = Math.min(state.drag.x0, state.drag.x1), b = Math.max(state.drag.x0, state.drag.x1);
    g.fillRect(a, top, b - a, ph);
    g.globalAlpha = 1;
  }

  // The time under the cursor, and each tag's value there.
  const readout = $("readout");
  readout.replaceChildren();
  if (state.hover !== null && !state.drag) {
    const off = Math.round(((state.hover - left) / pw) * span);
    g.strokeStyle = color("--muted");
    g.beginPath();
    g.moveTo(Math.round(x(off)) + 0.5, top);
    g.lineTo(Math.round(x(off)) + 0.5, top + ph);
    g.stroke();
    readout.append(el("span", fullTime(state.range.from + BigInt(off)), "time"));
    state.series.forEach(({ tag: t, pts }, s) => {
      const at = valueOn(pts, off, held(t));
      const item = el("span", undefined, "key");
      if (several) item.append(el("i", undefined, "s" + s), t.tag + ": ");
      if (!at) {
        item.append("no value");
      } else {
        const sev = severity(at.q);
        const shown = named(t) ? String(at.v) : +at.v.toPrecision(12) + (t.unit ? " " + t.unit : "");
        const value = at.v === null ? "no value" : shown;
        item.append(el("span", value, "value " + sev), " ", el("span", qualityText(at.q), sev));
        if (at.v !== null && !named(t)) {
          g.fillStyle = color("--s" + s);
          g.beginPath();
          g.arc(x(off), scales[s].y(at.v), 3.5, 0, 2 * Math.PI);
          g.fill();
        }
      }
      readout.append(item);
    });
    // The notes there: those lasting then, and those at an instant within a few pixels.
    for (const n of state.notes) {
      const near = n.instant ? 6 : 1;
      if (x(n.from) - near <= state.hover && state.hover <= x(n.to) + near) {
        readout.append(el("span", n.text, "note-text"));
      }
    }
  }
  g.restore();
}

// Drag to zoom: the stretch dragged across becomes the range. Hovering (or a tap) shows the
// values under the cursor.
const chart = $("chart");
const chartX = (e) => {
  const r = chart.getBoundingClientRect();
  return Math.min(Math.max(e.clientX - r.left, MARGIN.left), r.width - MARGIN.right);
};
chart.onpointerdown = (e) => {
  if (!state.tag) return;
  chart.setPointerCapture(e.pointerId);
  state.drag = { x0: chartX(e) };
};
chart.onpointermove = (e) => {
  if (!state.tag) return;
  if (state.drag) state.drag.x1 = chartX(e);
  else if (e.pointerType === "mouse") state.hover = chartX(e);
  else return;
  draw();
};
chart.onpointerleave = (e) => {
  if (e.pointerType !== "mouse" || state.drag || state.hover === null) return;
  state.hover = null;
  draw();
};
chart.onpointerup = chart.onpointercancel = (e) => {
  const d = state.drag;
  state.drag = null;
  if (!d) return;
  if (d.x1 === undefined || Math.abs(d.x1 - d.x0) < 5 || e.type === "pointercancel") {
    if (e.type === "pointerup") state.hover = chartX(e); // a tap shows the values there
    draw();
    return;
  }
  const pw = chart.clientWidth - MARGIN.left - MARGIN.right;
  const { from, to } = state.range;
  const span = Number(to - from);
  const t = (px) => from + BigInt(Math.round(((px - MARGIN.left) / pw) * span));
  let a = t(Math.min(d.x0, d.x1)), b = t(Math.max(d.x0, d.x1));
  if (b <= a) b = a + 1n; // the narrowest range: one step of the unit
  setRange({ from: a, to: b, live: null });
};

// The theme: System (the default) follows the system's setting, also when it changes while the
// page is open; the choice is kept in this browser. index.html applies it before the first paint.
const THEME_KEY = "vajradb-theme";
const systemDark = matchMedia("(prefers-color-scheme: dark)");
function applyTheme() {
  const choice = $("theme").value;
  const dark = choice === "dark" || (choice === "system" && systemDark.matches);
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  if (state.tag) draw();
}
try {
  $("theme").value = localStorage.getItem(THEME_KEY) || "system";
} catch {}
if (!$("theme").value) $("theme").value = "system";
$("theme").onchange = () => {
  try {
    localStorage.setItem(THEME_KEY, $("theme").value);
  } catch {}
  applyTheme();
};
systemDark.addEventListener("change", applyTheme);
applyTheme();

let resizeTimer;
window.onresize = () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => state.tag && draw(), 100);
};

// --- Recorded values ------------------------------------------------------------------------

const PAGE = 200;

// A page of /recorded: the points, each with its exact time `t`, and `next`, exact too. With
// `bad`, a Bad point's value as `bad=` says: `null`, or `stored` (what an import reads).
async function recordedPage(start, limit, bad) {
  const q = "tag=" + enc(state.tag.tag) + "&start=" + start + "&end=" + state.range.to;
  const page = await exact("recorded?" + q + "&limit=" + limit + "&bad=" + bad);
  page.value.points.forEach((p, i) => (p.t = page.times[i]));
  return { points: page.value.points, next: page.next };
}

async function loadRecorded(first) {
  const tag = state.tag.tag;
  const shown = state.shown;
  const body = $("recorded").tBodies[0];
  const start = first ? state.range.from : state.next;
  const page = await recordedPage(start, PAGE, "null");
  if (state.tag.tag !== tag || state.shown !== shown) return;
  if (first) body.replaceChildren();
  for (const p of page.points) {
    const s = severity(p.q);
    const tr = el("tr", undefined, s === "good" ? "" : s);
    tr.append(
      el("td", fullTime(p.t)),
      el("td", p.t.toString(), "num"),
      el("td", p.v === null ? "" : String(p.v), "num"),
      el("td", qualityText(p.q)),
    );
    body.append(tr);
  }
  if (first && !page.points.length) {
    const tr = el("tr");
    const td = el("td", "No values in this range.");
    td.colSpan = 4;
    tr.append(td);
    body.append(tr);
  }
  state.next = page.next;
  $("more").hidden = page.next === null;
}

$("more").onclick = () => loadRecorded(false).catch(fail);

// The selected tag's whole range as CSV, as `vajradb-cli export` writes it (so
// `vajradb-cli import` reads it back): tag, t in the directory's unit, value, quality.
// A value as a CSV field: a number as it is, text quoted where it must be.
function csvValue(v) {
  if (typeof v !== "string") return String(v);
  return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}

$("csv").onclick = async () => {
  const tag = state.tag.tag;
  const quoted = /[",\r\n]/.test(tag) ? '"' + tag.replace(/"/g, '""') + '"' : tag;
  const lines = ["tag,t_" + unit + ",value,quality\n"];
  let start = state.range.from;
  $("csv").disabled = true;
  try {
    while (start !== null) {
      say("Downloading… " + (lines.length - 1) + " values");
      const page = await recordedPage(start, 100000, "stored");
      for (const p of page.points) lines.push(quoted + "," + p.t + "," + csvValue(p.v) + "," + p.q + "\n");
      start = page.next;
    }
    const a = el("a");
    a.href = URL.createObjectURL(new Blob(lines, { type: "text/csv" }));
    a.download = tag.replace(/[^\w.-]+/g, "_") + ".csv";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    say("Downloaded " + (lines.length - 1) + " values.");
  } catch (e) {
    fail(e);
  } finally {
    $("csv").disabled = false;
  }
};

// What a link names: its tags, if the catalog has them, the first selected, and its range
// (see `link`), its folders opened in the tree, and with `search=` text typed in the search box.
// A link from before, `#plant%2Farea1%2FTI-101`, names one tag.
async function openLinked() {
  const hash = location.hash.slice(1);
  const p = new URLSearchParams(hash.includes("=") ? hash : "tag=" + hash);
  const trend = [];
  for (const name of p.getAll("tag").slice(0, MAX_TREND)) {
    // In its folder only: a name with spaces is searched by its words, which many tags may have.
    const folder = name.slice(0, name.lastIndexOf("/") + 1);
    const found = await (await api("tags?limit=10000&search=" + enc(name) + "&path=" + enc(folder))).json();
    const t = found.tags.find((t) => t.tag === name);
    if (t) trend.push(t);
    else say("No tag " + name, true);
  }
  if (p.get("search")) {
    $("search").value = p.get("search");
    await search();
  }
  if (!trend.length) return;
  await reveal(trend[0].tag);
  const whole = (k) => (/^-?\d+$/.test(p.get(k) || "") ? BigInt(p.get(k)) : null);
  const [from, to, last] = [whole("from"), whole("to"), whole("last")];
  if (last > 0n) {
    const now = nowUnit();
    state.range = { from: now - last, to: now, live: last };
  } else if (from !== null && to !== null && to > from) {
    state.range = { from, to, live: null };
  }
  selectTag(trend[0], trend);
}

// A link pasted into the address bar of an open page.
window.onhashchange = () => openLinked().catch(fail);

// --- Readings entered by hand -----------------------------------------------------------------

// The tags the token may write: those starting with this prefix ("" for every tag), or none
// (null) for a read token or a read-only server. `GET /server` says, for the token asking.
let writes = null;
const mayWrite = (t) => writes !== null && t.tag.startsWith(writes);
let noteOn = []; // more prefixes, under which it may write notes only
const mayNote = (t) => mayWrite(t) || (writes !== null && noteOn.some((p) => t.tag.startsWith(p)));
let deletes = false; // whether it may delete every note: an admin token
let myName = null; // the token's name, the author of the notes it wrote and so may delete

// What the server's license allows, on pointing at the server's name; and a warning when it is
// near its tag limit (90%), expiring, expired, not for this release or not usable. Nothing
// from an older server that does not say.
function showLicense(l) {
  if (!l) return;
  const n = (x) => Number(x).toLocaleString();
  const released = l.released ? ` (${l.released})` : "";
  $("server").title = `Licensed to ${l.licensee} (${l.edition}): ${n(l.tags)} tags. ` + (!l.updates ? "It covers every release."
    : `It covers releases built until ${l.updates}, ${l.covered ? "this one included" : "not this one"}${released}.`);
  const said = {
    expiring: `The server's license expires after ${l.expires}.`,
    expired: `The server's license expired after ${l.expires}.`,
    uncovered: `The server's license covers releases built until ${l.updates}, not this one${released}: it runs as the free edition, ${n(l.tags)} tags.`,
    invalid: `The server's license file could not be used: it runs as the free edition, ${n(l.tags)} tags.`,
  }[l.state];
  const full = l.in_use >= 0.9 * l.tags ? `${n(l.in_use)} of the ${n(l.tags)} tags its license allows are defined.` : "";
  const text = [said, full].filter(Boolean).join(" ");
  $("license").textContent = text;
  $("license").hidden = !text;
}

function offerEntry() {
  $("enter").hidden = !(state.tag && mayWrite(state.tag));
  $("note-add").hidden = !(state.tag && mayNote(state.tag));
}

const QUALITIES = [["Good", 0], ["Uncertain", 0x40000000], ["Bad", 0x80000000]];
let stateSets = null; // `GET /states`, read when a state tag is first entered

// A row for one reading of `t`: its value (a number, a state of its set or a string), its
// time and its quality.
async function addEntry(t) {
  let value;
  if (t.codec === "state") {
    stateSets = stateSets || api("states").then((r) => r.json());
    const set = (await stateSets).find((s) => s.set === t.states);
    value = el("select");
    value.append(el("option", "", undefined));
    for (const name of Object.keys(set ? set.states : {})) value.append(el("option", name));
  } else {
    value = el("input");
    if (t.codec === "string") value.type = "text";
    else {
      value.type = "number";
      value.step = "any";
    }
  }
  value.required = true;
  value.className = "value";
  const time = el("input", undefined, "time");
  time.placeholder = "now";
  time.size = 22;
  time.spellcheck = false;
  const quality = el("select", undefined, "quality");
  for (const [name, q] of QUALITIES) {
    const o = el("option", name);
    o.value = q;
    quality.append(o);
  }
  quality.onchange = () => (value.required = !isBad(Number(quality.value)));
  const remove = el("button", "×");
  remove.type = "button";
  remove.title = "Take this row off";
  remove.setAttribute("aria-label", remove.title);
  const li = el("li");
  li.tag = t;
  remove.onclick = () => {
    li.remove();
    $("entry").hidden = !$("entries").children.length;
  };
  const label = (text, input) => {
    const l = el("label", text);
    l.append(input);
    return l;
  };
  li.append(el("span", t.tag, "name"), label("Value", value), label("Time", time), label("Quality", quality), remove);
  if (t.unit) value.after(el("span", t.unit, "unit"));
  $("entries").append(li);
  $("entry").hidden = false;
  value.focus();
}

$("enter").onclick = () => addEntry(state.tag).catch(fail);
$("entry-clear").onclick = () => {
  $("entries").replaceChildren();
  $("entry").hidden = true;
};

// Saves every row in one `POST /readings`, as any client writes: the server takes all of them
// or none, and its refusal is shown as it gives it. Each time is written out exact, since a
// JavaScript number cannot hold every time in nanoseconds.
$("entry").onsubmit = async (e) => {
  e.preventDefault();
  const rows = [...$("entries").children];
  try {
    const now = nowUnit();
    const body = rows.map((li) => {
      const t = li.querySelector(".time").value.trim();
      const q = Number(li.querySelector(".quality").value);
      const input = li.querySelector(".value").value;
      let v = li.tag.codec === "state" || li.tag.codec === "string" ? input : Number(input);
      if (input === "" && li.tag.codec !== "string" && isBad(q)) v = li.tag.codec === "state" ? "" : 0;
      return '{"t":' + (t ? parseTime(t) : now) + "," + JSON.stringify({ tag: li.tag.tag, v, q }).slice(1);
    });
    await api("readings", undefined, "[" + body.join(",") + "]");
    $("entry-clear").onclick();
    const tags = rows.map((li) => li.tag.tag);
    if (state.tag && state.trend.some((t) => tags.includes(t.tag))) {
      if (state.range.live) state.range = liveRange(msOf(state.range.live));
      show();
    }
    say("Saved " + rows.length + (rows.length === 1 ? " reading." : " readings."));
  } catch (err) {
    fail(err);
  }
};

// --- Notes on the trend -----------------------------------------------------------------------

// The notes (events of type `note`) on any of `trend`'s tags over `range`, the last first, their
// times counted from its start as a series' are: `to` is the end of the trend for one still open.
// None from an older server, which has no events.
const MAX_NOTES = 1000;
async function loadNotes(trend, range) {
  const found = new Map();
  try {
    await Promise.all(trend.map(async (t) => {
      const q = "type=note&tag=" + enc(t.tag) + "&from=" + range.from + "&to=" + range.to;
      const text = await (await api("events?" + q + "&limit=" + MAX_NOTES)).text();
      // Times as text, exact: a JavaScript number cannot hold every one in nanoseconds.
      const exactly = text.replace(/"(start|end)":(-?\d+)/g, '"$1":"$2"');
      for (const e of JSON.parse(exactly).events) {
        // A path it is on, every tag under it, is shown and checked as a tag is.
        // Of very many tags the server says only how many.
        const many = e.tag_count ? [e.tag_count + " tags"] : [];
        e.tags = e.tags.concat(many.concat(e.prefixes || []).map((p) => ({ tag: p })));
        found.set(e.id, e);
      }
    }));
  } catch (e) {
    if (!(e instanceof HttpError && e.status === 404)) fail(e);
  }
  await Promise.all([...found.values()].map(async (e) => (e.mine = await wrote(e))));
  const off = (t) => Number(BigInt(t) - range.from);
  return [...found.values()].map((e) => ({
    id: e.id, start: e.start, end: e.end, instant: e.start === e.end, version: e.version,
    author: e.author, mine: e.mine, tags: e.tags, text: String((e.properties || {}).text ?? ""),
    from: off(e.start), to: e.end === null ? Number(range.to - range.from) : off(e.end),
  })).sort((a, b) => b.from - a.from || b.id - a.id);
}

// Whether the token wrote note `e`. Whoever edited it last is its author now, so an edited one's
// first version tells; asked for only where the answer decides whether to offer Delete.
async function wrote(e) {
  if (deletes || !myName || !e.tags.every(mayNote)) return false;
  if (e.version === 1) return e.author === myName;
  try {
    const { versions } = await (await api("events/" + e.id + "?versions=true")).json();
    return versions[0].author === myName && versions.every((v) => v.type === "note");
  } catch {
    return false; // purged meanwhile, say: not offered
  }
}

// The notes in the range, listed under the trend: with Edit where the token may write notes on
// every tag and path the note is on, and there Delete for an admin one or the one that wrote it.
function showNotes() {
  const list = $("notes");
  list.hidden = !state.notes.length;
  list.replaceChildren(...state.notes.map((n) => {
    const li = el("li");
    const until = n.instant ? "" : " – " + (n.end === null ? "still open" : fullTime(n.end));
    li.append(el("span", fullTime(n.start) + until, "when"));
    const by = [n.author, n.version > 1 ? "edited" : ""].filter(Boolean).join(", ");
    if (by) li.append(el("span", by, "by"));
    if (state.trend.length > 1 || n.tags.length > 1) {
      li.append(el("span", n.tags.map((t) => t.tag).join(", "), "by"));
    }
    const button = (text, act) => {
      const b = el("button", text);
      b.type = "button";
      b.onclick = act;
      li.append(b);
    };
    if (n.tags.every(mayNote)) {
      button("Edit", () => openNote(n));
      if (deletes || n.mine) button("Delete", () => deleteNote(n));
    }
    li.append(el("span", n.text, "text"));
    return li;
  }));
}

let editing = null; // the note in the form, null for a new one

// Opens the form on note `n`, or on a new one: over the range shown if it is a fixed one (so a
// stretch dragged across is what the note is about), else at this moment.
function openNote(n) {
  editing = n || null;
  const { from, to, live } = state.range;
  $("note-start").value = inputTime(n ? n.start : live ? nowUnit() : from);
  const end = n ? (n.instant ? null : n.end) : live ? null : to;
  $("note-end").value = end === null ? "" : inputTime(end);
  $("note-text").value = n ? n.text : "";
  $("note-tags").replaceChildren(...(n ? [] : state.trend.filter(mayNote)).map((t) => {
    const box = el("input");
    box.type = "checkbox";
    box.value = t.tag;
    box.checked = t.tag === state.tag.tag;
    const label = el("label");
    label.append(box, " " + t.tag);
    return label;
  }));
  $("note-form").hidden = false;
  $("note-text").focus();
}

$("note-add").onclick = () => openNote(null);
$("note-cancel").onclick = () => ($("note-form").hidden = true);

// Shows the trend again after a change to its notes, a range that ends now moved on to it.
async function notesChanged(said) {
  if (state.range.live) state.range = liveRange(msOf(state.range.live));
  showInputs();
  await loadTrend();
  say(said);
}

// Saves the form in one `POST /events`: a new note, or a new version of the one edited, which
// keeps what is not in the form. Without To it is at an instant, but one still open stays open.
$("note-form").onsubmit = async (e) => {
  e.preventDefault();
  try {
    const start = parseTime($("note-start").value);
    const to = $("note-end").value.trim();
    const open = editing && editing.end === null;
    const end = to ? parseTime(to) : open ? null : start;
    const rest = { properties: { text: $("note-text").value } };
    if (editing) rest.id = editing.id;
    else {
      rest.type = "note";
      rest.tags = [...$("note-tags").querySelectorAll("input:checked")].map((b) => b.value);
      if (!rest.tags.length) throw new Error("Choose at least one tag for the note.");
    }
    const body = '[{"start":' + start + ',"end":' + end + "," + JSON.stringify(rest).slice(1) + "]";
    await api("events", undefined, body);
    $("note-form").hidden = true;
    await notesChanged("Note saved.");
  } catch (err) {
    fail(err);
  }
};

async function deleteNote(n) {
  if (!confirm("Delete this note?\n\n" + n.text)) return;
  try {
    await api("events/" + n.id, undefined, undefined, "DELETE");
    if (editing === n) $("note-form").hidden = true;
    await notesChanged("Note deleted.");
  } catch (err) {
    fail(err);
  }
}

// --- Start ----------------------------------------------------------------------------------

async function start() {
  say("");
  try {
    // Any GET /tags carries the unit; this one asks for a single tag.
    const r = await api("tags?limit=1");
    unit = r.headers.get("vajradb-time-unit") || "ms";
    // What the token may write; an older server that does not say is offered no entry.
    const s = await api("server").then((r) => r.json()).catch(() => ({}));
    writes = s.role && s.role !== "read" && !s.read_only ? s.prefix || "" : null;
    noteOn = s.note_prefixes || [];
    deletes = writes !== null && s.role === "admin";
    myName = s.token_name || null;
    showLicense(s.license);
    offerEntry();
    await loadTree($("tree"), "");
    if ($("search").value.trim()) await search();
    if (state.tag) show();
    else if (location.hash.length > 1) await openLinked();
  } catch (e) {
    fail(e);
  }
}

start();
