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

test("raw selector with activeId pins active ADE first in green, grays others, Enter blasts active, and 'a' selects all", async () => {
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

        // Enter immediately selects ONLY active ADE (sorted to top row in green, others grey)
        const onlyActive = await runWithActive(["\r"]);
        assert.deepEqual(onlyActive.chosen.map((h) => h.id), ["gemini"]);
        assert.ok(onlyActive.rendered.indexOf("gemini (active)") < onlyActive.rendered.indexOf("claude-code"));
        assert.match(onlyActive.rendered, /\x1b\[32m●\x1b\[0m \x1b\[32m\x1b\[1mgemini \(active\)/);
        assert.match(onlyActive.rendered, /\x1b\[2m○\x1b\[0m \x1b\[2mclaude-code/);

        // Down + Space + Enter selects active ADE + row #2
        const activePlusSecond = await runWithActive(["\u001b[B", " ", "\r"]);
        assert.deepEqual(activePlusSecond.chosen.map((h) => h.id), ["gemini", "claude-code"]);

        // 'a' + Enter blasts every detected agent
        const blastAll = await runWithActive(["a", "\r"]);
        assert.deepEqual(blastAll.chosen.map((h) => h.id), ["gemini", "claude-code", "codex"]);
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

test("MCP picker pins active host and starts with only it selected", async () => {
    const input = new PassThrough(); input.setRawMode = () => input;
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const promise = selectMcpAgentsInteractive(mcpHosts(), input, output, { activeId: "gemini" });
    input.write("\r");
    assert.deepEqual((await promise).map((host) => host.id), ["gemini"]);
});

test("MCP picker starts empty without active host, Enter skips cleanly, and a toggles all", async () => {
    let renderedEmpty = "";
    const inEmpty = new PassThrough(); inEmpty.setRawMode = () => inEmpty;
    const outEmpty = new Writable({ write(chunk, _encoding, callback) { renderedEmpty += chunk.toString("utf8"); callback(); } });
    const pEmpty = selectMcpAgentsInteractive(mcpHosts(), inEmpty, outEmpty);
    inEmpty.write("\u001b[C"); // Right arrow must not cancel or toggle
    inEmpty.write("\u001b[5~"); // PageUp must not cancel
    inEmpty.write("\r");
    assert.deepEqual(await pEmpty, []);
    assert.match(renderedEmpty, /Enter\/Esc skips MCP/);

    const input = new PassThrough(); input.setRawMode = () => input;
    const output = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    const promise = selectMcpAgentsInteractive(mcpHosts(), input, output);
    input.write("a"); input.write("\r");
    assert.deepEqual((await promise).map((host) => host.id), ["claude-code", "codex", "gemini"]);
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
