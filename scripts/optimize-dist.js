#!/usr/bin/env node
/**
 * Zero-dependency post-build optimizer for dist/{cjs,esm,cli}.
 * Uses Node built-ins and the already-installed typescript compiler API to:
 *   1. Prune dead/type-only runtime .js/.mjs files and unreachable barrel re-exports.
 *   2. Deduplicate TypeScript CJS helpers into dist/cjs/_h.js.
 *   3. Deduplicate dist/esm/*.d.mts via thin shims targeting dist/cjs/*.js (preserving full JSDoc).
 *   4. Losslessly compact dist/cli/operations.js via string/field dictionary compression.
 *   5. Strip comments and compact whitespace in runtime JS/MJS using TS AST tokens (ASI-safe).
 */
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");
const DIST = path.join(ROOT, "dist");
const CJS_DIR = path.join(DIST, "cjs");
const ESM_DIR = path.join(DIST, "esm");
const CLI_DIR = path.join(DIST, "cli");
const PKG = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

function walk(dir, filter) {
    const out = [];
    if (!fs.existsSync(dir)) return out;
    const stack = [dir];
    while (stack.length > 0) {
        const current = stack.pop();
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const full = path.join(current, entry.name);
            if (entry.isDirectory()) stack.push(full);
            else if (entry.isFile() && (!filter || filter(full))) out.push(full);
        }
    }
    return out.sort();
}

function toPosix(p) {
    return p.split(path.sep).join("/");
}

function relImport(fromFile, toFile) {
    let rel = toPosix(path.relative(path.dirname(fromFile), toFile));
    if (!rel.startsWith(".")) rel = "./" + rel;
    return rel;
}

/** Collect all export entry paths declared in package.json. */
function collectExportEntries() {
    const cjsEntries = new Set();
    const esmEntries = new Set();
    const dtsEntries = new Set();
    const dmtsEntries = new Set();
    for (const [subpath, target] of Object.entries(PKG.exports ?? {})) {
        if (subpath === "./package.json" || typeof target !== "object" || !target) continue;
        if (target.require?.default) cjsEntries.add(path.resolve(ROOT, target.require.default));
        if (target.require?.types) dtsEntries.add(path.resolve(ROOT, target.require.types));
        if (target.import?.default) esmEntries.add(path.resolve(ROOT, target.import.default));
        if (target.import?.types) dmtsEntries.add(path.resolve(ROOT, target.import.types));
    }
    return { cjsEntries, esmEntries, dtsEntries, dmtsEntries };
}

/** Determine whether an ESM file contains zero runtime code (only `export {};` or empty). */
function isEmptyEsm(code, filePath) {
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
    for (const stmt of sf.statements) {
        if (ts.isEmptyStatement(stmt)) continue;
        if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause) && stmt.exportClause.elements.length === 0) continue;
        return false;
    }
    return true;
}

