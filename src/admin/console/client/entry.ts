const root = document.getElementById("console-root");

if (root) {
  root.textContent = "控制台模块已就绪";
  root.setAttribute("aria-busy", "false");
}
