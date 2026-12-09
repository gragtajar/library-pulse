// @ts-check
/**
 * SES bounce and complaint events, as Amazon SNS posts them to
 * /api/email?action=events (lib/email-events.js), and what they change.
 */
import { EventEmitter } from "node:events";
import https from "node:https";
import { createSign, generateKeyPairSync } from "node:crypto";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.PUBLIC_URL = "https://library-pulse.vercel.app";
  return {
    db: /** @type {import("./helpers/fake-supabase.js").FakeSupabase} */ (
      /** @type {unknown} */ (null)
    ),
    sendEmail: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
  };
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  h.db = createFakeSupabase();
  return { default: h.db };
});
vi.mock("../backend/lib/email-send.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/email-send.js")} */ (
    await importOriginal()
  );
  h.sendEmail = vi.fn(async () => ({ messageId: "m-1" }));
  return { ...actual, sendEmail: h.sendEmail };
});

import emailHandler from "../backend/api/email.js";
import configHandler from "../backend/api/config.js";
import { actionFor, eventDeps } from "../backend/lib/email-events.js";
import { mintEmailToken } from "../backend/lib/email-tokens.js";
import { mintSession } from "../backend/lib/session.js";
import { sendPublishEmails } from "../backend/lib/email-delivery.js";
import { normalizeRecipientList } from "../backend/lib/email-recipients.js";
import { createFakeResponse } from "./helpers/fake-supabase.js";

/** The real signature check (AWS's sns-validator), before any test swaps it. */
const REAL_VERIFY = eventDeps.verify;

const TOPIC = "arn:aws:sns:ap-southeast-2:123456789012:library-pulse-ses-events";
const CFG_A = "6f1c1b4e-6d0b-4a2e-9d1c-0b1c2d3e4f50";
const CFG_B = "7a2d2c5f-7e1c-4b3f-8e2d-1c2d3e4f5a61";
const NOW = "2026-12-01T10:00:00.000Z";
const SETTER = "111111111";

function seed() {
  /** @param {string} id @param {string} key */
  const cfg = (id, key) => ({
    id,
    figma_file_key: key,
    figma_file_name: "DS",
    created_by: SETTER,
    figma_user_id: SETTER,
    is_active: true,
    destination: "email",
    email_timezone: "UTC",
    email_recipients: [
      { email: "gone@example.com", status: "confirmed", added_at: NOW, confirmed_at: NOW },
      { email: "ok@example.com", status: "confirmed", added_at: NOW, confirmed_at: NOW },
      { email: "left@example.com", status: "unsubscribed", added_at: NOW, confirmed_at: null },
    ],
  });
  h.db.reset({
    configurations: [
      cfg(CFG_A, "fileAAAA1111"),
      cfg(CFG_B, "fileBBBB2222"),
      { id: "slack-1", destination: "slack", email_recipients: [{ email: "gone@example.com" }] },
    ],
    notification_log: [],
  });
}

/** @type {import("vitest").Mock} */
let confirmMock;
beforeEach(() => {
  seed();
  process.env.SES_EVENTS_TOPIC_ARN = TOPIC;
  confirmMock = vi.fn(async () => true);
  eventDeps.confirm = confirmMock;
  eventDeps.verify = async () => {};
});
afterEach(() => {
  vi.restoreAllMocks();
});

const statusIn = (/** @type {string} */ id, /** @type {string} */ email) =>
  normalizeRecipientList(
    (h.db.tables.configurations ?? []).find((c) => c.id === id)?.email_recipients,
  ).find((r) => r.email === email);

/** An SNS Notification wrapping an SES event. */
function notification(/** @type {any} */ sesEvent, over = {}) {
  return {
    Type: "Notification",
    MessageId: "11111111-2222-3333-4444-555555555555",
    TopicArn: TOPIC,
    Message: JSON.stringify(sesEvent),
    Timestamp: "2026-12-08T10:00:00.000Z",
    SignatureVersion: "2",
    Signature: "sig",
    SigningCertURL: "https://sns.ap-southeast-2.amazonaws.com/SimpleNotificationService-x.pem",
    ...over,
  };
}

