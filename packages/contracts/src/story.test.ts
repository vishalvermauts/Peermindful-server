import { describe, expect, it } from "vitest";
import { EARLY_CHECK_IN_PAGE, isEarlyMember } from "./story.js";

const day = (d: string) => d;

describe("the early member rule (DEC-075)", () => {
  it("is early with no check-ins and with two different days, however many notes", () => {
    expect(isEarlyMember([], day)).toBe(true);
    expect(isEarlyMember(["mon", "mon", "tue", "tue"], day)).toBe(true);
  });

  it("is not early from the third different day", () => {
    expect(isEarlyMember(["mon", "tue", "wed"], day)).toBe(false);
  });

  it("does not call a full page early, since older days may exist", () => {
    expect(isEarlyMember(Array<string>(EARLY_CHECK_IN_PAGE).fill("mon"), day)).toBe(false);
  });
});
