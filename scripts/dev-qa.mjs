/**
 * Shared proxy-test origin ports + dev:qa launcher helper.
 * Sets SONIC_PROXY_TEST_ORIGINS to the exact loopback ports used by qa-proxy.mjs
 * and runs `next dev -H 127.0.0.1` so loopback access stays restricted in prod.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";

export const QA_PROXY_PRIMARY_PORT = 4101;
export const QA_PROXY_SECONDARY_PORT = 4102;
export const QA_PROXY_UNLISTED_PORT = 4103;
export const QA_PROXY_TEST_ORIGINS = [
  `127.0.0.1:${QA_PROXY_PRIMARY_PORT}`,
  `127.0.0.1:${QA_PROXY_SECONDARY_PORT}`,
];

const nextBin = path.join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
const extraArgs = process.argv.slice(2);

const env = {
  ...process.env,
  SONIC_PROXY_TEST_ORIGINS:
    process.env.SONIC_PROXY_TEST_ORIGINS || QA_PROXY_TEST_ORIGINS.join(","),
  PROXY_HEADER_TIMEOUT_MS: process.env.PROXY_HEADER_TIMEOUT_MS || "2000",
};

console.log(
  `[dev:qa] Starting next dev on 127.0.0.1 (SONIC_PROXY_TEST_ORIGINS=${env.SONIC_PROXY_TEST_ORIGINS}, PROXY_HEADER_TIMEOUT_MS=${env.PROXY_HEADER_TIMEOUT_MS})`,
);

const child = spawn(process.execPath, [nextBin, "dev", "-H", "127.0.0.1", ...extraArgs], {
  cwd: process.cwd(),
  env,
  stdio: "inherit",
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 0);
});
