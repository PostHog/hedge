import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { spawnGit } from "../../../src/testing/git.ts";
import type { Run } from "./pr-ci.ts";
import { carryBreaks, gitCommitReader } from "./proof-delta.ts";
import { cleanFixtures, fixture } from "./proof-testing.ts";

afterEach(cleanFixtures);

const changed = "shop/tests/test_table.py";

async function reviewAfter(files: Record<string, string>, alsoChanged: string[] = [], folder = ".") {
  const repository = fixture("hedge-python-importers-");
  const save = async (contents: Record<string, string>) => {
    for (const [path, text] of Object.entries(contents)) {
      mkdirSync(dirname(join(repository, path)), { recursive: true });
      writeFileSync(join(repository, path), text);
    }
    await spawnGit(repository, "add", "-A");
    await spawnGit(repository, "commit", "-q", "-m", "Change files");
    return spawnGit(repository, "rev-parse", "HEAD");
  };
  await spawnGit(repository, "init", "-q");
  const read = await save({ ...files, [changed]: "rows = 1\n" });
  const head = await save(Object.fromEntries([changed, ...alsoChanged].map((path) => [path, "rows = 2\n"])));
  let searches = 0;
  const run: Run = (command) => {
    if (command[1] === "grep") searches++;
    const result = Bun.spawnSync(command, { cwd: join(repository, folder), stdout: "pipe", stderr: "pipe" });
    return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
  };
  const { breaks } = carryBreaks(gitCommitReader(run, () => []), head, new Set([read]), () => false);
  return { searches, reasons: breaks.map(({ why }) => why) };
}

const importerOf = async (...change: Parameters<typeof reviewAfter>) =>
  (await reviewAfter(...change)).reasons.map((why) => why.replace(/^a change to a test that code imports: .*, imported by /, ""));

const unrelated: [string, string][] = [
  ["a method and its call", "class Runner:\n    def test_table(self):\n        return 1\n\n    def run(self):\n        return self.test_table()\n"],
  ["a function argument", "import os\n\ndef copy(source, test_table, *, limit=1):\n    return os.path.join(source, test_table)\n"],
  ["an annotated argument over several lines", "def config(\n    source: dict[str, int],\n    *,\n    test_table: str = \"rows\",\n) -> dict:\n    return {\"id\": test_table, \"name\": test_table.lower()}\n"],
  ["a method of an imported object", "from shop.client import client\n\nclient.test_table()\n"],
  ["a method beside a formatted string", "def test_table(name):\n    return f'{name}: {{\"rows\"}}'\n"],
  ["a definition beside a nested format", "def test_table(name, width):\n    return f'{name:<{width}}'\n"],
  ["an argument that is compared", "def rows(test_table):\n    if test_table == 1:\n        return test_table\n"],
  ["a method in a file that names its UTF-8 encoding", "# -*- coding: utf-8 -*-\nclass Runner:\n    def test_table(self):\n        return self.test_table()\n"],
  ["a comment", "limit = 1  # test_table doesn't import this\n"],
  ["a one-line function beside an import", "import os; test_table()\ndef test_table(): import os\n"],
];

for (const [shape, code] of unrelated) {
  test(`a Python test carries when code uses its name only for ${shape}`, async () => {
    expect(await importerOf({ "shop/app.py": code })).toEqual([]);
  });
}

const importing: [string, string][] = [
  ["an absolute import", "import shop.tests.test_table\n"],
  ["an aliased import", "import os, shop.tests.test_table as fixtures\n"],
  ["an import from the module", "from shop.tests.test_table import rows as saved\n"],
  ["a relative import from the module", "from .tests.test_table import rows\n"],
  ["a relative import of the module", "from .tests import test_table as fixtures\n"],
  ["an import list over several lines", "from .tests import (\n    other,  # keep (\n    test_table,\n)\n"],
  ["an import over a continued line", "from .tests import \\\n    test_table\n"],
  ["an import inside a function", "def load():\n    if True: from .tests import test_table\n"],
  ["an import by name", "from importlib import import_module\n\nimport_module(\"shop.tests.test_table\")\n"],
  ["an import by relative name", "from importlib import import_module\n\nimport_module('.test_table', package=\"shop.tests\")\n"],
  ["an import by file", "import runpy\n\nrunpy.run_path('''shop/tests/test_table.py''')\n"],
  ["a name in a list of modules", "from importlib import import_module\n\nfor name in [\"other\", \"test_table\"]:\n    import_module(f\"shop.tests.{name}\")\n"],
  ["a module read from its package", "import shop.tests as tests\n\nprint(tests.test_table.rows)\n"],
  ["a module passed on from its package", "import shop.tests\n\nprint(shop.tests.test_table)\n"],
  ["a module from a star import", "from shop.tests import *\n\nprint(test_table.rows)\n"],
  ["a formatted string that reuses its quote", "import runpy\n\nprint(f\"{runpy.run_path(\"shop/tests/test_table.py\")[\"rows\"]}\")\n"],
  ["a formatted string that passes the name on", "from shop.load import load\n\ndef rows(test_table):\n    return f\"{load(\"test_table\").rows}\"\n"],
  ["a keyword that a loader reads", "from importlib import import_module\n\nfor name in dict(test_table=True):\n    import_module(f\"shop.tests.{name}\")\n"],
  ["a keyword that another file may load", "from shop.load import load\n\nload(test_table=True)\n"],
  ["a keyword in a file with an argument of the same name", "from shop.load import load\n\ndef rows(test_table):\n    return load(test_table=True)\n"],
  ["a member that a loader may read by name", "from shop.load import Suites\n\nclass Mine(Suites):\n    test_table = 1\n"],
  ["an annotated member", "from shop.load import Suites\n\nclass Mine(Suites):\n    test_table: int\n"],
  ["a name that nothing in the file defines", "print(test_table.rows)\n"],
  ["a star import beside an argument of the same name", "from shop.tests import *\n\ndef copy(test_table):\n    return test_table\n\nprint(test_table.rows)\n"],
  ["an import beside an argument of the same name", "from .tests import test_table\n\ndef copy(test_table):\n    return test_table\n"],
  ["a closing bracket this reader cannot match", ")\ndef test_table():\n    pass\n"],
  ["an attribute of self that this file sets", "class Runner:\n    def __init__(self, table):\n        self.test_table = table\n"],
  ["an attribute that another class in the file sets", "from shop.load import Suites\n\nclass Runner:\n    def __init__(self, table):\n        self.test_table = table\n\nclass Mine(Suites):\n    def rows(self):\n        return self.test_table.rows\n"],
  ["a star import beside a function of the same name", "from shop.tests import *\n\ndef test_table():\n    pass\n"],
  ["an import that the source encoding hides in a comment", "# coding: unicode_escape\n# \\u000afrom shop.tests import test_table\n"],
  ["an encoding on the second line", "#!/usr/bin/env python3\n# -*- coding: utf-7 -*-\ndef test_table():\n    pass\n"],
  ["a package beside an argument of the same name", "import shop.tests as tests\n\ndef rows(test_table):\n    return tests.test_table.rows\n"],
  ["an attribute that a loader fills", "class Suite:\n    def __getattr__(self, name):\n        return __import__(f\"shop.tests.{name}\")\n\n    def rows(self):\n        return self.test_table.rows\n"],
  ["an import after a comment that ends in a carriage return", "# header\rfrom shop.tests import test_table\r"],
  ["a string this reader cannot close", "name = 'open\n\ndef test_table():\n    pass\n"],
  ["a bracket this reader cannot close", "names = (\ntest_table\n"],
];

