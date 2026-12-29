// The Swift host owns stdin. Even an abnormal app exit closes it.
const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");
const fs = require("node:fs");
const root = process.cwd();
const [port, sync] = process.argv.slice(2).map(Number);
const host = "127.0.0.1";
const db = path.join(root, "inbox.db");
process.umask(0o077);
Object.assign(process.env, {
  NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1",
  PORT: String(port), WEB_URL: "http://" + host + ":" + port,
  SYNC_CONTROL_HOST: host, SYNC_CONTROL_PORT: String(sync),
  SYNC_CONTROL_URL: "http://" + host + ":" + sync,
  DATA_DIR: root, DATABASE_URL: "file:" + db,
  X_MAUTRIX_BINARY: path.join(root, "bin/x-mautrix-bridge"),
  PATH: path.join(root,"bin") + ":" + process.env.PATH
});
const children = new Set();
let stopping = false;
function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const child of children) child.kill("SIGTERM");
  if (!children.size) process.exit(code);
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
    process.exit(code);
  }, 8000).unref();
  process.stdin.pause();
  process.exitCode = code;
}
process.stdin.resume();
process.stdin.on("end", () => stop());
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => stop());
function run(args, worker = false) {
  if (stopping) return;
  const child = spawn(process.execPath, args, {stdio:["ignore","inherit","inherit"]});
  children.add(child);
  child.once("error", () => stop(1));
  child.once("exit", () => {
    children.delete(child);
    if (stopping) return;
    if (worker) setTimeout(() => run(args, true), 5000);
    else stop(1);
  });
}
function check(port) {
  return new Promise((resolve,reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, host, () => server.close(resolve));
  });
}
Promise.all([check(port), check(sync)]).then(() => {
  const key = path.join(root, ".service-key");
  if (!fs.existsSync(key) && !fs.existsSync(db))
    fs.writeFileSync(key, require("node:crypto").randomBytes(32).toString("hex"), {flag:"wx",mode:0o600});
  process.env.APP_ENCRYPTION_KEY = fs.readFileSync(key, "utf8");
  if (!/^[a-f0-9]{64}$/.test(process.env.APP_ENCRYPTION_KEY)) throw Error("Invalid local key");
  if (!fs.existsSync(db)) fs.copyFileSync("prisma/blank.db", db, fs.constants.COPYFILE_EXCL);
  run(["node_modules/next/dist/bin/next","start","-H",host,"-p",String(port)]);
  run(["--import","tsx","sync/worker.ts"], true);
}).catch(() => stop(1));
