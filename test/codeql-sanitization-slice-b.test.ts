// CodeQL baseline slice B (#3638, serves CRC-C2): the sanitizers the alerts
// named drop a form of input they used to pass through.
import { describe, expect, test } from "bun:test";
import { visibleText } from "../lib/claude-md-contract";
import { generatedMarker } from "../lib/hand-typed-scan";
import { cell } from "../scripts/criterion-inventory";

describe("sanitization-family fixes (#3638 slice B)", () => {
  test("visibleText removes a comment that one pass would leave behind", () => {
    // Stripping `<!-- x -->` from the inside joins `<!--` and `-->` into a new comment.
    expect(visibleText("a <!<!-- x -->-- y --> b")).toBe("a  b");
  });

  test("visibleText ends a comment at `--!>` as an HTML parser does", () => {
    expect(visibleText("a <!-- hidden --!> b")).toBe("a  b");
  });

  test("a table cell escapes the backslash before the pipe, so `\\|` cannot close the escape", () => {
    // Unescaped, `a\|b` read as `a\` then a cell break.
    expect(cell("a\\|b")).toBe("a\\\\\\|b");
    expect(cell("a|b")).toBe("a\\|b");
  });

  test("a doc comment closed by `--!>` does not leave later prose inside a comment", () => {
    const doc = "<!-- reviewed --!>\nAuto-generated counts below.\nThere are 14 rules.\n";
    expect(generatedMarker(doc, "doc").generated).toBe(false);
    // And a marker on the line after a `--!>` comment is read, not hidden inside it.
    const marked = "<!-- scratch note --!>\n<!-- generated-by: scripts/gen.ts -->\n";
    expect(generatedMarker(marked, "doc")).toEqual({ generated: true, generator: "gen" });
  });
});
