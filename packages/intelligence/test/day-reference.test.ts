import { describe, expect, it } from "vitest";
import { speakOfDay } from "../src/index.js";

describe("speakOfDay", () => {
  it("never calls another day today, and keeps capitals", () => {
    expect(speakOfDay("Today may be slow. Today's plan: rest tonight, call this morning, finish today.", "that day"))
      .toBe("That day may be slow. That day's plan: rest that evening, call that morning, finish that day.");
    expect(speakOfDay("Send it today and check tomorrow, unlike yesterday.", "this day")).toBe("Send it this day and check the next day, unlike the day before.");
  });
  it("turns this day into that day once the day has passed", () => {
    expect(speakOfDay("This day may suit a small step.", "that day")).toBe("That day may suit a small step.");
    expect(speakOfDay("Todays and nontoday stay.", "that day")).toBe("Todays and nontoday stay.");
  });
});
