import { describe, expect, it } from "vitest";
import { MemoryStore, requestKey, resourceKey, userKey } from "@emergency/shared";
import { sendNotices } from "../src/notices";
import type { Notice } from "../src/mailer";

async function setup() {
  const store = new MemoryStore();
  const mail: Notice[] = [];
  let fail = false;
  let time = 1_000_000;
  const mailer = {
    sendNotice: async (n: Notice) => {
      if (fail) throw new Error("provider down");
      mail.push(n);
    },
  };
  const run = () => sendNotices(store, mailer, "http://app", () => time);
  const user = (id: string, email: string) => store.put(userKey(id), { id, name: id, email, status: "ACTIVE" });
  await user("owner", "owner@mail.com");
  await user("helper", "helper@mail.com");
  await store.put(resourceKey("water-1"), { id: "water-1", providerId: "helper" });
  const request = (status: string, id = "q1", ownerId = "owner") =>
    store.put(requestKey(id), { id, ownerId, type: "water", quantity: 5, location: "Zone A", status, resourceId: "water-1" });
  await run(); // the first run only notes what already exists
  return { store, mail, run, request, user, setFail: (v: boolean) => (fail = v), later: () => (time += 61_000) };
}

describe("assignment emails", () => {
  it("tell the provider once when assigned and the requester once when accepted", async () => {
    const { mail, run, request } = await setup();
    await request("ASSIGNED");
    await run();
    await run();
    await request("IN_PROGRESS");
    await run();
    await run();
    expect(mail.map((m) => m.to.email)).toEqual(["helper@mail.com", "owner@mail.com"]);
    expect(mail[0].text).toContain("water x 5");
    expect(mail[0].text).toContain("http://app/assignments");
  });

  it("skip example addresses", async () => {
    const { mail, run, request, user } = await setup();
    await user("owner", "asha@demo.example");
    await request("IN_PROGRESS");
    await run();
    expect(mail).toEqual([]);
  });

  it("retry a failed send later, at most three times", async () => {
    const { mail, run, request, setFail, later } = await setup();
    setFail(true);
    await request("ASSIGNED");
    await run();
    setFail(false);
    await run(); // too soon
    expect(mail).toHaveLength(0);
    later();
    await run();
    expect(mail).toHaveLength(1);

    setFail(true);
    await request("ASSIGNED", "q2");
    for (let i = 0; i < 3; i++) {
      await run();
      later();
    }
    setFail(false);
    await run();
    expect(mail).toHaveLength(1);
  });

  it("say nothing about assignments that already existed at the first run", async () => {
    const store = new MemoryStore();
    await store.put(requestKey("q"), { id: "q", ownerId: "o", status: "IN_PROGRESS", resourceId: "water-1" });
    await store.put(userKey("o"), { id: "o", name: "o", email: "o@mail.com", status: "ACTIVE" });
    const mail: unknown[] = [];
    const mailer = { sendNotice: async (n: Notice) => void mail.push(n) };
    await sendNotices(store, mailer, "http://app");
    await sendNotices(store, mailer, "http://app");
    expect(mail).toEqual([]);
  });
});
