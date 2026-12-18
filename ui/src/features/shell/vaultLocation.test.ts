import { describe, expect, it } from "vitest";
import { hasNonAsciiCharacters, isInSyncFolder, vaultWarning } from "./vaultLocation";

const ONE_DRIVE = "C:\\Users\\Tim\\OneDrive\\Documents\\My Games\\Gas Powered Games\\Supreme Commander Forged Alliance";
const LOCAL = "C:\\Users\\Tim\\Documents\\My Games\\Gas Powered Games\\Supreme Commander Forged Alliance";
// "Иван", written as escapes so the file stays ASCII.
const CYRILLIC = "C:\\Users\\\u0418\u0432\u0430\u043d\\Documents\\My Games\\vault";

describe("isInSyncFolder", () => {
  it("finds OneDrive, a business OneDrive and the other sync services", () => {
    expect(isInSyncFolder(`${ONE_DRIVE}\\maps`)).toBe(true);
    expect(isInSyncFolder("C:\\Users\\Tim\\OneDrive - Contoso\\Documents\\maps")).toBe(true);
    expect(isInSyncFolder("C:\\Users\\Tim\\Dropbox\\vault\\mods")).toBe(true);
    expect(isInSyncFolder("G:\\My Drive\\vault\\maps")).toBe(true);
    expect(isInSyncFolder("C:\\Users\\Tim\\iCloudDrive\\vault")).toBe(true);
  });

  it("does not match a folder that only contains the word", () => {
    expect(isInSyncFolder(`${LOCAL}\\maps`)).toBe(false);
    expect(isInSyncFolder("D:\\NotOneDrive\\maps")).toBe(false);
    expect(isInSyncFolder("D:\\dropbox-backup\\maps")).toBe(false);
  });
});

describe("hasNonAsciiCharacters", () => {
  it("flags characters outside ASCII and nothing else", () => {
    expect(hasNonAsciiCharacters(CYRILLIC)).toBe(true);
    expect(hasNonAsciiCharacters("C:\\Users\\J\u00fcrgen\\vault")).toBe(true);
    expect(hasNonAsciiCharacters(LOCAL)).toBe(false);
  });
});

describe("vaultWarning", () => {
  it("is null when both folders are readable or not resolved yet", () => {
    expect(vaultWarning(`${LOCAL}\\maps`, `${LOCAL}\\mods`)).toBeNull();
    expect(vaultWarning("", "")).toBeNull();
  });

  it("names the first folder with a problem", () => {
    expect(vaultWarning(`${ONE_DRIVE}\\maps`, `${ONE_DRIVE}\\mods`)).toEqual({
      problem: "syncFolder",
      path: `${ONE_DRIVE}\\maps`,
    });
    expect(vaultWarning(`${LOCAL}\\maps`, `${CYRILLIC}\\mods`)).toEqual({
      problem: "nonAscii",
      path: `${CYRILLIC}\\mods`,
    });
  });

  it("reports a sync folder before non-ASCII characters in the same path", () => {
    const both = "C:\\Users\\\u0418\u0432\u0430\u043d\\OneDrive\\vault\\maps";
    expect(vaultWarning(both, "")?.problem).toBe("syncFolder");
  });
});
