import { describe, expect, it } from "vitest";
import { localize } from "../shared/region";
import fixture from "./__fixtures__/reducer-conformance.json";

describe("regional addresses", () => {
  it.each(fixture.helpers.regionalAddresses)("matches the backend for $address", ({ address, expected }) => {
    expect(localize(address, "russia")).toBe(expected);
    expect(localize(address, "default")).toBe(address);
  });
});
