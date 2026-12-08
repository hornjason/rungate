/**
 * No test prints a credential command's output (#4058, item 2 of #4053).
 *
 * `gh auth token` and `gh auth status --show-token|-t` print a live token. A
 * test that puts that output in an assertion or a thrown message writes the
 * token into a CI log the moment the assertion fails (BS-28, #4053). The first
 * attempt at this check was a regex scanner (PR #4057, round 2): it missed five
 * shapes, every one of them a way to carry the value somewhere a regex does not
 * look. This is a taint analysis over the TypeScript AST instead, with the
 * checker's symbols so a shadowed name is a different variable.
 *
 * What it does, in one paragraph. A CALL is a credential call when the string
 * literals among its own arguments (a command string, an argv array, a const
 * the argument names, a `+` or template of those) spell `gh ... auth token`, or
 * `gh ... auth status` with `--show-token`/`-t`. Its result is TAINTED. Taint
 * flows through property reads, method calls, concatenation, templates,
 * destructuring, array/object literals, assignments, `push`-style mutation and
 * callback parameters. It is CLEARED by a read that cannot show the value:
 * `.status`, `.exitCode`, `.length`, `.slice(0, n<=4)`, `.startsWith(...)`.
 * It is a VIOLATION when a tainted value is passed as an argument to any call
 * except a few pure conversions (`expect`, `console.log`, `new Error`, and a
 * helper are all arguments to a call), thrown, or returned.
 *
 * Scope: output that reaches an assertion, a message, a throw or a return. It
 * does not read a command's `stdio: "inherit"`, and a value stored on `this`.
 *
 * The check applies to every `test/**` file but this one, whose fixtures are
 * credential commands inside strings. Each fixture below is a source the check
 * must refuse, so the check has been seen to fail (rules/checks-must-be-able-to-fail.md).
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import ts from "typescript";

// Reads that expose nothing of the value: a number, a boolean, or at most four characters.
// `error` is spawn's own failure (ENOENT, a timeout): its message names the command, never its output.
const CLEAN_PROPS = new Set(["status", "exitCode", "pid", "signal", "success", "length", "killed", "error"]);
const CLEAN_BOOL_METHODS = new Set(["startsWith", "endsWith", "includes", "indexOf", "test"]);
const PREFIX_METHODS = new Set(["slice", "substring", "substr"]);
const MAX_PREFIX = 4;
// Calls that convert a value without showing it anywhere: the result stays tainted.
const PURE_CALLEES = new Set([
  "String", "Number", "Boolean", "parseInt", "parseFloat", "Buffer.from", "Array.from",
  "JSON.parse", "JSON.stringify", "Object.keys", "Object.values", "Object.entries", "Promise.all",
  "Promise.resolve", "encodeURIComponent", "decodeURIComponent",
]);
const MUTATORS = new Set(["push", "unshift", "set", "add", "splice", "append", "concat"]);
// A matcher or a test-runner call is never a command: its string arguments are prose.
const NOT_A_COMMAND = /^(expect|describe|it|test|assert|beforeEach|afterEach|beforeAll|afterAll)\b/;
// A call runs a command when its name says so (`execSync`, `Bun.spawn`, `run`, `runGh`, `$`); a
// parser or a formatter that is merely GIVEN the text of a command does not run it.
const RUNS_A_COMMAND = /exec|spawn|run|shell|cmd|command|capture|proc|^sh$|^bash$|^\$$|^git$|^gh|gh[A-Z]|Gh/;

const TOKEN_CMD = /\bgh(?:\.exe)?\b[^\n]*?\bauth\s+token\b/;
const STATUS_CMD = /\bgh(?:\.exe)?\b[^\n]*?\bauth\s+status\b/;
const SHOW_TOKEN = /(?:^|\s)(?:--show-token\b|-[A-Za-z]*t[A-Za-z]*(?=\s|$))/;

export interface Violation {
  line: number;
  why: string;
}

/** The text pieces a command is spelled from, among one call's own operands. */
function commandPieces(node: ts.Node, checker: ts.TypeChecker, depth = 0): string[] {
  if (depth > 4) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.flatMap((s) => [...commandPieces(s.expression, checker, depth + 1), s.literal.text])]
      .join("")
      .split(/(?<=\S)\s+|\s+(?=\S)/);
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)) {
    return commandPieces(node.expression, checker, depth + 1);
  }
  if (ts.isSpreadElement(node)) return commandPieces(node.expression, checker, depth + 1);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return [[...commandPieces(node.left, checker, depth + 1), ...commandPieces(node.right, checker, depth + 1)].join("")];
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((e) => commandPieces(e, checker, depth + 1));
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join" && ts.isArrayLiteralExpression(node.expression.expression)) {
    return commandPieces(node.expression.expression, checker, depth + 1);
  }
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer) return commandPieces(decl.initializer, checker, depth + 1);
  }
  return [];
}