/** Determine whether a CJS file contains zero runtime code (only `"use strict"` + `__esModule` + `exports.x = void 0`). */
function isEmptyCjs(code, filePath) {
    const sf = ts.createSourceFile(filePath, code, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
    for (const stmt of sf.statements) {
        if (ts.isEmptyStatement(stmt)) continue;
        if (ts.isExpressionStatement(stmt)) {
            const expr = stmt.expression;
            if (ts.isStringLiteral(expr) && expr.text === "use strict") continue;
            if (
                ts.isCallExpression(expr) &&
                ts.isPropertyAccessExpression(expr.expression) &&
                expr.expression.getText(sf) === "Object.defineProperty" &&
                expr.arguments.length === 3 &&
                expr.arguments[0].getText(sf) === "exports" &&
                ts.isStringLiteral(expr.arguments[1]) &&
                expr.arguments[1].text === "__esModule"
            ) continue;
            // exports.Foo = void 0;
            if (
                ts.isBinaryExpression(expr) &&
                expr.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
                expr.right.getText(sf) === "void 0"
            ) continue;
        }
        return false;
    }
    return true;
}

function resolveLocalModule(fromFile, spec, defaultExts) {
    if (!spec.startsWith(".")) return null;
    const base = path.resolve(path.dirname(fromFile), spec);
    if (fs.existsSync(base) && fs.statSync(base).isFile()) return base;
    for (const ext of defaultExts) {
        if (fs.existsSync(base + ext)) return base + ext;
    }
    for (const ext of defaultExts) {
        const idx = path.join(base, "index" + ext);
        if (fs.existsSync(idx)) return idx;
    }
    return null;
}

/** Fixed-point prune dead type-only ESM files & dead `export *` lines, then delete unreachable .mjs files. */
function pruneEsm(esmEntries) {
    let removed = 0;
    const files = new Set(walk(ESM_DIR, (f) => f.endsWith(".mjs")));
    let changed = true;
    while (changed) {
        changed = false;
        const dead = new Set();
        for (const file of files) {
            if (esmEntries.has(file)) continue;
            const code = fs.readFileSync(file, "utf8");
            if (isEmptyEsm(code, file)) dead.add(file);
        }
        if (dead.size === 0) break;
        for (const file of files) {
            if (dead.has(file)) continue;
            const code = fs.readFileSync(file, "utf8");
            let updated = code.replace(/^[ \t]*export\s+\*\s+from\s+["'](\.[^"']+)["'];?[ \t]*\r?\n?/gm, (match, spec) => {
                const target = resolveLocalModule(file, spec, [".mjs"]);
                return target && dead.has(target) ? "" : match;
            });
            // Strip dead `export * as X from "./dead.mjs"` ONLY if X is never referenced in runtime code (safe: dead has 0 runtime exports, wait: keep namespace objects!).
            if (updated !== code) {
                fs.writeFileSync(file, updated, "utf8");
                changed = true;
            }
        }
        // Only delete dead files that are no longer referenced by any live file.
        const referenced = new Set();
        for (const file of files) {
            if (dead.has(file)) continue;
            const code = fs.readFileSync(file, "utf8");
            for (const m of code.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
                const target = resolveLocalModule(file, m[1], [".mjs"]);
                if (target) referenced.add(target);
            }
        }
        for (const file of dead) {
            if (!referenced.has(file)) {
                fs.unlinkSync(file);
                files.delete(file);
                removed++;
                changed = true;
            }
        }
    }
    // Reachability pass from all package.json ESM export entries.
    const reachable = new Set();
    const queue = [...esmEntries].filter((f) => files.has(f));
    while (queue.length > 0) {
        const file = queue.pop();
        if (reachable.has(file)) continue;
        reachable.add(file);
        const code = fs.readFileSync(file, "utf8");
        for (const m of code.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
            const target = resolveLocalModule(file, m[1], [".mjs"]);
            if (target && files.has(target) && !reachable.has(target)) queue.push(target);
        }
    }
    for (const file of files) {
        if (!reachable.has(file)) {
            fs.unlinkSync(file);
            removed++;
        }
    }
    return removed;
}

/** Fixed-point prune dead type-only CJS files & dead `__exportStar(require(...), exports)` lines. */
function pruneCjs(cjsEntries) {
    let removed = 0;
    const files = new Set(walk(CJS_DIR, (f) => f.endsWith(".js")));
    let changed = true;
    while (changed) {
        changed = false;
        const dead = new Set();
        for (const file of files) {
            if (cjsEntries.has(file)) continue;
            const code = fs.readFileSync(file, "utf8");
            if (isEmptyCjs(code, file)) dead.add(file);
        }
        if (dead.size === 0) break;
        for (const file of files) {
            if (dead.has(file)) continue;
            const code = fs.readFileSync(file, "utf8");
            let updated = code.replace(/^[ \t]*__exportStar\(require\(["'](\.[^"']+)["']\),\s*exports\);?[ \t]*\r?\n?/gm, (match, spec) => {
                const target = resolveLocalModule(file, spec, [".js"]);
                return target && dead.has(target) ? "" : match;
            });
            if (updated !== code) {
                fs.writeFileSync(file, updated, "utf8");
                changed = true;
            }
        }
        const referenced = new Set();
        for (const file of files) {
            if (dead.has(file)) continue;
            const code = fs.readFileSync(file, "utf8");
            for (const m of code.matchAll(/require\(\s*["'](\.[^"']+)["']\s*\)/g)) {
                const target = resolveLocalModule(file, m[1], [".js"]);
                if (target) referenced.add(target);
            }
        }
        for (const file of dead) {
            if (!referenced.has(file)) {
                fs.unlinkSync(file);
                files.delete(file);
                removed++;
                changed = true;
            }
        }
    }
    // Reachability pass from package.json CJS export entries.
    const reachable = new Set();
    const queue = [...cjsEntries].filter((f) => files.has(f));
    while (queue.length > 0) {
        const file = queue.pop();
        if (reachable.has(file)) continue;
        reachable.add(file);
        const code = fs.readFileSync(file, "utf8");
        for (const m of code.matchAll(/require\(\s*["'](\.[^"']+)["']\s*\)/g)) {
            const target = resolveLocalModule(file, m[1], [".js"]);
            if (target && files.has(target) && !reachable.has(target)) queue.push(target);
        }
    }
    for (const file of files) {
        if (!reachable.has(file)) {
            fs.unlinkSync(file);
            removed++;
        }
    }
    return removed;
}

/** Extract repeated TypeScript CJS helper boilerplate into dist/cjs/_h.js. */
function dedupeCjsHelpers() {
    const helperDefs = {
        __createBinding: /var __createBinding = \(this && this\.__createBinding\) \|\| \(Object\.create \? \(function\(o, m, k, k2\) \{\r?\n[\s\S]*?\n\}\)\);\r?\n/,
        __setModuleDefault: /var __setModuleDefault = \(this && this\.__setModuleDefault\) \|\| \(Object\.create \? \(function\(o, v\) \{\r?\n[\s\S]*?\n\}\);\r?\n/,
        __importStar: /var __importStar = \(this && this\.__importStar\) \|\| \(function \(\) \{\r?\n[\s\S]*?\n\}\)\(\);\r?\n/,
        __exportStar: /var __exportStar = \(this && this\.__exportStar\) \|\| function\(m, exports\) \{\r?\n[\s\S]*?\n\};\r?\n/,
    };
    const helperPath = path.join(CJS_DIR, "_h.js");
    const files = walk(CJS_DIR, (f) => f.endsWith(".js") && f !== helperPath);
    const usedAny = new Set();
    let rewritten = 0;

    for (const file of files) {
        let code = fs.readFileSync(file, "utf8");
        const found = [];
        for (const [name, rx] of Object.entries(helperDefs)) {
            if (rx.test(code)) {
                code = code.replace(rx, "");
                // Only import helper if body still references it (e.g. __exportStar might have been pruned!)
                if (new RegExp(`\\b${name}\\b`).test(code)) {
                    found.push(name);
                    usedAny.add(name);
                }
            }
        }
        if (found.length > 0) {
            // Also include __createBinding/__setModuleDefault if __importStar or __exportStar stays in _h.js, only import what's referenced directly.
            const rel = relImport(file, helperPath).replace(/\.js$/, "");
            const line = `const { ${found.join(", ")} } = require("${rel}");\n`;
            code = code.replace(/^("use strict";\r?\n)/, `$1${line}`);
            fs.writeFileSync(file, code, "utf8");
            rewritten++;
        } else {
            // Even if helpers were stripped because unused, persist stripped code.
            const orig = fs.readFileSync(file, "utf8");
            if (code !== orig) {
                fs.writeFileSync(file, code, "utf8");
                rewritten++;
            }
        }
    }

    if (usedAny.size > 0) {
        const helperCode = [
            `"use strict";`,
            `const __createBinding = (o, m, k, k2) => { if (k2 === undefined) k2 = k; var d = Object.getOwnPropertyDescriptor(m, k); if (!d || ("get" in d ? !m.__esModule : d.writable || d.configurable)) d = { enumerable: true, get: () => m[k] }; Object.defineProperty(o, k2, d); };`,
            `const __setModuleDefault = (o, v) => Object.defineProperty(o, "default", { enumerable: true, value: v });`,
            `const __importStar = (mod) => { if (mod && mod.__esModule) return mod; var r = {}; if (mod != null) for (var k = Object.getOwnPropertyNames(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(r, mod, k[i]); __setModuleDefault(r, mod); return r; };`,
            `const __exportStar = (m, e) => { for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(e, p)) __createBinding(e, m, p); };`,
            `module.exports = { __createBinding, __setModuleDefault, __importStar, __exportStar };`,
            "",
        ].join("\n");
        fs.writeFileSync(helperPath, helperCode, "utf8");
    }
    return rewritten;
}

/** Replace 280 duplicate .d.mts files with 19 thin shims pointing to dist/cjs/*.js. */
function dedupeDmts(dmtsEntries) {
    const allDmts = walk(ESM_DIR, (f) => f.endsWith(".d.mts"));
    let deleted = 0;
    let shimmed = 0;
    for (const file of allDmts) {
        if (dmtsEntries.has(file)) {
            const relFromEsm = path.relative(ESM_DIR, file);
            const cjsTarget = path.join(CJS_DIR, relFromEsm.replace(/\.d\.mts$/, ".js"));
            const rel = relImport(file, cjsTarget);
            fs.writeFileSync(file, `export * from "${rel}";\n`, "utf8");
            shimmed++;
        } else {
            fs.unlinkSync(file);
            deleted++;
        }
    }
    // Remove now-empty directories inside dist/esm and dist/cjs.
    pruneEmptyDirs(ESM_DIR);
    pruneEmptyDirs(CJS_DIR);
    return { shimmed, deleted };
}

function pruneEmptyDirs(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) pruneEmptyDirs(path.join(dir, entry.name));
    }
    if (fs.readdirSync(dir).length === 0) fs.rmdirSync(dir);
}

