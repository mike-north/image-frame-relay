import type { Sql } from "../host.ts";
import { setUpTables } from "../schema.ts";
import type { Backend } from "./backend.ts";
import { type FakeState, FakeSwitchBot } from "./switchbot/fake.ts";
import { switchbot } from "./switchbot/index.ts";

const ID = "demo";

/**
 * Made-up frames, to try the relay with. They are a maker of their own, so that neither they nor what was
 * entered for them is mixed up with real ones when `DEMO_FRAMES` is turned on or off.
 */
export function demo(): Backend {
  return {
    ...switchbot(),
    id: ID,
    title: "SwitchBot (made up)",
    help: [
      "These two frames are made up, to try the relay. Nothing is sent to a real frame, and links to pictures aren't opened.",
      "The token is: fake-token",
      "The secret key is: fake-secret",
    ],
  };
}

/**
 * Call it at every start, before the relay. It notes whether the made-up frames are on, and says whether that
 * changed since the last start. Once they are off, nothing of them is left.
 */
export function switchDemo(sql: Sql, isOn: boolean): boolean {
  setUpTables(sql);
  sql.exec(
    "CREATE TABLE IF NOT EXISTS demo (id INTEGER PRIMARY KEY CHECK (id = 1), state TEXT NOT NULL)",
  );
  const wasOn = sql.exec("SELECT id FROM demo").toArray().length > 0;
  if (isOn === wasOn) return false;
  if (isOn) store(sql, madeUp());
  else {
    sql.exec(
      "DELETE FROM tasks WHERE frame_id IN (SELECT frame_id FROM frames WHERE backend = ?)",
      ID,
    );
    for (const table of ["frames", "connections", "calls", "troubles"]) {
      sql.exec(`DELETE FROM ${table} WHERE backend = ?`, ID);
    }
    sql.exec("DELETE FROM demo");
  }
  return true;
}

/** The way to the made-up frames. What they show is stored, because the relay may stop at any moment. */
export function demoFetch(sql: Sql): typeof fetch {
  const fake = madeUp();
  const { state } = sql.exec<{ state: string }>("SELECT state FROM demo").one();
  fake.restore(JSON.parse(state) as FakeState);
  return async (input, init) => {
    const response = await fake.fetch(input, init);
    store(sql, fake);
    fake.forget();
    return response;
  };
}

const madeUp = () =>
  new FakeSwitchBot(
    ["Hall", "Stairs"].map((name, index) => ({
      deviceId: `demo-${index}`,
      name,
      imageUrl: `https://images.invalid/before-${index}.jpg`,
    })),
  );

const store = (sql: Sql, fake: FakeSwitchBot) =>
  sql.exec("INSERT OR REPLACE INTO demo (id, state) VALUES (1, ?)", JSON.stringify(fake.state()));
