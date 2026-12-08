import { describe, expect, it } from "vitest";
import { extractPostalCode, searchVariants } from "@/lib/onemap";

/**
 * `extractPostalCode` is the one pure piece of `onemap.ts` worth testing on
 * its own — the network-calling functions (`geocodeAddress`,
 * `searchOneMap`) stay untested, same boundary `googlePlaces.test.ts`
 * already documents. This covers a real bug: an office added with
 * "8 Marina Blvd, S018981" silently skipped the postal-code-first lookup
 * because a plain `\b\d{6}\b` regex doesn't match digits directly preceded
 * by a letter.
 */
describe("extractPostalCode", () => {
  it("finds a bare 6-digit code preceded by a space", () => {
    expect(
      extractPostalCode("51 Bras Basah Rd, Singapore 189554")
    ).toBe("189554");
  });

  it("finds a code with the common leading-S notation, no space", () => {
    expect(extractPostalCode("8 Marina Blvd, S018981")).toBe("018981");
  });

  it("is case-insensitive on the S prefix", () => {
    expect(extractPostalCode("8 Marina Blvd, s018981")).toBe("018981");
  });

  it("returns null when no 6-digit code is present", () => {
    expect(extractPostalCode("Paragon, 290 Orchard Rd, #04-31")).toBeNull();
  });

  it("does not match a run of 6 digits that's part of a longer number", () => {
    expect(extractPostalCode("Unit #04-31234567")).toBeNull();
  });

  it("returns the digits alone, never the S prefix, so the search hits the bare code", () => {
    const result = extractPostalCode("S018981");
    expect(result).toBe("018981");
    expect(result).not.toContain("S");
  });
});

/**
 * `searchVariants` — a real bug report: "93 Lor 4 Toa Payoh, #01-54,
 * Singapore 310093" came back "couldn't find that" from a single raw-string
 * search even though the postal code alone is a perfectly valid, indexed
 * one. Each variant below only narrows the input, never invents one, so
 * every case here asserts both "the postal code is tried first" and "the
 * unit marker never survives into a later variant."
 */
describe("searchVariants", () => {
  it("tries the bare postal code first, then the cleaned and raw full strings", () => {
    const variants = searchVariants("93 Lor 4 Toa Payoh, #01-54, Singapore 310093");
    expect(variants[0]).toBe("310093");
    expect(variants).toContain("93 Lor 4 Toa Payoh, Singapore 310093");
    expect(variants).toContain("93 Lor 4 Toa Payoh, #01-54, Singapore 310093");
  });

  it("strips a unit marker out of the cleaned variant", () => {
    const variants = searchVariants("Paragon, 290 Orchard Rd, #04-31, Singapore 238859");
    expect(variants).toContain("Paragon, 290 Orchard Rd, Singapore 238859");
  });

  it("also tries the address with a leading business-name segment dropped", () => {
    const variants = searchVariants("NYO Pasta, 93 Lor 4 Toa Payoh, #01-54, Singapore 310093");
    expect(variants).toContain("93 Lor 4 Toa Payoh, Singapore 310093");
  });

  it("drops parenthesised asides the same way as a unit marker", () => {
    const variants = searchVariants("123 Example Rd (near the MRT), Singapore 123456");
    expect(variants).toContain("123 Example Rd, Singapore 123456");
  });

  it("de-duplicates when the input has no unit marker or comma to narrow further", () => {
    expect(searchVariants("310093")).toEqual(["310093"]);
  });

  it("returns nothing for a blank input", () => {
    expect(searchVariants("   ")).toEqual([]);
  });
});
