/**
 * No test prints the output of a credential command run through a listed runner (#4058, item 2 of #4053).
 *
 * `gh auth token` and `gh auth status --show-token|-t` print a live token. A
 * test that puts that output in an assertion or a thrown message writes the
 * token into a CI log the moment the assertion fails (BS-28, #4053). The first
 * attempt at this check was a regex scanner (PR #4057, round 2): it missed five
 * shapes, every one of them a way to carry the value somewhere a regex does not
 * look. This is a taint analysis over the TypeScript AST instead, with the
 * checker's symbols so a shadowed name is a different variable.
 *
 * What it does, in one paragraph. A CALL to a LISTED runner (callee named for
 * exec/spawn/run/gh, or an in-file helper that runs a command) is a credential call when the string
 * literals among its arguments (a command string, an argv array, a const it names, a `+` or template) spell `gh ... auth token`, or
 * `gh ... auth status` with `--show-token`/`-t`. Its result is TAINTED. Taint
 * flows through property reads, method calls, concatenation, templates,
 * destructuring, array/object literals, assignments, `push`-style mutation and
 * callback parameters. It is CLEARED by a read that cannot show the value:
 * `.status`, `.exitCode`, `.length`, `.slice(0, n<=4)`, `.startsWith(...)`.
 * It is a VIOLATION when a tainted value is passed as an argument to any call
 * except a few pure conversions (`expect`, `console.log`, `new Error`, and a
 * helper are all arguments to a call), thrown, or returned.
 *
 * Scope: output that reaches an assertion, a message, a throw or a return. NOT
 * covered, so a reader does not take the check for more than it is: a command's
 * `stdio: "inherit"`; a value stored on `this` or a class field; a printer passed by a member
 * reference that is not an object literal in this file (`forEach(imported.show)`, a class method); the command
 * aliased (`const x = execSync; x("gh auth token")`) or named by a function
 * parameter; a `yield`; a helper in another file that returns the output (only a
 * helper whose name says `gh`/`run`/`exec` is followed there).
 *
 * Recognition without name lists (#4060). Besides a listed runner, ANY call whose operands are the
 * command and nothing else is a credential call: `[gh] [-flag [value]]... auth token`, or the same
 * with `auth status` and `--show-token`/`-t`, as a string, an argv array, a template or a const (so
 * `runCli("auth token")`, `drive(["--hostname", "h", "auth", "token"])`, `invoke("gh auth token")`).
 * What tells a runner from a parser handed prose is the operand: prose has other words before or
 * after the command (`substitutionLines('... gh auth token ...')`), a command does not. Excluded,
 * because they take text and never run it: the language's own console, string, array and JSON
 * methods, a matcher or test-runner call, and an in-file function that runs no command. The limit:
 * an IMPORTED helper that merely formats and is handed exactly the command (`format("gh auth token")`)
 * is read as a runner, the safe direction; an in-file one is followed and is not. Not recognised,
 * because a command is bare or it is not read: a shell-shaped string (`invoke("gh auth token 2>/dev/null")`,
 * `invoke("GH_HOST=h gh auth token")`), a command built by a call (`invoke("auth token".split(" "))`),
 * a runner given a `new` expression, and an operand mixed with positional arguments that are not
 * constants. Refused though harmless: prose that is one bare operand to an unlisted callee
 * (`t("auth token")`, `parse("- auth token")`). A printer passed
 * by member reference (`forEach(sink.show)`) is followed when `sink` is an object literal in this
 * file. It also refuses a
 * few harmless uses, by design: the output passed to a call that is not a pure
 * conversion (`new TextDecoder().decode(r.stdout)`, a `GH_TOKEN` handed to a
 * child's env) is a violation, since a call is where a value gets printed.
 *
 * The check applies to every `test/**` and `gates/**` source file (.ts, .tsx, .js, .jsx, .mjs, .cjs, .mts, .cts) but this one, whose fixtures are
 * credential commands inside strings. Each fixture below is a source the check
 * must refuse, so the check has been seen to fail (rules/checks-must-be-able-to-fail.md).
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
// A call runs a command when its name says so (`execSync`, `Bun.spawn`, `run`, `runGh`, `$`). The
// name is one reading among two: a call is also read by its operands (`isBareCredentialCommand`, #4060).
const RUNS_A_COMMAND = /exec|spawn|run|shell|cmd|command|capture|proc|^sh$|^bash$|^\$$|^git$|^gh|gh[A-Z]|Gh/;

const TOKEN_CMD = /\bgh(?:\.exe)?\b[^\n]*?\bauth\s+token\b/;
const STATUS_CMD = /\bgh(?:\.exe)?\b[^\n]*?\bauth\s+status\b/;
const SHOW_TOKEN = /(?:^|\s)(?:--show-token\b|-[A-Za-z]*t[A-Za-z]*(?=\s|$))/;

export interface Violation {
  line: number;
  why: string;
}

/** Declarations being expanded: a self-referencing assignment (`body = body + "a"`) stops at the cycle instead of branching. */
const expanding = new Set<ts.Node>();

/** The branch each conditional is read as taking, while `anyBranchChoice` enumerates; absent means both. */
const branchChoice = new Map<ts.ConditionalExpression, boolean>();
let seenConditionals: Set<ts.ConditionalExpression> | undefined;
const MAX_CONDITIONALS = 10;