/** Losslessly compact dist/cli/operations.js using a string dictionary + compact tuple encoding. */
function compactOperations() {
    const opFile = path.join(CLI_DIR, "operations.js");
    if (!fs.existsSync(opFile)) return;
    delete require.cache[require.resolve(opFile)];
    const { OPERATIONS } = require(opFile);
    if (!Array.isArray(OPERATIONS) || OPERATIONS.length === 0) return;

    // Count all field descriptions and enum arrays occurring >= 2 times.
    const descCounts = new Map();
    const enumCounts = new Map();
    const scanField = (f) => {
        if (f.description) descCounts.set(f.description, (descCounts.get(f.description) ?? 0) + 1);
        if (f.enum) {
            const k = JSON.stringify(f.enum);
            enumCounts.set(k, (enumCounts.get(k) ?? 0) + 1);
        }
    };
    for (const op of OPERATIONS) {
        for (const p of op.params) scanField(p);
        if (op.body) for (const b of op.body) scanField(b);
    }

    const descDict = [...descCounts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] * b[0].length - a[1] * a[0].length).map(([s]) => s);
    const descIdx = new Map(descDict.map((s, i) => [s, i]));
    const enumDict = [...enumCounts.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] * b[0].length - a[1] * a[0].length).map(([s]) => JSON.parse(s));
    const enumIdx = new Map(enumDict.map((e, i) => [JSON.stringify(e), i]));

    const INS = ["query", "path", "header", "body"];
    const TYPES = ["string", "boolean", "object", "object[]", "string[]", "string|null"];

    const encodeField = (f) => {
        const inVal = INS.includes(f.in) ? INS.indexOf(f.in) : f.in;
        const typeVal = TYPES.includes(f.type) ? TYPES.indexOf(f.type) : f.type;
        const row = [f.name, inVal, f.required ? 1 : 0, typeVal];
        const hasEnum = f.enum !== undefined;
        const hasDesc = f.description !== undefined;
        if (hasEnum || hasDesc) {
            if (hasEnum) {
                const k = JSON.stringify(f.enum);
                row.push(enumIdx.has(k) ? enumIdx.get(k) : f.enum);
            } else {
                row.push(null);
            }
        }
        if (hasDesc) {
            row.push(descIdx.has(f.description) ? descIdx.get(f.description) : f.description);
        }
        return row;
    };

    const METHODS = ["GET", "POST", "PATCH", "PUT", "DELETE"];
    const encoded = OPERATIONS.map((op) => [
        op.operationId,
        METHODS.includes(op.method) ? METHODS.indexOf(op.method) : op.method,
        op.path,
        op.summary,
        op.params.map(encodeField),
        op.body ? op.body.map(encodeField) : 0,
    ]);

    const code = `"use strict";
Object.defineProperty(exports,"__esModule",{value:true});
const M=${JSON.stringify(METHODS)},I=${JSON.stringify(INS)},T=${JSON.stringify(TYPES)};
const D=${JSON.stringify(descDict)},E=${JSON.stringify(enumDict)};
const F=a=>a.map(r=>{const o={name:r[0],in:typeof r[1]==="number"?I[r[1]]:r[1],required:r[2]===1,type:typeof r[3]==="number"?T[r[3]]:r[3]};if(r.length>4&&r[4]!==null)o.enum=typeof r[4]==="number"?E[r[4]]:r[4];if(r.length>5&&r[5]!==undefined)o.description=typeof r[5]==="number"?D[r[5]]:r[5];return o});
exports.OPERATIONS=${JSON.stringify(encoded)}.map(r=>({operationId:r[0],method:typeof r[1]==="number"?M[r[1]]:r[1],path:r[2],summary:r[3],params:F(r[4]),body:r[5]?F(r[5]):null}));
`;
    fs.writeFileSync(opFile, code, "utf8");
    delete require.cache[require.resolve(opFile)];
    const { OPERATIONS: unpacked } = require(opFile);
    assert.deepStrictEqual(unpacked, OPERATIONS, "compacted operations.js must match original OPERATIONS losslessly");
}