function spellsCredentialCommand(operands: readonly ts.Node[], checker: ts.TypeChecker): boolean {
  const text = operands.flatMap((o) => commandPieces(o, checker)).join(" ").replace(/\s+/g, " ");
  if (TOKEN_CMD.test(text)) return true;
  const status = STATUS_CMD.exec(text);
  return !!status && SHOW_TOKEN.test(text.slice(status.index));
}

function calleeText(node: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression): string {
  const callee = ts.isTaggedTemplateExpression(node) ? node.tag : node.expression;
  return callee.getText();
}

function rootSymbol(node: ts.Expression, checker: ts.TypeChecker): ts.Symbol | undefined {
  let n: ts.Expression = node;
  while (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) n = n.expression;
  if (!ts.isIdentifier(n)) return undefined;
  const sym = checker.getSymbolAtLocation(n);
  const decl = sym?.valueDeclaration;
  return decl && (ts.isVariableDeclaration(decl) || ts.isParameter(decl) || ts.isBindingElement(decl)) ? sym : undefined;
}

/** Every place in `source` where a credential command's output reaches a message. */
export function findCredentialLeaks(source: string, fileName = "scratch.ts"): Violation[] {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, allowJs: false, target: ts.ScriptTarget.Latest, types: [] };
  const host: ts.CompilerHost = {
    getSourceFile: (f) => (f === fileName ? sf : undefined),
    getDefaultLibFileName: () => "lib.d.ts",
    writeFile: () => {},
    getCurrentDirectory: () => "/",
    getDirectories: () => [],
    fileExists: (f) => f === fileName,
    readFile: () => undefined,
    getCanonicalFileName: (f) => f,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
  const checker = ts.createProgram([fileName], options, host).getTypeChecker();
  const tainted = new Set<ts.Symbol>();
  let changed = true;

  const taint = (sym: ts.Symbol | undefined): void => {
    if (sym && !tainted.has(sym)) {
      tainted.add(sym);
      changed = true;
    }
  };

  const isCredentialCall = (node: ts.Node): boolean => {
    if (ts.isTaggedTemplateExpression(node)) {
      return runsACommand(node.tag.getText()) && spellsCredentialCommand([node.template], checker);
    }
    if (ts.isCallExpression(node)) return runsACommand(calleeText(node)) && spellsCredentialCommand(node.arguments, checker);
    return false;
  };

  /** `execSync`, `child_process.spawnSync`, `Bun.$`, `runGh`: by the last name in the callee. */
  const runsACommand = (callee: string): boolean => {
    if (NOT_A_COMMAND.test(callee)) return false; // `expect(x).toContain("gh auth token")` is prose
    const last = callee.split(".").pop() ?? callee;
    return RUNS_A_COMMAND.test(last);
  };

  /** The in-file function a call names, so its parameter carries the value instead of the call being a sink. */
  const localFunction = (call: ts.CallExpression): ts.SignatureDeclaration | undefined => {
    if (!ts.isIdentifier(call.expression)) return undefined;
    const decl = checker.getSymbolAtLocation(call.expression)?.valueDeclaration;
    if (decl && ts.isFunctionDeclaration(decl)) return decl;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) return decl.initializer;
    return undefined;
  };

  const cleanPrefixCall = (call: ts.CallExpression): boolean => {
    const name = (call.expression as ts.PropertyAccessExpression).name.text;
    if (!PREFIX_METHODS.has(name)) return false;
    const [from, to] = call.arguments;
    return !!from && ts.isNumericLiteral(from) && from.text === "0" && !!to && ts.isNumericLiteral(to) && Number(to.text) <= MAX_PREFIX;
  };

  const isTainted = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (isCredentialCall(node)) return true;
    if (ts.isIdentifier(node)) return tainted.has(checker.getSymbolAtLocation(node) as ts.Symbol);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node) || ts.isSatisfiesExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSpreadElement(node) || ts.isSpreadAssignment(node)) {
      return isTainted(node.expression);
    }
    if (ts.isPropertyAccessExpression(node)) return isTainted(node.expression) && !CLEAN_PROPS.has(node.name.text);
    if (ts.isElementAccessExpression(node)) {
      if (!isTainted(node.expression)) return false;
      const arg = node.argumentExpression;
      if (ts.isStringLiteralLike(arg) && CLEAN_PROPS.has(arg.text)) return false;
      return !(ts.isNumericLiteral(arg) && Number(arg.text) < MAX_PREFIX); // one of the first four characters
    }
    if (ts.isCallExpression(node)) {
      if (ts.isPropertyAccessExpression(node.expression) && isTainted(node.expression.expression)) {
        const name = node.expression.name.text;
        if (CLEAN_BOOL_METHODS.has(name) || cleanPrefixCall(node)) return false;
        return true;
      }
      // A local helper's own return is a sink where it is written, so its call is clean here.
      if (localFunction(node)) return false;
      return node.arguments.some((a) => isTainted(a));
    }
    if (ts.isNewExpression(node)) return (node.arguments ?? []).some((a) => isTainted(a));
    if (ts.isTaggedTemplateExpression(node)) return isTainted(node.template);
    if (ts.isTemplateExpression(node)) return node.templateSpans.some((s) => isTainted(s.expression));
    if (ts.isBinaryExpression(node)) {
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken:
        case ts.SyntaxKind.QuestionQuestionToken:
        case ts.SyntaxKind.BarBarToken:
        case ts.SyntaxKind.AmpersandAmpersandToken:
        case ts.SyntaxKind.CommaToken:
          return isTainted(node.left) || isTainted(node.right);
        case ts.SyntaxKind.EqualsToken:
          return isTainted(node.right);
        default:
          return false; // comparisons and arithmetic yield a boolean or a number
      }
    }
    if (ts.isConditionalExpression(node)) return isTainted(node.whenTrue) || isTainted(node.whenFalse);
    if (ts.isArrayLiteralExpression(node)) return node.elements.some((e) => isTainted(e));
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.some((p) => {
        if (ts.isPropertyAssignment(p)) return isTainted(p.initializer);
        if (ts.isShorthandPropertyAssignment(p)) return tainted.has(checker.getShorthandAssignmentValueSymbol(p) as ts.Symbol);
        if (ts.isSpreadAssignment(p)) return isTainted(p.expression);
        return false;
      });
    }
    return false;
  };

  /** Bind a pattern from a tainted source: a destructured clean field stays clean. */
  const bindPattern = (name: ts.BindingName, viaClean: boolean): void => {
    if (ts.isIdentifier(name)) {
      if (!viaClean) taint(checker.getSymbolAtLocation(name));
      return;
    }
    for (const el of name.elements) {
      if (ts.isOmittedExpression(el)) continue;
      if (ts.isObjectBindingPattern(name)) {
        const key = el.propertyName ?? el.name;
        const keyText = ts.isIdentifier(key) || ts.isStringLiteralLike(key) ? key.text : "";
        bindPattern(el.name, el.dotDotDotToken ? false : CLEAN_PROPS.has(keyText));
      } else {
        bindPattern(el.name, false);
      }
    }
  };

  const bindAssignmentTarget = (target: ts.Expression): void => {
    if (ts.isObjectLiteralExpression(target)) {
      for (const p of target.properties) {
        if (ts.isShorthandPropertyAssignment(p) && !CLEAN_PROPS.has(p.name.text)) taint(checker.getShorthandAssignmentValueSymbol(p));
        else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer)) {
          const key = ts.isIdentifier(p.name) ? p.name.text : "";
          if (!CLEAN_PROPS.has(key)) taint(checker.getSymbolAtLocation(p.initializer));
        }
      }
    } else if (ts.isArrayLiteralExpression(target)) {
      for (const e of target.elements) bindAssignmentTarget(e);
    } else {
      taint(rootSymbol(target, checker));
    }
  };

  const propagate = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && isTainted(node.initializer)) bindPattern(node.name, false);
    if (ts.isForOfStatement(node) && isTainted(node.expression) && ts.isVariableDeclarationList(node.initializer)) {
      for (const d of node.initializer.declarations) bindPattern(d.name, false);
    }
    if (ts.isBinaryExpression(node)) {
      const k = node.operatorToken.kind;
      const assigns = k === ts.SyntaxKind.EqualsToken || k === ts.SyntaxKind.PlusEqualsToken || k === ts.SyntaxKind.QuestionQuestionEqualsToken || k === ts.SyntaxKind.BarBarEqualsToken;
      if (assigns && isTainted(node.right)) bindAssignmentTarget(node.left);
    }
    if (ts.isCallExpression(node)) {
      const fn = localFunction(node);
      if (fn) {
        node.arguments.forEach((a, i) => {
          const p = fn.parameters[i];
          if (p && isTainted(a)) bindPattern(p.name, false);
        });
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const recv = node.expression.expression;
      // A callback run over a tainted value receives pieces of it.
      if (isTainted(recv)) {
        for (const a of node.arguments) {
          if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) for (const p of a.parameters) bindPattern(p.name, false);
        }
      }
      // `lines.push(secret)` puts the value inside `lines`.
      if (MUTATORS.has(node.expression.name.text) && node.arguments.some((a) => isTainted(a))) taint(rootSymbol(recv, checker));
    }
    ts.forEachChild(node, propagate);
  };

  while (changed) {
    changed = false;
    propagate(sf);
  }

  const violations: Violation[] = [];
  const report = (at: ts.Node, why: string): void => {
    violations.push({ line: sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1, why });
  };

  const sinks = (node: ts.Node): void => {
    if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isTaggedTemplateExpression(node)) {
      const callee = calleeText(node);
      const argsOf = ts.isTaggedTemplateExpression(node)
        ? ts.isTemplateExpression(node.template) ? node.template.templateSpans.map((s) => s.expression) : []
        : [...(node.arguments ?? [])];
      const receiverTainted = !ts.isTaggedTemplateExpression(node) && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && isTainted(node.expression.expression);
      const mutator = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MUTATORS.has(node.expression.name.text) && !!rootSymbol(node.expression.expression, checker);
      const local = ts.isCallExpression(node) && !!localFunction(node);
      const pure = PURE_CALLEES.has(callee) || receiverTainted || mutator || local || isCredentialCall(node);
      if (!pure) {
        for (const a of argsOf) {
          if (!ts.isFunctionLike(a) && isTainted(a)) report(a, `a credential command's output is an argument to ${callee}(...)`);
        }
      }
    }
    if (ts.isThrowStatement(node) && isTainted(node.expression)) report(node, "a credential command's output is thrown");
    if (ts.isReturnStatement(node) && isTainted(node.expression)) report(node, "a credential command's output is returned");
    if (ts.isArrowFunction(node) && !ts.isBlock(node.body) && isTainted(node.body)) report(node.body, "a credential command's output is returned");
    ts.forEachChild(node, sinks);
  };
  sinks(sf);
  return violations;
}

