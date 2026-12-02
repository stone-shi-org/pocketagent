import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/**
 * Human/interactive prompts reach a structured session through
 * `PromptQueueService`; machine prompts (`send_instruction`, `RunExecutor`) go
 * direct only after checking the resuming gate (PA-199 Round 7 revised C1 / C3).
 *
 * ## Why this is a TypeScript AST + TypeChecker test
 *
 * A naive regex grep for `.prompt(` misses optional chaining (`s.prompt?.()`),
 * element access (`s['prompt']()`), Function helpers (`s.prompt.call/apply/bind`),
 * aliasing (`const send = s.prompt`), and destructuring (`const { prompt } = s`),
 * and naive regex comment stripping breaks on `//` inside string literals
 * (`'http://...'`).
 *
 * Walking the TypeScript AST with the real `TypeChecker` catches every form of
 * callable `prompt` access on session values while ignoring plain string data
 * fields named `prompt` (e.g. `spec.prompt`, `job.prompt`, `frozen.prompt`).
 */

interface AllowedCaller {
  reason: string;
  maxCalls: number;
}

const ALLOWED = new Map<string, AllowedCaller>([
  [
    'sessions/prompt-queue.ts',
    {
      reason:
        'PromptQueueService itself is the chokepoint for all human/MCP prompts (sendNow calls session.prompt with or without inline image after verifying the boot gate and RunQueue serialization).',
      maxCalls: 2,
    },
  ],
  [
    'runs/durable-turns.ts',
    {
      reason:
        'Boot coordinator exception: DurableTurnsService.reactivateSession delivers the direct resume prompt under its own boot tree reservation before opening the gate to queued follow-ups.',
      maxCalls: 1,
    },
  ],
  [
    'runs/executor.ts',
    {
      reason:
        'Machine prompt (start + followUp): RunExecutor.start() prompts a freshly created session, and followUp() handles webhook per-issue follow-ups gated by WebhookService.resumingPerIssueTarget (which keeps deliveries in webhook_deliveries while resuming and never writes to session_prompt_queue).',
      maxCalls: 2,
    },
  ],
  [
    'planner/tools.ts',
    {
      reason:
        'Machine prompt (send_instruction + start_subagent_session): gated by resumingSessionFor above; refuses with check_back_in while resuming without tracking or touching session_prompt_queue, and preserves direct live steering when not resuming.',
      maxCalls: 3,
    },
  ],
  [
    'sessions/agy-session.ts',
    {
      reason:
        'Internal backend mechanism: AgySession.resolvePermission answers an AskUserQuestion permission card by sending the formatted answer via this.prompt(...) inside the same live turn.',
      maxCalls: 1,
    },
  ],
]);

const SERVER_ROOT = path.resolve(new URL('..', import.meta.url).pathname);
const SRC_ROOT = path.join(SERVER_ROOT, 'src');

interface PromptAccess {
  line: number;
  kind: 'property' | 'element' | 'destructure';
  snippet: string;
}

function isCallableType(type: ts.Type): boolean {
  if (type.getCallSignatures().length > 0) return true;
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => isCallableType(member));
  }
  return false;
}

function isStaticPromptKey(expr: ts.Expression, checker: ts.TypeChecker): boolean {
  if (ts.isStringLiteralLike(expr)) return expr.text === 'prompt';
  const t = checker.getTypeAtLocation(expr);
  return t.isStringLiteral() && t.value === 'prompt';
}

function isInvokedOrFunctionMember(node: ts.Node): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ts.isCallExpression(parent) && parent.expression === node) return true;
  if (
    ts.isPropertyAccessExpression(parent) &&
    parent.expression === node &&
    (parent.name.text === 'call' || parent.name.text === 'apply' || parent.name.text === 'bind')
  ) {
    return true;
  }
  return false;
}

function findPromptAccesses(sourceFile: ts.SourceFile, checker: ts.TypeChecker): PromptAccess[] {
  const hits: PromptAccess[] = [];

  const record = (node: ts.Node, kind: PromptAccess['kind']): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    const snippet = node.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 80);
    hits.push({ line: line + 1, kind, snippet });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'prompt') {
      const type = checker.getTypeAtLocation(node);
      if (isCallableType(type) || isInvokedOrFunctionMember(node)) {
        record(node, 'property');
      }
    } else if (
      ts.isElementAccessExpression(node) &&
      isStaticPromptKey(node.argumentExpression, checker)
    ) {
      const type = checker.getTypeAtLocation(node);
      if (isCallableType(type) || isInvokedOrFunctionMember(node)) {
        record(node, 'element');
      }
    } else if (ts.isBindingElement(node)) {
      let isPromptProp = false;
      if (!node.propertyName && ts.isIdentifier(node.name)) {
        isPromptProp = node.name.text === 'prompt';
      } else if (node.propertyName) {
        if (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) {
          isPromptProp = node.propertyName.text === 'prompt';
        } else if (ts.isComputedPropertyName(node.propertyName)) {
          isPromptProp = isStaticPromptKey(node.propertyName.expression, checker);
        }
      }
      if (isPromptProp) {
        const type = checker.getTypeAtLocation(node);
        if (isCallableType(type)) {
          record(node, 'destructure');
        }
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return hits;
}

function createServerProgram(): ts.Program {
  const tsconfigPath = path.join(SERVER_ROOT, 'tsconfig.json');
  const read = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (read.error) {
    throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, '\n'));
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, SERVER_ROOT);
  return ts.createProgram(parsed.fileNames, {
    ...parsed.options,
    noEmit: true,
  });
}

