import { describe, expect, it } from "vitest";
import { allowedSpawnEnvironment, minimalCommandEnvironment } from "./spawn-environment";

describe("spawn environment", () => {
  const base = {
    PATH: "/usr/bin",
    HOME: "/home/a",
    LC_ALL: "C",
    ANTHROPIC_API_KEY: "provider-key",
    OPENAI_BASE_URL: "https://example.test",
    DOTENV_PRIVATE_KEY_PRODUCTION: "host-secret",
    OPENBOT_SIGNING_KEY: "host-secret",
    STRIPE_SECRET_KEY: "other-secret",
    GITHUB_TOKEN: "gh-secret",
    RANDOM_APP_SETTING: "x",
  };

  it("keeps system and provider variables and drops host and other secrets", () => {
    const env = allowedSpawnEnvironment(base);
    expect(Object.keys(env).sort()).toEqual(["ANTHROPIC_API_KEY", "HOME", "LC_ALL", "OPENAI_BASE_URL", "PATH"]);
  });

  it("gives a gated command no credentials at all", () => {
    const env = minimalCommandEnvironment(base);
    expect(Object.values(env)).not.toContain("provider-key");
    expect(env.PATH).toBe("/usr/bin");
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
  });
});
