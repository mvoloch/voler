// Starts a real server for the tests on a port the system picks, so parallel test files never collide.
import { spawn } from "node:child_process";
import fs from "node:fs";

export async function startServer(env, args = ["src/server.js"]) {
  const proc = spawn(process.execPath, args, { env: { ...env, PORT: "0" }, stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  const base = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(new Error(`server did not start:\n${log}`)); }, 60000);
    const read = (chunk) => {
      log += chunk;
      const m = /Voler on http:\/\/localhost:(\d+)/.exec(log);
      if (m) { clearTimeout(timer); resolve(`http://127.0.0.1:${m[1]}`); }
    };
    proc.stdout.on("data", read);
    proc.stderr.on("data", (c) => { process.stderr.write(c); read(c); });
    proc.once("exit", (code) => { clearTimeout(timer); reject(new Error(`server exited with ${code}:\n${log}`)); });
  });
  // Waits for the process to end before removing its folder: Windows refuses to delete files still in use.
  const stop = async (dir) => {
    if (proc.exitCode === null && proc.signalCode === null) {
      const ended = new Promise((r) => proc.once("exit", r));
      proc.kill();
      await ended;
    }
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  };
  return { proc, base, stop };
}
