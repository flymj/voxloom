import { describe, expect, test } from "bun:test";
import { instructionBlock } from "../src/domain.ts";
import { appendInstruction, reconcileInstructionBlocks } from "../src/runtime/instruction-blocks.ts";

describe("instruction blocks", () => {
  test("appendInstruction without blocks only appends to instructions", () => {
    const input: { instructions: string[]; instructionBlocks?: ReturnType<typeof instructionBlock>[] } = { instructions: ["a"] };
    appendInstruction(input, "machines", "M");
    expect(input).toEqual({ instructions: ["a", "M"] });
  });

  test("appendInstruction with blocks adds a prefix block before suffix memory and keeps both views equal", () => {
    const input = { instructions: ["base", "MEMORY_PROFILE x"], instructionBlocks: [instructionBlock("agent_instructions", "base"), instructionBlock("memory_profile", "MEMORY_PROFILE x")] };
    appendInstruction(input, "agent_self", "SELF");
    appendInstruction(input, "native_cli_guidance", "CLI");
    expect(input.instructions).toEqual(["base", "SELF", "CLI", "MEMORY_PROFILE x"]);
    expect(input.instructionBlocks.map(b => b.text)).toEqual(input.instructions);
    expect(input.instructionBlocks.map(b => b.stability)).toEqual(["prefix", "prefix", "prefix", "suffix"]);
  });

  test("reconcileInstructionBlocks keeps known blocks, turns new texts into prefix blocks and is a no-op without blocks", () => {
    const plain = { instructions: ["x"] };
    expect(reconcileInstructionBlocks(plain)).toBe(plain);
    const input = { instructions: ["base", "MEMORY_PROFILE x", "extra"], instructionBlocks: [instructionBlock("agent_instructions", "base"), instructionBlock("memory_profile", "MEMORY_PROFILE x")] };
    const out = reconcileInstructionBlocks(input);
    expect(out.instructionBlocks.map(b => b.name)).toEqual(["instruction_2", "agent_instructions", "memory_profile"]);
    expect(out.instructions).toEqual(out.instructionBlocks.map(b => b.text));
    expect(out.instructionBlocks.find(b => b.text === "extra")!.stability).toBe("prefix");
  });
});
