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

  test("automatically uses one guest session for public direct chat and live events", async () => {
    const guestToken = `vlg_${"g".repeat(43)}`;
    const requests: Array<{ path: string; authorization: string | null }> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const authorization = request.headers.get("authorization");
        requests.push({ path, authorization });
        if (path === "/api/chat/v1/session") {
          if (authorization !== null) return Response.json({ code: "unexpected_authorization" }, { status: 400 });
          return Response.json({
            user: { userId: "guest-1", username: "guest", displayName: "Guest", enabled: true },
            actor: { id: "human:guest-1", kind: "human", handle: "guest", displayName: "Guest" },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            eventCursor: 0,
            guestToken,
          });
        }
        if (authorization !== `Bearer ${guestToken}`) return Response.json({ code: "unauthorized" }, { status: 401 });
        if (path === "/api/chat/v1/rooms/direct") {
          return Response.json({ room: { id: "room-1", kind: "direct", title: "Public", members: [] } });
        }
        if (path === "/api/chat/v1/rooms") {
          return Response.json({ rooms: [{ id: "room-1", kind: "direct", title: "Public", members: [] }] });
        }
        if (path === "/api/chat/v1/rooms/room-1/messages") {
          return request.method === "POST"
            ? Response.json({ message: { id: "message-1", body: "Hello" } })
            : Response.json({ messages: [{ id: "message-1", body: "Hello" }], nextBefore: null });
        }
        if (path === "/api/chat/v1/live") {
          return new Response('id: 1\ndata: {"type":"message"}\n\n', {
            headers: { "content-type": "text/event-stream" },
          });
        }
        return Response.json({ code: "not_found" }, { status: 404 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({ server: server.url.origin, credential: null });
      const room = await plugin.client.openDirect({ ownerAccountId: "owner-1", agentId: "public-1" });
      expect(room.id).toBe("room-1");
      expect(await plugin.client.rooms()).toHaveLength(1);
      expect(await plugin.client.send(room.id, "Hello", "message-1")).toEqual({ id: "message-1", body: "Hello" });
      expect((await plugin.client.messages(room.id)).messages).toEqual([{ id: "message-1", body: "Hello" }]);
      let opened = 0;
      const live = plugin.client.live(new AbortController().signal, () => { opened++; });
      expect((await live.next()).value?.event.type).toBe("message");
      await live.return();
      expect(opened).toBe(1);
      expect(requests.filter(({ path }) => path === "/api/chat/v1/session")).toHaveLength(1);
      expect(requests.slice(1).every(({ authorization }) => authorization === `Bearer ${guestToken}`)).toBe(true);
    } finally {
      server.stop(true);
    }
  });

  test("keeps explicit credentials and renews guest identity after clearing credentials", async () => {
    const guestTokens = [`vlg_${"a".repeat(43)}`, `vlg_${"b".repeat(43)}`];
    let sessions = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const authorization = request.headers.get("authorization");
        if (path === "/api/chat/v1/session") {
          if (authorization !== null) return Response.json({ code: "unexpected_authorization" }, { status: 400 });
          const guestToken = guestTokens[sessions++];
          return Response.json({
            user: { userId: `guest-${sessions}`, username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken,
          });
        }
        if (path !== "/api/chat/v1/rooms") return Response.json({ code: "not_found" }, { status: 404 });
        if (!["Bearer user-token-1", "Bearer user-token-2", ...guestTokens.map(token => `Bearer ${token}`)].includes(authorization ?? "")) {
          return Response.json({ code: "unauthorized" }, { status: 401 });
        }
        return Response.json({ rooms: [{ id: authorization, kind: "direct", title: "", members: [] }] });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({
        server: server.url.origin,
        credential: { kind: "token", value: "user-token-1" },
      });
      expect((await plugin.client.rooms())[0]?.id).toBe("Bearer user-token-1");
      expect(sessions).toBe(0);
      plugin.setCredential(null);
      expect((await plugin.client.rooms())[0]?.id).toBe(`Bearer ${guestTokens[0]}`);
      plugin.setCredential({ kind: "token", value: "user-token-2" });
      expect((await plugin.client.rooms())[0]?.id).toBe("Bearer user-token-2");
      plugin.setCredential(null);
      expect((await plugin.client.rooms())[0]?.id).toBe(`Bearer ${guestTokens[1]}`);
      expect(sessions).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("reuses a guest token from an explicit session read", async () => {
    const guestToken = `vlg_${"s".repeat(43)}`;
    let issued = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/chat/v1/session") {
          issued++;
          return Response.json({
            user: { userId: "guest-1", username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken,
          });
        }
        if (path === "/api/chat/v1/rooms" && request.headers.get("authorization") === `Bearer ${guestToken}`) {
          return Response.json({ rooms: [] });
        }
        return Response.json({ code: "unauthorized" }, { status: 401 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({ server: server.url.origin, credential: null });
      expect((await plugin.client.session()).user.userId).toBe("guest-1");
      expect(await plugin.client.rooms()).toEqual([]);
      expect(issued).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("shares an in-flight guest session with a concurrent direct-room request", async () => {
    const guestTokens = [`vlg_${"a".repeat(43)}`, `vlg_${"b".repeat(43)}`];
    let sessions = 0;
    let releaseFirst!: () => void;
    let firstSeen!: () => void;
    const firstResponse = new Promise<void>(resolve => { releaseFirst = resolve; });
    const firstRequest = new Promise<void>(resolve => { firstSeen = resolve; });
    const rooms = new Map<string, string>();
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const path = new URL(request.url).pathname;
        const authorization = request.headers.get("authorization") ?? "";
        if (path === "/api/chat/v1/session") {
          const number = ++sessions;
          if (number === 1) {
            firstSeen();
            await firstResponse;
          }
          return Response.json({
            user: { userId: `guest-${number}`, username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken: guestTokens[number - 1],
          });
        }
        if (path === "/api/chat/v1/rooms/direct") {
          const roomId = `room-${rooms.size + 1}`;
          rooms.set(authorization, roomId);
          return Response.json({ room: { id: roomId, kind: "direct", title: "Public", members: [] } });
        }
        if (path === "/api/chat/v1/rooms") {
          const roomId = rooms.get(authorization);
          return Response.json({ rooms: roomId === undefined ? [] : [{ id: roomId, kind: "direct", title: "Public", members: [] }] });
        }
        return Response.json({ code: "not_found" }, { status: 404 });
      },
    });
    try {
      const client = createVoxLoomPlugin({ server: server.url.origin, credential: null }).client;
      const session = client.session();
      await firstRequest;
      const direct = client.openDirect({ ownerAccountId: "owner-1", agentId: "public-1" });
      await Bun.sleep(20);
      releaseFirst();
      const [identity, room] = await Promise.all([session, direct]);
      expect(identity.user.userId).toBe("guest-1");
      expect(sessions).toBe(1);
      expect((await client.rooms()).map(item => item.id)).toEqual([room.id]);
    } finally {
      releaseFirst();
      server.stop(true);
    }
  });

  test("reissues an expired guest token and retries the failed request once", async () => {
    const guestTokens = [`vlg_${"x".repeat(43)}`, `vlg_${"y".repeat(43)}`];
    const directAuthorizations: Array<string | null> = [];
    let sessions = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const authorization = request.headers.get("authorization");
        if (path === "/api/chat/v1/session") {
          const guestToken = guestTokens[sessions++];
          return Response.json({
            user: { userId: `guest-${sessions}`, username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken,
          });
        }
        if (path === "/api/chat/v1/rooms/direct") {
          directAuthorizations.push(authorization);
          if (authorization === `Bearer ${guestTokens[1]}`) {
            return Response.json({ room: { id: "renewed-room", kind: "direct", title: "Public", members: [] } });
          }
          return Response.json({ code: "unauthorized" }, { status: 401 });
        }
        return Response.json({ code: "not_found" }, { status: 404 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({ server: server.url.origin, credential: null });
      expect((await plugin.client.openDirect({ ownerAccountId: "owner-1", agentId: "public-1" })).id).toBe("renewed-room");
      expect(sessions).toBe(2);
      expect(directAuthorizations).toEqual([`Bearer ${guestTokens[0]}`, `Bearer ${guestTokens[1]}`]);
    } finally {
      server.stop(true);
    }
  });

  test("stops after one guest renewal when the server still rejects the request", async () => {
    let sessions = 0;
    let rooms = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/chat/v1/session") {
          sessions++;
          return Response.json({
            user: { userId: `guest-${sessions}`, username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken: `vlg_${String(sessions).repeat(43)}`,
          });
        }
        if (path === "/api/chat/v1/rooms") rooms++;
        return Response.json({ code: "unauthorized" }, { status: 401 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({ server: server.url.origin, credential: null });
      await expect(plugin.client.rooms()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
      expect(sessions).toBe(2);
      expect(rooms).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("reissues an expired guest token when reading session", async () => {
    const guestTokens = [`vlg_${"j".repeat(43)}`, `vlg_${"k".repeat(43)}`];
    let sessions = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const authorization = request.headers.get("authorization");
        if (path === "/api/chat/v1/session") {
          if (authorization === `Bearer ${guestTokens[0]}`) return Response.json({ code: "unauthorized" }, { status: 401 });
          if (authorization !== null) return Response.json({ code: "unexpected_authorization" }, { status: 400 });
          const guestToken = guestTokens[sessions++];
          return Response.json({
            user: { userId: `guest-${sessions}`, username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken,
          });
        }
        if (path === "/api/chat/v1/rooms" && authorization === `Bearer ${guestTokens[1]}`) {
          return Response.json({ rooms: [] });
        }
        return Response.json({ code: "unauthorized" }, { status: 401 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({ server: server.url.origin, credential: null });
      expect((await plugin.client.session()).user.userId).toBe("guest-1");
      expect((await plugin.client.session()).user.userId).toBe("guest-2");
      expect(await plugin.client.rooms()).toEqual([]);
      expect(sessions).toBe(2);
    } finally {
      server.stop(true);
    }
  });

  test("reissues an expired guest token when opening the live stream", async () => {
    const guestTokens = [`vlg_${"l".repeat(43)}`, `vlg_${"m".repeat(43)}`];
    let sessions = 0;
    const liveAuthorizations: Array<string | null> = [];
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        const authorization = request.headers.get("authorization");
        if (path === "/api/chat/v1/session") {
          const guestToken = guestTokens[sessions++];
          return Response.json({
            user: { userId: `guest-${sessions}`, username: "guest", displayName: "Guest", enabled: true },
            capabilities: { registration: false, userTokenLogin: false, groupRooms: false },
            guestToken,
          });
        }
        if (path === "/api/chat/v1/live") {
          liveAuthorizations.push(authorization);
          if (authorization === `Bearer ${guestTokens[1]}`) {
            return new Response('id: 2\ndata: {"type":"message"}\n\n', {
              headers: { "content-type": "text/event-stream" },
            });
          }
          return Response.json({ code: "unauthorized" }, { status: 401 });
        }
        return Response.json({ code: "not_found" }, { status: 404 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({ server: server.url.origin, credential: null });
      const live = plugin.client.live(new AbortController().signal, () => {});
      expect((await live.next()).value?.event.type).toBe("message");
      await live.return();
      expect(sessions).toBe(2);
      expect(liveAuthorizations).toEqual([`Bearer ${guestTokens[0]}`, `Bearer ${guestTokens[1]}`]);
    } finally {
      server.stop(true);
    }
  });

  test("does not replace a rejected explicit token with a guest session", async () => {
    let sessions = 0;
    let rooms = 0;
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const path = new URL(request.url).pathname;
        if (path === "/api/chat/v1/session") sessions++;
        if (path === "/api/chat/v1/rooms") {
          rooms++;
          expect(request.headers.get("authorization")).toBe("Bearer invalid-user-token");
        }
        return Response.json({ code: "unauthorized" }, { status: 401 });
      },
    });
    try {
      const plugin = createVoxLoomPlugin({
        server: server.url.origin,
        credential: { kind: "token", value: "invalid-user-token" },
      });
      await expect(plugin.client.rooms()).rejects.toMatchObject({ status: 401, code: "unauthorized" });
      expect(sessions).toBe(0);
      expect(rooms).toBe(1);
    } finally {
      server.stop(true);
    }
  });
});
