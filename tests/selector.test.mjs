import test from "node:test";
import assert from "node:assert/strict";
import { PassThrough, Writable } from "node:stream";

const { selectAgentsInteractive, SetupCancelledError } = await import(new URL("../dist/cli/setup.js", import.meta.url).href);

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
