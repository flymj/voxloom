import { instructionBlock, orderInstructionBlocks, type InstructionBlock } from "../domain.ts";

/**
 * Run instructions travel twice: as plain `instructions` and, once memory is injected, as named `instructionBlocks`.
 * The RuntimeHost asserts that the former are exactly the block texts in block order, so every stage that adds a text
 * must go through this module instead of touching `instructions` alone.
 */
export interface InstructionCarrier {
  instructions: string[];
  instructionBlocks?: readonly InstructionBlock[] | undefined;
}

function hasBlocks(input: { instructionBlocks?: readonly unknown[] | undefined }): boolean {
  return input.instructionBlocks !== undefined && input.instructionBlocks.length > 0;
}

/** Adds a stable prefix block `name` and its text, keeping both views in sync; without blocks only `instructions` grows. */
export function appendInstruction(input: InstructionCarrier, name: string, text: string): void {
  if (!hasBlocks(input)) {
    input.instructions = [...input.instructions, text];
    return;
  }
  const blocks = orderInstructionBlocks([...input.instructionBlocks!, { name, text, stability: "prefix" as const }]);
  input.instructionBlocks = blocks;
  input.instructions = blocks.map(block => block.text);
}

/**
 * Later stages may rewrite `instructions` as plain strings. Known texts keep their block, new texts become prefix
 * blocks, and the instructions are re-derived from the ordered blocks. No-op without blocks.
 */
export function reconcileInstructionBlocks<T extends InstructionCarrier>(input: T): T {
  if (!hasBlocks(input)) return input;
  const pool = [...input.instructionBlocks!];
  const next = input.instructions.map((text, index): InstructionBlock => {
    const at = pool.findIndex(block => block.text === text);
    return at >= 0 ? pool.splice(at, 1)[0]! : instructionBlock(`instruction_${index}`, text);
  });
  const instructionBlocks = orderInstructionBlocks(next);
  return { ...input, instructionBlocks, instructions: instructionBlocks.map(block => block.text) };
}
