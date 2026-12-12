import request from "supertest";
import { describe, expect, it } from "vitest";
import { MemoryStore, requestKey, resourceKey, type EmergencyRequest, type Resource } from "@emergency/shared";
import { processMatch } from "../../matching-service/src/worker";
import { createTestApp } from "./helpers";

describe("withdrawing a resource while it is being matched", () => {
  // The match runs just before the given write of the withdrawal, or of the matcher itself.
  for (const moment of ["before the resource is written", "between the matcher's claim and its finish"]) {
    it(`never leaves a request assigned to a withdrawn resource (${moment})`, async () => {
      const store = new MemoryStore();
      const app = createTestApp({ store, publishMatch: async () => {} });
      const res = (await request(app).post("/resources").send({ type: "water", location: "Zone A" }).expect(201)).body;
      const req = (await request(app).post("/requests").send({ type: "water", location: "Zone A" }).expect(201)).body;
      const cas = store.cas.bind(store);
      let raced = false;
      store.cas = async (key, version, value) => {
        const matcherFinishing = key === requestKey(req.id) && (value as EmergencyRequest).status === "ASSIGNED";
        const trigger = moment.startsWith("before") ? key === resourceKey(res.id) : matcherFinishing;
        if (!raced && trigger) {
          raced = true;
          if (moment.startsWith("before")) await processMatch(req.id, store);
          else await request(app).put(`/resources/${res.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
        }
        return cas(key, version, value);
      };
      if (moment.startsWith("before")) {
        await request(app).put(`/resources/${res.id}/status`).send({ status: "UNAVAILABLE" }).expect(200);
      } else {
        await processMatch(req.id, store);
      }
      expect(raced).toBe(true);
      expect(await store.get<EmergencyRequest>(requestKey(req.id))).toMatchObject({ status: "PENDING", resourceId: null });
      expect(await store.get<Resource>(resourceKey(res.id))).toMatchObject({ status: "UNAVAILABLE", assignedRequestId: null });
    });
  }
});
