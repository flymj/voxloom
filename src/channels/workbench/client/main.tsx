import { createRoot } from "react-dom/client";
import { initSkin } from "@/lib/skins";
import { setLocale } from "@/lib/i18n";
import { trackComposition } from "./composer/ime-guard.ts";
import { App } from "./shell/App.tsx";

setLocale(navigator.language);
initSkin();
trackComposition();

const root = document.getElementById("root");
if (root) createRoot(root).render(<App />);