/** Does `reads` hold for some choice of branch at every conditional the operands spell their command from? A command is one branch or the other, never both joined. */
function anyBranchChoice(operands: readonly ts.Node[], checker: ts.TypeChecker, reads: () => boolean): boolean {
  // The first read, with no choice made, also finds the conditionals; with none, its answer is exact.
  const found = new Set<ts.ConditionalExpression>();
  seenConditionals = found;
  let first: boolean;
  try {
    first = reads();
  } finally {
    seenConditionals = undefined;
  }
  if (found.size === 0) return first;
  // Past the cap the choices are not all read, so the call is reported rather than passed unread (fail closed).
  if (found.size > MAX_CONDITIONALS) return true;
  const conds = [...found];
  try {
    for (let mask = 0; mask < 1 << conds.length; mask++) {
      branchChoice.clear();
      conds.forEach((c, i) => branchChoice.set(c, ((mask >> i) & 1) === 1));
      if (reads()) return true;
    }
    return false;
  } finally {
    branchChoice.clear();
  }
}

/** The text pieces a command is spelled from, among one call's own operands. */
function commandPieces(node: ts.Node, checker: ts.TypeChecker, depth = 0): string[] {
  if (depth > 64) return [];
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isTemplateExpression(node)) {
    return [node.head.text, ...node.templateSpans.flatMap((s) => [commandPieces(s.expression, checker, depth + 1).join(" "), s.literal.text])]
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
  if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    return [...commandPieces(node.left, checker, depth + 1), ...commandPieces(node.right, checker, depth + 1)];
  }
  // `execSync(cond ? "gh auth token" : "true")`: one branch runs. `anyBranchChoice` reads each choice on its own; read
  // with none made, as by a caller that does not enumerate, both branches' pieces are given.
  if (ts.isConditionalExpression(node)) {
    seenConditionals?.add(node);
    const chosen = branchChoice.get(node);
    if (chosen !== undefined) return commandPieces(chosen ? node.whenTrue : node.whenFalse, checker, depth + 1);
    return [...commandPieces(node.whenTrue, checker, depth + 1), ...commandPieces(node.whenFalse, checker, depth + 1)];
  }
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((e) => commandPieces(e, checker, depth + 1));
  // `Bun.spawnSync({ cmd: ["gh", "auth", "token"] })`: the command is a field of an options object.
  if (ts.isObjectLiteralExpression(node)) {
    return node.properties.flatMap((p) =>
      ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && /^(cmd|command|args|argv|file)$/.test(p.name.text) ? commandPieces(p.initializer, checker, depth + 1) : [],
    );
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") {
    return commandPieces(node.expression.expression, checker, depth + 1);
  }
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl) && !expanding.has(decl)) {
      expanding.add(decl);
      try {
        return [...(decl.initializer ? commandPieces(decl.initializer, checker, depth + 1) : []), ...laterAssignments(decl, checker).flatMap((r) => commandPieces(r, checker, depth + 1))];
      } finally {
        expanding.delete(decl);
      }
    }
  }
  return [];
}

/** The call spells `gh` itself, beside a command. A runner whose arguments omit `gh` is read by `isBareCredentialCommand` (#4060). */
function spellsCredentialCommand(operands: readonly ts.Node[], checker: ts.TypeChecker): boolean {
  return anyBranchChoice(operands, checker, () => spellsOnce(operands, checker));
}

function spellsOnce(operands: readonly ts.Node[], checker: ts.TypeChecker): boolean {
  const pieces = operands.flatMap((o) => commandPieces(o, checker));
  const text = pieces.join(" ").replace(/\s+/g, " ");
  if (TOKEN_CMD.test(text)) return true;
  const status = STATUS_CMD.exec(text);
  return !!status && SHOW_TOKEN.test(text.slice(status.index));
}

/**
 * The operands ARE the command, with no other word among them (#4060): `gh auth token`, `auth token`,
 * `--hostname h auth token`, `["auth", "status", "--show-token"]`. No callee name is read. What tells a
 * runner from a parser handed prose is the operand itself: a command is `[gh] [-flag [value]]... auth
 * token` and ends there, while prose has other words before it (`run gh auth token`), after it
 * (`... gh auth token ...`) or on both sides.
 */
function isBareCredentialCommand(operands: readonly ts.Node[], checker: ts.TypeChecker): boolean {
  return anyBranchChoice(operands, checker, () => isBareOnce(operands, checker));
}

function isBareOnce(operands: readonly ts.Node[], checker: ts.TypeChecker): boolean {
  const whole = operands.flatMap((o) => commandPieces(o, checker)).join(" ").replace(/\s+/g, " ").trim();
  const each = operands.map((o) => commandPieces(o, checker).join(" ").replace(/\s+/g, " ").trim());
  return [whole, ...each].some((text) => bareCommand(text));
}

function bareCommand(text: string): boolean {
  const tokens = text.split(" ").filter(Boolean);
  const at = tokens.findIndex((t, i) => t === "auth" && (tokens[i + 1] === "token" || tokens[i + 1] === "status"));
  if (at === -1) return false;
  const isFlagOrValue = (t: string, i: number, all: string[]): boolean => t.startsWith("-") || (i > 0 && all[i - 1].startsWith("-"));
  const head = tokens.slice(0, at);
  if (!head.every((t, i) => (i === 0 && /^(?:\S*\/)?gh(?:\.exe)?$/.test(t)) || isFlagOrValue(t, i, head))) return false;
  const tail = tokens.slice(at + 2);
  if (!tail.every((t, i) => isFlagOrValue(t, i, tail))) return false;
  return tokens[at + 1] === "token" || SHOW_TOKEN.test(` ${tail.join(" ")}`);
}

