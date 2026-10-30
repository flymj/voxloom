import { expect, test } from "bun:test";
import { DwsEventDecoder } from "../src/accounts/personal-tools/digital-twin/dws-port.ts";

test("fragmented event lines recover after malformed input and ready is distinct from subscription", () => {
  const decoder = new DwsEventDecoder();
  expect(decoder.stderr("[event] subscribed event_key=x\n")).toEqual([]);
  expect(decoder.stderr("[event] rea")).toEqual([]);
  expect(decoder.stderr("dy event_key=x bus_pid=1 subscribe_id=s\n")).toEqual([{ type: "ready" }]);
  expect(decoder.stdout("{bad}\n{\"type\":\"user_im_message_receive_group\",\"conversation_id\":\"room\",\"message_id\":\"m\",\"sender_open_dingtalk_id\":\"u\",\"content\":\"he")).toEqual([]);
  expect(decoder.stdout("llo\"}\n")).toEqual([{ type: "message", conversationId: "room", messageId: "m", senderId: "u", text: "hello" }]);
});

test("at-me uses the provider event type and stable identifiers, not text", () => {
  const decoder = new DwsEventDecoder();
  expect(decoder.stdout(JSON.stringify({ type: "user_im_message_receive_at", conversation_id: "room", message_id: "m", sender_open_dingtalk_id: "u", content: "hello" }) + "\n"))
    .toEqual([{ type: "mention", conversationId: "room", messageId: "m", senderId: "u", text: "hello" }]);
});
