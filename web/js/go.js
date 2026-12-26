// The main address is https://followfk.github.io (free GitHub Pages, no personal name in it).
// Old addresses (workers.dev, the first GitHub Pages address) forward there, keeping the #/route.
if (/\.workers\.dev$/.test(location.hostname) || location.hostname === "faisaljupiteradvisers-pixel.github.io") location.replace("https://followfk.github.io/" + location.search + location.hash);

// Weak internet: when a file of the app does not arrive, load again (twice at most), then say so with a button.
// Without this the start screen would stay on "Loading" for ever.
(() => {
  const KEY = "ffk_boot_tries";
  const get = () => { try { return +sessionStorage.getItem(KEY) || 0; } catch { return 9; } };
  const set = (n) => { try { sessionStorage.setItem(KEY, n); } catch { /* private window */ } };
  const waiting = () => { const b = document.getElementById("boot"); return b && !b.hidden ? b : null; };
  let failed = false;
  const tell = () => {
    const b = waiting();
    if (!b || document.getElementById("bootRetry")) return;
    b.lastElementChild.textContent = "No connection. Check your internet and try again.";
    const btn = document.createElement("button");
    btn.id = "bootRetry"; btn.type = "button"; btn.className = "btn primary"; btn.textContent = "Try again";
    btn.onclick = () => { set(0); location.reload(); };
    b.append(btn);
  };
  addEventListener("error", (e) => {
    if (failed || !e.target || e.target.tagName !== "SCRIPT") return;
    failed = true;
    const n = get();
    if (n < 2) { set(n + 1); setTimeout(() => location.reload(), 1200 * (n + 1)); } else setTimeout(tell, 0);
  }, true);
  addEventListener("load", () => {
    setTimeout(() => { if (!waiting()) set(0); }, 3000);
    setTimeout(tell, 15000);
  });
})();