// ---------------------------------------------------------------------------

/** One fixture per shape the regex scanner missed (#4057 round 2), and the variants of each. */
const MUST_REFUSE: Record<string, string> = {
  "shape 1: a string-form command with --show-token": `
    import { execSync } from "node:child_process";
    const out = execSync("gh auth status --show-token").toString();
    expect(out).toBe("");`,
  "shape 1: -t, and a short-flag cluster": `
    expect(execSync("gh auth status -t").toString()).toBe("");
    expect(execSync("gh auth status -at").toString()).toBe("");`,
  "shape 1: argv form": `
    expect(spawnSync("gh", ["auth", "status", "--show-token"]).stdout.toString()).toBe("");`,
  "shape 1: a command held in a const": `
    const cmd = "gh auth " + "token";
    expect(execSync(cmd).toString().trim()).toBe("");`,
  "shape 1: Bun shell": `
    expect(await $\`gh auth token\`.text()).toBe("");`,
  "shape 2: an unbound expect": `
    expect(spawnSync("gh", ["auth", "token"]).stdout.trim()).toBe("");`,
  "shape 2: a destructured whole result": `
    const token = spawnSync("gh", ["auth", "token"]);
    const { stdout } = token;
    expect(stdout.toString()).toBe("");`,
  "shape 2: an assignment after the declaration": `
    let out = "";
    out = execSync("gh auth token").toString();
    expect(out).not.toBe("x");`,
  "shape 3: a nested redeclaration does not end the outer variable's range": `
    const out = execSync("gh auth token").toString();
    function inner() { const out = "x"; return out; }
    inner();
    expect(out).toBe("");`,
  "shape 4: a whole result copied, then its output read": `
    const token = spawnSync("gh", ["auth", "token"]);
    const r = token;
    throw new Error(\`got \${r.stdout}\`);`,
  "shape 5: concatenation in a message": `
    const token = spawnSync("gh", ["auth", "token"]);
    throw new Error("got " + token.stdout);`,
  "shape 5: a brace and a comma inside a string literal in the same call": `
    const token = execSync("gh auth token").toString();
    expect(token, "{a, b} " + token).toBe("");`,
  "shape 5: an object literal around the value": `
    const token = execSync("gh auth token").toString();
    expect({ got: token, other: "}" }).toEqual({});`,
  "a helper's argument": `
    const token = execSync("gh auth token").toString();
    console.log(token);`,
  "a collection the value was pushed into": `
    const seen: string[] = [];
    seen.push(execSync("gh auth token").toString());
    expect(seen).toEqual([]);`,
  "a loop variable over its lines": `
    for (const line of execSync("gh auth status -t").toString().split("\\n")) { expect(line).toBe(""); }`,
  "a callback parameter": `
    execSync("gh auth token").toString().split("\\n").forEach((l) => { console.log(l); });`,
  "a local helper that prints what it is given": `
    const show = (s: string) => { throw new Error(s); };
    show(execSync("gh auth token").toString());`,
  "a whole result handed to a local helper that prints its output": `
    function show(r: { stdout: string }) { console.log(r.stdout); }
    show(spawnSync("gh", ["auth", "token"]));`,
  "a returned value": `
    function leak() { return execSync("gh auth token").toString(); }`,
  "more than four characters": `
    expect(execSync("gh auth token").toString().slice(0, 8)).toBe("");`,
};

