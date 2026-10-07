/** Bun text imports of embedded Markdown (import x from "./f.md" with { type: "text" }). */
declare module "*.md" {
  const text: string;
  export default text;
}
