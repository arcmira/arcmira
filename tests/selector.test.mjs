import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";

const { selectAgentsInteractive, selectMcpAgentsInteractive, promptInstallMcpInteractive, stripJsonCommentsAndTrailingCommas, SetupCancelledError } = await import(new URL("../dist/cli/setup.js", import.meta.url).href);

function hosts() {
    return ["claude-code", "codex", "gemini"].map((id) => ({ id, name: id, present: true, skills: "/tmp/skills", mcp: { kind: "manual", steps: [] }, signIn: "" }));
}

async function run(keys) {
    const input = new PassThrough();
    input.setRawMode = () => input;
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const promise = selectAgentsInteractive(hosts(), input, output);
    for (const key of keys) input.write(key);
    return promise;
}

test("raw selector Enter selects every detected agent", async () => {
    assert.deepEqual((await run(["\r"])).map((host) => host.id), ["claude-code", "codex", "gemini"]);
});

test("raw selector Space then Enter opts out the first agent", async () => {
    assert.deepEqual((await run([" ", "\r"])).map((host) => host.id), ["codex", "gemini"]);
});

test("raw selector Down then Space then Enter opts out the second agent", async () => {
    assert.deepEqual((await run(["\u001b[B", " ", "\r"])).map((host) => host.id), ["claude-code", "gemini"]);
});

test("raw selector Ctrl+C cancels cleanly", async () => {
    await assert.rejects(run(["\u0003"]), (error) => error instanceof SetupCancelledError);
});

