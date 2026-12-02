import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

function nodes(value: unknown): Array<Record<string, any>> {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (typeof value !== 'object' || value === null) return [];
  const node = value as Record<string, any>;
  return [...(node.componentName && node.props ? [node] : []), ...Object.values(node).flatMap(nodes)];
}

for (const filename of ['voxloom-ai-card-template.json', 'voxloom-code-review-card-template.json']) {
  test(`${filename} compiles question choices as native host-token callbacks`, () => {
    const document = JSON.parse(readFileSync(new URL(`../assets/dingtalk/${filename}`, import.meta.url), 'utf8'));
    const editor = JSON.parse(document.editorData);
    const variable = editor.variableList.find((v: any) => v.name === 'questionChoices');
    expect(variable).toMatchObject({ type: 'loopArray', private: false });
    expect(variable.schema.map((v: any) => [v.name, v.type])).toEqual([['label', 'string'], ['token', 'string'], ['choiceIndex', 'number']]);
    const loops = nodes(editor.schema.componentsTree).filter(n => n.componentName === 'Loop' && n.props.listData?.variable === 'questionChoices');
    expect(loops.length).toBeGreaterThan(0);
    for (const loop of loops) {
      const button = nodes(loop.children).find(n => n.componentName === 'SingleButton');
      expect(button?.props).toMatchObject({ actionType: 'request', disabledWhileForward: true,
        actionId: { content: 'voxloom_question_reply' }, text: { content: '${loop.label}' } });
      expect(button?.props.params.map((v: any) => [v.name, v.variable, v.variableType])).toEqual([
        ['token', 'questionChoices[0].token', 'loop'], ['choiceIndex', 'questionChoices[0].choiceIndex', 'loop'],
      ]);
    }
    expect(editor.mockData.cardData.questionChoices).toEqual([]);
    // The compiled client template must carry the same data source and callback,
    // so publishing the export does not silently drop editor-only components.
    expect(document.widgetInfo).toContain('<ListLayout');
    expect(document.widgetInfo).toContain('data.cardData.questionChoices');
    expect(document.widgetInfo).toContain('dtSendOutData');
    expect(document.widgetInfo).toContain('voxloom_question_reply');
  });
}


for (const filename of ['voxloom-ai-card-template.json', 'voxloom-code-review-card-template.json']) {
  test(`${filename} keeps progress in five plain native rows outside streamed Markdown`, () => {
    const document = JSON.parse(readFileSync(new URL(`../assets/dingtalk/${filename}`, import.meta.url), 'utf8'));
    const editor = JSON.parse(document.editorData);
    const rows = nodes(editor.schema.componentsTree).filter(n=>/^node_voxloom_progress_line_[1-5]$/.test(n.id));
    expect(rows).toHaveLength(5);
    for (let i=1;i<=5;i++) {
      expect(editor.variableList.find((v:any)=>v.name===`progressLine${i}`)).toMatchObject({type:'string',private:false});
      expect(rows.find(n=>n.id===`node_voxloom_progress_line_${i}`)).toMatchObject({componentName:'BaseText',props:{text:{content:'${progressLine'+i+'}'},maxLine:{value:1}}});
      expect(document.widgetInfo).toContain(`data.cardData.progressLine${i}`);
      const nativeRow=document.widgetInfo.match(new RegExp(`<FastTextView userId="node_voxloom_progress_line_${i}"[^>]*>`))?.[0];
      expect(nativeRow).toContain("data.cardData.flowStatus");
    }
  });

  test(`${filename} conditionally hides empty footer metadata, images, and question loops`, () => {
    const document = JSON.parse(readFileSync(new URL(`../assets/dingtalk/${filename}`, import.meta.url), 'utf8'));
    const editor = JSON.parse(document.editorData);
    const all = nodes(editor.schema.componentsTree);
    for (const [id, variable] of [
      ['node_ocmtgx85tgj', 'generationMeta'],
      ['node_voxloop1', 'loopArray'],
      ['node_voxloop2', 'loopArray'],
      ['node_voxloom_question_loop_2', 'questionChoices'],
      ['node_voxloom_question_loop_3', 'questionChoices'],
    ] as const) {
      const node = all.find(n => n.id === id);
      expect(node?.props?.visible).toMatchObject({
        type: 'dynamicVisible',
        valueType: 'condition',
        condition: { op: 'and', conditions: [expect.objectContaining({ op: 'isNotEmpty', variable })] },
      });
    }
    expect(document.widgetInfo).toContain('userId="voxloom_question_choices" visibility="@triple{@not{@isEmpty{@data{data.cardData.questionChoices}}}');
  });
}
