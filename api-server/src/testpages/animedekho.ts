/**
 * /test/animedekho — AnimeDekho provider LAB page (mirrors production).
 *
 * Self-contained HTML (no build step). Sections:
 *   1. Pipeline: AniBridge + Fribb + Simkl mapping (vote + badge
 *      cross-verify) → AniList titles → series buckets → SEASON-AWARE
 *      locate → embed → ravok CDN URL → real m3u8 audio tracks
 *   2. Player: the extracted ravok.buzz URL under iframe variants
 *      (relay recipe with audio selection / sandbox combos / baseline)
 *   3. postMessage monitor: what the ravok player emits / accepts
 */
export const animedekhoTestHtml = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover">
<meta name="robots" content="noindex,nofollow">
<title>AnimeDekho Lab — AniBridge+Fribb+Simkl mapping · sandboxed ravok</title>
<style>
  :root {
    --bg: #0b0b0d; --card: #141417; --card2: #1b1b20; --line: #2a2a31;
    --text: #f2f2f5; --dim: #9a9aa5; --acc: #e11d48; --ok: #10b981; --warn: #f59e0b; --err: #ef4444;
    --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding: 14px; padding-bottom: 40px; }
  .wrap { max-width: 900px; margin: 0 auto; }
  header { border: 1px solid var(--line); background: linear-gradient(135deg, #1a0a10, #141417); border-radius: 14px; padding: 18px; margin-bottom: 14px; }
  h1 { font-size: 20px; margin-bottom: 4px; }
  h1 em { color: var(--acc); font-style: normal; }
  .sub { color: var(--dim); font-size: 13px; }
  .tag { display: inline-block; font-size: 11px; font-weight: 700; letter-spacing: .08em; padding: 3px 8px; border-radius: 999px; margin-right: 6px; vertical-align: 1px; }
  .tag.test { background: #3b0764; color: #d8b4fe; }
  .tag.live { background: #052e16; color: #6ee7b7; }
  section { border: 1px solid var(--line); background: var(--card); border-radius: 14px; padding: 16px; margin-bottom: 14px; }
  h2 { font-size: 15px; margin-bottom: 10px; display: flex; align-items: center; gap: 8px; }
  h2 .n { width: 22px; height: 22px; border-radius: 7px; background: var(--acc); color: #fff; font-size: 12px; display: inline-flex; align-items: center; justify-content: center; flex: none; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 10px; }
  input[type=text], input[type=number], select { background: var(--card2); border: 1px solid var(--line); color: var(--text); border-radius: 9px; padding: 9px 11px; font-size: 14px; min-width: 0; }
  input#q-anilist { width: 130px; } input#q-ep { width: 70px; }
  button { background: var(--acc); color: #fff; border: 0; border-radius: 9px; padding: 10px 16px; font-size: 14px; font-weight: 600; cursor: pointer; }
  button.ghost { background: var(--card2); color: var(--text); border: 1px solid var(--line); font-weight: 500; }
  button:disabled { opacity: .5; cursor: wait; }
  .chips { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
  .chip { background: var(--card2); border: 1px solid var(--line); color: var(--dim); border-radius: 999px; padding: 6px 12px; font-size: 12.5px; cursor: pointer; }
  .chip.on { border-color: var(--acc); color: var(--text); background: #2a0d16; }
  .steps { display: flex; flex-direction: column; gap: 8px; }
  .step { background: var(--card2); border: 1px solid var(--line); border-radius: 10px; padding: 11px 13px; }
  .step .head { display: flex; align-items: center; gap: 8px; }
  .dot { width: 9px; height: 9px; border-radius: 50%; flex: none; background: var(--dim); }
  .step.ok .dot { background: var(--ok); } .step.bad .dot { background: var(--err); }
  .step .lbl { font-weight: 600; font-size: 13.5px; flex: 1; }
  .step .ms { color: var(--dim); font-size: 11.5px; font-family: var(--mono); }
  .kv { margin-top: 8px; font-size: 12.5px; }
  .kv div { display: flex; gap: 8px; padding: 2.5px 0; border-bottom: 1px dashed rgba(255,255,255,0.05); }
  .kv div:last-child { border: 0; }
  .kv b { color: var(--dim); font-weight: 500; min-width: 132px; flex: none; font-size: 12px; padding-top: 1px; }
  .kv span { font-family: var(--mono); font-size: 12px; word-break: break-all; }
  .note { color: var(--warn); font-size: 12px; margin-top: 7px; }
  .verdict { border-radius: 10px; padding: 12px 14px; font-size: 13.5px; margin-bottom: 10px; border: 1px solid; }
  .verdict.ok { background: #05160f; border-color: #14532d; } .verdict.bad { background: #1a0808; border-color: #7f1d1d; }
  pre.json { background: #0e0e11; border: 1px solid var(--line); border-radius: 10px; padding: 12px; font-family: var(--mono); font-size: 11.5px; overflow: auto; max-height: 300px; color: #c9d1d9; white-space: pre-wrap; word-break: break-all; }
  .playerbox { position: relative; width: 100%; aspect-ratio: 16/9; background: #000; border-radius: 12px; overflow: hidden; border: 1px solid var(--line); }
  .playerbox iframe { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; }
  .variants { display: grid; grid-template-columns: 1fr; gap: 8px; margin: 12px 0; }
  @media (min-width: 640px) { .variants { grid-template-columns: 1fr 1fr; } }
  .v { background: var(--card2); border: 1px solid var(--line); border-radius: 10px; padding: 11px 13px; cursor: pointer; }
  .v.on { border-color: var(--acc); background: #2a0d16; }
  .v .t { font-weight: 700; font-size: 13px; display: flex; gap: 6px; align-items: center; flex-wrap: wrap; }
  .v .d { color: var(--dim); font-size: 12px; margin-top: 4px; }
  .v .badge { font-size: 10px; font-weight: 800; border-radius: 5px; padding: 1.5px 6px; letter-spacing: .05em; }
  .badge.rec { background: #052e16; color: #6ee7b7; } .badge.base { background: #450a0a; color: #fca5a5; }
  .msglog { background: #0e0e11; border: 1px solid var(--line); border-radius: 10px; padding: 10px; font-family: var(--mono); font-size: 11.5px; height: 190px; overflow: auto; }
  .msglog div { padding: 2px 0; border-bottom: 1px dashed rgba(255,255,255,0.04); word-break: break-all; }
  .msglog .in { color: #93c5fd; } .msglog .out { color: #fbbf24; } .msglog .sys { color: var(--dim); }
  .findings li { margin: 0 0 10px 18px; font-size: 13.5px; }
  .findings b { color: var(--acc); }
  code { font-family: var(--mono); font-size: 12px; background: var(--card2); padding: 1px 5px; border-radius: 5px; }
  .spin { display: inline-block; width: 13px; height: 13px; border: 2px solid rgba(255,255,255,0.2); border-top-color: var(--acc); border-radius: 50%; animation: r 0.7s linear infinite; vertical-align: -2px; margin-right: 6px; }
  @keyframes r { to { transform: rotate(360deg); } }
  .urlbar { display: flex; gap: 8px; }
  .urlbar input { flex: 1; font-family: var(--mono); font-size: 12px; }
</style>
</head>
<body>
<div class="wrap">

<header>
  <h1><span class="tag test">TEST LAB</span><span class="tag live">LIVE PROBES</span>AnimeDekho <em>provider lab</em></h1>
  <div class="sub">AniBridge + Fribb + Simkl mapping · vote + badge cross-verification · season-aware episode locate · ravok.buzz CDN · sandboxed player. Same pipeline as the production Lime server.</div>
</header>

<section>
  <h2><span class="n">1</span> Full pipeline — 3-source mapping, cross-verification, season fix</h2>
  <div class="chips" id="presets"></div>
  <div class="row">
    <input type="number" id="q-anilist" placeholder="AniList ID" value="176496">
    <input type="number" id="q-ep" placeholder="Ep" value="1">
    <button id="run">Run pipeline</button>
  </div>
  <div id="out"><div class="sub" style="padding:6px 2px">Pick a preset or enter your own, then Run. Try <b>176496 ep 1</b> (Solo Leveling S2) — it must resolve to embed key <code>2-1</code>, not <code>1-1</code>.</div></div>
</section>

<section>
  <h2><span class="n">2</span> ravok.buzz player — sandbox variants + audio pinning</h2>
  <div class="sub" style="margin-bottom:10px">Variant A is the production recipe: same-origin <code>/animedekho</code> relay (ad-script referrer-skip) + <code>sandbox="allow-scripts allow-same-origin"</code> + the requested audio language posted via ravok's own <code>{audioLanguage}</code> bridge. Load a variant and press play in the frame.</div>
  <div class="urlbar" style="margin-bottom:10px">
    <input type="text" id="ravok-url" placeholder="https://ravok.buzz/video/{hash} (auto-filled by the pipeline)">
    <select id="audio-pin" title="audio language pinned into the relay">
      <option value="hin">Audio: Hindi</option>
      <option value="jpn">Audio: Japanese</option>
      <option value="eng">Audio: English</option>
      <option value="tam">Audio: Tamil</option>
      <option value="tel">Audio: Telugu</option>
      <option value="ben">Audio: Bengali</option>
      <option value="mal">Audio: Malayalam</option>
      <option value="mar">Audio: Marathi</option>
      <option value="kan">Audio: Kannada</option>
      <option value="kor">Audio: Korean</option>
    </select>
    <button class="ghost" id="analyze">Analyze</button>
  </div>
  <div class="variants" id="variants">
    <div class="v on" data-v="relay">
      <div class="t">A · Relay + sandbox + audio pin <span class="badge rec">PRODUCTION RECIPE</span></div>
      <div class="d">same-origin iframe → <code>/animedekho?u=…&amp;a={lang}</code> (path contains the ad-skip keyword) → ravok with <code>sandbox="allow-scripts allow-same-origin"</code>. Ad script never loads, popups impossible, and the relay post-messages ravok's own <code>audioLanguage</code> bridge to pin the selected track.</div>
    </div>
    <div class="v" data-v="direct-safe">
      <div class="t">B · Direct + sandbox + unsafe-url</div>
      <div class="d">iframe src = ravok URL directly. Referrer = THIS page URL (contains the keyword) so the ad script is skipped; sandbox as belt &amp; suspenders. No audio pinning (ravok's own default order applies — Hindi first).</div>
    </div>
    <div class="v" data-v="direct-sandbox">
      <div class="t">C · Direct + sandbox (default referrer)</div>
      <div class="d">Referrer is origin-only → the ad script LOADS, but sandbox (no <code>allow-popups</code>) blocks every popunder / <code>window.open</code> / top navigation.</div>
    </div>
    <div class="v" data-v="raw">
      <div class="t">D · No sandbox <span class="badge base">BASELINE</span></div>
      <div class="d">What the site feels like today: ads load and click-popunders can open real windows. Compare against A.</div>
    </div>
  </div>
  <div class="playerbox" id="playerbox"><div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#666;font-size:13px;padding:20px;text-align:center">run the pipeline or paste a ravok URL, pick a variant</div></div>
  <div class="row" style="margin-top:10px">
    <button id="load-player">Load player</button>
    <button class="ghost" id="reload-player">Reload</button>
  </div>
  <div id="pinfo"></div>
</section>

<section>
  <h2><span class="n">3</span> postMessage monitor — what the player emits / accepts</h2>
  <div class="sub" style="margin-bottom:10px">Live log of every message the ravok iframe sends up. The preset commands post into the frame with <code>*</code> target — the ravok player implements the <code>{audioLanguage}</code> / <code>{autoSkip}</code> bridge (verified in its player source).</div>
  <div class="row">
    <button class="ghost" data-cmd='{"audioLanguage":"hin"}'>audio → Hindi</button>
    <button class="ghost" data-cmd='{"audioLanguage":"eng"}'>audio → English</button>
    <button class="ghost" data-cmd='{"audioLanguage":"jpn"}'>audio → Japanese</button>
    <button class="ghost" data-cmd='{"audioLanguage":"tam"}'>audio → Tamil</button>
    <button class="ghost" data-cmd='{"autoSkip":{"intro":true,"outro":true}}'>autoSkip on</button>
    <button class="ghost" data-cmd='{"type":"play"}'>play</button>
  </div>
  <div class="row">
    <input type="text" id="raw-cmd" placeholder='raw JSON, e.g. {"audioLanguage":"kor"}' style="flex:1;font-family:var(--mono);font-size:12px">
    <button class="ghost" id="send-raw">Send</button>
  </div>
  <div class="msglog" id="msglog"><div class="sys">monitoring…</div></div>
</section>

<section class="findings">
  <h2><span class="n">4</span> Confirmed findings (live-probed)</h2>
  <ul>
    <li><b>THE SEASON BUG — root cause + fix.</b> Solo Leveling S2 is AniList <b>176496</b> → TMDB <b>127532 season 2</b> (same TMDB entry, NOT a separate show — all three sources agree: AniBridge <code>tmdb_show:127532:s2 {"1-13":"1-13"}</code>, Fribb <code>{tv:127532, season:{tmdb:2}}</code>, Simkl ids.tmdb 127532). AnimeDekho's series page buckets S1 = 1-12 and S2 = 1-13 (RELATIVE numbering), so matching the raw episode number globally hit S1E1 — "loads Season 1". The pipeline now selects bucket <code>s === mapping.season</code> first: 176496 ep 1 → embed key <b>2-1</b> → "Solo Leveling - S2E1".</li>
    <li><b>AniList duplicate ids exist — titles verify.</b> Solo Leveling S1 is AniList <b>151807</b>; <b>170942 is Blue Box</b> (ao-no-hako — same TMDB 207347 on AnimeDekho, badge agrees). Stale cross-db mappings are caught by checking the embed page TITLE names the requested show before accepting a candidate.</li>
    <li><b>Separate entries per franchise.</b> Naruto (20 → TMDB 46260) and Shippuden (1735 → TMDB 31910) are DIFFERENT TMDB entries — badge cross-verify returns the exact AniList id both ways. Shippuden's TMDB seasons are ABSOLUTE-numbered (s2 = 33-53) and AnimeDekho's buckets mirror that exactly — AniBridge's episode ranges carry the target numbering, so both absolute and relative conventions resolve.</li>
    <li><b>Partial Hindi catalogs.</b> The site carries what's dubbed: One Piece only has some season buckets; <code>/embed/{tmdb}/{s}-{e}</code> outside them → "Episode not found". The provider surfaces availability from the episode list, never assumes full runs.</li>
    <li><b>Real audio tracks are parseable.</b> ravok exposes <code>POST /player/index.php?data={hash}&amp;do=getVideo</code> (server-side friendly) → signed <code>master.m3u8</code> → <code>#EXT-X-MEDIA AUDIO LANGUAGE=</code> lines = the episode's REAL languages (SL S2E1: jpn eng tel tam hin). That's what the Lime audio picker reports — no guessing. Ravok's own default order is Hindi-first (<code>defaultAudio[0]="hin"</code>).</li>
    <li><b>Ads.</b> ravok embeds a popunder script from <code>nh.fentpsyllid.com</code> that self-skips when the referrer URL contains animedekho / watchanimeworld / animesky / toonstream; JWPlayer's packed config also has popurl/popactive settings. Recipe A combines the referrer-skip (script never loads) with the sandbox (popups impossible).</li>
    <li><b>11 audio tracks site-wide</b> (<code>hin tam tel ben mal mar kan eng kor jpn und</code>) — Hindi first — plus English captions. Movies use <code>/embed/{tmdbMovieId}</code> with no season-episode suffix.</li>
  </ul>
</section>

</div>
<script>
(function () {
  var $ = function (id) { return document.getElementById(id); };
  var presets = [
    { a: 176496, t: "Solo Leveling S2", e: 1 },
    { a: 176496, t: "Solo Leveling S2", e: 13 },
    { a: 151807, t: "Solo Leveling S1", e: 1 },
    { a: 20, t: "Naruto", e: 1 },
    { a: 1735, t: "Naruto Shippuden", e: 53 },
    { a: 21, t: "One Piece", e: 61 },
    { a: 170942, t: "Blue Box", e: 1 }
  ];
  var pc = $("presets");
  presets.forEach(function (p, i) {
    var c = document.createElement("div");
    c.className = "chip" + (i === 0 ? " on" : "");
    c.textContent = p.t + " · ep " + p.e;
    c.onclick = function () {
      pc.querySelectorAll(".chip").forEach(function (x) { x.classList.remove("on"); });
      c.classList.add("on");
      $("q-anilist").value = p.a; $("q-ep").value = p.e;
    };
    pc.appendChild(c);
  });

  function esc(s) { return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }

  function kv(pairs) {
    var h = '<div class="kv">';
    pairs.forEach(function (x) { h += "<div><b>" + x[0] + "</b><span>" + x[1] + "</span></div>"; });
    return h + "</div>";
  }

  function renderStep(st) {
    var d = st.detail || {};
    var pairs = [];
    for (var k in d) {
      if (k === "note") continue;
      var v = d[k];
      if (typeof v === "object") v = JSON.stringify(v);
      pairs.push([esc(k), esc(v)]);
    }
    var h = '<div class="step ' + (st.ok ? "ok" : "bad") + '"><div class="head"><span class="dot"></span><span class="lbl">' + esc(st.label) + '</span><span class="ms">' + (st.ms != null ? st.ms + " ms" : "") + '</span></div>';
    if (pairs.length) h += kv(pairs);
    if (d.note) h += '<div class="note">' + esc(d.note) + "</div>";
    return h + "</div>";
  }

  $("run").onclick = async function () {
    var btn = this; btn.disabled = true; btn.textContent = "Running…";
    $("out").innerHTML = '<div class="sub" style="padding:8px 2px"><span class="spin"></span>live requests to AniBridge + Fribb + Simkl + animedekho.tv…</div>';
    try {
      var qs = "?anilist=" + encodeURIComponent($("q-anilist").value) + "&ep=" + encodeURIComponent($("q-ep").value);
      var r = await fetch("/api/test/animedekho/e2e" + qs);
      var j = await r.json();
      var h = "";
      if (j.verdict) {
        var v = j.verdict;
        h += '<div class="verdict ' + (j.ok ? "ok" : "bad") + '"><b>' + (j.ok ? "PIPELINE PASSED" : "PIPELINE FAILED") + "</b> · tmdb " + (v.tmdbId || "?") + " · embed key <code>" + esc(v.embedKey || "—") + "</code>" + (v.embedTitle ? " · " + esc(v.embedTitle) : "") + (v.audioOptions ? " · audio: " + esc(v.audioOptions.join(", ")) : "") + (v.error ? " · " + esc(v.error) : "") + (v.cdnUrl ? '<br>CDN: <code>' + esc(v.cdnUrl) + "</code>" : "") + " · total " + j.ms + " ms</div>";
      }
      h += '<div class="steps">';
      (j.steps || []).forEach(function (st) { h += renderStep(st); });
      h += "</div>";
      h += '<details style="margin-top:10px"><summary style="color:var(--dim);cursor:pointer;font-size:12.5px">raw JSON</summary><pre class="json">' + esc(JSON.stringify(j, null, 2)) + "</pre></details>";
      $("out").innerHTML = h;
      if (j.verdict && j.verdict.cdnUrl) { $("ravok-url").value = j.verdict.cdnUrl; }
      log("sys", "pipeline finished ok=" + j.ok + " in " + j.ms + "ms");
    } catch (e) {
      $("out").innerHTML = '<div class="verdict bad">' + esc(String(e)) + "</div>";
    }
    btn.disabled = false; btn.textContent = "Run pipeline";
  };

  // ── player variants ──
  var current = "relay";
  function b64(s) { return btoa(unescape(encodeURIComponent(s))); }
  function frameHtml(url) {
    var allow = 'allow="autoplay; fullscreen; encrypted-media; picture-in-picture" allowfullscreen';
    if (current === "relay") {
      var lang = $("audio-pin").value;
      return '<iframe src="/animedekho?u=' + b64(url) + '&a=' + lang + '" ' + allow + "></iframe>";
    }
    if (current === "direct-safe") {
      return '<iframe src="' + url + '" referrerpolicy="unsafe-url" sandbox="allow-scripts allow-same-origin" ' + allow + "></iframe>";
    }
    if (current === "direct-sandbox") {
      return '<iframe src="' + url + '" sandbox="allow-scripts allow-same-origin" ' + allow + "></iframe>";
    }
    return '<iframe src="' + url + '" ' + allow + "></iframe>";
  }
  function loadPlayer() {
    var url = $("ravok-url").value.trim();
    if (!/^https:\\/\\/ravok\\.buzz\\//.test(url)) {
      $("playerbox").innerHTML = '<div style="position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#ef4444;font-size:13px;padding:20px;text-align:center">need a https://ravok.buzz/video/… URL (run the pipeline above)</div>';
      return;
    }
    $("playerbox").innerHTML = frameHtml(url);
    log("sys", "player loaded variant=" + current + " src=" + url);
  }
  $("load-player").onclick = loadPlayer;
  $("reload-player").onclick = loadPlayer;
  $("variants").addEventListener("click", function (ev) {
    var v = ev.target.closest(".v");
    if (!v) return;
    document.querySelectorAll(".v").forEach(function (x) { x.classList.remove("on"); });
    v.classList.add("on");
    current = v.getAttribute("data-v");
    loadPlayer();
  });

  $("analyze").onclick = async function () {
    var btn = this; btn.disabled = true; btn.textContent = "Analyzing…";
    try {
      var r = await fetch("/api/test/animedekho/player-info?url=" + encodeURIComponent($("ravok-url").value.trim()));
      var j = await r.json();
      $("pinfo").innerHTML = '<pre class="json" style="margin-top:12px">' + esc(JSON.stringify(j, null, 2)) + "</pre>";
    } catch (e) { $("pinfo").innerHTML = '<pre class="json">' + esc(String(e)) + "</pre>"; }
    btn.disabled = false; btn.textContent = "Analyze";
  };

  // ── postMessage monitor + command console ──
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
    if (data && data.source === null && data.isTrusted !== undefined) return; // ignore stray MessageEvent-ish objects
    var s = typeof data === "string" ? data : JSON.stringify(data);
    log("in", "origin=" + ev.origin + " data=" + s.slice(0, 400));
  });
  function send(cmd) {
    var f = $("playerbox").querySelector("iframe");
    if (!f || !f.contentWindow) { log("sys", "no player loaded"); return; }
    try { f.contentWindow.postMessage(cmd, "*"); log("out", typeof cmd === "string" ? cmd : JSON.stringify(cmd)); }
    catch (e) { log("sys", "send failed: " + e); }
  }
  document.querySelectorAll("[data-cmd]").forEach(function (b) {
    b.onclick = function () { try { send(JSON.parse(b.getAttribute("data-cmd"))); } catch (e) { log("sys", "bad cmd"); } };
  });
  $("send-raw").onclick = function () {
    try { send(JSON.parse($("raw-cmd").value)); } catch (e) { log("sys", "invalid JSON"); }
  };
})();
</script>
</body>
</html>`;