function checkFixtureSource(source: string): PromptAccess[] {
  const virtualFile = path.join(SRC_ROOT, '__virtual_chokepoint_fixture__.ts');
  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    noEmit: true,
    skipLibCheck: true,
  };
  const baseHost = ts.createCompilerHost(compilerOptions);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (fileName) =>
      path.resolve(fileName) === virtualFile ? true : baseHost.fileExists(fileName),
    readFile: (fileName) =>
      path.resolve(fileName) === virtualFile ? source : baseHost.readFile(fileName),
    getSourceFile: (fileName, languageVersion) => {
      if (path.resolve(fileName) === virtualFile) {
        return ts.createSourceFile(fileName, source, languageVersion, true);
      }
      return baseHost.getSourceFile(fileName, languageVersion);
    },
  };
  const program = ts.createProgram([virtualFile], compilerOptions, host);
  const sf = program.getSourceFile(virtualFile)!;
  return findPromptAccesses(sf, program.getTypeChecker());
}

describe('prompt delivery chokepoint (PA-199 revised C1 / C3 AST)', () => {
  const program = createServerProgram();
  const checker = program.getTypeChecker();
  const srcFiles = program
    .getSourceFiles()
    .filter((sf) => {
      const abs = path.resolve(sf.fileName);
      return (
        abs.startsWith(SRC_ROOT + path.sep) &&
        !abs.endsWith('.d.ts') &&
        !abs.endsWith('.test.ts')
      );
    });

  it('no file outside the allowlist accesses a callable .prompt member', () => {
    const offenders: Array<{ file: string; hits: PromptAccess[] }> = [];
    for (const sf of srcFiles) {
      const rel = path.relative(SRC_ROOT, sf.fileName).split(path.sep).join('/');
      if (ALLOWED.has(rel)) continue;
      const hits = findPromptAccesses(sf, checker);
      if (hits.length > 0) offenders.push({ file: rel, hits });
    }
    expect(offenders).toEqual([]);
  });

  it('allowlisted files stay within their documented call budgets', () => {
    for (const [rel, spec] of ALLOWED) {
      const abs = path.join(SRC_ROOT, rel);
      const sf = program.getSourceFile(abs);
      expect(sf, `missing allowlisted source file: ${rel}`).toBeDefined();
      const hits = findPromptAccesses(sf!, checker);
      expect(hits.length, `${rel} had 0 prompt accesses — remove stale allowlist entry`).toBeGreaterThan(0);
      expect(hits.length, `${rel} exceeded its prompt-access budget (${JSON.stringify(hits)})`).toBeLessThanOrEqual(
        spec.maxCalls,
      );
    }
  });

  it('documents a substantive rationale for every allowlisted file', () => {
    for (const [rel, spec] of ALLOWED) {
      expect(spec.reason.length, `${rel} needs a substantive rationale`).toBeGreaterThan(40);
    }
  });

  describe('negative fixtures (AST catches every indirect/evasive form)', () => {
    const sessionHeader = `
      interface FakeSession {
        prompt(text: string): boolean;
      }
      declare const s: FakeSession;
      declare const maybeS: FakeSession | undefined;
      declare const untyped: any;
    `;

    it('flags direct call s.prompt(...)', () => {
      expect(checkFixtureSource(`${sessionHeader}\ns.prompt('hi');`)).toHaveLength(1);
    });

    it('flags optional chaining s.prompt?.(...) and maybeS?.prompt(...)', () => {
      expect(checkFixtureSource(`${sessionHeader}\ns.prompt?.('hi');`)).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\nmaybeS?.prompt('hi');`)).toHaveLength(1);
    });

    it('flags element access s["prompt"](...), template literal, and const-key lookup', () => {
      expect(checkFixtureSource(`${sessionHeader}\ns['prompt']('hi');`)).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\ns[\`prompt\`]('hi');`)).toHaveLength(1);
      expect(
        checkFixtureSource(`${sessionHeader}\nconst k = 'prompt' as const;\ns[k]('hi');`),
      ).toHaveLength(1);
    });

    it('flags .prompt.call / .apply / .bind', () => {
      expect(checkFixtureSource(`${sessionHeader}\ns.prompt.call(s, 'hi');`)).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\ns.prompt.apply(s, ['hi']);`)).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\ns.prompt.bind(s)('hi');`)).toHaveLength(1);
    });

    it('flags destructuring const { prompt } = s and aliasing const send = s.prompt', () => {
      expect(checkFixtureSource(`${sessionHeader}\nconst { prompt } = s;\nvoid prompt;`)).toHaveLength(1);
      expect(
        checkFixtureSource(`${sessionHeader}\nconst { prompt: send } = s;\nvoid send;`),
      ).toHaveLength(1);
      expect(
        checkFixtureSource(`${sessionHeader}\nconst { ['prompt']: send } = s;\nvoid send;`),
      ).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\nconst send = s.prompt;\nvoid send;`)).toHaveLength(1);
    });

    it('is not fooled by // inside a string literal on the same line', () => {
      expect(
        checkFixtureSource(`${sessionHeader}\nconst url = 'http://example.com'; s.prompt(url);`),
      ).toHaveLength(1);
    });

    it('flags untyped any invocations (dot, bracket, call/apply/bind)', () => {
      expect(checkFixtureSource(`${sessionHeader}\nuntyped.prompt('hi');`)).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\nuntyped['prompt']('hi');`)).toHaveLength(1);
      expect(checkFixtureSource(`${sessionHeader}\nuntyped.prompt.call(untyped, 'hi');`)).toHaveLength(1);
    });

    it('ignores plain string data fields named prompt and comments', () => {
      const clean = `
        interface Spec { prompt: string; }
        declare const spec: Spec;
        // s.prompt('comment only')
        const a = spec.prompt;
        const { prompt } = spec;
        const b = spec['prompt'];
        void a; void prompt; void b;
      `;
      expect(checkFixtureSource(clean)).toEqual([]);
    });
  });
});
