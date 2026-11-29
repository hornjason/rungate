import { describe, test, expect } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";

const settingsPath = join(__dirname, "..", ".claude", "settings.json");
const settings = JSON.parse(readFileSync(settingsPath, "utf-8"));

describe("permissions.deny (#45, narrowed in #62, cat lifted in #2939)", () => {
  test("cat is NOT denied (#2939)", () => {
    // #45 denied "Bash(cat *)" to enforce COMP-7. #2939 retired COMP-7:
    // Claude Code's Edit and Write tools refuse a file not Read in the
    // session, and its bypass-mode prompt tells the model to read with cat.
    // Jason removed the deny entry; this keeps it from coming back.
    expect(settings.permissions.deny).toBeInstanceOf(Array);
    expect(settings.permissions.deny).not.toContain("Bash(cat *)");
  });

  test("head is NOT denied by glob — the glob cannot see file operands", () => {
    // "Bash(head *)" matched stdin filters too (`bun test | head -20`).
    // BashToolGuard handled head precisely until #2939 retired COMP-7, and
    // nothing refuses a head or tail file read since.
    expect(settings.permissions.deny).not.toContain("Bash(head *)");
  });

  test("tail is NOT denied by glob — the glob cannot see file operands", () => {
    expect(settings.permissions.deny).not.toContain("Bash(tail *)");
  });

  test("cat is NOT in allow list", () => {
    expect(settings.permissions.allow).not.toContain("Bash(cat *)");
  });

  test("deny array exists", () => {
    // The length floor went with the cat entry (#2939): the array is empty
    // today, and an empty array is a reading, unlike an absent key.
    expect(settings.permissions.deny).toBeInstanceOf(Array);
  });
});
