// Copies the Semaphore v4 depth-16 proving files from npm into the web app, so browsers never
// fetch them from a third-party CDN.
import fs from "node:fs";
import path from "node:path";
import { ROOT } from "./lib.mjs";

const src = path.join(ROOT, "node_modules", "@zk-kit", "semaphore-artifacts");
const dst = path.join(ROOT, "web", "public", "zk");
fs.mkdirSync(dst, { recursive: true });
for (const f of ["semaphore-16.wasm", "semaphore-16.zkey"]) fs.copyFileSync(path.join(src, f), path.join(dst, f));
console.log("copied semaphore-16 artifacts to web/public/zk");
