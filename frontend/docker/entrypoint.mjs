import fs from "node:fs";
import { spawn } from "node:child_process";
import { startImageProxy } from "./image-proxy.mjs";

const rawUpstream = (process.env.ROS_API_ORIGIN || "https://api-prod.rccgros.org").trim();
let parsed;
try {
  parsed = new URL(rawUpstream);
} catch {
  console.error(`Invalid ROS_API_ORIGIN: ${rawUpstream}`);
  process.exit(1);
}

const apiUpstream = `${parsed.protocol}//${parsed.host}`;
const apiHost = parsed.host;

const template = fs.readFileSync("/app/docker/nginx.conf.template", "utf8");
const rendered = template
  .replaceAll("${API_UPSTREAM}", apiUpstream)
  .replaceAll("${API_HOST}", apiHost);

fs.writeFileSync("/tmp/nginx.conf", rendered, "utf8");

const proxyServer = startImageProxy();

const nginx = spawn("nginx", ["-c", "/tmp/nginx.conf", "-g", "daemon off;"], {
  stdio: "inherit",
});

function shutdown(signal) {
  proxyServer.close();
  nginx.kill(signal);
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

nginx.on("exit", (code, signal) => {
  proxyServer.close();
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
