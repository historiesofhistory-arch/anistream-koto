/**
 * /test/abyss — abyssplayer.com sandbox / ad-skip LAB page.
 *
 * abyssplayer.com runs a JWPlayer whose ads are click-popunders GATED ON
 * window.open returning a live window (open.closed checked 50 ms later);
 * after two failed attempts the player KILLS itself with the
 * "(AdBlock/Sandbox), ads are not being displayed…" message — that's the
 * error the user hit with the plain sandbox.
 *
 * The fix is the /abyss relay (api-server/src/app.ts): the page HTML is
 * fetched server-side and served from OUR origin with a shim that replaces
 * window.open with a fake returning a never-closed dummy window. The ad
 * check passes, jwplayer().play() fires — and no real popup ever opens.
 * Variant A below is that recipe; the sandbox stays on as a second line of
 * defense. The video itself decrypts client-side and streams from
 * storage.googleapis.com directly — zero video bytes proxied.
 */
export const abyssTestHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>Abyss Lab — sandbox ad-skip test</title>
<style>
  :root {
    --bg: #0b0b0d; --card: #141417; --card2: #1b1b20; --line: #2a2a31;
    --text: #f2f2f5; --dim: #9a9aa5; --acc: #e11d48; --ok: #10b981; --warn: #f59e0b; --err: #ef4444;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 14px; padding-bottom: 40px; }
  .wrap { max-width: 900px; margin: 0 auto; }
  header { border: 1px solid var(--line); background: linear-gradient(135deg, #0a1a1a, #141417); border-radius: 14px; padding: 18px; margin-bottom: 14px; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  h1 em { color: #10b981; font-style: normal; }
  .sub { color: var(--dim); font-size: 13px; }
  .tag { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: .08em; padding: 3px 8px; border-radius: 999px; margin-right: 6px; vertical-align: 1px; }
  .tag.test { background: #3b0764; color: #d8b4fe; }
  .tag.live { background: #052e16; color: #6ee7b7; }
  section { border: 1px solid var(--line); background: var(--card); border-radius: 14px; padding: 16px; margin-bottom: 14px; }
  h2 { font-size: 15px; margin-bottom: 10px; display: flex; align-items: center; gap: 8px; }
  h2 .n { width: 22px; height: 22px; border-radius: 7px; background: var(--acc); color: #fff; font-size: 12px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  input[type=text] { background: var(--card2); border: 1px solid var(--line); color: var(--text); border-radius: 9px; padding: 9px 11px; font-size: 14px; }
  #abyss-in { flex: 1; font-family: var(--mono); font-size: 12.5px; }
  button { background: var(--acc); color: #fff; border: 0; border-radius: 9px; padding: 10px 16px; font-size: 14px; font-weight: 600; cursor: pointer; }
  button.ghost { background: var(--card2); color: var(--text); border: 1px solid var(--line); font-weight: 500; }
  button:disabled { opacity: .5; cursor: wait; }
  pre.json { background: #0e0e11; border: 1px solid var(--line); border-radius: 10px; padding: 12px; font-family: var(--mono); font-size: 11.5px; overflow: auto; max-height: 340px; color: #c9d1d9; white-space: pre-wrap; word-break: break-all; }
  .playerbox { position: relative; width: 100%; aspect-ratio: 16/9; background: #000; border-radius: 12px; overflow: hidden; border: 1px solid var(--line); }
  .playerbox iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  .variants { display: grid; grid-template-columns: 1fr; gap: 8px; margin: 12px 0; }
  @media (min-width: 640px) { .variants { grid-template-columns: 1fr 1fr 1fr; } }
  .v { background: var(--card2); border: 1px solid var(--line); border-radius: 10px; padding: 11px 13px; cursor: pointer; }
  .v.on { border-color: var(--acc); background: #2a0d16; }
  .v .t { font-weight: 700; font-size: 13px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .v .d { color: var(--dim); font-size: 12px; margin-top: 4px; }
  .v .badge { font-size: 10px; font-weight: 800; border-radius: 5px; padding: 1.5px 6px; letter-spacing: .05em; }
  .badge.rec { background: #052e16; color: #6ee7b7; } .badge.base { background: #450a0a; color: #fca5a5; }
  .msglog { background: #0e0e11; border: 1px solid var(--line); border-radius: 10px; padding: 10px; font-family: var(--mono); font-size: 11.5px; height: 160px; overflow: auto; }
  .msglog div { padding: 2px 0; border-bottom: 1px dashed rgba(255,255,255,0.04); word-break: break-all; }
  .msglog .in { color: #93c5fd; } .msglog .out { color: #fbbf24; } .msglog .sys { color: var(--dim); }
  .findings li { margin: 0 0 10px 18px; font-size: 13.5px; }
  .findings b { color: var(--acc); }
  code { font-family: var(--mono); font-size: 12px; background: var(--card2); padding: 1px 5px; border-radius: 5px; }
  .spin { display: inline-block; width: 13px; height: 13px; border: 2px solid rgba(255,255,255,0.2); border-top-color: var(--acc); border-radius: 50%; animation: r 0.7s linear infinite; vertical-align: -2px; margin-right: 6px; }
  @keyframes r { to { transform: rotate(360deg); } }
  .kv div { display: flex; gap: 8px; padding: 2.5px 0; border-bottom: 1px dashed rgba(255,255,255,0.05); font-size: 12.5px; }
  .kv div:last-child { border: 0; }
  .kv b { color: var(--dim); font-weight: 500; min-width: 160px; flex: none; font-size: 12px; }
  .kv span { font-family: var(--mono); font-size: 12px; word-break: break-all; }
  .ok-chip { color: var(--ok); font-weight: 700; } .bad-chip { color: var(--err); font-weight: 700; }
</style>
</head>
<body>
<div class="wrap">

<header>
  <h1><span class="tag test">TEST LAB</span><span class="tag live">LIVE PROBE</span>abyssplayer <em>ad-free relay lab</em></h1>
  <div class="sub">abyssplayer.com gates playback on its popunder succeeding: <code>window.open(adUrl)</code> must return a live window or the player refuses and dies with the "(AdBlock/Sandbox)" error. The <b>/abyss relay</b> serves the page from our origin with a fake <code>window.open</code> — the check passes, video plays, and no ad tab ever opens. Try variant A, then compare with B/C.</div>
</header>

<section>
  <h2><span class="n">1</span> Player + sandbox variants</h2>
  <div class="row">
    <input type="text" id="abyss-in" value="6q7BvdjlN" placeholder="abyss hash (e.g. 6q7BvdjlN) or full https://abyssplayer.com/… URL">
    <button id="load">Load</button>
    <button class="ghost" id="analyze">Analyze</button>
  </div>
  <div class="variants" id="variants">
    <div class="v on" data-v="relay">
      <div class="t">A · /{slug}?abyss=1 relay + sandbox <span class="badge rec">AD-FREE</span></div>
      <div class="d">iframe → <code>/{slug}?abyss=1</code> (server-fetched page served from OUR origin at a slug-shaped URL — the player reads the slug from <code>location.href</code>, so the path must be a single segment) + <code>sandbox="allow-scripts allow-same-origin"</code>. The injected shim replaces <code>window.open</code> with a fake that returns a never-closed window — the ad gate passes, <code>jwplayer().play()</code> fires, and NO real popup opens. The fake's <code>toString()</code> spoofs the native string so the anti-tamper sniff stays calm; synthetic <code>_blank</code> anchor clicks are neutralized too. The player decrypts + builds the GCS video URLs; the final MSE chunk fetches are origin-locked though (see finding 3) — press play and watch the network tab: zero ad requests, video chunk requests fire but don't complete from a foreign origin.</div>
    </div>
    <div class="v" data-v="sandbox">
      <div class="t">B · plain sandbox <span class="badge base">PLAYER REFUSES</span></div>
      <div class="d"><code>sandbox="allow-scripts allow-same-origin"</code> directly on abyssplayer.com — popups are impossible, so <code>window.open</code> returns null, <code>null.focus()</code> throws, and after two ad-click attempts the player shows <i>"(AdBlock/Sandbox), ads are not being displayed…"</i> and kills itself. This is the error you saw — kept here for comparison.</div>
    </div>
    <div class="v" data-v="opaque">
      <div class="t">C · sandbox, opaque origin</div>
      <div class="d"><code>sandbox="allow-scripts"</code> — even stricter: opaque origin. Same ad-refusal as B; the frame-buster guard also throws (it reads <code>top.location</code>), so the overlay handlers never even attach.</div>
    </div>
    <div class="v" data-v="raw">
      <div class="t">D · no sandbox <span class="badge base">AD ESCAPES</span></div>
      <div class="d">Without the sandbox, pressing play opened a REAL popunder tab (<code>decafeligiblyhad.com/rdl/e/mitb/…</code>). Video plays, but the ad escapes every time — that's the thing A prevents.</div>
    </div>
  </div>
  <div class="playerbox" id="playerbox"><div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#666;font-size:13px;padding:20px;text-align:center">enter a hash, pick a variant, Load — then press play and click around</div></div>
  <div id="ainfo"></div>
</section>

<section>
  <h2><span class="n">2</span> postMessage monitor</h2>
  <div class="sub" style="margin-bottom:8px">Everything the abyss frame announces, live:</div>
  <div class="msglog" id="msglog"><div class="sys">monitoring…</div></div>
</section>

<section class="findings">
  <h2><span class="n">3</span> Confirmed findings (live-probed)</h2>
  <ul>
    <li><b>ADS: DEAD (variant A).</b> The ad gate is <code>const open = window.open(url); open.focus(); setTimeout(() =&gt; { if (!open.closed) return; … }, 50)</code> — playback is only allowed when the popunder "succeeds". The /abyss relay injects a fake <code>window.open</code> returning a never-closed dummy BEFORE the page's scripts run: the gate passes, <code>jwplayer().play()</code> fires, and NO popup ever opens (live-verified: zero ad tabs, no popunder network hits, the AdBlock/Sandbox refusal is gone). The fake's <code>toString()</code> spoofs the native string so the page's <code>isUseExtension</code> anti-tamper sniff stays calm; its fallback vector (synthetic <code>&lt;a target="_blank"&gt;.click()</code>) is neutralized by a capture-phase listener + the outer sandbox.</li>
    <li><b>THE SLUG RULE.</b> The player reads its video slug from <code>document.location.href</code> with <code>/^https?:\/\/[^\/]+\/([a-zA-Z0-9_-]{7,17})(?:\?.*)?\/?$/</code> — the page URL must be ONE path segment. Serving the relay at <code>/abyss?u=…</code> made it die with <i>"Slug is not found"</i>; the relay now serves at <code>/{slug}?abyss=1</code> (the <code>?abyss</code> marker keeps it clear of SPA routes) and the player decrypts the video metadata + builds real <code>storage.googleapis.com/mediastorage/…</code> chunk URLs from our origin.</li>
    <li><b>THE REMAINING WALL: origin-locked media fetch.</b> From the relay origin the MSE chunk fetches (<code>…/360p/av1?maxChunkSize=…</code>) fail (status 0) and the player destroys itself with <i>"Player has been destroyed"</i> — on the real abyssplayer.com origin the same flow plays (206). The gate sits deep in obfuscated bundle code (an "active service worker" requirement + GCS chunk CORS that only their origin satisfies). Crossing it would mean proxying the video bytes through our server — exactly what the no-proxy rule forbids.</li>
    <li><b>So: ads-free abyss = possible; ads-free + plays = needs the video proxied.</b> The same content is served by ravok.buzz (AnimeDekho — the production Lime path in /test/animedekho), which plays under a sandbox with its ad script referrer-skipped and needs no proxy at all.</li>
    <li><b>Ad mechanism = click popunders, not VAST.</b> <code>window.open(url)</code> plus a synthetic <code>&lt;a target="_blank"&gt;.click()</code> fallback; tracking pixels at <code>pixel.morphify.net</code>; no vast/vpaid in the player itself.</li>
    <li><b>Iframeable.</b> No <code>frame-ancestors</code>/X-Frame-Options; the frame-buster only redirects when NOT iframed (<code>top.location == self.location</code> — needs <code>allow-same-origin</code> in the sandbox so the guard can read <code>top.location</code> without throwing).</li>
  </ul>
</section>

</div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

  var current = "relay";
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function targetUrl() {
    var v = $("abyss-in").value.trim();
    if (/^https?:\\/\\//i.test(v)) return v;
    return "https://abyssplayer.com/" + encodeURIComponent(v);
  }
  // slug extraction: the player reads its slug from location.href with
  // /^https?:\\/\\/[^\\/]+\\/([a-zA-Z0-9_-]{7,17})(?:\\?.*)?\\/?$/ — so the
  // relay must be served at a SINGLE-SEGMENT slug URL: /{slug}?abyss=1
  function relayPath(url) {
    var m = url.match(/^https?:\\/\\/abyssplayer\\.com\\/([A-Za-z0-9_-]+)/i);
    var slug = m ? m[1] : b64(url);
    return "/" + slug + "?abyss=1";
  }
  function frameHtml(url) {
    var allow = 'allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen';
    if (current === "relay") {
      return '<iframe src="' + relayPath(url) + '" sandbox="allow-scripts allow-same-origin" ' + allow + "></iframe>";
    }
    if (current === "sandbox") {
      return '<iframe src="' + url + '" sandbox="allow-scripts allow-same-origin" ' + allow + "></iframe>";
    }
    if (current === "opaque") {
      return '<iframe src="' + url + '" sandbox="allow-scripts" ' + allow + "></iframe>";
    }
    return '<iframe src="' + url + '" ' + allow + "></iframe>";
  }
  function load() {
    $("playerbox").innerHTML = frameHtml(targetUrl());
    log("sys", "player loaded variant=" + current + " src=" + targetUrl());
  }
  $("load").onclick = load;
  $("variants").addEventListener("click", function (ev) {
    var v = ev.target.closest(".v");
    if (!v) return;
    document.querySelectorAll(".v").forEach(function (x) { x.classList.remove("on"); });
    v.classList.add("on");
    current = v.getAttribute("data-v");
    load();
  });

  $("analyze").onclick = async function () {
    var btn = this; btn.disabled = true; btn.textContent = "Analyzing…";
    $("ainfo").innerHTML = '<div class="sub" style="padding:8px 2px"><span class="spin"></span>fetching abyssplayer.com page…</div>';
    try {
      var u = targetUrl();
      var hash = u.replace(/^.*\\//, "");
      var r = await fetch("/api/test/abyss/info?hash=" + encodeURIComponent(hash));
      var j = await r.json();
      if (!j.ok) throw new Error(j.error || "probe failed");
      var rows = [
        ["popup window.open", j.popupWindowOpen ? '<span class="bad-chip">PRESENT (ads)</span>' : "no"],
        ["synthetic _blank click", j.syntheticBlankClick ? '<span class="bad-chip">PRESENT (ads)</span>' : "no"],
        ["anti-tamper checks", j.antiTamperChecks ? "yes (native fn toString)" : "no"],
        ["VAST/VPAID", j.vastVpaid ? "yes" : "no"],
        ["frame-buster", j.frameBuster ? "yes (only when NOT iframed)" : "no"],
        ["Google Analytics", j.googleAnalytics ? "yes" : "no"],
        ["JWPlayer", j.jwplayer ? "yes" : "no"],
        ["probe time", j.ms + " ms"]
      ];
      var h = '<div class="kv" style="margin-top:12px">';
      rows.forEach(function (x) { h += "<div><b>" + x[0] + "</b><span>" + x[1] + "</span></div>"; });
      h += "</div>";
      h += '<details style="margin-top:10px"><summary style="color:var(--dim);cursor:pointer;font-size:12.5px">raw JSON + scripts</summary><pre class="json">' + esc(JSON.stringify(j, null, 2)) + "</pre></details>";
      h += '<div class="sub" style="margin-top:8px">' + esc(j.note || "") + "</div>";
      $("ainfo").innerHTML = h;
    } catch (e) {
      $("ainfo").innerHTML = '<pre class="json">' + esc(String(e)) + "</pre>";
    }
    btn.disabled = false; btn.textContent = "Analyze";
  };

  var logEl = $("msglog");
  function log(kind, text) {
    var d = document.createElement("div");
    d.className = kind;
    var t = new Date().toTimeString().slice(0, 8);
    d.textContent = "[" + t + "] " + (kind === "out" ? "→ " : kind === "in" ? "← " : "") + text;
    logEl.appendChild(d);
    logEl.scrollTop = logEl.scrollHeight;
  }
  window.addEventListener("message", function (ev) {
    var data = ev.data;
    if (data && data.source === null && data.isTrusted !== undefined) return;
    var s = typeof data === "string" ? data : JSON.stringify(data);
    log("in", "origin=" + ev.origin + " data=" + s.slice(0, 400));
  });
})();
</script>
</body>
</html>`;