/**
 * The ECMAScript and console API: methods that take text and do not run it. This is the language's own
 * surface, not a list of test helpers or runners; every other callee is read by its operands.
 */
const BUILTIN_METHODS = new Set([
  ...CLEAN_BOOL_METHODS, ...MUTATORS, ...PREFIX_METHODS,
  "split", "join", "replace", "replaceAll", "match", "matchAll", "search", "trim", "concat", "padEnd", "padStart", "repeat", "localeCompare", "normalize",
  "log", "info", "warn", "error", "debug", "from", "of", "assign", "freeze", "fromEntries",
  "get", "has", "delete", "find", "findLast", "findIndex", "at", "lastIndexOf", "indexOf", "some", "every", "filter", "map",
]);
const BUILTIN_FUNCTIONS = new Set(["String", "Number", "Boolean", "Symbol", "RegExp", "Array", "Object", "parseInt", "parseFloat", "BigInt", "require", "import"]);

/** Methods that hand back an element the container holds, or the argument they were given (`Object.freeze(x)`, `Object.assign(x, y)`), which need not be a built-in value. */
const ELEMENT_METHODS = new Set(["get", "find", "findLast", "at", "assign", "freeze"]);

/** Is the receiver a value the language itself defines: a literal, a `new` of a built-in, or a variable the file declares as one? An imported or unresolved receiver is not known to be, so its methods are read by operands. */
function isBuiltinValue(node: ts.Expression, checker: ts.TypeChecker, depth = 0): boolean {
  if (depth > 16) return false;
  if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || ts.isArrayLiteralExpression(node) || ts.isRegularExpressionLiteral(node)) return true;
  if (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || ts.isAsExpression(node)) return isBuiltinValue(node.expression, checker, depth + 1);
  if (ts.isNewExpression(node)) return /^(Map|Set|WeakMap|WeakSet|Array|String|RegExp)$/.test(node.expression.getText());
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) return BUILTIN_METHODS.has(node.expression.name.text) && !ELEMENT_METHODS.has(node.expression.name.text) && isBuiltinValue(node.expression.expression, checker, depth + 1);
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    // A global is the language's own only while no declaration in this file shadows it (`const Math = makeLogger()`).
    if (/^(console|JSON|Math|Object|Array|String|Number|Promise|Reflect)$/.test(node.text) && !(decl && !decl.getSourceFile().isDeclarationFile)) return true;
    if (!decl || !(ts.isVariableDeclaration(decl) || ts.isParameter(decl))) return false;
    if (decl.type) return !/[|&]/.test(decl.type.getText()) && /^(readonly\s+)?(string|Map|Set|Array|ReadonlyArray|WeakMap|WeakSet)\b|\[\]$/.test(decl.type.getText());
    return ts.isVariableDeclaration(decl) && (ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const) !== 0 && !!decl.initializer && isBuiltinValue(decl.initializer, checker, depth + 1);
  }
  return false;
}

function isLanguageBuiltin(callee: string, recv?: ts.Expression, checker?: ts.TypeChecker): boolean {
  if (/^(?:console|JSON|Math|Object|Array|String|Number|Promise|Reflect|process\.std(?:out|err))\b/.test(callee)) return true;
  const last = callee.split(".").pop() ?? callee;
  if (!callee.includes(".")) return BUILTIN_FUNCTIONS.has(last);
  return BUILTIN_METHODS.has(last) && !!recv && !!checker && isBuiltinValue(recv, checker);
}

