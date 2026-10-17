import { afterEach, expect } from "vitest";
import { liveHarnesses } from "./helpers";

// Chip conservation is checked after every hand of every actor test.
afterEach(() => {
  const harnesses = liveHarnesses.splice(0);
  for (const h of harnesses) expect(h.violations, "chip conservation").toEqual([]);
});
