import { describe, expect, it } from "vitest";
import request from "supertest";
import { MemoryStore } from "@emergency/shared";
import { createRequestApp } from "../src/app";
import { bearer, testVerify } from "./helpers";

const alice = bearer("REQUESTER", "alice");
const pat = bearer("RESOURCE_PROVIDER", "pat");

describe("place names", () => {
  it("stores the place name next to the coordinates, which stay the location used for distance", async () => {
    const app = createRequestApp({ store: new MemoryStore(), verify: testVerify, publishMatch: async () => {}, checkRabbit: async () => true });
    const place = "Indiranagar, Bengaluru, Karnataka, India";
    const r = await request(app).post("/requests").set("authorization", alice).send({ type: "water", location: "12.97, 77.64", place }).expect(201);
    expect(r.body).toMatchObject({ location: "12.97, 77.64", place });
    const res = await request(app).post("/resources").set("authorization", pat).send({ type: "water", location: "12.98, 77.60", place: "Cubbon Park" }).expect(201);
    expect(res.body.place).toBe("Cubbon Park");
    // The place is optional.
    expect((await request(app).post("/requests").set("authorization", alice).send({ type: "water", location: "Zone A" }).expect(201)).body.place).toBeUndefined();
    await request(app).post("/requests").set("authorization", alice).send({ type: "water", location: "Zone A", place: "x".repeat(400) }).expect(400);
  });
});

describe("public feed area names", () => {
  it("shows a general area name and never the street or neighbourhood", async () => {
    const app = createRequestApp({ store: new MemoryStore(), verify: testVerify, publishMatch: async () => {}, checkRabbit: async () => true });
    const place = "Uppal, Ward 7 Chilka Nagar, Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Telangana, 500039, India";
    await request(app).post("/requests").set("authorization", alice).send({ type: "water", location: "17.40251, 78.56126", place }).expect(201);
    const res = await request(app).get("/feed").set("authorization", pat).expect(200);
    expect(res.body.items[0].areaName).toBe("Greater Hyderabad Municipal Corporation East Zone, Hyderabad, Telangana");
    expect(res.text).not.toContain("Chilka");
    expect(res.text).not.toContain("500039");
    expect(res.text).not.toContain("17.40251");
  });
});

describe("free resources on the public map", () => {
  it("shows every role only type and approximate area of available resources", async () => {
    const app = createRequestApp({ store: new MemoryStore(), verify: testVerify, publishMatch: async () => {}, checkRabbit: async () => true });
    await request(app).post("/resources").set("authorization", pat).send({ type: "water", location: "12.9716, 77.5946", capacity: 7 }).expect(201);
    await request(app).post("/resources").set("authorization", pat).send({ type: "water", location: "Zone B", availability: false }).expect(201);
    for (const who of [alice, pat]) {
      const res = await request(app).get("/feed/resources").set("authorization", who).expect(200);
      expect(res.body.items).toHaveLength(1); // the withdrawn one is not listed
      expect(Object.keys(res.body.items[0]).sort()).toEqual(["area", "ref", "type"]);
      expect(res.body.items[0]).toMatchObject({ type: "water", area: "near 13.0, 77.6" });
      expect(res.text).not.toContain("12.9716");
    }
    await request(app).get("/feed/resources").expect(401);
  });
});
