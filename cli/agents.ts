/**
 * Lightweight agent registry IDs in canonical flagship priority order.
 * Kept separate from setup.ts so CLI startup never parses setup/child_process unless needed.
 */
export const AGENTS = [
    "claude-code", "codex", "antigravity", "gemini", "grok-build-cursor", "grok-build-cli", "opencode", "hermes-agent",
    "t3-code", "vscode", "github-copilot", "windsurf", "cline", "zed", "kilo-code", "goose", "droid", "cursor", "claude-desktop",
    "warp", "kimi-code-cli", "roo-cline", "amazon-q", "aider", "continue", "augment", "kiro", "trae", "junie", "codeium",
    "sourcegraph-cody", "tabnine", "replit", "firebase-studio", "bolt", "v0", "lovable", "qodo", "devin", "openhands", "plandex",
    "mentat", "gpt-pilot", "sweep", "supermaven", "void", "lapce", "neovim", "emacs", "jetbrains", "visual-studio", "xcode",
    "android-studio", "unity", "unreal-engine", "roblox-studio", "raycast", "notion", "slack", "discord", "linear", "asana",
    "chatgpt-desktop", "manus", "pi", "custom",
] as const;

export type AgentId = (typeof AGENTS)[number];