const bounce = (
  /** @type {string} */ bounceType,
  /** @type {string[]} */ emails,
  /** @type {string | null} */ configId = CFG_A,
) => ({
  eventType: "Bounce",
  bounce: {
    bounceType,
    bounceSubType: bounceType === "Permanent" ? "NoEmail" : "MailboxFull",
    bouncedRecipients: emails.map((emailAddress) => ({ emailAddress })),
    timestamp: NOW,
  },
  mail: {
    destination: emails,
    tags: configId
      ? { "ses:configuration-set": ["library-pulse"], config_id: [configId], kind: ["publish"] }
      : { "ses:configuration-set": ["library-pulse"] },
  },
});

/** @param {unknown} body */
async function post(body, method = "POST") {
  const res = createFakeResponse();
  await emailHandler(
    { method, url: "/api/email", headers: {}, query: { action: "events" }, body },
    res,
  );
  return res;
}

describe("/api/email?action=events — the gate", () => {
  it("refuses everything until the topic is configured", async () => {
    delete process.env.SES_EVENTS_TOPIC_ARN;
    expect((await post(notification(bounce("Permanent", ["gone@example.com"])))).statusCode).toBe(
      503,
    );
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("confirmed");
  });

  it("refuses a message whose signature doesn't verify", async () => {
    eventDeps.verify = async () => {
      throw new Error("The message signature is invalid.");
    };
    const res = await post(notification(bounce("Permanent", ["gone@example.com"])));
    expect(res.statusCode).toBe(403);
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("confirmed");
  });

  it("refuses a validly signed message from another topic", async () => {
    const res = await post(
      notification(bounce("Permanent", ["gone@example.com"]), {
        TopicArn: "arn:aws:sns:ap-southeast-2:999999999999:someone-else",
      }),
    );
    expect(res.statusCode).toBe(403);
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("confirmed");
  });

  it("refuses bodies that aren't an SNS message, and anything but POST", async () => {
    expect((await post("not json")).statusCode).toBe(400);
    expect((await post(undefined, "GET")).statusCode).toBe(405);
  });

  it("accepts SNS's text/plain body as a string", async () => {
    const res = await post(JSON.stringify(notification(bounce("Permanent", ["gone@example.com"]))));
    expect(res.statusCode).toBe(200);
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("bounced");
  });
});

describe("subscription confirmation", () => {
  const confirmation = (/** @type {string} */ url) => ({
    Type: "SubscriptionConfirmation",
    MessageId: "m",
    Token: "tok",
    TopicArn: TOPIC,
    Message: "You have chosen to subscribe…",
    SubscribeURL: url,
    Timestamp: NOW,
    SignatureVersion: "2",
    Signature: "sig",
    SigningCertURL: "https://sns.ap-southeast-2.amazonaws.com/x.pem",
  });

  it("confirms by visiting SNS's SubscribeURL", async () => {
    const url =
      "https://sns.ap-southeast-2.amazonaws.com/?Action=ConfirmSubscription&TopicArn=x&Token=tok";
    const res = await post(confirmation(url));
    expect(res.statusCode).toBe(200);
    expect(confirmMock).toHaveBeenCalledWith(url);
  });

  it("never visits a SubscribeURL that isn't SNS's", async () => {
    for (const url of [
      "https://evil.example.com/confirm",
      "http://sns.ap-southeast-2.amazonaws.com/x",
    ]) {
      const res = await post(confirmation(url));
      expect(res.statusCode).toBe(400);
    }
    expect(confirmMock).not.toHaveBeenCalled();
  });
});

