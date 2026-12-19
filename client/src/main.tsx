import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

createRoot(document.getElementById("root")!).render(<App />);

// PWA: installable from the browser ("Add to Home Screen" / "Install app"). Production
// builds only. The worker never caches /api or /ws, so live bars and signals always come
// from the network. Browsers only allow service workers on https or localhost; on a plain
// http LAN address the app still runs, just without the offline shell.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}
