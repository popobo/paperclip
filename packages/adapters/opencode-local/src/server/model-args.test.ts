import { describe, expect, it } from "vitest";

import { openCodeModelArg } from "./model-args.js";

describe("openCodeModelArg", () => {
  it("appends the variant to the model string for OpenCode 2.x", () => {
    expect(openCodeModelArg("opencode-go/deepseek-v4.1-flash", "max")).toBe(
      "opencode-go/deepseek-v4.1-flash#max",
    );
  });

  it("keeps the model unchanged without a variant", () => {
    expect(openCodeModelArg("openai/gpt-5", "")).toBe("openai/gpt-5");
    expect(openCodeModelArg("openai/gpt-5", "   ")).toBe("openai/gpt-5");
  });

  it("lets an explicit #variant in the model win over the configured one", () => {
    expect(openCodeModelArg("openai/gpt-5#high", "max")).toBe("openai/gpt-5#high");
  });
});
