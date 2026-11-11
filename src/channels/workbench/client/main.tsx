import { createRoot } from "react-dom/client";
import { initSkin } from "@/lib/skins";
import { setLocale } from "@/lib/i18n";
import { App } from "./shell/App.tsx";

setLocale(navigator.language);
initSkin();

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
