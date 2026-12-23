import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)

// 注册 Service Worker（仅生产环境）
// dev 模式下 Vite HMR 与 SW 缓存冲突，不注册
// 注册 URL 带版本参数：每个版本都是全新的缓存 key，浏览器与 CDN 边缘都必然回源拿最新 sw.js。
// 仅靠源站的 no-cache 头不够，CDN 的 Browser Cache TTL 会按 .js 扩展名把它改写成 max-age=14400。
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  navigator.serviceWorker.register(`/sw.js?v=${__APP_VERSION__}`).catch((err) => {
    console.warn('[sw] 注册失败', err)
  })
}
