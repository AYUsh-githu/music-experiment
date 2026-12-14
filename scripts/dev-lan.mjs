/**
 * Starts Next.js bound to 0.0.0.0 for intentional LAN / mobile access and prints
 * a reminder that remote hostnames/IPs must be opted into SONIC_ALLOWED_HOSTS.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";

const mode = process.argv[2] === "start" ? "start" : "dev";
const extraArgs = process.argv.slice(3);
const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");

console.log("[sonic] Binding 0.0.0.0 for LAN access.");
console.log(
  "[sonic] Reminder: add your LAN IP/hostname (e.g. SONIC_ALLOWED_HOSTS=192.168.1.50:3000) or non-loopback requests will receive 403 FORBIDDEN_ORIGIN.",
);

const child = spawn(process.execPath, [nextBin, mode, "-H", "0.0.0.0", ...extraArgs], {
  cwd: process.cwd(),
  env: process.env,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
