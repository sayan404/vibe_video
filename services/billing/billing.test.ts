import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { chargeFor, creditsForUsd, quoteFor } from "./credits.js";
import { newRefCode, normalizeUtr, pickAmountPaise, upiConfig, upiLink } from "./upi.js";

describe("money to credits", () => {
  it("maps USD to credits: x USD/INR rate x markup, rounded up (1 credit = ₹1)", () => {
    assert.equal(creditsForUsd(0.67, 90, 5), 302); // the Bengali video: $0.67 -> ₹60.30 -> 301.5 -> 302
    assert.equal(creditsForUsd(1, 90, 5), 450);
    assert.equal(creditsForUsd(0, 90, 5), 0);
    assert.equal(creditsForUsd(-1, 90, 5), 0);
  });

  it("quotes planning spent so far plus the estimate, and holds more than expected", () => {
    process.env.VV_USD_INR = "90";
    process.env.VV_CREDIT_MARKUP = "5";
    const q = quoteFor(0.15, 0.41, 1.5);
    assert.equal(q.expected, creditsForUsd(0.56, 90, 5));
    assert.equal(q.hold, creditsForUsd(0.84, 90, 5));
    assert.ok(q.hold > q.expected);
    assert.equal(quoteFor(0, 0, 1.5).hold, 1, "a hold is never zero");
  });

  it("charges the round's real cost, never more than the hold and never below zero", () => {
    assert.equal(chargeFor(302, 0, 378), 302);
    assert.equal(chargeFor(500, 0, 378), 378);
    assert.equal(chargeFor(350, 302, 100), 48, "a change pays only what it added");
    assert.equal(chargeFor(300, 302, 100), 0);
  });
});

describe("UPI", () => {
  it("reads the UPI ID and payee from settings", () => {
    assert.equal(upiConfig({}), null);
    assert.equal(upiConfig({ VV_UPI_ID: "not an id" }), null);
    assert.deepEqual(upiConfig({ VV_UPI_ID: "sayan.m@okhdfcbank", VV_UPI_NAME: "Vibe Video" }), { vpa: "sayan.m@okhdfcbank", payee: "Vibe Video" });
  });

  it("builds a upi://pay link with payee, exact amount, INR and the reference", () => {
    const link = upiLink({ vpa: "a.b@upi", payee: "Vibe Video" }, 19937, "VV-ABC234");
    assert.equal(link, "upi://pay?pa=a.b%40upi&pn=Vibe%20Video&am=199.37&cu=INR&tn=Vibe%20Video%20VV-ABC234");
  });

  it("accepts a 12-digit UTR (spaces and dashes ignored) and nothing else", () => {
    assert.equal(normalizeUtr("4123 4567 8901"), "412345678901");
    assert.equal(normalizeUtr("41234567890"), null);
    assert.equal(normalizeUtr("41234567890a"), null);
  });

  it("gives each open order a different amount: price plus 1-99 paise", () => {
    const taken = new Set([19901, 19902]);
    for (let i = 0; i < 50; i++) {
      const a = pickAmountPaise(19900, taken)!;
      assert.ok(a > 19900 && a < 20000 && !taken.has(a));
    }
    const full = new Set(Array.from({ length: 99 }, (_, i) => 19901 + i));
    assert.equal(pickAmountPaise(19900, full), null);
  });

  it("makes readable reference codes", () => {
    assert.match(newRefCode(), /^VV-[A-HJKMNP-Z2-9]{6}$/);
  });
});
