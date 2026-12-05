import {expect,test} from "bun:test";
import {acceptsTwinReplySchema,pinnedTwinReplyDialect,twinReplyArgv} from "../src/accounts/personal-tools/digital-twin/reply-dialect.ts";

const schema={canonical_path:"chat.shortcut_messages_reply",cli_path:"chat +messages-reply",availability:"available",effect:"write",confirmation:"user_required",parameters:{
  "conversation-id":{type:"string",required:true},text:{type:"string",required:true},"message-id":{type:"string"},"idempotency-key":{type:"string"},
}};
test("only the reviewed release/commit pairs select their reply flags",()=>{
  expect(pinnedTwinReplyDialect("Version: v1.0.58\nCommit: 1b06d010")).toBe("classic58");
  expect(pinnedTwinReplyDialect("Version: v1.0.67\nCommit: 63a7c49")).toBe("current");
  for(const text of ["Version: v1.0.58\nCommit: 70323e1","Version: v1.0.59\nCommit: 1b06d010","Version: v1.0.58\nCommit: 1b06"])expect(pinnedTwinReplyDialect(text)).toBeNull();
});
test("the 1.0.58 format requires confirmation, plaintext, the reference and an idempotency key",()=>{
  expect(acceptsTwinReplySchema("classic58",JSON.stringify(schema))).toBe(true);
  expect(acceptsTwinReplySchema("current",JSON.stringify(schema))).toBe(false);
  for(const key of Object.keys(schema.parameters)){
    const params={...schema.parameters};delete params[key as keyof typeof params];
    expect(acceptsTwinReplySchema("classic58",JSON.stringify({...schema,parameters:params}))).toBe(false);
  }
  for(const changes of [{canonical_path:"other"}, {confirmation:"not_required"},{effect:"read"},{availability:"absent"}]){
    expect(acceptsTwinReplySchema("classic58",JSON.stringify({...schema,...changes}))).toBe(false);
  }
  const input={conversationId:"room",text:"多行\n内容",replyToMessageId:"source",expectedSenderId:"person",idempotencyKey:"draft"};
  expect(twinReplyArgv("classic58",input)).toEqual(["chat","+messages-reply","--conversation-id","room","--message-id","source","--text","多行\n内容","--idempotency-key","draft"]);
});
