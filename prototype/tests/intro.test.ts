import { describe, expect, it } from "vitest";
import { BEATS, flashCurve, readingMs, totalMs, track, typedText } from "../src/ui/intro";

describe("intro helpers", () => {
  it("has the 8 beats", () => {
    expect(BEATS.map((b) => b.n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
  it("total runtime is 25 to 40 s", () => {
    expect(totalMs()).toBeGreaterThan(25000);
    expect(totalMs()).toBeLessThan(40000);
  });
  it("longer lines take longer", () => {
    expect(readingMs(BEATS[3])).toBeGreaterThan(readingMs(BEATS[1]));
  });
  it("types in progressively and clamps", () => {
    expect(typedText("hello", 0)).toBe("");
    expect(typedText("hello", 60000)).toBe("hello");
    expect(typedText("hello", 100).length).toBeGreaterThan(0);
  });
  it("no em dashes in the script", () => {
    expect(BEATS.map((b) => b.line ?? "").join("")).not.toContain("—");
  });
  it("track holds outside its keys and passes through every key", () => {
    const keys = [[1, 0], [2, 5], [4, 6]] as const;
    expect(track(0, keys)).toBe(0);
    expect(track(9, keys)).toBe(6);
    expect(track(2, keys)).toBeCloseTo(5);
  });
  it("track never overshoots and keeps moving through a key on the way up", () => {
    const keys = [[0, 0], [1, 0.3], [2, 1]] as const;
    let prev = -1;
    for (let t = 0; t <= 2; t += 0.01) {
      const v = track(t, keys);
      expect(v).toBeGreaterThanOrEqual(prev - 1e-9);
      expect(v).toBeLessThanOrEqual(1 + 1e-9);
      prev = v;
    }
    expect(track(1.01, keys) - track(0.99, keys)).toBeGreaterThan(0.005);
  });
  it("track rests at a turning point (a blink opens, then closes)", () => {
    const keys = [[0, 0], [1, 0.5], [2, 0]] as const;
    expect(track(0.99, keys)).toBeLessThanOrEqual(0.5);
    expect(track(1.01, keys)).toBeLessThanOrEqual(0.5);
    expect(track(1.01, keys)).toBeCloseTo(0.5, 2);
  });
  it("lightning flashes, flickers and fades out", () => {
    expect(flashCurve(-0.1)).toBe(0);
    expect(flashCurve(0.04)).toBeCloseTo(1);
    expect(flashCurve(0.09)).toBeLessThan(0.3);
    expect(flashCurve(0.13)).toBeGreaterThan(0.8);
    expect(flashCurve(1.7)).toBe(0);
  });
});
