import { describe, expect, test } from "bun:test";
import { createVoxLoomPlugin, groupTasks, type TaskCard } from "../src/index.ts";

describe("voxloom plugin", () => {
  test("groups task cards into board columns", () => {
    const tasks: TaskCard[] = [
      { id: "a", roomId: "r", title: "review", status: "running", assignee: "agent:reviewer" },
      { id: "b", roomId: "r", title: "write", status: "queued", assignee: null },
    ];
    const board = groupTasks(tasks);
    expect(board.find((column) => column.status === "queued")?.tasks.map((task) => task.id)).toEqual(["b"]);
    expect(board.find((column) => column.status === "running")?.tasks.map((task) => task.id)).toEqual(["a"]);
    expect(board.find((column) => column.status === "completed")?.tasks).toEqual([]);
  });

  test("loads agents, rooms, and an empty board when tasks are absent", async () => {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/chat/v1/agents") return Response.json({ agents: [] });
        if (path === "/api/chat/v1/rooms") return Response.json({ rooms: [{ id: "room-1", kind: "direct", title: "", members: [] }] });
        if (path === "/api/chat/v1/tasks") return Response.json({ code: "not_found" }, { status: 404 });
        return new Response("no", { status: 500 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({
        server: server.url.origin,
        credential: { kind: "token", value: "user-token" },
      });
      expect(plugin.id).toBe("voxloom");
      expect(plugin.capabilities).toContain("discussion");
      expect(plugin.capabilities).toContain("task-board");
      expect(await plugin.client.rooms()).toHaveLength(1);
      expect(await plugin.client.board()).toHaveLength(7);
    } finally {
      server.stop(true);
    }
  });
});
