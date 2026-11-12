export const WORKBENCH_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="VoxLoom">
  <rect width="64" height="64" rx="14" fill="#141414"/>
  <path d="M14 44 L24 18 L32 34 L40 18 L50 44" fill="none" stroke="#ff6a3d" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

export const WORKBENCH_MANIFEST = `${JSON.stringify({
  name: "VoxLoom",
  short_name: "VoxLoom",
  description: "本地 Agent 工作台",
  start_url: "/",
  display: "standalone",
  background_color: "#0f1012",
  theme_color: "#0f1012",
  icons: [
    {
      src: "/assets/app.svg",
      sizes: "any",
      type: "image/svg+xml",
      purpose: "any",
    },
  ],
}, null, 2)}\n`;
