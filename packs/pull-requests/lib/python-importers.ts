const pythonToken = /#[^\n]*|\\\n|[^\S\n]+|"""[^\\"]*(?:(?:\\[\s\S]|"(?!""))[^\\"]*)*"""|'''[^\\']*(?:(?:\\[\s\S]|'(?!''))[^\\']*)*'''|"(?!"")(?:\\[\s\S]|[^\\"\n])*"|'(?!'')(?:\\[\s\S]|[^\\'\n])*'|\p{ID_Continue}+|[\s\S]/gu;
const skipped = /^(?:#|\\\n|[^\S\n])/;
const formatted = /^(?:[ft]r?|r[ft])$/i;

export const readsAsPython = (path: string, source: string) =>
  /\.pyi?$/.test(path) || (!path.split("/").at(-1)!.includes(".") && /^#!.*\bpython/.test(source));

function parametersIn(statement: string[]) {
  const found = new Set<number>();
  const def = statement.indexOf("def");
  let depth = 0;
  for (let index = def + 2; def >= 0 && index < statement.length; index++) {
    if (/^[([{]$/.test(statement[index]!)) depth++;
    if (/^[)\]}]$/.test(statement[index]!) && --depth === 0) break;
    if (depth === 1 && ["(", ",", "*"].includes(statement[index - 1]!)) found.add(index);
  }
  return found;
}

// Every use of a name counts, except a call or a definition, a parameter and its reads, an attribute of self or cls
// that this file sets, and a comment.
export function mayReachModule(source: string, modules: string[]) {
  const escaped = modules.map((module) => module.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const named = new RegExp(`(?<!\\w)(?:${escaped.join("|")})(?!\\w)`);
  const names = new Set(modules);
  const [parameters, reads, attributesSet, attributesRead] = [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()];
  let depth = 0;
  let starImport = false;
  let statement: string[] = [];
  const reaches = () => {
    const imports = statement.indexOf("import");
    if (imports >= 0 && statement[imports + 1] === "*") starImport = true;
    const declared = parametersIn(statement);
    return statement.some((name, index) => {
      const [before, after] = [statement[index - 1], statement[index + 1]!];
      // A module cannot be called, so a name before "(" is a function, a method, or a class.
      if (!names.has(name) || after === "(") return false;
      if (imports >= 0) return true;
      if (before === "." && !["self", "cls"].includes(statement[index - 2]!)) return true;
      if (before === ".") (index === 2 && ["=", ":"].includes(after) ? attributesSet : attributesRead).add(name);
      else if (declared.has(index)) parameters.add(name);
      else if (after === "=" || (index === 0 && after === ":")) return true;
      else reads.add(name);
      return false;
    });
  };
  for (const [token] of `${source}\n`.replace(/\r\n?/g, "\n").matchAll(pythonToken)) {
    if (skipped.test(token)) continue;
    if (/^["']/.test(token)) {
      // A string can name a module to load. A quote on its own opens a string this scan cannot close.
      if (token.length === 1 || named.test(token)) return true;
      // An f-string can hold its own quote, and then this scan ends it inside a "{" field.
      const fields = token.replace(/\{\{|\}\}/g, "");
      if (formatted.test(statement.at(-1) ?? "") && fields.split("{").length !== fields.split("}").length) return true;
    }
    if (/^[([{]$/.test(token)) depth++;
    if (/^[)\]}]$/.test(token) && --depth < 0) return true;
    if (token === "\n" && depth > 0) continue;
    statement.push(token);
    if (token !== "\n" && token !== ";") continue;
    if (reaches()) return true;
    statement = [];
  }
  return depth > 0 || (starImport && reads.size > 0) || !reads.isSubsetOf(parameters) || !attributesRead.isSubsetOf(attributesSet);
}
