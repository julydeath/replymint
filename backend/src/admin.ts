/**
 * The founder dashboard (P2): one self-contained page served at /admin?key=…
 * (ADMIN_KEY env). Aggregates only — it renders counts the API computes;
 * no message content exists anywhere in the pipeline it reads from.
 */
export const ADMIN_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ReplyMint — Admin</title>
<style>
  :root {
    color-scheme: dark;
    --bg:#07090C; --panel:#10151B; --panel2:#141B22; --stroke:rgba(255,255,255,.08);
    --mint:#2BE6A0; --mint-deep:#10B981; --ink:#F2F5F7; --dim:#9AA6B2; --faint:#5D6873;
  }
  * { box-sizing:border-box; margin:0; }
  body { background:var(--bg); color:var(--ink); font:14px/1.5 -apple-system,"Segoe UI",Inter,sans-serif; padding:28px; }
  h1 { font-size:18px; letter-spacing:-.01em; margin-bottom:2px; }
  h1 .mint { color:var(--mint); }
  #sub { color:var(--faint); font-size:12px; margin-bottom:22px; }
  .grid { display:grid; gap:14px; grid-template-columns:repeat(auto-fit,minmax(220px,1fr)); margin-bottom:14px; }
  .card { background:linear-gradient(170deg,var(--panel2),var(--panel)); border:1px solid var(--stroke); border-radius:18px; padding:18px; }
  .kpi .v { font-size:28px; font-weight:700; letter-spacing:-.02em; }
  .kpi .l { color:var(--dim); font-size:12px; margin-top:2px; }
  .eyebrow { font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.12em; color:var(--faint); margin-bottom:12px; }
  .bars { display:flex; align-items:flex-end; gap:4px; height:110px; }
  .bars .b { flex:1; background:linear-gradient(180deg,var(--mint),var(--mint-deep)); border-radius:4px 4px 0 0; min-height:2px; position:relative; }
  .bars .b span { position:absolute; bottom:-18px; left:50%; transform:translateX(-50%); font-size:9px; color:var(--faint); }
  .bars .b i { position:absolute; top:-16px; left:50%; transform:translateX(-50%); font-size:10px; font-style:normal; color:var(--dim); }
  .rows .r { display:flex; align-items:center; gap:10px; margin-bottom:7px; font-size:12.5px; }
  .rows .k { width:130px; color:var(--dim); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  .rows .bar { flex:1; height:8px; background:#0B0F13; border-radius:99px; overflow:hidden; }
  .rows .bar i { display:block; height:100%; background:linear-gradient(90deg,var(--mint),var(--mint-deep)); border-radius:99px; }
  .rows .n { width:44px; text-align:right; color:var(--ink); font-weight:600; font-size:12px; }
  table { width:100%; border-collapse:collapse; font-size:12.5px; }
  th { text-align:left; color:var(--faint); font-weight:600; font-size:11px; text-transform:uppercase; letter-spacing:.08em; padding:6px 8px; border-bottom:1px solid var(--stroke); }
  td { padding:7px 8px; border-bottom:1px solid rgba(255,255,255,.04); color:var(--dim); }
  td:first-child { color:var(--ink); }
  .chip { font-size:10.5px; font-weight:600; padding:2px 8px; border-radius:99px; background:rgba(43,230,160,.12); color:var(--mint); }
  .chip.off { background:#0B0F13; color:var(--faint); }
  #err { color:#FF6B6B; margin:14px 0; }
  .two { display:grid; gap:14px; grid-template-columns:repeat(auto-fit,minmax(300px,1fr)); margin-bottom:14px; }
</style>
</head>
<body>
<h1>Reply<span class="mint">Mint</span> — pilot dashboard</h1>
<div id="sub">auto-refreshes every 60s</div>
<div id="err"></div>
<div class="grid" id="kpis"></div>
<div class="card" style="margin-bottom:14px; padding-bottom:34px">
  <div class="eyebrow">Drafts per day (14d)</div>
  <div class="bars" id="daily"></div>
</div>
<div class="two">
  <div class="card"><div class="eyebrow">Outcomes (14d)</div><div class="rows" id="outcomes"></div></div>
  <div class="card"><div class="eyebrow">Modes (14d)</div><div class="rows" id="modes"></div></div>
  <div class="card"><div class="eyebrow">Apps (14d)</div><div class="rows" id="apps"></div></div>
</div>
<div class="card">
  <div class="eyebrow">Users</div>
  <table id="users"><thead><tr>
    <th>Email</th><th>Role</th><th>Style</th><th>Plan</th><th>Today</th><th>7 days</th><th>Last seen</th>
  </tr></thead><tbody></tbody></table>
</div>
<script>
const KEY = new URLSearchParams(location.search).get("key") || "";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
function rows(el, items) {
  const max = Math.max(1, ...items.map((i) => i.count));
  el.innerHTML = items.map((i) =>
    '<div class="r"><div class="k" title="' + esc(i.key) + '">' + esc(i.key) + '</div>' +
    '<div class="bar"><i style="width:' + (100 * i.count / max) + '%"></i></div>' +
    '<div class="n">' + i.count + "</div></div>"
  ).join("") || '<div style="color:var(--faint);font-size:12px">no events yet</div>';
}
async function load() {
  try {
    const res = await fetch("/admin/api/stats?days=14&key=" + encodeURIComponent(KEY));
    if (!res.ok) throw new Error("stats " + res.status);
    const s = await res.json();
    $("err").textContent = "";

    const today = s.daily[s.daily.length - 1];
    const ins = s.breakdowns.outcomes.filter((o) => o.key.startsWith("inserted")).reduce((a, o) => a + o.count, 0);
    const all = s.breakdowns.outcomes.reduce((a, o) => a + o.count, 0);
    const kpis = [
      [today ? today.activeUsers : 0, "active users today"],
      [today ? today.drafts : 0, "drafts today"],
      [all ? Math.round(100 * ins / all) + "%" : "–", "insert success (14d)"],
      [s.breakdowns.avgLatencyMs != null ? (s.breakdowns.avgLatencyMs / 1000).toFixed(1) + "s" : "–", "avg draft→insert latency"],
    ];
    $("kpis").innerHTML = kpis.map(([v, l]) =>
      '<div class="card kpi"><div class="v">' + v + '</div><div class="l">' + l + "</div></div>").join("");

    const max = Math.max(1, ...s.daily.map((d) => d.drafts));
    $("daily").innerHTML = s.daily.map((d) =>
      '<div class="b" style="height:' + (100 * d.drafts / max) + '%"><i>' + d.drafts + "</i><span>" + d.day.slice(5) + "</span></div>"
    ).join("") || '<div style="color:var(--faint);font-size:12px">no usage yet</div>';

    rows($("outcomes"), s.breakdowns.outcomes);
    rows($("modes"), s.breakdowns.modes);
    rows($("apps"), s.breakdowns.apps);

    document.querySelector("#users tbody").innerHTML = s.users.map((u) =>
      "<tr><td>" + esc(u.email) + "</td><td>" + esc(u.role || "–") + "</td>" +
      '<td><span class="chip' + (u.hasStyle ? "" : " off") + '">' + (u.hasStyle ? "learned" : "none") + "</span></td>" +
      "<td>" + esc(u.plan) + "</td><td>" + u.today + "</td><td>" + u.week + "</td><td>" + esc(u.lastSeen || "–") + "</td></tr>"
    ).join("");
  } catch (e) {
    $("err").textContent = "failed to load: " + e;
  }
}
load();
setInterval(load, 60_000);
</script>
</body>
</html>`;