describe("bounces", () => {
  it("marks a permanent bounce in the list the email came from", async () => {
    const res = await post(notification(bounce("Permanent", ["gone@example.com"], CFG_A)));
    expect(res.body).toEqual({ status: "applied", lists: 1 });
    expect(statusIn(CFG_A, "gone@example.com")).toMatchObject({
      status: "bounced",
      bounce_type: "NoEmail",
      confirmed_at: NOW,
    });
    expect(statusIn(CFG_A, "gone@example.com")?.bounced_at).toBeTruthy();
    expect(statusIn(CFG_B, "gone@example.com")?.status).toBe("confirmed");
    expect(statusIn(CFG_A, "ok@example.com")?.status).toBe("confirmed");
  });

  it("without a tag, marks it in every email list that has the address", async () => {
    await post(notification(bounce("Permanent", ["Gone@Example.com"], null)));
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("bounced");
    expect(statusIn(CFG_B, "gone@example.com")?.status).toBe("bounced");
  });

  it("ignores transient and undetermined bounces", async () => {
    for (const t of ["Transient", "Undetermined"]) {
      const res = await post(notification(bounce(t, ["gone@example.com"])));
      expect(res.body).toEqual({ status: "ignored" });
    }
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("confirmed");
  });

  it("leaves an unsubscribed address unsubscribed, and is idempotent", async () => {
    await post(notification(bounce("Permanent", ["left@example.com"])));
    expect(statusIn(CFG_A, "left@example.com")?.status).toBe("unsubscribed");
    await post(notification(bounce("Permanent", ["gone@example.com"])));
    const first = statusIn(CFG_A, "gone@example.com")?.bounced_at;
    const again = await post(notification(bounce("Permanent", ["gone@example.com"])));
    expect(again.body).toEqual({ status: "applied", lists: 0 });
    expect(statusIn(CFG_A, "gone@example.com")?.bounced_at).toBe(first);
  });

  it("asks SNS to retry when the database fails", async () => {
    h.db.failUpdates = true;
    const res = await post(notification(bounce("Permanent", ["gone@example.com"])));
    expect(res.statusCode).toBe(500);
  });
});

describe("complaints", () => {
  const complaint = (/** @type {string | undefined} */ feedbackType) => ({
    eventType: "Complaint",
    complaint: {
      complainedRecipients: [{ emailAddress: "ok@example.com" }],
      timestamp: NOW,
      ...(feedbackType ? { complaintFeedbackType: feedbackType } : {}),
    },
    mail: { tags: { config_id: [CFG_B] } },
  });

  it("unsubscribes the address that marked an email as spam", async () => {
    await post(notification(complaint("abuse")));
    expect(statusIn(CFG_B, "ok@example.com")?.status).toBe("unsubscribed");
    expect(statusIn(CFG_A, "ok@example.com")?.status).toBe("confirmed");
  });

  it("ignores a not-spam report", async () => {
    await post(notification(complaint("not-spam")));
    expect(statusIn(CFG_B, "ok@example.com")?.status).toBe("confirmed");
  });
});

describe("actionFor", () => {
  it("reads both event publishing (eventType) and identity notifications (notificationType)", () => {
    expect(
      actionFor({
        notificationType: "Bounce",
        bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "a@b.co" }] },
      }),
    ).toEqual({
      kind: "bounced",
      emails: ["a@b.co"],
      bounceType: null,
    });
    expect(actionFor({ eventType: "Delivery" })).toBeNull();
    expect(actionFor(null)).toBeNull();
  });
});

