import { ValidationError } from "@chat-adapter/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSupergreenAdapter } from "./factory";

describe("createSupergreenAdapter", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete process.env.SUPERGREEN_TOKEN;
    delete process.env.SUPERGREEN_PHONE_NUMBER;
    delete process.env.SUPERGREEN_BASE_URL;
    delete process.env.SUPERGREEN_BOT_USERNAME;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("creates an adapter from explicit config", () => {
    const adapter = createSupergreenAdapter({
      token: "sg_test_token",
      fromNumber: "15551234567",
      userName: "my-wa-bot",
    });

    expect(adapter.name).toBe("supergreen");
    expect(adapter.userName).toBe("my-wa-bot");
    expect(adapter.lockScope).toBe("channel");
  });

  it("reads credentials and defaults from environment variables", () => {
    process.env.SUPERGREEN_TOKEN = "sg_env_token";
    process.env.SUPERGREEN_PHONE_NUMBER = "972501234567";
    process.env.SUPERGREEN_BOT_USERNAME = "env-bot";

    const adapter = createSupergreenAdapter();
    expect(adapter.name).toBe("supergreen");
    expect(adapter.userName).toBe("env-bot");
  });

  it("accepts async credential resolver functions", async () => {
    let calls = 0;
    const adapter = createSupergreenAdapter({
      token: async () => {
        calls += 1;
        return `rotating-token-${calls}`;
      },
      fromNumber: async () => "15551234567",
    });

    expect(await adapter.client.getToken()).toBe("rotating-token-1");
    expect(await adapter.client.getToken()).toBe("rotating-token-2");
    expect(calls).toBe(2);
  });

  it("throws ValidationError when token is missing", () => {
    expect(() => createSupergreenAdapter()).toThrow(ValidationError);
    expect(() => createSupergreenAdapter()).toThrow(/SUPERGREEN_TOKEN/);
  });

  it("throws ValidationError when adapterName contains a colon", () => {
    expect(() =>
      createSupergreenAdapter({
        token: "sg_test",
        adapterName: "bad:name",
      }),
    ).toThrow(ValidationError);
  });
});
