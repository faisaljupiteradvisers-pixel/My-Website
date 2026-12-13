// The main address is https://followfk.github.io (free GitHub Pages, no personal name in it).
// Old addresses (workers.dev, the first GitHub Pages address) forward there, keeping the #/route.
if (/\.workers\.dev$/.test(location.hostname) || location.hostname === "faisaljupiteradvisers-pixel.github.io") location.replace("https://followfk.github.io/" + location.search + location.hash);
