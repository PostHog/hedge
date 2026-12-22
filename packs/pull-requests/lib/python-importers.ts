const pythonToken = /#[^\n]*|\\\n|[^\S\n]+|"""[^\\"]*(?:(?:\\[\s\S]|"(?!""))[^\\"]*)*"""|'''[^\\']*(?:(?:\\[\s\S]|'(?!''))[^\\']*)*'''|"(?!"")(?:\\[\s\S]|[^\\"\n])*"|'(?!'')(?:\\[\s\S]|[^\\'\n])*'|\p{ID_Continue}+|[\s\S]/gu;
const skipped = /^(?:#|\\\n|[^\S\n])/;
const formatted = /^(?:[ft]r?|r[ft])$/i;
const loaders = new Set(["import_module", "importlib", "__import__", "runpy", "exec", "eval"]);

export const readsAsPython = (path: string, source: string) => /\.pyi?$/.test(path) || /^#!.*\bpython/.test(source);

// Answers false only when no use of the names can reach a module, so an unclear use still counts.
export function mayReachModule(source: string, modules: string[]) {
  const escaped = modules.map((module) => module.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const named = new RegExp(`(?<!\\w)(?:${escaped.join("|")})(?!\\w)`);
  const names = new Set(modules);
  let depth = 0;
  let loadsByName = false;
  let mentioned = false;
  let statement: string[] = [];
  const reaches = () => {
    const imports = statement.indexOf("import");
    if (imports >= 0 && statement[imports + 1] === "*") loadsByName = true;
    return statement.some((token, index) => {
      // A module cannot be called, so a name before "(" is a function, a method, or a class.
      if (!names.has(token) || statement[index + 1] === "(") return false;
      if (imports >= 0) return true;
      return statement[index - 1] === "." && !["self", "cls"].includes(statement[index - 2]!);
    });
  };
  for (const [token] of `${source}\n`.replace(/\r\n?/g, "\n").matchAll(pythonToken)) {
    if (skipped.test(token)) continue;
    // A string can name a module to load. A quote on its own opens a string this scan cannot close.
    if (/^["']/.test(token) && (token.length === 1 || named.test(token))) return true;
    // An f-string can hold its own quote, and then this scan ends it inside a "{" field.
    if (/^["']/.test(token) && formatted.test(statement.at(-1) ?? "") && token.split("{").length !== token.split("}").length) return true;
    if (loaders.has(token)) loadsByName = true;
    if (names.has(token)) mentioned = true;
    if (/^[([{]$/.test(token)) depth++;
    if (/^[)\]}]$/.test(token) && --depth < 0) return true;
    if (token === "\n" && depth > 0) continue;
    statement.push(token);
    if (token !== "\n" && token !== ";") continue;
    if (reaches()) return true;
    statement = [];
  }
  return depth > 0 || (loadsByName && mentioned);
}
