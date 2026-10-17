import { describe, expect, it } from "vitest";
import type { LegalActions } from "@arena/protocol";
import { fallbackIntent, parseModelOutput, resolveAction } from "../src";

const facingBet: LegalActions = { seat: 2, toCall: 600, canFold: true, canCheck: false, call: { amount: 600, allIn: false }, bet: null, raise: { min: 1200, max: 8450 } };
const unopened: LegalActions = { seat: 2, toCall: 0, canFold: false, canCheck: true, call: null, bet: { min: 100, max: 5000 }, raise: null };
const shortStack: LegalActions = { seat: 2, toCall: 300, canFold: true, canCheck: false, call: { amount: 300, allIn: true }, bet: null, raise: null };
const noReopen: LegalActions = { seat: 2, toCall: 250, canFold: true, canCheck: false, call: { amount: 250, allIn: false }, bet: null, raise: null };

const parse = (s: string) => parseModelOutput(s);
const run = (s: string, legal: LegalActions) => {
  const p = parseModelOutput(s);
  if (!p.ok) return { parse: p.error };
  return resolveAction(p.action, legal);
};

describe("parseModelOutput", () => {
  it.each([
    ['{"action":"call","amount":null,"public_rationale":"ok"}', "call"],
    ['```json\n{"action":"fold","amount":null,"public_rationale":""}\n```', "fold"],
    ['Sure! {"action":"check","amount":null,"public_rationale":"free card"} hope that helps', "check"],
    ['{"action":"RAISE","amount":1200,"public_rationale":"value"}', "raise"],
    ['{"action":"all-in","amount":null,"public_rationale":"shove"}', "all_in"],
    ['{"action":"allin","amount":null,"public_rationale":"shove"}', "all_in"],
    ['{"action":"raise","amount":"1500","public_rationale":"x"}', "raise"],
    ['{"action":"raise","amount":1500.0,"public_rationale":"x"}', "raise"],
    ['{"action":"call","amount":600,"public_rationale":"amount ignored for call"}', "call"],
    ['{"action":"check","amount":null}', "check"],
    ['{"action":"call","public_rationale":"brace } inside string"}', "call"],
  ])("accepts %s", (text, action) => {
    const r = parse(text);
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.action.action).toBe(action);
  });

  it.each([
    [null, "empty"],
    ["", "empty"],
    ["   ", "empty"],
    ["I will call.", "invalid_json"],
    ["{ action: call }", "invalid_json"],
    ['{"action":"call"', "invalid_json"],
    ['{"action":"limp","amount":null,"public_rationale":""}', "invalid_schema"],
    ['{"action":"raise","amount":-5,"public_rationale":""}', "invalid_schema"],
    ['{"action":"raise","amount":1200.5,"public_rationale":""}', "invalid_schema"],
    ['{"action":"raise","amount":1200,"public_rationale":"","extra":true}', "invalid_schema"],
    ['["call"]', "invalid_schema"],
    ['{"amount":100}', "invalid_schema"],
  ])("rejects %s as %s", (text, error) => {
    const r = parse(text as string);
    expect(r).toMatchObject({ ok: false, error });
  });

  it("trims the stated rationale to 280 characters", () => {
    const r = parse(JSON.stringify({ action: "call", amount: null, public_rationale: "x".repeat(1000) }));
    expect(r.ok && r.action.public_rationale.length).toBe(280);
  });
});

describe("resolveAction", () => {
  it.each([
    ["call when facing a bet", '{"action":"call","amount":null,"public_rationale":""}', facingBet, { kind: "call" }, false],
    ["fold when facing a bet", '{"action":"fold","amount":null,"public_rationale":""}', facingBet, { kind: "fold" }, false],
    ["raise in range", '{"action":"raise","amount":2000,"public_rationale":""}', facingBet, { kind: "raise", amount: 2000 }, false],
    ["raise at the minimum", '{"action":"raise","amount":1200,"public_rationale":""}', facingBet, { kind: "raise", amount: 1200 }, false],
    ["raise exactly the maximum is all-in", '{"action":"raise","amount":8450,"public_rationale":""}', facingBet, { kind: "all_in" }, false],
    ["bet named as raise when facing a bet", '{"action":"bet","amount":2000,"public_rationale":""}', facingBet, { kind: "raise", amount: 2000 }, false],
    ["raise named as bet when unopened", '{"action":"raise","amount":300,"public_rationale":""}', unopened, { kind: "bet", amount: 300 }, false],
    ["call with nothing to call is a check", '{"action":"call","amount":null,"public_rationale":""}', unopened, { kind: "check" }, false],
    ["fold when checking is free is a check (G4)", '{"action":"fold","amount":null,"public_rationale":""}', unopened, { kind: "check" }, false],
    ["all-in when betting is open", '{"action":"all_in","amount":null,"public_rationale":""}', unopened, { kind: "all_in" }, false],
    ["all-in as a short call", '{"action":"all_in","amount":null,"public_rationale":""}', shortStack, { kind: "all_in" }, false],
    ["raise below the minimum is clamped", '{"action":"raise","amount":700,"public_rationale":""}', facingBet, { kind: "raise", amount: 1200 }, true],
    ["bet below the minimum is clamped", '{"action":"bet","amount":10,"public_rationale":""}', unopened, { kind: "bet", amount: 100 }, true],
    ["raise above the maximum is all-in", '{"action":"raise","amount":99999,"public_rationale":""}', facingBet, { kind: "all_in" }, true],
  ])("%s", (_name, text, legal, intent, corrected) => {
    expect(run(text, legal)).toMatchObject({ legal: true, intent, corrected });
  });

  it.each([
    ["check facing a bet", '{"action":"check","amount":null,"public_rationale":""}', facingBet],
    ["raise without an amount", '{"action":"raise","amount":null,"public_rationale":""}', facingBet],
    ["raise when betting is not reopened", '{"action":"raise","amount":2000,"public_rationale":""}', noReopen],
    ["all-in when betting is not reopened", '{"action":"all_in","amount":null,"public_rationale":""}', noReopen],
    ["raise when only an all-in call remains", '{"action":"raise","amount":900,"public_rationale":""}', shortStack],
    ["bet when nothing can be bet", '{"action":"bet","amount":100,"public_rationale":""}', shortStack],
  ])("%s is illegal", (_name, text, legal) => {
    expect(run(text, legal)).toMatchObject({ legal: false });
  });

  it("falls back to check when free and fold otherwise, never adding chips", () => {
    expect(fallbackIntent(unopened)).toEqual({ kind: "check" });
    expect(fallbackIntent(facingBet)).toEqual({ kind: "fold" });
    expect(fallbackIntent(shortStack)).toEqual({ kind: "fold" });
  });
});