const MUST_PASS: Record<string, string> = {
  "length only": `
    const out = execSync("gh auth token").toString().trim();
    expect(out.length).toBeGreaterThan(0);`,
  "status only": `
    const r = spawnSync("gh", ["auth", "token"]);
    expect(r.status).toBe(0);`,
  "the first four characters": `
    const out = execSync("gh auth token").toString().trim();
    expect(out.slice(0, 4)).toMatch(/^gh[ops]_/);
    expect(out.substring(0, 4).length).toBe(4);`,
  "a destructured status": `
    const { status, stdout } = spawnSync("gh", ["auth", "token"]);
    expect(status).toBe(0);
    expect(stdout.length).toBe(40);`,
  "a prefix check": `
    const out = execSync("gh auth token").toString();
    expect(out.startsWith("gho_")).toBe(true);`,
  "an unrelated command": `
    const out = execSync("gh auth status").toString();
    expect(out).toContain("Logged in");`,
  "the text of a command in a matcher": `
    expect(message).toContain("gh auth token");
    const hint = format("gh auth token");
    expect(hint).toBe("x");`,
  "a whole result handed to a local helper that reads only its error": `
    const token = spawnSync("gh", ["auth", "token"]);
    const noGh = (r: { error?: Error }) => (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    if (!noGh(token)) expect(token.error, \`could not run gh: \${token.error}\`).toBeUndefined();`,
  "a shadowed name that is not the credential": `
    const out = execSync("gh auth token").toString();
    expect(out.length).toBe(40);
    function inner() { const out = "x"; return out; }
    expect(inner()).toBe("x");`,
  "a name the credential never reaches": `
    const out = "hello";
    execSync("gh auth token");
    expect(out).toBe("hello");`,
};