for (const [shape, code] of importing) {
  test(`a Python test needs a review when code reaches it through ${shape}`, async () => {
    expect(await importerOf({ "shop/app.py": code })).toEqual(["shop/app.py"]);
  });
}

test("a Python test needs a review when code reaches it through another test", async () => {
  expect(await importerOf({
    "shop/tests/test_shared.py": "from . import test_table as fixtures\n\nrows = fixtures.rows\n",
    "shop/app.py": "from .tests.test_shared import rows\n",
  })).toEqual(["shop/app.py"]);
});

test("a Python test carries when code only shares a name with another test that imports it", async () => {
  expect(await importerOf({
    "shop/tests/test_shared.py": "from .test_table import rows\n",
    "shop/app.py": "def test_shared(test_table):\n    return test_table\n",
  })).toEqual([]);
});

test("a file that is not plain Python still needs a review when it names a Python test", async () => {
  expect(await importerOf({ "bin/check": "#!/bin/sh\ncd shop/tests && pytest -k test_table\n" })).toEqual(["bin/check"]);
  expect(await importerOf({ "shop/fast.pyx": "from shop.tests cimport test_table\n" })).toEqual(["shop/fast.pyx"]);
  expect(await importerOf({ "shop/fast.pyx": "#!python\nfrom shop.tests cimport test_table\ndef rows(test_table): pass\n" })).toEqual(["shop/fast.pyx"]);
  expect(await importerOf({ "bin/worker": "#!/usr/bin/env python3\ndef test_table(): pass\n" })).toEqual([]);
});

test("the reason names each changed test that shares the search", async () => {
  const { searches, reasons } = await reviewAfter({ "shop/app.py": "from .tests import test_view\n" }, ["shop/tests/test_view.py"]);
  expect(reasons).toEqual([`a change to a test that code imports: one of ${changed}, shop/tests/test_view.py, imported by shop/app.py`]);
  expect(searches).toBe(2);
});

test("a Python test whose name is no identifier gets a search of its own", async () => {
  expect(await importerOf({ "shop/app.py": "from shop.load import load\n\nload(\"shop/tests/test_z-b.py\")\n" }, ["shop/tests/test_z-b.py"])).toEqual(["shop/app.py"]);
});

test("one search covers each changed Python test and each test that imports one", async () => {
  const sibling = "shop/tests/test_view.py";
  expect(await importerOf({ "shop/app.py": "from .tests import test_view\n" }, [sibling])).toEqual(["shop/app.py"]);
  expect(await importerOf({ "shop/app.py": "def test_view(test_table): pass\n" }, [sibling])).toEqual([]);
  expect(await importerOf({
    "shop/tests/test_alpha.py": "from .test_table import rows\n",
    "shop/tests/test_beta.py": "from .test_table import rows\n",
    "shop/app.py": "from .tests.test_beta import rows\n",
  })).toEqual(["shop/app.py"]);
});

test("a run from a subfolder reads the file that names the test, not its namesake at the root", async () => {
  const root = { "conftest.py": "def test_table(): pass\n" };
  expect(await importerOf({ ...root, "shop/conftest.py": "from .tests import test_table\n" }, [], "shop")).toEqual(["shop/conftest.py"]);
  expect(await importerOf({ ...root, "shop/app.py": "def test_table(): pass\n" }, [], "shop")).toEqual([]);
});
