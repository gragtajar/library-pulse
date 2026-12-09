// @ts-check
/**
 * Sending with the SES configuration set that publishes bounce and complaint
 * events (lib/email-send.js), and the fallback that keeps email working when
 * that set is misconfigured.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
});

import {
  EmailSendError,
  buildSendInput,
  resetConfigurationSetState,
  sendEmail,
} from "../backend/lib/email-send.js";

const MSG = {
  to: "ana@example.com",
  subject: "S",
  html: "<p>h</p>",
  text: "t",
  tags: { config_id: "6f1c1b4e-6d0b-4a2e-9d1c-0b1c2d3e4f50", kind: "publish" },
};

/** @param {string} name */
const awsError = (name) => Object.assign(new Error(name), { name });

beforeEach(() => {
  process.env.EMAIL_FROM = "Library Pulse <updates@example.com>";
  resetConfigurationSetState();
});
afterEach(() => {
  delete process.env.SES_CONFIGURATION_SET;
});

describe("buildSendInput", () => {
  it("names the configuration set and carries the tags when one is set", () => {
    const input = /** @type {any} */ (
      buildSendInput(MSG, { from: "f@x.com", configurationSet: "library-pulse" })
    );
    expect(input.ConfigurationSetName).toBe("library-pulse");
    expect(input.EmailTags).toEqual([
      { Name: "config_id", Value: "6f1c1b4e-6d0b-4a2e-9d1c-0b1c2d3e4f50" },
      { Name: "kind", Value: "publish" },
    ]);
  });

  it("sends exactly as before without one", () => {
    const input = /** @type {any} */ (buildSendInput(MSG, { from: "f@x.com" }));
    expect(input).not.toHaveProperty("ConfigurationSetName");
    expect(input).not.toHaveProperty("EmailTags");
  });

  it("drops tags SES wouldn't accept", () => {
    const input = /** @type {any} */ (
      buildSendInput(
        { ...MSG, tags: { config_id: "has space", kind: "ok", "bad name": "x" } },
        { from: "f@x.com", configurationSet: "cs" },
      )
    );
    expect(input.EmailTags).toEqual([{ Name: "kind", Value: "ok" }]);
  });
});

describe("sendEmail with a configuration set", () => {
  it("uses the set named in SES_CONFIGURATION_SET", async () => {
    process.env.SES_CONFIGURATION_SET = "library-pulse";
    const send = vi.fn(async () => ({ MessageId: "id-1" }));
    await expect(sendEmail(MSG, { client: { send } })).resolves.toEqual({ messageId: "id-1" });
    expect(/** @type {any} */ (send.mock.calls[0])[0].input.ConfigurationSetName).toBe(
      "library-pulse",
    );
  });

  it("still sends, without the set, if SES says it doesn't exist or IAM refuses it, and stops using it", async () => {
    for (const refusal of ["NotFoundException", "AccessDeniedException"]) {
      resetConfigurationSetState();
      process.env.SES_CONFIGURATION_SET = "typo-set";
      const send = vi.fn(async (/** @type {any} */ cmd) => {
        if (cmd.input.ConfigurationSetName) throw awsError(refusal);
        return { MessageId: "id-2" };
      });
      await expect(sendEmail(MSG, { client: { send } })).resolves.toEqual({ messageId: "id-2" });
      expect(send).toHaveBeenCalledTimes(2);

      // The next email skips the set straight away.
      await sendEmail(MSG, { client: { send } });
      expect(send).toHaveBeenCalledTimes(3);
      expect(/** @type {any} */ (send.mock.calls[2])[0].input).not.toHaveProperty(
        "ConfigurationSetName",
      );
    }
  });

  it("doesn't retry other failures, so a real rejection still counts as one", async () => {
    process.env.SES_CONFIGURATION_SET = "library-pulse";
    const send = vi.fn(async () => {
      throw awsError("MessageRejected");
    });
    await expect(sendEmail(MSG, { client: { send } })).rejects.toMatchObject({
      code: "MessageRejected",
    });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reports the fallback's own failure", async () => {
    process.env.SES_CONFIGURATION_SET = "typo-set";
    const send = vi.fn(async (/** @type {any} */ cmd) => {
      throw awsError(
        cmd.input.ConfigurationSetName ? "NotFoundException" : "TooManyRequestsException",
      );
    });
    const err = await sendEmail(MSG, { client: { send } }).catch((e) => e);
    expect(err).toBeInstanceOf(EmailSendError);
    expect(err.code).toBe("TooManyRequestsException");
  });
});
