export const CONSOLE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <title>VoxLoom · Operations Loom</title>
  <link rel="stylesheet" href="/assets/console.css">
</head>
<body>
  <main id="app" aria-live="polite">
    <h1>VoxLoom</h1>
    <p>正在连接本地操作台…</p>
  </main>
  <script type="module" src="/assets/console.js"></script>
</body>
</html>`;

export const CONSOLE_CSS = `
:root { color: #1d211b; background: #f2efe5; font-family: Georgia, serif; }
body { margin: 0; min-height: 100vh; }
#app { max-width: 76rem; margin: 0 auto; padding: 4rem 2rem; }
h1 { font-size: clamp(3rem, 8vw, 7rem); margin: 0; letter-spacing: -.06em; }
p { font-family: ui-monospace, monospace; }
`;

export const CONSOLE_JS = `
const token = new URLSearchParams(location.hash.slice(1)).get('token') || '';
const app = document.querySelector('#app');
async function boot() {
  if (!token) throw new Error('缺少本地控制台令牌');
  const response = await fetch('/api/admin/v1/overview', {
    headers: { Authorization: 'Bearer ' + token }
  });
  if (!response.ok) throw new Error('本地控制台认证失败');
  const overview = await response.json();
  app.innerHTML = '<h1>VoxLoom</h1><p>本地操作台已连接 · ' + overview.agents.total + ' Agents</p>';
}
boot().catch((error) => {
  app.innerHTML = '<h1>VoxLoom</h1><p role="alert">' + String(error.message || error) + '</p>';
});
`;
