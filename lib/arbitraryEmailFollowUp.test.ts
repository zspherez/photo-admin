import assert from "node:assert/strict";
import test from "node:test";
import { load } from "cheerio";
import {
  arbitraryEmailFollowUpQuote,
  arbitraryEmailFollowUpSubject,
  canFollowUpArbitraryEmail,
} from "./arbitraryEmailFollowUp";
import { appendArbitraryEmailQuote } from "./arbitraryEmailQuote";
import { normalizeArbitraryEmailContent } from "./arbitraryEmailContent";

test("follow-ups preserve the previous rich body below the new reply and divider", () => {
  const quote = arbitraryEmailFollowUpQuote(
    '<html><head><title>Previous subject</title></head><body><script>alert(1)</script><table><tr><td><strong>Previous email</strong></td></tr></table></body></html>',
  );
  assert.ok(quote);
  const message = normalizeArbitraryEmailContent(
    appendArbitraryEmailQuote("<p>Checking in</p>", quote),
  );
  assert.ok(message.ok);
  const $ = load(message.content.html);
  assert.deepEqual($("body").children().map((_, node) => node.tagName).get(), ["p", "hr", "table"]);
  assert.equal($("table strong").text(), "Previous email");
  assert.equal($("script, title").length, 0);
  assert.match(message.content.text, /Checking in[\s\S]*Previous email/);
  assert.equal(arbitraryEmailFollowUpQuote("<p><br></p>"), null);
});

test("only sent non-test emails qualify and the reply prefix does not stack", () => {
  const sent = { status: "sent", sentAt: new Date(), testSend: false };
  assert.equal(canFollowUpArbitraryEmail(sent), true);
  assert.equal(canFollowUpArbitraryEmail({ ...sent, status: "scheduled" }), false);
  assert.equal(canFollowUpArbitraryEmail({ ...sent, testSend: true }), false);
  assert.equal(canFollowUpArbitraryEmail({ ...sent, sentAt: null }), false);
  assert.equal(arbitraryEmailFollowUpSubject("Original subject"), "Re: Original subject");
  assert.equal(arbitraryEmailFollowUpSubject("RE: Existing reply"), "RE: Existing reply");
});