function isWordLike(ch) {
    return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "_" || ch === "$" || ch === "#" || ch.charCodeAt(0) > 127;
}

/** Decide whether a single space is required between two adjacent JS tokens on the same line. */
function needsSpace(prevText, prevKind, nextText, nextKind) {
    const last = prevText[prevText.length - 1];
    const first = nextText[0];
    if (isWordLike(last) && isWordLike(first)) return true;
    // Prevent `1 .toString()` becoming `1.toString()` or `.5` merging with number
    if (prevKind === ts.SyntaxKind.NumericLiteral && first === ".") return true;
    // Prevent `+ +` -> `++`, `- -` -> `--`, `/ /` -> `//`, `/ *` -> `/*`, `< !` -> `<!--`, etc.
    if (last === "+" && first === "+") return true;
    if (last === "-" && first === "-") return true;
    if (last === "/" && (first === "/" || first === "*")) return true;
    if (nextKind === ts.SyntaxKind.RegularExpressionLiteral && (isWordLike(last) || last === "/" || last === "+" || last === "-")) return true;
    // Keyword before regex/string/paren/bracket can be safe except `in`/`of`/`return` etc. handled by isWordLike or explicit guard:
    if (prevKind === ts.SyntaxKind.SlashToken && first === "/") return true;
    return false;
}

