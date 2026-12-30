import { describe, expect, test } from "bun:test";
import { sortByMetric } from "../../src/providers/shared";

describe("sortByMetric", () => {
  test("orders finite metrics in the requested direction and keeps missing metrics last", () => {
    const items = [
      { id: "missing-first", value: undefined },
      { id: "low", value: 1 },
      { id: "missing-second", value: null },
      { id: "high", value: 3 },
      { id: "middle", value: 2 },
      { id: "nan", value: Number.NaN },
    ];
    const snapshot = [...items];

    expect(sortByMetric(items, (item) => item.value, "desc").map((item) => item.id)).toEqual([
      "high",
      "middle",
      "low",
      "missing-first",
      "missing-second",
      "nan",
    ]);
    expect(sortByMetric(items, (item) => item.value, "asc").map((item) => item.id)).toEqual([
      "low",
      "middle",
      "high",
      "missing-first",
      "missing-second",
      "nan",
    ]);
    expect(items).toEqual(snapshot);
  });

  test("keeps ties in their original relative order", () => {
    const items = [
      { id: "tie-first", value: 2 },
      { id: "tie-second", value: 2 },
      { id: "high", value: 3 },
      { id: "tie-third", value: 2 },
    ];

    expect(sortByMetric(items, (item) => item.value, "desc").map((item) => item.id)).toEqual([
      "high",
      "tie-first",
      "tie-second",
      "tie-third",
    ]);
  });
});
