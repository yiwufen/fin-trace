// Service Worker 注册契约：注册 URL 必须带版本参数，版本号来自根 package.json 并由 Vite define 注入。
// 运行：npx tsx tests/unit/sw-registration.test.ts

import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = process.cwd();
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

const main = read("web/src/main.tsx");
const vite = read("web/vite.config.ts");
const sw = read("web/public/sw.js");
const pkg = JSON.parse(read("package.json")) as { version: string };

// 每个 version 都是全新的缓存 key，浏览器与 CDN 边缘都必然回源；去掉 ?v= 会让 sw.js 的分发退回到依赖 CDN 头。
assert.match(main, /register\(`\/sw\.js\?v=\$\{__APP_VERSION__\}`\)/, "注册 URL 必须是 /sw.js?v=${__APP_VERSION__}");
assert.match(main, /import\.meta\.env\.PROD && 'serviceWorker' in navigator/, "只在生产环境注册");
assert.match(vite, /__APP_VERSION__:\s*JSON\.stringify\(pkg\.version\)/, "Vite 必须把根 package.json 的 version 注入为 __APP_VERSION__");
assert.match(vite, /readFileSync\(new URL\('\.\.\/package\.json', import\.meta\.url\)/, "版本号来源必须是根 package.json");
assert.match(read("web/src/vite-env.d.ts"), /declare const __APP_VERSION__: string/, "__APP_VERSION__ 需有全局类型声明");
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, "根 package.json version 必须是语义化版本");
// sw.js 自身对 URL 的判断只用 origin 与 pathname，query 不影响路由。
assert.match(sw, /url\.origin !== self\.location\.origin/, "SW 路由只比较 origin");

console.log(`SW 注册契约：通过（version ${pkg.version}）`);