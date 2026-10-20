import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type CardNode = {
  componentName: string;
  hidden?: boolean;
  props?: { status?: number; hideIcon?: boolean };
  children?: CardNode[];
};

// Model the status-container visibility rule: only the active lifecycle branch
// renders. The native pending component animates independently of text frames.
function renderedNodes(node: CardNode, status: number): CardNode[] {
  if (node.hidden || (node.componentName === "AICardStatusContainer" && node.props?.status !== status)) return [];
  return [node, ...(node.children ?? []).flatMap(child => renderedNodes(child, status))];
}

for (const filename of ["voxloom-ai-card-template.json", "voxloom-code-review-card-template.json"]) {
  test(`${filename} keeps a native activity indicator beside progress and answer text until terminal`, () => {
    const asset = JSON.parse(readFileSync(join(import.meta.dir, "../assets/dingtalk", filename), "utf8"));
    const editor = JSON.parse(asset.editorData);
    const root: CardNode = editor.schema.componentsTree[0];
    const writing = renderedNodes(root, 2);
    expect(writing.some(node => node.componentName === "MarkdownBlock")).toBe(true);
    const indicators = writing.filter(node => node.componentName === "AIPending");
    expect(indicators).toHaveLength(1);
    expect(indicators[0]!.props?.hideIcon).not.toBe(true);
    for (const terminal of [3, 5]) {
      expect(renderedNodes(root, terminal).some(node => node.componentName === "AIPending")).toBe(false);
    }
    expect(renderedNodes(root, 1).some(node => node.componentName === "AIPending")).toBe(true);
  });
}
