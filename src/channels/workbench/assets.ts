export const WORKBENCH_ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" role="img" aria-label="VoxLoom">
<defs><linearGradient id="tile" x1="0" x2="1" y1="0" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#075F54"/><stop offset="1" stop-color="#092E38"/></linearGradient></defs>
<rect x="8" y="8" width="240" height="240" rx="57" fill="url(#tile)"/>
<rect x="9.3" y="9.3" width="237.4" height="237.4" rx="55.7" fill="none" stroke="#85EAC5" stroke-opacity=".24" stroke-width="2.6"/>
<path fill="#85EAC5" d="M156 100h26q19 0 19 19v37q0 19-19 19h-5v17q0 5-5 2l-23-19h-24q-19 0-19-19v-12h31q19 0 19-19Z"/><path fill="#EAFFF6" d="M57 87q0-18 18-18h63q18 0 18 18v29q0 18-18 18h-31l-23 18q-5 4-5-3v-15h-4q-18 0-18-18Z"/><path d="M82 101h48" stroke="#092E38" stroke-width="9" stroke-linecap="round"/></svg>`;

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
