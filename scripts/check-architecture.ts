import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";
import ts from "typescript";

type EdgeKind = "static" | "dynamic" | "type";
interface Edge { to: string; kind: EdgeKind; line: number }
type Graph = ReadonlyMap<string, readonly Edge[]>;
const staticEdges = ["static"] as const;
const runtimeEdges = ["static", "dynamic"] as const;
const allEdges = ["static", "dynamic", "type"] as const;

function compilerOptions(root: string, filename: string): ts.CompilerOptions {
  const config = ts.readConfigFile(resolve(root, filename), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions ?? {}, root);
  if (errors.length > 0) throw new Error(errors.map(error => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
  return options;
}

function importsNodeModule(node: ts.Node): node is ts.ImportDeclaration {
  return ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)
    && (node.moduleSpecifier.text === "node:module" || node.moduleSpecifier.text === "module");
}

function containsRequire(node: ts.Node): boolean {
  return (ts.isIdentifier(node) && node.text === "require") || (ts.forEachChild(node, containsRequire) ?? false);
}

function requireMatcher(source: ts.SourceFile): (expression: ts.Expression) => boolean {
  const hasFactoryImport = source.statements.some(importsNodeModule);
  if (!hasFactoryImport && !containsRequire(source)) return () => false;
  let checker: ts.TypeChecker | undefined;
  const symbol = (identifier: ts.Identifier): ts.Symbol | undefined => {
    if (checker === undefined) {
      // Isolate lexical binding from other files and skip loading libraries or package types.
      const options = { noResolve: true, noLib: true, types: [] };
      const host = ts.createCompilerHost(options);
      host.getSourceFile = file => file === source.fileName ? source : undefined;
      checker = ts.createProgram([source.fileName], options, host).getTypeChecker();
    }
    return checker.getSymbolAtLocation(identifier);
  };

  function isFactory(expression: ts.Expression): boolean {
    if (ts.isIdentifier(expression)) {
      return symbol(expression)?.declarations?.some(declaration => ts.isImportSpecifier(declaration)
        && !declaration.isTypeOnly && !declaration.parent.parent.isTypeOnly
        && (declaration.propertyName ?? declaration.name).text === "createRequire"
        && importsNodeModule(declaration.parent.parent.parent)) ?? false;
    }
    if (!ts.isPropertyAccessExpression(expression) || expression.name.text !== "createRequire"
      || !ts.isIdentifier(expression.expression)) return false;
    return symbol(expression.expression)?.declarations?.some(declaration =>
      (ts.isNamespaceImport(declaration) && !declaration.parent.isTypeOnly && importsNodeModule(declaration.parent.parent))
      || (ts.isImportClause(declaration) && !declaration.isTypeOnly && importsNodeModule(declaration.parent))) ?? false;
  }

  function isLocalAnchor(expression: ts.Expression | undefined): boolean {
    if (expression === undefined) return false;
    if (ts.isParenthesizedExpression(expression)) return isLocalAnchor(expression.expression);
    if (ts.isIdentifier(expression)) return expression.text === "__filename" && symbol(expression) === undefined;
    return ts.isPropertyAccessExpression(expression) && expression.name.text === "url"
      && ts.isMetaProperty(expression.expression) && expression.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
  }

  function isRequire(expression: ts.Expression, seen: Set<ts.Declaration>): boolean {
    if (ts.isParenthesizedExpression(expression)) return isRequire(expression.expression, seen);
    if (ts.isCallExpression(expression)) {
      return hasFactoryImport && isLocalAnchor(expression.arguments[0]) && isFactory(expression.expression);
    }
    if (!ts.isIdentifier(expression)) return false;

    const binding = symbol(expression);
    if (binding === undefined) return expression.text === "require";
    const declaration = binding.valueDeclaration;
    if (declaration === undefined || !ts.isVariableDeclaration(declaration) || declaration.initializer === undefined
      || !ts.isVariableDeclarationList(declaration.parent) || !(declaration.parent.flags & ts.NodeFlags.Const)
      || seen.has(declaration)) return false;
    seen.add(declaration);
    return isRequire(declaration.initializer, seen);
  }

  return expression => isRequire(expression, new Set());
}

/**
 * Production TypeScript source edges. Recognized createRequire anchors are import.meta.url and
 * unshadowed __filename. Computed/nonlocal anchors, computed specifiers, generated assets and
 * external packages are outside this graph.
 */
export function readDependencyGraph(root: string): Graph {
  const options = compilerOptions(root, "tsconfig.json");
  const workbench = { ...options, ...compilerOptions(root, "tsconfig.workbench-client.json") };
  const ime = { ...options, ...compilerOptions(root, "tsconfig.workbench-ime.json") };
  const caches = new Map([options, workbench, ime].map(value =>
    [value, ts.createModuleResolutionCache(root, file => file, value)]));
  const files = new Set(ts.sys.readDirectory(root, [".ts", ".tsx", ".mts", ".cts"], undefined, ["src/**/*", "sdk/**/*"])
    .filter(file => !/\.(?:d|test|spec)\.[cm]?tsx?$/u.test(file)).sort());
  const name = (file: string) => relative(root, file).split(sep).join("/");
  const graph = new Map<string, Edge[]>();

  for (const file of files) {
    const from = name(file);
    const settings = from.startsWith("src/channels/workbench/client/") ? workbench
      : from.startsWith("src/channels/workbench/ime/client/") ? ime : options;
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, false);
    const isRequire = requireMatcher(source);
    const edges: Edge[] = [];
    const add = (specifier: ts.Node | undefined, kind: EdgeKind) => {
      if (specifier === undefined || !ts.isStringLiteralLike(specifier)) return;
      const target = ts.resolveModuleName(specifier.text, file, settings, ts.sys, caches.get(settings)).resolvedModule?.resolvedFileName;
      if (target !== undefined && files.has(target)) {
        const line = source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1;
        edges.push({ to: name(target), kind, line });
      }
    };
    const visit = (node: ts.Node, insideFunction = false): void => {
      if (ts.isImportDeclaration(node)) {
        const clause = node.importClause;
        const bindings = clause?.namedBindings;
        const types = clause?.isTypeOnly || (clause?.name === undefined && bindings !== undefined
          && ts.isNamedImports(bindings) && bindings.elements.length > 0 && bindings.elements.every(binding => binding.isTypeOnly));
        add(node.moduleSpecifier, types ? "type" : "static");
      } else if (ts.isExportDeclaration(node)) {
        const clause = node.exportClause;
        const types = node.isTypeOnly || (clause !== undefined && ts.isNamedExports(clause)
          && clause.elements.length > 0 && clause.elements.every(binding => binding.isTypeOnly));
        add(node.moduleSpecifier, types ? "type" : "static");
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        add(node.moduleReference.expression, node.isTypeOnly ? "type" : "static");
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
        add(node.argument.literal, "type");
      } else if (ts.isCallExpression(node)) {
        const expression = node.expression;
        if (expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], "dynamic");
        else if (node.arguments[0] !== undefined && ts.isStringLiteralLike(node.arguments[0]) && isRequire(expression)) {
          add(node.arguments[0], insideFunction ? "dynamic" : "static");
        }
      }
      ts.forEachChild(node, child => visit(child, insideFunction || ts.isFunctionLike(node)));
    };
    visit(source);
    graph.set(from, edges);
  }
  return graph;
}