describe("after a bounce", () => {
  it("nothing more is sent to the address", async () => {
    await post(notification(bounce("Permanent", ["gone@example.com"])));
    const config = /** @type {any} */ (
      (h.db.tables.configurations ?? []).find((c) => c.id === CFG_A)
    );
    h.sendEmail.mockClear();
    const r = await sendPublishEmails({
      config,
      payload: { file_key: "fileAAAA1111", file_name: "DS", timestamp: NOW },
      fileKey: "fileAAAA1111",
      eventKey: "ev-after-bounce",
    });
    expect(r.total).toBe(1);
    expect(h.sendEmail.mock.calls.map((c) => c[0].to)).toEqual(["ok@example.com"]);
  });

  it("the plugin can't resend it a confirmation", async () => {
    await post(notification(bounce("Permanent", ["gone@example.com"])));
    const res = createFakeResponse();
    await configHandler(
      {
        method: "PUT",
        url: "/api/config",
        headers: { authorization: `Bearer ${mintSession(SETTER)}`, origin: "null" },
        query: {},
        body: { fileKey: "fileAAAA1111", resendConfirmation: "gone@example.com" },
      },
      res,
    );
    expect(res.statusCode).toBe(400);
    expect(/** @type {any} */ (res.body).error).toBe("email_bounced");
  });

  it("confirming after all (the link reached them) clears the bounce", async () => {
    await post(notification(bounce("Permanent", ["gone@example.com"])));
    const token = mintEmailToken("confirm", CFG_A, "gone@example.com");
    const res = createFakeResponse();
    await emailHandler(
      {
        method: "POST",
        url: "/api/email",
        headers: {},
        query: { action: "confirm", token },
        body: {},
      },
      res,
    );
    const entry = statusIn(CFG_A, "gone@example.com");
    expect(entry?.status).toBe("confirmed");
    expect(entry).not.toHaveProperty("bounced_at");
    expect(entry).not.toHaveProperty("bounce_type");
  });
});

describe("AWS's sns-validator, run for real (no network)", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
  let n = 0;

  /** Serve `pem` for one SNS cert URL through node:https, which the validator uses. */
  function serveCert() {
    const url = `https://sns.ap-southeast-2.amazonaws.com/SimpleNotificationService-test-${++n}.pem`;
    vi.spyOn(https, "get").mockImplementation(
      /** @type {any} */ (
        (/** @type {any} */ _url, /** @type {Function} */ cb) => {
          const res = Object.assign(new EventEmitter(), { statusCode: 200, resume() {} });
          const req = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
          setImmediate(() => {
            cb(res);
            res.emit("data", Buffer.from(pem));
            res.emit("end");
          });
          return req;
        }
      ),
    );
    return url;
  }

  /** @param {Record<string, string>} msg @param {"1" | "2"} version */
  function sign(msg, version = "2") {
    const keys = ["Message", "MessageId", "Subject", "Timestamp", "TopicArn", "Type"];
    const s = createSign(version === "1" ? "RSA-SHA1" : "RSA-SHA256");
    for (const k of keys) if (k in msg) s.update(`${k}\n${msg[k]}\n`, "utf8");
    return s.sign(privateKey, "base64");
  }

  it("accepts a correctly signed notification (versions 1 and 2) and marks the bounce", async () => {
    eventDeps.verify = REAL_VERIFY;
    for (const version of /** @type {const} */ (["1", "2"])) {
      seed();
      const msg = notification(bounce("Permanent", ["gone@example.com"]), {
        SigningCertURL: serveCert(),
        SignatureVersion: version,
      });
      msg.Signature = sign(msg, version);
      const res = await post(msg);
      expect(res.statusCode, `version ${version}`).toBe(200);
      expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("bounced");
    }
  });

  it("refuses a tampered message, and a certificate from anywhere but SNS", async () => {
    eventDeps.verify = REAL_VERIFY;
    const msg = notification(bounce("Permanent", ["gone@example.com"]), {
      SigningCertURL: serveCert(),
    });
    msg.Signature = sign(msg);
    const tampered = { ...msg, Message: msg.Message.replace("gone@example.com", "ok@example.com") };
    expect((await post(tampered)).statusCode).toBe(403);

    const foreign = notification(bounce("Permanent", ["gone@example.com"]), {
      SigningCertURL: "https://evil.example.com/cert.pem",
    });
    foreign.Signature = sign(foreign);
    expect((await post(foreign)).statusCode).toBe(403);
    expect(statusIn(CFG_A, "ok@example.com")?.status).toBe("confirmed");
    expect(statusIn(CFG_A, "gone@example.com")?.status).toBe("confirmed");
  });
});
