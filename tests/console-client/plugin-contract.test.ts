import { expect, test } from "bun:test";
import { parsePluginCatalog, parsePluginSession, authorizationLink } from "../../src/admin/console/client/features/personal-account/plugin-contract.ts";
import { plugin, session, connected } from "./support/plugin-fixtures.ts";
test("catalog boundaries reject duplicates, extras, inconsistent identity and excessive arrays", () => {
  expect(parsePluginCatalog([])).toEqual([]); expect(parsePluginCatalog(Array.from({length: 256}, (_, i) => plugin("tool-" + i)))).toHaveLength(256);
  for (const rows of [[plugin(), plugin()], Array.from({length: 257}, (_, i) => plugin("tool-" + i)), [{...plugin(), root: "/secret"}], [{...plugin(), installation: {...plugin().installation, pluginId: "other"}}], [{...plugin(), account: connected("other")}], [{...plugin(), authKinds: ["device_code", "device_code"]}]]) expect(() => parsePluginCatalog(rows)).toThrow();
  const item = plugin(); item.configFields = Array.from({length: 65}, (_, i) => ({key: "key" + i, type: "text", label: "Field", required: false})); expect(() => parsePluginCatalog([item])).toThrow();
});
test("all configuration field boundaries use strict union validation", () => {
  const item = plugin(); const field = {key: "region", type: "select", label: "Region", required: false, options: [{value: "cn", label: "China"}], default: "cn"};
  for (const bad of [{...field, options: []}, {...field, options: [...field.options, ...field.options]}, {...field, default: "missing"}, {...field, secret: true}, {...field, options: Array.from({length: 257}, (_, i) => ({value: String(i), label: "Option"}))}, {...field, label: "x".repeat(4097)}, {...field, type: "secret"}]) { item.configFields = [bad]; expect(() => parsePluginCatalog([item])).toThrow(); }
  item.configFields = [field]; item.installation.config = {a: "x".repeat(4096), enabled: true}; expect(parsePluginCatalog([item])[0]?.configFields).toHaveLength(1);
});
test("auth parser rejects foreign sessions, invalid step IDs, unsafe links and private fields", () => {
  const item = session(); expect(parsePluginSession(item, "fourth").step?.kind).toBe("device_code");
  for (const url of ["http://example.com", "https://user:pass@example.com", "javascript:alert(1)", "https://example.com/\nsecret", "https://example.com/\\bad", "https://example.com/" + "x".repeat(8192)]) expect(() => authorizationLink(url)).toThrow();
  for (const bad of [{...item, pluginId: "other"}, {...item, privateRoot: "/secret"}, {...item, step: {...item.step, id: "fourth"}}, {...item, step: {...item.step, revision: 0}}, {...item, step: {...item.step, userCode: "x".repeat(257)}}, {...item, errorCode: "/secret"}]) expect(() => parsePluginSession(bad, "fourth")).toThrow();
  expect(() => parsePluginSession(item, "fourth", "bbbbbbbb-1111-4222-8333-444444444444")).toThrow();
});
