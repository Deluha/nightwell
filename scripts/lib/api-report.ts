// Builds the API report: the declaration of every export of src/index.ts, with each type it refers to
// resolved and printed, in a stable order. The declarations come from the compiler's own declaration
// emit, so the report shows what a consumer of the package sees.
import { format, resolveConfig } from "prettier";
import ts from "typescript";

export const REPORT_PATH = "docs/api-report.d.ts";
const ENTRY = "src/index.ts";
const BUILD_CONFIG = "tsconfig.build.json";

interface Declaration {
  name: string;
  /** The documentation comment, if any, and the declaration without its `export` keyword. */
  doc: string;
  code: string;
  /** Names of the declarations this one refers to. */
  uses: Set<string>;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function leftmost(name: ts.EntityName | ts.Expression): string | undefined {
  if (ts.isIdentifier(name)) return name.text;
  if (ts.isQualifiedName(name)) return leftmost(name.left);
  if (ts.isPropertyAccessExpression(name)) return leftmost(name.expression);
  return undefined;
}

function referencesIn(node: ts.Node, into: Set<string>): void {
  let name: string | undefined;
  if (ts.isTypeReferenceNode(node)) name = leftmost(node.typeName);
  else if (ts.isExpressionWithTypeArguments(node)) name = leftmost(node.expression);
  else if (ts.isTypeQueryNode(node)) name = leftmost(node.exprName);
  if (name !== undefined) into.add(name);
  ts.forEachChild(node, (child) => {
    referencesIn(child, into);
  });
}

function declaredName(statement: ts.Statement): string[] {
  if (ts.isVariableStatement(statement)) {
    return statement.declarationList.declarations.flatMap((d) =>
      ts.isIdentifier(d.name) ? [d.name.text] : [],
    );
  }
  if (
    (ts.isInterfaceDeclaration(statement) ||
      ts.isTypeAliasDeclaration(statement) ||
      ts.isClassDeclaration(statement) ||
      ts.isFunctionDeclaration(statement) ||
      ts.isEnumDeclaration(statement)) &&
    statement.name !== undefined
  ) {
    return [statement.name.text];
  }
  return [];
}

function emitDeclarations(root: string): { files: Map<string, string>; program: ts.Program } {
  const config = ts.readConfigFile(`${root}/${BUILD_CONFIG}`, (path) => ts.sys.readFile(path));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  const program = ts.createProgram([`${root}/${ENTRY}`], {
    ...parsed.options,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: true,
    removeComments: false,
  });
  const files = new Map<string, string>();
  const result = program.emit(undefined, (name, text) => files.set(name, text), undefined, true);
  if (result.emitSkipped || files.size === 0) throw new Error("the declarations were not emitted");
  return { files, program };
}

/** The text of `docs/api-report.d.ts` for the working tree. */
export async function buildApiReport(root: string): Promise<string> {
  const { files, program } = emitDeclarations(root);
  const declarations = new Map<string, Declaration>();
  // The entry's own declarations win over a same-named internal one, which the API never exposes.
  const entryFile = `${root.replaceAll("\\", "/")}/dist/index.d.ts`;
  const ordered = [...files].sort(([a], [b]) => Number(a === entryFile) - Number(b === entryFile));
  for (const [file, text] of ordered) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      for (const name of declaredName(statement)) {
        if (declarations.has(name) && file !== entryFile) {
          throw new Error(`the name ${name} is declared twice`);
        }
        const uses = new Set<string>();
        referencesIn(statement, uses);
        declarations.set(name, {
          name,
          doc: source.text.slice(statement.getStart(source, true), statement.getStart(source)),
          code: source.text
            .slice(statement.getStart(source), statement.end)
            .replace(/^export\s+/, ""),
          uses,
        });
      }
    }
  }

  const checker = program.getTypeChecker();
  const entry = program.getSourceFile(`${root}/${ENTRY}`);
  const entrySymbol = entry === undefined ? undefined : checker.getSymbolAtLocation(entry);
  if (entrySymbol === undefined) throw new Error("the entry point has no exports");
  const exported = checker.getExportsOfModule(entrySymbol).map((symbol) => {
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    if (target.name !== symbol.name)
      throw new Error(`${symbol.name} is exported under another name`);
    return symbol.name;
  });

  const referenced = new Set<string>();
  const pending = [...exported];
  for (let name = pending.pop(); name !== undefined; name = pending.pop()) {
    const declaration = declarations.get(name);
    if (declaration === undefined) throw new Error(`no declaration for ${name}`);
    for (const use of declaration.uses) {
      if (declarations.has(use) && !exported.includes(use) && !referenced.has(use)) {
        referenced.add(use);
        pending.push(use);
      }
    }
  }

  const print = (name: string, isExported: boolean): string => {
    const declaration = declarations.get(name);
    return `${declaration?.doc ?? ""}${isExported ? "export " : ""}${declaration?.code ?? ""}`;
  };
  const body = [
    "/* eslint-disable @typescript-eslint/no-empty-object-type -- `render` takes `{}` as its options type */",
    "// The exported API of src/index.ts, generated by `npm run api-report`. Do not edit.",
    "",
    "// Exported",
    ...[...exported].sort(compare).map((name) => print(name, true)),
    ...(referenced.size === 0
      ? []
      : [
          "",
          "// Referenced by the exports, not exported",
          ...[...referenced].sort(compare).map((name) => print(name, false)),
        ]),
  ].join("\n");
  const options = await resolveConfig(`${root}/${REPORT_PATH}`);
  return format(body, { ...options, filepath: `${root}/${REPORT_PATH}` });
}
