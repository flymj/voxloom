export function normalizeSkillLink(input: { source: string; ref?: string; subdirectory?: string }): { source: string; ref?: string; subdirectory?: string } {
  const source = input.source.trim().replace(/\/,\s*$/u, "/");
  if (/^[\w.-]+@[\w.-]+:[^\s]+$/u.test(source)) return { ...input, source };
  let url: URL;
  try { url = new URL(source); } catch { throw new Error("请输入 HTTPS 仓库或压缩包链接。"); }
  if (!["https:", "ssh:"].includes(url.protocol) || (url.protocol === "https:" && (url.username || url.password)) || /[\u0000-\u0020\u007f]/u.test(source)) throw new Error("链接必须使用 HTTPS 或 SSH，且不能包含密码。");
  if (/\.(zip|tgz|tar\.gz)$/iu.test(url.pathname)) return { ...input, source: url.href };
  if (url.search || url.hash) throw new Error("仓库链接不能包含查询参数或片段。");
  const parts = url.pathname.split("/").filter(Boolean);
  let ref = input.ref, subdirectory = input.subdirectory;
  const tree = parts.indexOf("tree");
  if (tree >= 2) {
    ref ??= decodeURIComponent(parts[tree + 1] ?? "");
    subdirectory ??= parts.slice(tree + 2).map(decodeURIComponent).join("/");
    parts.splice(parts[tree - 1] === "-" ? tree - 1 : tree);
  }
  if (parts.length < 2) throw new Error("请提供包含组织和仓库名称的完整链接。");
  url.pathname = "/" + parts.join("/");
  if (["code.alibaba-inc.com", "github.com", "gitlab.com"].includes(url.hostname) && !url.pathname.endsWith(".git")) url.pathname += ".git";
  return { source: url.href, ...(ref ? { ref } : {}), ...(subdirectory ? { subdirectory } : {}) };
}
