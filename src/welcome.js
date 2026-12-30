/** What a browser shows at the server's address, for example after the iPhone camera has read a code with it. */
export function welcome(req, res, publicUrl, scheme = "soulbeat") {
  const host = String(req.headers.host || "");
  // The name comes from the request, so only a plain one is put into the page.
  const away = publicUrl || (/^[a-z0-9.-]+(:\d+)?$/i.test(host) ? `${req.headers["x-forwarded-proto"] === "http" ? "http" : "https"}://${host}` : null);
  const link = away?.startsWith("https://") ? `${scheme}://server?away=${encodeURIComponent(away)}` : null;
  const page = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex"><title>Hugsper server</title>
<style>body{margin:0;min-height:100svh;display:grid;place-content:center;justify-items:center;gap:14px;padding:32px;box-sizing:border-box;text-align:center;background:radial-gradient(circle at 50% 20%,#4a1530,#14070f 70%);color:#fff1ea;font:17px/1.5 system-ui,sans-serif}h1{font:600 32px/1.2 ui-serif,Georgia,serif;margin:0}p{margin:0;max-width:34ch;color:#d9b8bd}a{margin-top:10px;padding:15px 30px;border-radius:99px;background:#c9285a;color:#fff;text-decoration:none;font-weight:600}</style>
<h1>A Hugsper server</h1><p>${link ? "Install Hugsper on your iPhone, then open this server in it." : "Open Hugsper on your iPhone and scan the code of this server."}</p>${link ? `<a href="${link}">Open in Hugsper</a><p>Or type this address in the app:<br><strong>${away}</strong></p>` : ""}</html>`;
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'", "x-content-type-options": "nosniff" });
  res.end(page);
}