// Tarjan's algorithm. An SCC lists every module that can reach every other module in that component.
export function dependencyCycles(graph: Graph, kinds: readonly EdgeKind[]): string[][] {
  const index = new Map<string, number>();
  const active = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  function visit(from: string): number {
    const order = index.size;
    index.set(from, order);
    active.add(from);
    stack.push(from);
    let low = order;
    let selfImport = false;
    for (const { to, kind } of graph.get(from) ?? []) {
      if (!kinds.includes(kind)) continue;
      if (from === to) selfImport = true;
      const seen = index.get(to);
      if (seen === undefined) low = Math.min(low, visit(to));
      else if (active.has(to)) low = Math.min(low, seen);
    }
    if (low === order) {
      const component: string[] = [];
      let member: string;
      do {
        member = stack.pop()!;
        active.delete(member);
        component.push(member);
      } while (member !== from);
      if (component.length > 1 || selfImport) cycles.push(component.sort());
    }
    return low;
  }

  for (const from of graph.keys()) if (!index.has(from)) visit(from);
  return cycles.sort((a, b) => a.join().localeCompare(b.join()));
}

export function architectureViolations(graph: Graph): string[] {
  const violations: string[] = [];
  for (const [from, edges] of graph) {
    if (!from.startsWith("sdk/")) continue;
    for (const { to, kind, line } of edges) {
      if (to.startsWith("src/")) violations.push(`${from}:${line} imports implementation ${to} (${kind})`);
    }
  }
  for (const component of dependencyCycles(graph, runtimeEdges)) {
    const members = new Set(component);
    const edges = component.flatMap(from => (graph.get(from) ?? [])
      .filter(edge => edge.kind !== "type" && members.has(edge.to))
      .map(edge => `  ${from}:${edge.line} → ${edge.to} (${edge.kind})`));
    violations.push(`Runtime import cycle:\n${edges.join("\n")}`);
  }
  return violations;
}

function domain(file: string): string {
  const [root, component] = file.split("/");
  if (root === "sdk") return "sdk";
  return component?.includes(".") ? "src (root)" : `src/${component}`;
}

function dependencyReport(graph: Graph) {
  const occurrences = { static: 0, dynamic: 0, type: 0 };
  const domains = new Map<string, Map<string, typeof occurrences>>();
  for (const [from, edges] of graph) {
    const source = domain(from);
    const targets = domains.get(source) ?? new Map<string, typeof occurrences>();
    domains.set(source, targets);
    for (const { to, kind } of edges) {
      occurrences[kind]++;
      const target = domain(to);
      if (source === target) continue;
      const counts = targets.get(target) ?? { static: 0, dynamic: 0, type: 0 };
      counts[kind]++;
      targets.set(target, counts);
    }
  }
  return {
    moduleCount: graph.size,
    occurrences,
    domainEdges: [...domains].flatMap(([from, targets]) =>
      [...targets].map(([to, counts]) => ({ from, to, ...counts }))),
    modules: Object.fromEntries(graph),
    cycles: {
      static: dependencyCycles(graph, staticEdges),
      runtime: dependencyCycles(graph, runtimeEdges),
      all: dependencyCycles(graph, allEdges),
    },
    violations: architectureViolations(graph),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length > 1 || args.some(arg => arg !== "--json")) {
    console.error("Usage: bun run architecture:check [--json]");
    process.exit(2);
  }
  const report = dependencyReport(readDependencyGraph(resolve(import.meta.dir, "..")));
  if (args.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const { static: eager, dynamic, type } = report.occurrences;
    console.log(`${report.moduleCount} production TS modules in src/ and sdk/; import occurrences: ${eager} static, ${dynamic} dynamic, ${type} type-only`);
    console.log(`Components in static import cycles: ${report.cycles.static.length}`);
    console.log(`Components in cycles including literal dynamic imports/require: ${report.cycles.runtime.length}`);
    console.log(`Components in cycles including type-only edges: ${report.cycles.all.length} (largest component ${Math.max(0, ...report.cycles.all.map(component => component.length))})`);
    for (const violation of report.violations) console.error(violation);
  }
  if (report.violations.length > 0) process.exitCode = 1;
}
