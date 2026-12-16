import { ClientRequest } from "node:http";
import { EventEmitter } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { waitForDrain } from "./r2t2-adapter.js";

afterEach(() => vi.useRealTimers());
test.each(["drain","close","error","timeout"])("backpressure cleanup on %s", async why => {
  vi.useFakeTimers();
  const req = new EventEmitter() as ClientRequest;
  const operation = waitForDrain(req);
  expect(req.listenerCount("drain")).toBe(1);
  if (why === "timeout") vi.advanceTimersByTime(30001);
  else req.emit(why, new Error("broken pipe"));
  if (why === "drain") await expect(operation).resolves.toBeUndefined();
  else await expect(operation).rejects.toThrow();
  expect(req.eventNames()).toHaveLength(0);
  expect(vi.getTimerCount()).toBe(0);
});
