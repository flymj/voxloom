import { expect, test } from "bun:test";
import { detectTwinReplyDialect, twinReplyArgv } from "../src/accounts/personal-tools/digital-twin/reply-dialect.ts";

const common = {
  canonical_path: "chat.shortcut_messages_reply", cli_path: "chat +messages-reply",
  availability: "available", effect: "write", confirmation: "user_required",
};
const identity = { "message-id": {type:"string"}, "idempotency-key": {type:"string"} };
const classic = {...common, parameters:{
  "conversation-id": {type:"string", required:true}, text: {type:"string", required:true}, ...identity,
}};
const current = {...common, parameters:{group:{type:"string"}, content:{type:"string", required:true}, ...identity},
  constraints: {mutually_exclusive:[["ref-msg-id","message-id"],["uuid","idempotency-key"]], require_one_of:[["ref-msg-id","message-id"]]},
};
const detect = (schema: unknown) => detectTwinReplyDialect(JSON.stringify(schema));

test("an exact CLI schema selects the supported reply flags without any version or commit", () => {
  expect(detect(classic)).toBe("classic58");
  expect(detect(current)).toBe("current");
  const input = {conversationId:"room", text:"多行\n内容", replyToMessageId:"source", expectedSenderId:"person", idempotencyKey:"draft"};
  expect(twinReplyArgv("classic58", input)).toEqual(["chat","+messages-reply","--conversation-id","room","--message-id","source","--text","多行\n内容","--idempotency-key","draft"]);
  expect(twinReplyArgv("current", input)).toEqual(["chat","+messages-reply","--group","room","--message-id","source","--content","多行\n内容","--idempotency-key","draft"]);
});

test("reply detection refuses missing, ambiguous or incompatible command metadata", () => {
  for (const choice of [classic,current]) {
    for (const key of Object.keys(choice.parameters)) {
      const params: Record<string,unknown> = {...choice.parameters};
      delete params[key];
      expect(detect({...choice,parameters:params})).toBeNull();
    }
    for (const changes of [{canonical_path:"other"}, {confirmation:"not_required"}, {effect:"read"}, {availability:"absent"}]) {
      expect(detect({...choice,...changes})).toBeNull();
    }
  }
  const additional = {...current.parameters,target:{type:"string",required:true}};
  expect(detect({...current,parameters:additional})).toBeNull();
  expect(detect({...current,parameters:{...current.parameters,as:{type:"string",default:"bot"}}})).toBeNull();
  expect(detect({...current,constraints:{mutually_exclusive:[["group","content"]]}})).toBeNull();
  expect(detect({...current,constraints:{require_one_of:[["ref-sender","employee-context"]]}})).toBeNull();
  expect(detect({...common,parameters:{...identity,"conversation-id":{type:"string",required:true},text:{type:"string",required:true},
    group:{type:"string"},content:{type:"string"}}})).toBeNull();
});
