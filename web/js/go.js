// The main address is the free GitHub Pages site: the old *.workers.dev address forwards there
// (some internet providers cut *.workers.dev), so everybody uses one address and one login.
if (/\.workers\.dev$/.test(location.hostname)) location.replace("https://faisaljupiteradvisers-pixel.github.io/My-Website/" + location.search + location.hash);
