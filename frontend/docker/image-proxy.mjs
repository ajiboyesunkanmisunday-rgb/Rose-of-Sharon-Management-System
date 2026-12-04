import http from "node:http";

const PORT = Number(process.env.IMAGE_PROXY_PORT || 3099);
const MAX_BYTES = 15 * 1024 * 1024;
const DEFAULT_ALLOWED_HOSTS = [
  "eventspace.sfo3.digitaloceanspaces.com",
  "api-prod.rccgros.org",
  "api.rccgros.org",
];

const allowedHosts = (process.env.IMAGE_PROXY_ALLOWED_HOSTS || "")
  .split(",")
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);
const ALLOWED_HOSTS = allowedHosts.length > 0 ? allowedHosts : DEFAULT_ALLOWED_HOSTS;

function isAllowedHost(hostname) {
  const host = hostname.toLowerCase();
  return ALLOWED_HOSTS.some((h) => host === h || host.endsWith("." + h));
}

export function startImageProxy() {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { "Content-Type": "text/plain" });
      res.end("Method not allowed");
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${PORT}`);
    const target = reqUrl.searchParams.get("url");
    if (!target) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Missing url parameter");
      return;
    }

    let parsed;
    try {
      parsed = new URL(target);
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Invalid url");
      return;
    }

    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || !isAllowedHost(parsed.hostname)) {
      res.writeHead(403, { "Content-Type": "text/plain" });
      res.end("Host not allowed");
      return;
    }

    try {
      const upstream = await fetch(parsed.toString(), {
        signal: AbortSignal.timeout(15_000),
      });
      if (!upstream.ok) {
        res.writeHead(upstream.status, { "Content-Type": "text/plain" });
        res.end(`Upstream error: ${upstream.status}`);
        return;
      }

      const contentLength = Number(upstream.headers.get("content-length") || 0);
      if (contentLength > MAX_BYTES) {
        res.writeHead(413, { "Content-Type": "text/plain" });
        res.end("Image exceeds size limit");
        return;
      }

      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.byteLength > MAX_BYTES) {
        res.writeHead(413, { "Content-Type": "text/plain" });
        res.end("Image exceeds size limit");
        return;
      }

      res.writeHead(200, {
        "Content-Type": upstream.headers.get("content-type") || "application/octet-stream",
        "Access-Control-Allow-Origin": "*",
        "Cache-Control": "public, max-age=3600",
        "Content-Length": String(buf.byteLength),
      });
      res.end(req.method === "HEAD" ? undefined : buf);
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Proxy error", message: err instanceof Error ? err.message : String(err) }));
    }
  });

  server.listen(PORT, "127.0.0.1");
  return server;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startImageProxy();
}
