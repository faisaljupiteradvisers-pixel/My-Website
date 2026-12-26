"""Every screen of the website on a phone: nothing may stick out, be cut off or be too small to tap. Made-up data, no internet.
python test_mobile.py            -> checks
python test_mobile.py shots DIR  -> also saves pictures"""
import functools, http.server, pathlib, re, subprocess, sys, threading
from playwright.sync_api import sync_playwright
sys.stdout.reconfigure(encoding="utf-8")
T = pathlib.Path(__file__).parent; WEB = T.parent / "web"
SHOTS = pathlib.Path(sys.argv[2]) if len(sys.argv) > 2 and sys.argv[1] == "shots" else None
class Quiet(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *a): pass
http.server.ThreadingHTTPServer.request_queue_size = 128
srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(Quiet, directory=str(WEB)))
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f"http://127.0.0.1:{srv.server_port}/"
FAKE = (T / "mobile_fake.js").read_text(encoding="utf-8-sig")
CHECK = r"""(zoom) => {
  const W = document.documentElement.clientWidth, bad = [], seen = new Set();
  const name = (e) => `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}.${String(e.className.baseVal ?? e.className).trim().split(/\s+/).slice(0, 3).join(".")} "${(e.innerText || e.value || e.title || "").trim().slice(0, 30).replace(/\n/g, " ")}"`;
  const add = (k, e, x = "") => { const s = `${k}: ${name(e)} ${x}`; if (!seen.has(s)) { seen.add(s); bad.push(s); } };
  if (document.documentElement.scrollWidth > W + 1) bad.push(`page is ${document.documentElement.scrollWidth} px wide on a ${W} px screen`);
  const scroller = (e) => { for (let p = e.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowX; if ((o === "auto" || o === "scroll") && p.scrollWidth > p.clientWidth + 1) return true; } return false; };
  for (const e of document.querySelectorAll("body *")) {
    const r = e.getBoundingClientRect(); if (!r.width || !r.height || e.closest("[hidden]") || e.closest("svg") && e.tagName !== "svg") continue;
    const s = getComputedStyle(e); if (s.visibility === "hidden") continue;
    if ((r.right > W + 1 || r.left < -1) && !scroller(e)) add("sticks out", e, `${Math.round(r.left)}..${Math.round(r.right)}`);
    if (e.matches("button, a.btn, .chip, .badge, .seg-btn, .tab") && e.scrollWidth > e.clientWidth + 2) add("text is cut", e, `${e.scrollWidth} > ${e.clientWidth}`);
    if (e.matches("button, a.btn, input:not([type=checkbox]):not([type=radio]), select, .bottom-nav a, summary") && !e.disabled) { const h = r.height; if (h < 36) add("too small to tap", e, `${Math.round(r.width)}x${Math.round(h)}`); }
  }
  for (const i of document.querySelectorAll('input[type="search"]')) if (i.offsetParent && parseFloat(getComputedStyle(i).paddingLeft) < 32) add("icon lies on the text", i);
  for (const a of document.querySelectorAll(".bottom-nav a")) { const g = document.createRange(); g.selectNodeContents(a.lastChild); if (a.offsetParent !== null || a.getClientRects().length) { if (g.getBoundingClientRect().height > 24) add("breaks into two lines", a); if (a.scrollWidth > a.clientWidth + 1) add("text is cut", a); } }
  const ctl = [...document.querySelectorAll("input, select, textarea, button, a.btn")].filter((e) => e.getClientRects().length && getComputedStyle(e).position !== "absolute");
  for (const box of new Set(ctl.map((e) => e.closest("form, .card, .item, .topbar, .drawer-h, .drawer-f, .cv-head, .rec-panel, .toolbar, .chips")))) { if (!box) continue;
    const l = ctl.filter((e) => box.contains(e)).map((e) => [e, e.getBoundingClientRect()]);
    for (let i = 0; i < l.length; i++) for (let j = i + 1; j < l.length && j < i + 6; j++) { const [a, x] = l[i], [b, y] = l[j]; if (a.contains(b)) continue; if (Math.min(x.right, y.right) - Math.max(x.left, y.left) > 1 && Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top) > 1) add("lies on its neighbour", a, name(b)); } }
  return bad;
}"""
PAGES = ["dashboard", "followups", "clients", "calls", "apps", "settings", "whatsapp", "admin"]
bad = 0
def report(label, page, zoom=1):
    global bad
    if SHOTS: page.screenshot(path=str(SHOTS / f"{label}.png"))
    probs = page.evaluate(CHECK, zoom)
    print("PASS" if not probs else "FAIL", label)
    for p in probs[:14]: print("    ", p)
    bad += bool(probs)
def big(css, k):  # the phone's own setting "larger letters"
    return re.sub(r"(font(?:-size)?:[^;{}]*?)(\d+(?:\.\d+)?)px", lambda m: f"{m[1]}{float(m[2]) * k:.2f}px", css)
def app(b, w, h, role="admin", dark=False, zoom=1):
    c = b.new_context(viewport={"width": w, "height": h}, device_scale_factor=2, is_mobile=True, has_touch=True, service_workers="block", reduced_motion="reduce")
    c.route("**/*", lambda r: r.fulfill(content_type="text/javascript", body=f"window.__ROLE={role!r};" + FAKE) if "vendor/supabase.js" in r.request.url else r.continue_() if r.request.url.startswith(URL) else r.abort())
    if zoom != 1: c.route("**/app.css", lambda r: r.fulfill(content_type="text/css", body=big((WEB / "css/app.css").read_text(encoding="utf-8"), zoom)))
    c.add_init_script("delete MediaDevices.prototype.getDisplayMedia")  # as on a real phone
    if dark: c.add_init_script("localStorage.setItem('ffk_theme','dark')")
    p = c.new_page(); p.on("pageerror", lambda e: (print("FAIL script error", e), globals().__setitem__("bad", bad + 1)))
    p.goto(URL); p.wait_for_timeout(700); return p