describe("the credential-message check refuses what the regex scanner missed (#4058)", () => {
  for (const [name, source] of Object.entries(MUST_REFUSE)) {
    test(`refuses ${name}`, () => {
      expect(findCredentialLeaks(source).length).toBeGreaterThan(0);
    });
  }
  for (const [name, source] of Object.entries(MUST_PASS)) {
    test(`passes ${name}`, () => {
      expect(findCredentialLeaks(source)).toEqual([]);
    });
  }
});

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...testFiles(path));
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
}

describe("no test in the repository prints a credential command's output (#4058)", () => {
  const root = resolve(import.meta.dir, "..");
  const self = resolve(import.meta.path);
  // A file that never names `gh` and `auth` cannot spell the command: skip the parse for it.
  const candidates = testFiles(resolve(root, "test")).filter((f) => f !== self).filter((f) => {
    const text = readFileSync(f, "utf8");
    return /\bgh\b/.test(text) && /\bauth\b/.test(text);
  });

  test("the scan reads the files that spell a credential command", () => {
    // An empty list would pass every assertion below; the commands are in test/work-status.test.ts.
    expect(candidates.length).toBeGreaterThan(0);
  });

  for (const file of candidates) {
    const rel = relative(root, file);
    test(`${rel} prints no credential output`, () => {
      const leaks = findCredentialLeaks(readFileSync(file, "utf8"), rel);
      expect(leaks.map((l) => `${rel}:${l.line}: ${l.why}`)).toEqual([]);
    });
  }
});
