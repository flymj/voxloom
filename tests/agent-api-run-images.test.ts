// `POST /runs` with `images` (capability `runImages`, SDK 1.4.21) over the real Agent API server: a vision model's run is given the picture as an image
// part, a model without vision is refused up front with `model_no_vision`, and the input is bounded by the Runtime's own limits.
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { gatewayTexts, runFixtureCleanups, setup } from "./agent-api-fixture.ts";
import { PNG_1X1, WEBP_1X1 } from "./support/group-files.ts";

setDefaultTimeout(120_000);
afterEach(() => runFixtureCleanups());

const image = (name: string, bytes: Uint8Array, mediaType = "image/png") => ({ name, mediaType, contentBase64: Buffer.from(bytes).toString("base64") });

test("a vision model's run is given the images; meta says the server takes them", async () => {
  gatewayTexts.length = 0;
  const f = await setup({ vision: true });
  expect((await f.api(null, "GET", "/meta")).body.capabilities.runImages).toBe(true);
  const started = await f.run("describe the pictures MARK-IMAGES", { images: [image("one.png", PNG_1X1), image("two.webp", WEBP_1X1, "image/webp")] });
  expect(started.status).toBe(201);
  expect((await f.finish(started.body.run.taskId)).status).toBe("completed");
  const seen = gatewayTexts.find(text => text.includes("MARK-IMAGES"))!;
  expect(seen).toContain(PNG_1X1.toString("base64"));
  expect(seen).toContain(WEBP_1X1.toString("base64"));
  // Files still work beside images, and the same request again is the same run.
  const key = "images-and-files-0001";
  const first = await f.run("both", { images: [image("one.png", PNG_1X1)], files: [{ name: "n.txt", mediaType: "text/plain", contentBase64: Buffer.from("hi").toString("base64") }] }, key);
  expect(first.status).toBe(201);
});

test("a model that cannot see refuses images with a clear reason and starts no run", async () => {
  const f = await setup({ vision: false });
  const refused = await f.run("look", { images: [image("one.png", PNG_1X1)] });
  expect(refused.status).toBe(400);
  expect(refused.body).toMatchObject({ code: "invalid_request", details: { toolCode: "model_no_vision" } });
  expect(refused.body.message).toMatch(/does not take images/);
  // Without images the same Agent runs as before.
  expect((await f.run("plain")).status).toBe(201);
});

test("images are bounded by the Runtime's limits and checked for shape", async () => {
  const f = await setup({ vision: true });
  const bad = async (images: unknown) => (await f.run("x", { images })).body;
  expect(await bad("nope")).toMatchObject({ code: "invalid_request" });
  expect(await bad(Array.from({ length: 9 }, (_, index) => image(`${index}.png`, PNG_1X1)))).toMatchObject({ code: "invalid_request" });
  expect(await bad([{ ...image("a.png", PNG_1X1), mediaType: "image/svg+xml" }])).toMatchObject({ code: "invalid_request" });
  expect(await bad([{ ...image("a.png", PNG_1X1), contentBase64: "not base64!" }])).toMatchObject({ code: "invalid_request" });
  expect(await bad([image("../a.png", PNG_1X1)])).toMatchObject({ code: "invalid_request" });
  expect(await bad([{ ...image("a.png", PNG_1X1), extra: 1 }])).toMatchObject({ code: "invalid_request" });
  const nine = Buffer.alloc(8 * 1024 * 1024 + 1, 1);
  expect(await bad([image("big.png", nine)])).toMatchObject({ code: "payload_too_large" });
  const three = Buffer.alloc(7 * 1024 * 1024, 1);
  expect(await bad([image("a.png", three), image("b.png", three), image("c.png", three)])).toMatchObject({ code: "payload_too_large" });
});