test("raw selector with activeId pins active ADE first in green and pre-selects all detected agents", async () => {
    const prevNoColor = process.env.NO_COLOR;
    const prevForce = process.env.FORCE_COLOR;
    delete process.env.NO_COLOR;
    process.env.FORCE_COLOR = "1";
    try {
        const runWithActive = async (keys) => {
            const input = new PassThrough();
            input.setRawMode = () => input;
            let rendered = "";
            const output = new Writable({ write(chunk, _e, cb) { rendered += chunk.toString("utf8"); cb(); } });
            const promise = selectAgentsInteractive(hosts(), input, output, { activeId: "gemini" });
            for (const key of keys) input.write(key);
            const chosen = await promise;
            return { chosen, rendered };
        };

        // Enter immediately installs all detected agents with active ADE pinned first in bold green
        const allSelected = await runWithActive(["\r"]);
        assert.deepEqual(allSelected.chosen.map((h) => h.id), ["gemini", "claude-code", "codex"]);
        assert.ok(allSelected.rendered.indexOf("gemini (active)") < allSelected.rendered.indexOf("claude-code"));
        assert.match(allSelected.rendered, /\x1b\[32m●\x1b\[0m \x1b\[32m\x1b\[1mgemini \(active\)/);
        assert.match(allSelected.rendered, /\x1b\[32m●\x1b\[0m \x1b\[32mclaude-code/);

        // Down + Space + Enter opts out row #2 while keeping active ADE and #3
        const withoutSecond = await runWithActive(["\u001b[B", " ", "\r"]);
        assert.deepEqual(withoutSecond.chosen.map((h) => h.id), ["gemini", "codex"]);

        // 'a' toggles all off, second 'a' toggles all back on
        const toggleBackOn = await runWithActive(["a", "a", "\r"]);
        assert.deepEqual(toggleBackOn.chosen.map((h) => h.id), ["gemini", "claude-code", "codex"]);
    } finally {
        if (prevNoColor === undefined) delete process.env.NO_COLOR; else process.env.NO_COLOR = prevNoColor;
        if (prevForce === undefined) delete process.env.FORCE_COLOR; else process.env.FORCE_COLOR = prevForce;
    }
});

function mcpHosts() {
    return [
        { id: "gemini", name: "Gemini", present: true, skills: "/tmp/gemini", mcp: { kind: "json", path: "/tmp/.gemini/settings.json", field: "mcpServers", entry: () => ({}) }, signIn: "" },
        { id: "codex", name: "Codex", present: true, skills: "/tmp/codex", mcp: { kind: "cli", bin: "codex", has: [], add: () => [] }, signIn: "" },
        { id: "claude-code", name: "Claude Code", present: true, skills: "/tmp/claude", plugin: { knownMarketplaces: "", installedPlugins: "", settings: "" }, mcp: { kind: "cli", bin: "claude", has: [], add: () => [] }, signIn: "" },
    ];
}

test("MCP picker pins active host first and pre-selects all detected MCP hosts", async () => {
    const input = new PassThrough(); input.setRawMode = () => input;
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const promise = selectMcpAgentsInteractive(mcpHosts(), input, output, { activeId: "gemini" });
    input.write("\r");
    assert.deepEqual((await promise).map((host) => host.id), ["gemini", "claude-code", "codex"]);
});

test("MCP picker pre-selects all hosts without active host, Enter installs all, and a/Esc skips cleanly", async () => {
    let renderedAll = "";
    const inAll = new PassThrough(); inAll.setRawMode = () => inAll;
    const outAll = new Writable({ write(chunk, _encoding, callback) { renderedAll += chunk.toString("utf8"); callback(); } });
    const pAll = selectMcpAgentsInteractive(mcpHosts(), inAll, outAll);
    inAll.write("\u001b[C"); // Right arrow must not cancel or toggle
    inAll.write("\u001b[5~"); // PageUp must not cancel
    inAll.write("\r");
    assert.deepEqual((await pAll).map((host) => host.id), ["claude-code", "codex", "gemini"]);
    assert.match(renderedAll, /Enter installs 3 selected/);

    let renderedEmpty = "";
    const inEmpty = new PassThrough(); inEmpty.setRawMode = () => inEmpty;
    const outEmpty = new Writable({ write(chunk, _encoding, callback) { renderedEmpty += chunk.toString("utf8"); callback(); } });
    const pEmpty = selectMcpAgentsInteractive(mcpHosts(), inEmpty, outEmpty);
    inEmpty.write("a"); // Toggle all off
    inEmpty.write("\r");
    assert.deepEqual(await pEmpty, []);
    assert.match(renderedEmpty, /Enter\/Esc skips MCP/);

    const inEsc = new PassThrough(); inEsc.setRawMode = () => inEsc;
    const outEsc = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const pEsc = selectMcpAgentsInteractive(mcpHosts(), inEsc, outEsc);
    inEsc.write("\u001b");
    assert.deepEqual(await pEsc, []);
});

test("MCP Yes/No prompt treats n, q, and Escape as a clean skip, ignores Left/Right arrows, and renders banner", async () => {
    for (const key of ["n", "q", "\u001b"]) {
        const input = new PassThrough(); input.setRawMode = () => input;
        const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
        const promise = promptInstallMcpInteractive(input, output);
        input.write(key);
        assert.deepEqual(await promise, { install: false });
    }
    let rendered = "";
    const input = new PassThrough(); input.setRawMode = () => input;
    const output = new Writable({ write(chunk, _encoding, callback) { rendered += chunk.toString("utf8"); callback(); } });
    const promise = promptInstallMcpInteractive(input, output, { banner: "✓ Skills installed (12 skills -> ~/.agents/skills + Gemini)" });
    input.write("\u001b[D"); // Left arrow must not cancel
    input.write("\u001b[C"); // Right arrow must not cancel
    input.write("\r"); // Confirm default Yes
    assert.deepEqual(await promise, { install: true });
    assert.match(rendered, /✓ Skills installed \(12 skills -> ~\/\.agents\/skills \+ Gemini\)/);
});

test("JSONC stripping preserves URLs/escaped quotes, removes comments after trailing commas, and rejects unclosed blocks", () => {
    const parsed = JSON.parse(stripJsonCommentsAndTrailingCommas(`{
      // comment
      "url": "https://mcp.arcmira.com/mcp",
      "quote": "say \\"hi // not a comment\\"",
      /* block */ "servers": [
        1, // trailing comment after comma
        2, /* block after comma */
      ], // comment after object field comma
    }`));
    assert.deepEqual(parsed, {
        url: "https://mcp.arcmira.com/mcp",
        quote: 'say "hi // not a comment"',
        servers: [1, 2],
    });
    assert.throws(() => JSON.parse(stripJsonCommentsAndTrailingCommas(`{ "ok": true } /* unclosed`)));
});