function recvOf(callee: ts.Expression): ts.Expression | undefined {
  return ts.isPropertyAccessExpression(callee) ? callee.expression : undefined;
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
      if (runsACommand(node.tag.getText()) && spellsCredentialCommand([node.template], checker)) return true;
      return !NOT_A_COMMAND.test(node.tag.getText()) && !isLanguageBuiltin(node.tag.getText(), recvOf(node.tag), checker) && isBareCredentialCommand([node.template], checker);
    }
    if (ts.isCallExpression(node)) {
      // A helper written in this file that runs a command, whatever it is called: the caller spells `gh auth token`.
      const fn = localFunction(node);
      if (fn && runsACommandInside(fn) && spellsCredentialCommand(node.arguments, checker)) return true;
      if (runsACommand(calleeText(node)) && spellsCredentialCommand(node.arguments, checker)) return true;
      // No name list (#4060): whatever the callee is called, operands that are the command and nothing else make
      // it a runner. An in-file function counts only when it runs a command; the language's own string, array
      // and console methods are not runners, so a command's text handed to them is prose.
      const callee = calleeText(node);
      if (NOT_A_COMMAND.test(callee) || (fn && !runsACommandInside(fn)) || isLanguageBuiltin(callee, recvOf(node.expression), checker)) return false;
      return isBareCredentialCommand(node.arguments, checker);
    }
    return false;
  };

  /** A call handed `gh` as a word of its operands (`invoke(["gh", ...argv])`) runs a command, whatever it is called. */
  const namesGh = (n: ts.CallExpression): boolean => {
    const callee = calleeText(n);
    if (NOT_A_COMMAND.test(callee) || isLanguageBuiltin(callee, recvOf(n.expression), checker)) return false;
    return /(?:^|\s)(?:\S*\/)?gh(?:\.exe)?(?:\s|$)/.test(n.arguments.flatMap((a) => commandPieces(a, checker)).join(" "));
  };

  /** Does a function body contain a call that runs a command? */
  const runsACommandInside = (fn: ts.Node): boolean => {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && (runsACommand(calleeText(n)) || namesGh(n))) found = true;
      if (ts.isTaggedTemplateExpression(n) && runsACommand(n.tag.getText())) found = true;
      if (!found) ts.forEachChild(n, visit);
    };
    visit(fn);
    return found;
  };

  /** Is the value a string (so `[0]` and `.slice(0, 4)` read characters)? An array's first element is a whole line. */
  const isStringy = (node: ts.Node, depth = 0): boolean => {
    if (depth > 4) return false;
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) return isStringy(node.expression, depth + 1);
    if (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) return true;
    if (ts.isPropertyAccessExpression(node)) return node.name.text === "stdout" || node.name.text === "stderr";
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      return /^(toString|trim|trimStart|trimEnd|toLowerCase|toUpperCase|text)$/.test(node.expression.name.text) || (PREFIX_METHODS.has(node.expression.name.text) && isStringy(node.expression.expression, depth + 1));
    }
    if (ts.isIdentifier(node)) {
      const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
      return !!decl && ts.isVariableDeclaration(decl) && isConstBinding(decl) && !!decl.initializer && isStringy(decl.initializer, depth + 1);
    }
    return false;
  };

  /** `execSync`, `child_process.spawnSync`, `Bun.$`, `runGh`: by the last name in the callee. */
  const runsACommand = (callee: string): boolean => {
    if (NOT_A_COMMAND.test(callee)) return false; // `expect(x).toContain("gh auth token")` is prose
    const last = callee.split(".").pop() ?? callee;
    return RUNS_A_COMMAND.test(last);
  };

  /** The in-file function a call names, so its parameter carries the value instead of the call being a sink. */
  const functionOf = (expr: ts.Expression): ts.SignatureDeclaration | undefined => {
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) return expr;
    // `forEach(sink.show)` (#4060): a member of an object literal the file declares, written as a method or as a function-valued property.
    if (ts.isPropertyAccessExpression(expr) && ts.isIdentifier(expr.expression)) {
      const holder = checker.getSymbolAtLocation(expr.expression)?.valueDeclaration;
      let init: ts.Expression | undefined = holder && ts.isVariableDeclaration(holder) ? holder.initializer : undefined;
      while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init))) init = init.expression;
      const literal = init && ts.isObjectLiteralExpression(init) ? init : undefined;
      const member = literal?.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === expr.name.text);
      // `{ show }`: the member is the function the shorthand names.
      if (member && ts.isShorthandPropertyAssignment(member)) {
        const named = checker.getShorthandAssignmentValueSymbol(member)?.valueDeclaration;
        if (named && ts.isFunctionDeclaration(named)) return named;
        if (named && ts.isVariableDeclaration(named) && named.initializer && (ts.isArrowFunction(named.initializer) || ts.isFunctionExpression(named.initializer))) return named.initializer;
        return undefined;
      }
      if (member && ts.isMethodDeclaration(member)) return member;
      if (member && ts.isPropertyAssignment(member) && (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))) return member.initializer;
      return undefined;
    }
    if (!ts.isIdentifier(expr)) return undefined;
    const decl = checker.getSymbolAtLocation(expr)?.valueDeclaration;
    if (decl && ts.isFunctionDeclaration(decl)) return decl;
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer && (ts.isArrowFunction(decl.initializer) || ts.isFunctionExpression(decl.initializer))) return decl.initializer;
    return undefined;
  };

  const localFunction = (call: ts.CallExpression): ts.SignatureDeclaration | undefined => (ts.isIdentifier(call.expression) ? functionOf(call.expression) : undefined);

  /** `/^gh[ops]_/.test(out)`: a boolean about the value, whose receiver is the pattern. */
  const isRegexTest = (call: ts.CallExpression): boolean =>
    ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "test" && ts.isRegularExpressionLiteral(call.expression.expression);

  const containsCredentialCall = (root: ts.Node): boolean => {
    let found = false;
    const visit = (n: ts.Node): void => {
      if (isCredentialCall(n)) found = true;
      if (!found) ts.forEachChild(n, visit);
    };
    visit(root);
    return found;
  };

  const cleanPrefixCall = (call: ts.CallExpression): boolean => {
    const access = call.expression as ts.PropertyAccessExpression;
    // `lines.slice(0, 1)` is a whole line, not four characters: only a string has a prefix of characters.
    if (!PREFIX_METHODS.has(access.name.text) || !isStringy(access.expression)) return false;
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
      // One of the first four characters, of a string: `out.split("\n")[0]` is a whole line.
      return !(ts.isNumericLiteral(arg) && Number(arg.text) < MAX_PREFIX && isStringy(node.expression));
    }
    if (ts.isCallExpression(node)) {
      if (isRegexTest(node)) return false;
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
    if (ts.isForOfStatement(node) && isTainted(node.expression)) {
      if (ts.isVariableDeclarationList(node.initializer)) for (const d of node.initializer.declarations) bindPattern(d.name, false);
      else bindAssignmentTarget(node.initializer);
    }
    if (ts.isBinaryExpression(node)) {
      const k = node.operatorToken.kind;
      const assigns = k === ts.SyntaxKind.EqualsToken || k === ts.SyntaxKind.PlusEqualsToken || k === ts.SyntaxKind.QuestionQuestionEqualsToken || k === ts.SyntaxKind.BarBarEqualsToken;
      if (assigns && isTainted(node.right)) bindAssignmentTarget(node.left);
    }
    // `exec("gh auth token", (err, stdout) => ...)`: the callback is handed the output.
    if (ts.isCallExpression(node) && isCredentialCall(node)) {
      for (const a of node.arguments) {
        if (ts.isArrowFunction(a) || ts.isFunctionExpression(a)) for (const p of a.parameters) bindPattern(p.name, false);
      }
    }
    // `execSync` throws an error that carries the child's stdout and stderr.
    if (ts.isCatchClause(node) && node.variableDeclaration && containsCredentialCall(node.parent.tryBlock)) {
      bindPattern(node.variableDeclaration.name, false);
    }
    if (ts.isCallExpression(node)) {
      const fn = localFunction(node);
      if (fn) {
        node.arguments.forEach((a, i) => {
          const rest = fn.parameters.findIndex((q) => q.dotDotDotToken);
          const p = rest !== -1 && i >= rest ? fn.parameters[rest] : fn.parameters[i];
          if (p && isTainted(a)) bindPattern(p.name, false);
        });
      }
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const recv = node.expression.expression;
      // A callback run over a tainted value receives pieces of it.
      if (isTainted(recv)) {
        for (const a of node.arguments) {
          for (const p of functionOf(a)?.parameters ?? []) bindPattern(p.name, false);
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
      const mutator = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MUTATORS.has(node.expression.name.text) && !!rootSymbol(node.expression.expression, checker) && isBuiltinValue(node.expression.expression, checker);
      const local = ts.isCallExpression(node) && !!localFunction(node);
      const regexTest = ts.isCallExpression(node) && isRegexTest(node);
      // `logger.add(secret)` taints `logger` (above), which would make the call "a method on a tainted receiver" and pure.
      // When the receiver is not KNOWN to be a built-in collection (`isBuiltinValue`) its method may print, so the tainted argument is checked as a sink as well.
      // That reads fail-closed: a built-in the file does not declare plainly (`g["a"].push(x)`, `st.lines.push(x)`, an untyped parameter) is reported too.
      const namedMutator = ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && MUTATORS.has(node.expression.name.text) && !!rootSymbol(node.expression.expression, checker);
      const mutatorSink = namedMutator && !mutator;
      const pure = !mutatorSink && (PURE_CALLEES.has(callee) || mutator || local || regexTest || (isCredentialCall(node) && !argsOf.some((a) => isTainted(a))));
      // `.forEach(console.log)` and `.pipe(process.stdout)` hand the value to a printer by reference.
      if (receiverTainted && ts.isCallExpression(node)) {
        for (const a of node.arguments) {
          if (/^(console\.\w+|process\.std(out|err)(\.write)?)$/.test(a.getText())) report(a, `a credential command's output is handed to ${a.getText()}`);
        }
      }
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

/** A `const` holds its initializer for good; a `let` or `var` holds whatever was last assigned, which is not read here. */
function isConstBinding(decl: ts.VariableDeclaration): boolean {
  return ts.isVariableDeclarationList(decl.parent) && (decl.parent.flags & ts.NodeFlags.Const) !== 0;
}

/** The right-hand sides assigned to a non-const binding after its declaration (`=`, `+=`, `??=`), so its command reads as every value it can hold. */
function laterAssignments(decl: ts.VariableDeclaration, checker: ts.TypeChecker): ts.Expression[] {
  if (isConstBinding(decl) || !ts.isIdentifier(decl.name)) return [];
  const symbol = checker.getSymbolAtLocation(decl.name);
  if (!symbol) return [];
  return assignmentIndex(decl.getSourceFile(), checker).get(symbol) ?? [];
}

/** Per source file, every assignment's right-hand side keyed by the symbol assigned, built by one walk (#4485): a lookup per `let` walked the file again, so a file's cost grew with its square. */
const ASSIGNMENT_INDEX = new WeakMap<ts.SourceFile, Map<ts.Symbol, ts.Expression[]>>();

function assignmentIndex(sf: ts.SourceFile, checker: ts.TypeChecker): Map<ts.Symbol, ts.Expression[]> {
  const cached = ASSIGNMENT_INDEX.get(sf);
  if (cached) return cached;
  const index = new Map<ts.Symbol, ts.Expression[]>();
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && ts.isIdentifier(n.left) && n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && n.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
      const assigned = checker.getSymbolAtLocation(n.left);
      if (assigned) {
        const rights = index.get(assigned);
        if (rights) rights.push(n.right);
        else index.set(assigned, [n.right]);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  ASSIGNMENT_INDEX.set(sf, index);
  return index;
}

// ---------------------------------------------------------------------------

/** One fixture per shape the regex scanner missed (#4057 round 2), and the variants of each. */
const MUST_REFUSE: Record<string, string> = {
  "a let command rewritten to a credential command": `
    let cmd = "gh auth status";
    cmd += " --show-token";
    expect(execSync(cmd).toString()).toBe("");`,
  "a let string rewritten, then indexed": `
    let lines = "";
    lines = execSync("gh auth token").toString().split("\\n");
    expect(lines[0]).toBe("");`,
  "shape 1: a string-form command with --show-token": `
    import { execSync } from "node:child_process";
    const out = execSync("gh auth status --show-token").toString();
    expect(out).toBe("");`,
  "shape 1: -t": `
    expect(execSync("gh auth status -t").toString()).toBe("");`,
  "shape 1: a short-flag cluster": `
    expect(execSync("gh auth status -at").toString()).toBe("");`,
  "an index into lines is a whole line": `
    expect(execSync("gh auth token").toString().split("\\n")[0]).toBe("");`,
  "an index into an array held in a name": `
    const lines = execSync("gh auth status -t").toString().split("\\n");
    expect(lines[2]).toBe("");`,
  "a slice of an array is whole lines": `
    expect(execSync("gh auth token").toString().split("\\n").slice(0, 1)).toEqual([]);`,
  "a helper in the file whose name is on no list": `
    const ask = (argv: string[]) => spawnSync("gh", argv);
    const r = ask(["gh", "auth", "token"]);
    expect(r.stdout.toString()).toBe("");`,
  "an options-object spawn": `
    expect(Bun.spawnSync({ cmd: ["gh", "auth", "token"] }).stdout.toString()).toBe("");`,
  "the callback form": `
    exec("gh auth token", (err, stdout) => { throw new Error(stdout); });`,
  "a catch clause: execSync's error carries the output": `
    try { execSync("gh auth status -t"); } catch (e) { console.log((e as any).stdout); }`,
  "a rest-parameter helper": `
    const show = (...parts: string[]) => console.log(parts.join(" "));
    show("got:", execSync("gh auth token").toString());`,
  "a named function handed to forEach": `
    function show(l: string) { console.log(l); }
    execSync("gh auth token").toString().split("\\n").forEach(show);`,
  "a loop into an existing variable": `
    let line = "";
    for (line of execSync("gh auth token").toString().split("\\n")) { expect(line).toBe(""); }`,
  "a long concatenated command": `
    const cmd = "gh" + " " + "auth" + " " + "token";
    expect(execSync(cmd).toString()).toBe("");`,
  "a printer handed over by reference": `
    execSync("gh auth token").toString().split("\\n").forEach(console.log);`,
  "a command named through ??": `
    expect(execSync(\`\${process.env.GH ?? "gh"} auth token\`).toString()).toBe("");`,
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
  "shape 5: a brace and a comma inside a string literal in the message": `
    const token = execSync("gh auth token").toString();
    expect(1, "{a, b} " + token).toBe(1);`,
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
  // #4060: a credential call recognised by its operands, whatever the callee is called.
  "omitted gh: a string-form runner": `
    expect(runCli("auth token").stdout).toBe("");`,
  "omitted gh: an argv runner": `
    expect(runCli(["auth", "token"]).stdout).toBe("");`,
  "omitted gh: a runner whose name lacks gh, run and exec": `
    expect(invoke("auth token")).toBe("");`,
  "omitted gh: a flag-led argv": `
    expect(drive(["--hostname", "github.com", "auth", "token"]).stdout).toBe("");`,
  "omitted gh: a flag-led string": `
    const out = drive("--hostname github.com auth token");
    console.log(out);`,
  "omitted gh: auth status with --show-token": `
    expect(cli(["auth", "status", "--show-token"]).stdout).toBe("");`,
  "omitted gh: auth status with -t, as a string": `
    expect(cli("auth status -t")).toBe("");`,
  "omitted gh: a method on an imported client": `
    expect(client.send("auth token").stdout).toBe("");`,
  "omitted gh: an imported client's get method, whose name is a Map method": `
    expect(client.get(["auth", "token"]).stdout).toBe("");`,
  "a command joined from a const array": `
    const argv = ["gh", "auth", "token"];
    expect(execSync(argv.join(" ")).toString()).toBe("");`,
  "a template span that joins an array": `
    expect(execSync(\`\${["gh", "auth", "token"].join(" ")}\`).toString()).toBe("");`,
  "a credential call beside a tainted sibling argument": `
    const out = execSync("gh auth token").toString();
    logger.error("gh auth token", out);`,
  "an argv assigned in this test while another test reuses the name": `
    it("a", () => { let argv = ["auth", "token"]; expect(invoke(argv).stdout).toBe(""); });
    it("b", () => { let argv: string[] = []; argv = ["--json", "x", "y"]; use(argv); });`,
  "omitted gh: an argv held in a const": `
    const argv = ["auth", "token"];
    expect(invoke(argv)).toBe("");`,
  "an unlisted callee handed the whole command: string": `
    expect(invoke("gh auth token")).toBe("");`,
  "an unlisted callee handed the whole command: argv": `
    expect(invoke(["gh", "auth", "token"]).stdout).toBe("");`,
  "an unlisted callee handed the whole command: template": `
    const host = "github.com";
    expect(invoke(\`gh auth token --hostname \${host}\`)).toBe("");`,
  "an in-file wrapper that supplies gh": `
    const gh = (argv: string[]) => spawnSync("gh", argv);
    expect(gh(["auth", "token"]).stdout.toString()).toBe("");`,
  "a printer passed by member reference": `
    const sink = { show(l: string) { console.log(l); } };
    execSync("gh auth token").toString().split("\\n").forEach(sink.show);`,
  "a printer passed by member reference, an arrow property": `
    const sink = { show: (l: string) => { throw new Error(l); } };
    execSync("gh auth token").toString().split("\\n").forEach(sink.show);`,
  "a printer passed by member reference, a shorthand member": `
    const show = (l: string) => { console.log(l); };
    const sink = { show };
    execSync("gh auth token").toString().split("\\n").forEach(sink.show);`,
  "a printer passed by member reference, an object literal with as const": `
    const sink = { show(l: string) { console.log(l); } } as const;
    execSync("gh auth token").toString().split("\\n").forEach(sink.show);`,
  "tagged template: a tag with no runner name, omitted gh": `
    expect(run\`auth token\`.stdout).toBe("");`,
  "tagged template: an unlisted tag spelling gh": `
    expect(cli\`gh auth token\`).toBe("");`,
  "an in-file wrapper over an unlisted runner": `
    const gh = (argv: string[]) => invoke(["gh", ...argv]);
    expect(gh(["auth", "token"]).stdout).toBe("");`,
  "a printer passed by member reference, after an omitted-gh runner": `
    const sink = { show(l: string) { console.log(l); } };
    runCli("auth token").stdout.toString().split("\\n").forEach(sink.show);`,
  "a credential command chosen by a conditional expression (#4068)": `
    const out = execSync(cond ? "gh auth token" : "true").toString();
    expect(out).toBe("");`,
  "a credential command in the false branch of a conditional, through a variable (#4068)": `
    const cmd = cond ? "true" : "gh auth token";
    expect(execSync(cmd).toString()).toBe("");`,
  "a conditional between a bare credential command and another bare command (#4068)": `
    expect(runCli(c ? "auth token" : "version").stdout.toString()).toBe("");`,
  "a conditional between two credential commands (#4068)": `
    expect(runCli(c ? "auth token" : "auth status").stdout.toString()).toBe("");`,
  "a conditional inside a template that spells the command (#4068)": `
    expect(execSync(\`gh auth \${c ? "status" : "token"}\`).toString()).toBe("");`,
  "a tainted argument to a mutator-named method on a local receiver that is not a built-in (#4068)": `
    const logger = makeLogger();
    logger.add(execSync("gh auth token").toString());`,
  "a mutator on an element fetched from a Map (#4068 review)": `
    const loggers = new Map<string, Logger>();
    const logger = loggers.get("a")!;
    logger.add(execSync("gh auth token").toString());`,
  "a mutator on a non-built-in wrapped in Object.freeze (#4068 review)": `
    const logger = Object.freeze(makeLogger());
    logger.add(execSync("gh auth token").toString());`,
  "a mutator on a non-built-in returned by Object.assign (#4068 review)": `
    const logger = Object.assign(makeLogger(), {});
    logger.add(execSync("gh auth token").toString());`,
  "a tainted argument to a method on a receiver tainted by a property write (#4068 review)": `
    const logger = makeLogger();
    logger.note = execSync("gh auth token").toString();
    logger.info(logger.note);`,
  "a mutator on a local shadowing a global name (#4068 review)": `
    const Math = makeLogger();
    Math.add(execSync("gh auth token").toString());`,
  "a mutator on a let reassigned to a non-built-in after a built-in initializer (#4068 review)": `
    let sink = new Set<string>();
    sink = makeLogger();
    sink.add(execSync("gh auth token").toString());`,
  "a mutator on a receiver typed as a union with a non-built-in (#4068 review)": `
    function f(sink: Map<string, string> | Sink) { sink.set("k", execSync("gh auth token").toString()); }`,
  "a credential command chosen by the eleventh conditional in one call (#4068 review)": `
    expect(runCli(c1 ? "--a" : "--b", c2 ? "--a" : "--b", c3 ? "--a" : "--b", c4 ? "--a" : "--b", c5 ? "--a" : "--b", c6 ? "--a" : "--b", c7 ? "--a" : "--b", c8 ? "--a" : "--b", c9 ? "--a" : "--b", c10 ? "--a" : "--b", c11 ? "auth token" : "version").stdout.toString()).toBe("");`,
};

const MUST_PASS: Record<string, string> = {
  "self-referencing assignments terminate": `
    let body = "";
    body = body + "a";
    body = body + "b";
    body = body + "c";
    body = body + "d";
    render(body);`,
  "a runner told something else that starts differently": `
    expect(execSync("echo auth token").toString()).toBe("");
    expect(runCli(["status", "auth", "token"]).stdout).toBe("");`,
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
  "a regular expression tested against the value": `
    const out = execSync("gh auth token").toString();
    expect(/^gh[ops]_/.test(out)).toBe(true);`,
  "a catch around a command that prints no token": `
    try { execSync("gh auth status"); } catch (e) { console.log(e); }`,
  "a prefix check": `
    const out = execSync("gh auth token").toString();
    expect(out.startsWith("gho_")).toBe(true);`,
  "an unrelated command": `
    const out = execSync("gh auth status").toString();
    expect(out).toContain("Logged in");`,
  "the text of a command in a matcher": `
    expect(message).toContain("gh auth token");
    const format = (c: string) => \`run: \${c}\`;
    const hint = format("gh auth token");
    expect(hint).toBe("x");`,
  // #4060: the same operands, a parser or a formatter rather than a runner.
  "a parser handed prose that mentions the command": `
    const lines = substitutionLines('const t = x; // ... gh auth token ...');
    expect(lines).toEqual([]);
    expect(describeCommand("run gh auth token and retry")).toBe("x");`,
  "prose after the command, behind a bare command word": `
    expect(explain("gh auth token prints it")).toBe("x");
    expect(explain(["gh", "auth", "token", "prints", "it"])).toBe("x");`,
  "Map and Set methods are not runners": `
    const registry = new Map<string, unknown>();
    const commands = new Set<string>();
    expect(registry.get("auth token")).toBe(handler);
    expect(commands.has("gh auth token")).toBe(true);`,
  "an argv that merely ends in the words, after a word that is no flag": `
    expect(runCli(["status", "auth", "token"]).stdout).toBe("");
    expect(drive("login --hostname github.com auth token x")).toBe("");`,
  "a printer, a collection and a string method given the bare command": `
    console.log("gh auth token");
    const cmds: string[] = [];
    cmds.push("gh auth token");
    expect("a gh auth token b".includes("auth token")).toBe(true);
    expect(source.split("auth token").length).toBe(2);`,
  "an in-file helper that runs no command, given the bare command": `
    const label = (c: string) => c.trim();
    expect(label("gh auth token")).toBe("gh auth token");`,
  "a member-reference printer over a value that is no credential": `
    const sink = { show(l: string) { console.log(l); } };
    execSync("gh auth status").toString().split("\\n").forEach(sink.show);`,
  "a member reference that is a pure reader": `
    const sink = { count(l: string) { return l.length; } };
    execSync("gh auth token").toString().split("\\n").forEach(sink.count);`,
  "a whole result handed to a local helper that reads only its error": `
    const token = spawnSync("gh", ["auth", "token"]);
    const noGh = (r: { error?: Error }) => (r.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
    if (!noGh(token)) expect(token.error, \`could not run gh: \${token.error}\`).toBeUndefined();`,
  "a shadowed name that is not the credential": `
    const out = execSync("gh auth token").toString();
    expect(out.length).toBe(40);
    function inner() { const out = "x"; return out; }
    expect(inner()).toBe("x");`,
  "a conditional whose branches only make a credential command when joined (#4068)": `
    expect(execSync(c ? "gh auth" : "token").toString()).toBe("");`,
  "a value pushed into a built-in array that nothing reads (#4068)": `
    const seen: string[] = [];
    seen.push(execSync("gh auth token").toString());
    expect(seen.length).toBe(1);`,
  "a name the credential never reaches": `
    const out = "hello";
    execSync("gh auth token");
    expect(out).toBe("hello");`,
};

describe("the credential-message check refuses what the regex scanner missed, and what a runner omits (#4058, #4060)", () => {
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

describe("a file with many rewritten let commands is read in time that does not grow with the square of its size (#4485)", () => {
  const rewritten = (n: number): string =>
    Array.from({ length: n }, (_, i) => `let cmd${i} = "echo";\ncmd${i} += " hi";\nexecSync(cmd${i});`).join("\n");

  test("2,000 rewritten let commands (6,001 lines) are read in under 2 s", () => {
    const source = rewritten(2000);
    const started = performance.now();
    findCredentialLeaks(source);
    expect(performance.now() - started).toBeLessThan(2000);
  }, 30_000);

  test("200 rewritten let commands then a credential rewrite is still a leak", () => {
    const source = `${rewritten(200)}
let last = "gh auth status";
last += " --show-token";
console.log(execSync(last).toString());`;
    expect(findCredentialLeaks(source).length).toBeGreaterThan(0);
  });
});

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...testFiles(path));
    else if (/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry)) out.push(path);
  }
  return out;
}

describe("the corpus reads every source extension", () => {
  test("a .js, .mjs and .tsx file are listed, a .md is not", () => {
    const dir = mkdtempSync(join(tmpdir(), "cred-lint-"));
    try {
      for (const n of ["a.js", "b.mjs", "c.tsx", "d.md"]) writeFileSync(join(dir, n), "");
      expect(testFiles(dir).map((p) => relative(dir, p)).sort()).toEqual(["a.js", "b.mjs", "c.tsx"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("no test in the repository prints a credential command's output (#4058)", () => {
  const root = resolve(import.meta.dir, "..");
  const self = resolve(import.meta.path);
  // A file that never says `auth` and `token`/`status` cannot spell the command: skip the parse for it.
  // `bun test` also runs the tests under gates/, so both trees are read.
  const candidates = [...testFiles(resolve(root, "test")), ...testFiles(resolve(root, "gates"))]
    .filter((f) => f !== self)
    .filter((f) => {
      const text = readFileSync(f, "utf8");
      return /\bauth\b/.test(text) && /token|status/.test(text);
    });

  test("the scan reads the files that spell a credential command", () => {
    // An empty list would pass every assertion below. test/board-status-sweep.test.ts runs
    // `gh auth token` in a real spawnSync call, so a scan that reads files must contain it.
    expect(candidates.map((f) => relative(root, f))).toContain("test/board-status-sweep.test.ts");
  });

  for (const file of candidates) {
    const rel = relative(root, file);
    test(`${rel} prints no credential output`, () => {
      const leaks = findCredentialLeaks(readFileSync(file, "utf8"), rel);
      expect(leaks.map((l) => `${rel}:${l.line}: ${l.why}`)).toEqual([]);
    });
  }
});