/** Collect leaf syntax tokens from a TypeScript AST (excludes comments/JSDoc, preserves strings/templates/regexes). */
function collectTokens(node, sf, out) {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    if (node.kind === ts.SyntaxKind.JSDoc || node.kind === ts.SyntaxKind.JSDocComment) return;
    const children = node.getChildren(sf);
    if (children.length === 0) {
        if (node.kind === ts.SyntaxKind.EndOfFileToken) return;
        const start = node.getStart(sf, false);
        const end = node.end;
        if (end > start) out.push({ kind: node.kind, start, end, text: sf.text.slice(start, end) });
        return;
    }
    for (const child of children) collectTokens(child, sf, out);
}

/** AST-safe, comment-stripping, newline-preserving JS/MJS compactor with parse verification. */
function compactJsFile(filePath) {
    const original = fs.readFileSync(filePath, "utf8");
    let shebang = "";
    let body = original;
    if (body.startsWith("#!")) {
        const nl = body.indexOf("\n");
        if (nl >= 0) {
            shebang = body.slice(0, nl + 1);
            body = body.slice(nl + 1);
        }
    }
    const sf = ts.createSourceFile(filePath, body, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    if (sf.parseDiagnostics && sf.parseDiagnostics.length > 0) return;

    const tokens = [];
    collectTokens(sf, sf, tokens);
    if (tokens.length === 0) {
        if (shebang) fs.writeFileSync(filePath, shebang, "utf8");
        return;
    }

    const parts = [shebang];
    let prev = null;
    for (const tok of tokens) {
        if (prev) {
            const gap = body.slice(prev.end, tok.start);
            if (gap.includes("\n") || gap.includes("\r")) {
                parts.push("\n");
            } else if (needsSpace(prev.text, prev.kind, tok.text, tok.kind)) {
                parts.push(" ");
            }
        }
        parts.push(tok.text);
        prev = tok;
    }
    parts.push("\n");
    const compacted = parts.join("");
    if (compacted.length >= original.length) return;

    // Verify compacted code parses cleanly with 0 syntax diagnostics.
    const verifyBody = shebang ? compacted.slice(shebang.length) : compacted;
    const check = ts.createSourceFile(filePath, verifyBody, ts.ScriptTarget.ES2022, false, ts.ScriptKind.JS);
    if (check.parseDiagnostics && check.parseDiagnostics.length > 0) {
        throw new Error(`Compaction produced syntax diagnostic in ${filePath}: ${check.parseDiagnostics[0].messageText}`);
    }
    fs.writeFileSync(filePath, compacted, "utf8");
}

/** Trim leading indentation & empty lines in .d.ts while preserving 100% of JSDoc comments. */
function compactDtsFile(filePath) {
    const original = fs.readFileSync(filePath, "utf8");
    const lines = original.split(/\r?\n/);
    const out = [];
    for (const raw of lines) {
        const trimmed = raw.trim();
        if (trimmed === "") continue;
        out.push(trimmed);
    }
    const compacted = out.join("\n") + "\n";
    if (compacted.length < original.length) fs.writeFileSync(filePath, compacted, "utf8");
}

/** Guard against leaking private/first-person skill frontmatters into public builds and npm tarballs. */
function verifyPublicSkills() {
    const skillsDir = path.join(ROOT, "skills");
    if (!fs.existsSync(skillsDir)) return;
    const forbiddenDesc = [
        /^My\b/i,
        /\b(?:my preferred|my default|my primary|when I say|whenever I|I installed|for my)\b/i,
        /\bI\b/,
        /\b(?:instead of|over raw|User's primary)\b/i,
        /\b(?:download any|sidx|byte-range|faststart)\b/i,
    ];
    const forbiddenRaw = [/\/Users\//, /\/home\/[^/\s]+\//, /[A-Z]:\\Users\\/];
    for (const name of fs.readdirSync(skillsDir).sort()) {
        const mdPath = path.join(skillsDir, name, "SKILL.md");
        if (!fs.existsSync(mdPath)) continue;
        const raw = fs.readFileSync(mdPath, "utf8");
        const fm = raw.match(/^---\n([\s\S]*?)\n---/);
        assert.ok(fm, `skills/${name}/SKILL.md missing YAML frontmatter`);
        const desc = fm[1].match(/^description:\s*"?(.+?)"?\s*$/m)?.[1]?.trim() ?? "";
        assert.ok(desc.length >= 40, `skills/${name}/SKILL.md description too short`);
        for (const re of forbiddenDesc) {
            assert.doesNotMatch(desc, re, `skills/${name}/SKILL.md frontmatter violates public-clean guard (${re})`);
        }
        for (const re of forbiddenRaw) {
            assert.doesNotMatch(raw, re, `skills/${name}/SKILL.md contains forbidden private marker (${re})`);
        }
        if (name === "youtube-clipper") assert.ok(Buffer.byteLength(raw) <= 2500, "youtube-clipper SKILL.md exceeds 2500 B");
        if (name === "youtube-clip-finder") assert.ok(Buffer.byteLength(raw) <= 5000, "youtube-clip-finder SKILL.md exceeds 5000 B");
    }
}

function main() {
    verifyPublicSkills();
    const entries = collectExportEntries();
    const esmPruned = pruneEsm(entries.esmEntries);
    const cjsPruned = pruneCjs(entries.cjsEntries);
    const cjsDeduped = dedupeCjsHelpers();
    const dmts = dedupeDmts(entries.dmtsEntries);

    // Remove empty type-only dist/cli/clip/types.js if present.
    const clipTypes = path.join(CLI_DIR, "clip", "types.js");
    if (fs.existsSync(clipTypes) && isEmptyCjs(fs.readFileSync(clipTypes, "utf8"), clipTypes)) {
        fs.unlinkSync(clipTypes);
    }

    compactOperations();

    const opFile = path.join(CLI_DIR, "operations.js");
    const jsFiles = [
        ...walk(CJS_DIR, (f) => f.endsWith(".js")),
        ...walk(ESM_DIR, (f) => f.endsWith(".mjs")),
        ...walk(CLI_DIR, (f) => f.endsWith(".js") && f !== opFile),
    ];
    for (const file of jsFiles) compactJsFile(file);

    for (const dts of walk(CJS_DIR, (f) => f.endsWith(".d.ts"))) compactDtsFile(dts);

    console.log(
        `Optimized dist: pruned ${esmPruned} ESM + ${cjsPruned} CJS dead files, deduped helpers in ${cjsDeduped} CJS files, shimmed ${dmts.shimmed} / removed ${dmts.deleted} .d.mts, compacted ${jsFiles.length} JS/MJS files.`,
    );
}

main();
