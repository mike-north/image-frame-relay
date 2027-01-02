import { expect, it } from "vitest";
import { demoFetch, switchDemo } from "../../src/backends/demo.ts";
import { signedHeaders } from "../../src/backends/switchbot/sign.ts";
import { openDatabase } from "../../src/node/database.ts";
import { memoryInUse } from "./garbage.ts";
import { tempFolder } from "./temp.ts";

it("forgets the pictures that were sent to the made-up frames (S9)", async () => {
  const { sql, close } = openDatabase(tempFolder());
  switchDemo(sql, true);
  const send = demoFetch(sql);
  const credentials = { token: "fake-token", secret: "fake-secret" };
  const before = memoryInUse();
  for (let count = 0; count < 40; count++) {
    const parameter = { imageBase64: `${count}`.padEnd(1_000_000, "A") };
    const response = await send("https://api.switch-bot.com/v1.1/devices/demo-0/commands", {
      method: "POST",
      headers: await signedHeaders(credentials, Date.now(), "nonce"),
      body: JSON.stringify({ commandType: "command", command: "uploadImage", parameter }),
    });
    expect(await response.json()).toMatchObject({ statusCode: 100 });
  }
  expect(memoryInUse() - before).toBeLessThan(5_000_000);
  // Still there, so that it can't have been cleared away with its pictures.
  expect(send).toBeTypeOf("function");
  close();
});