def go(p, h): p.evaluate("(h)=>{location.hash='#/'+h}", h); p.wait_for_timeout(350); p.evaluate("scrollTo(0,0)")
RUNS = {"360": (360, 740, 1), "320": (320, 640, 1), "412": (412, 860, 1), "360big": (360, 740, 1.2)}
ONE = next((x[4:] for x in sys.argv if x.startswith("run=")), "")
if not ONE:  # each size in its own process, at the same time
    ps = [subprocess.Popen([sys.executable, "-B", __file__, *sys.argv[1:], f"run={k}"], stdout=subprocess.PIPE, stderr=subprocess.STDOUT) for k in [*RUNS, "rest"]]
    outs = [p.communicate(timeout=170)[0].decode("utf-8", "replace") for p in ps]
    for o in outs: print("\n".join(l for l in o.splitlines() if l != "ALL PASSED"))
    bad = sum(p.returncode != 0 for p in ps); print(f"FAILED {bad}" if bad else "ALL PASSED"); sys.exit(1 if bad else 0)
def shut(p): p.keyboard.press("Escape"); p.wait_for_timeout(450)
with sync_playwright() as pw:
    b = pw.chromium.launch(channel="chrome")
    if ONE in RUNS:
        w, h, z = RUNS[ONE]; p = app(b, w, h, zoom=z); tag = ONE
        for x in PAGES: go(p, x); report(f"{tag}-{x}", p)
        go(p, "settings")
        for k in p.evaluate("""[...document.querySelectorAll('a[href^="#/settings/"]')].map(a=>a.getAttribute('href').slice(2))"""): go(p, k); report(f"{tag}-{k.replace('/', '-')}", p)
        go(p, "whatsapp"); p.locator('[data-wa="setup"]').click(); p.wait_for_timeout(200); report(f"{tag}-wa-setup", p)
        for i in range(1, 4): p.locator("[data-wa=tab]").nth(i).click(); p.wait_for_timeout(150); report(f"{tag}-wa-tab{i}", p)
        for k in ("missed", "upcoming", "done"): go(p, f"followups/{k}"); report(f"{tag}-followups-{k}", p)
        go(p, "clients"); p.locator('[data-action="open-client"]').nth(1).click(); p.wait_for_timeout(350); report(f"{tag}-client", p)
        p.locator("#drawer .drawer-b").evaluate("e=>e.scrollTo(0,e.scrollHeight)"); report(f"{tag}-client-end", p)
        p.locator("#drawer .tab").nth(1).click(); p.wait_for_timeout(300); report(f"{tag}-client-calls", p); shut(p)
        go(p, "clients")
        r = p.locator(".clients tr[data-id]").nth(1).bounding_box(); cdp = p.context.new_cdp_session(p)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": r["x"] + 90, "y": r["y"] + 25}]}); p.wait_for_timeout(900)
        cdp.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []}); p.wait_for_timeout(300); report(f"{tag}-sheet", p)
        s = p.locator(".sheet-item", has_text="Select")
        if s.count(): s.first.click(); p.wait_for_timeout(300); report(f"{tag}-selecting", p); go(p, "followups"); go(p, "calls")
        else: print("FAIL press and hold shows no Select"); bad += 1
        go(p, "calls"); p.locator('#callList [data-action="open-call"]').nth(1).click(); p.wait_for_timeout(350); report(f"{tag}-call", p)
        for i in (1, 2): p.locator("#callView .cv-tabs button").nth(i).click(); p.wait_for_timeout(200); report(f"{tag}-call-tab{i}", p)
        shut(p); p.locator('.topbar [data-action="new-client"]').click(); p.wait_for_timeout(350); report(f"{tag}-newclient", p); shut(p)
        p.locator("#recBtn").click(); p.wait_for_timeout(300); report(f"{tag}-record", p)
    else:
        for role, dark, pages in (("user", False, PAGES[:6]), ("admin", True, PAGES[:4])):
            p = app(b, 360, 740, role, dark)
            for x in pages: go(p, x); report(f"360-{role}{'-dark' if dark else ''}-{x}", p)
        p = app(b, 360, 740, "out"); report("360-login", p); p.locator('[data-tab="signup"]').click(); p.wait_for_timeout(200); report("360-signup", p)
        for times in (1, 99):  # a file that does not arrive: once, or never
            c = b.new_context(viewport={"width": 360, "height": 740}, service_workers="block"); left = [times]
            def give(r):
                if "/js/wa.js" in r.request.url and left[0] > 0: left[0] -= 1; return r.abort()
                if "vendor/supabase.js" in r.request.url: return r.fulfill(content_type="text/javascript", body="window.__ROLE='user';" + FAKE)
                return r.continue_() if r.request.url.startswith(URL) else r.abort()
            c.route("**/*", give); p = c.new_page(); p.goto(URL); p.wait_for_timeout(6500)
            ok = p.evaluate("document.body.dataset.route") == "dashboard" if times == 1 else p.locator("#bootRetry").count() == 1
            if times == 99: report("360-no-connection", p); left[0] = 0; p.locator("#bootRetry").click(); p.wait_for_timeout(1500); ok = ok and p.evaluate("document.body.dataset.route") == "dashboard"
            print("PASS" if ok else "FAIL", "start with a missing file,", "once" if times == 1 else "until Try again is pressed"); bad += not ok; c.close()
    b.close()
print(f"FAILED {bad}" if bad else "ALL PASSED"); sys.exit(1 if bad else 0)
