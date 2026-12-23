/// <reference types="vite/client" />

// 由 vite.config.ts 的 define 注入（根 package.json 的 version），用于 Service Worker 注册 URL 的版本参数
declare const __APP_VERSION__: string