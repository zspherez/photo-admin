import assert from "node:assert/strict";
import test from "node:test";
import {
  addArtistManagerRelationships, emptyRelationships, indexPastRelationships,
  invalidRelationshipDomain, matchPastRelationships,
} from "./pastRelationships";

const manager = {
  state: "active", role: "management", name: "Jane Doe", email: "jd@northstar.co",
  directOutreachManagerName: null, directOutreachManagerCompany: null,
};

test("flags exact normalized artist names and B2B participants, not partial names", () => {
  const index = indexPastRelationships({ ...emptyRelationships, artists: "Tiësto\nSEUNG\nLuke Dean b2b Matisa" });
  assert.deepEqual(matchPastRelationships(index, { name: "TIESTO", contacts: [] }), [
    { kind: "Artist", label: "Tiësto" },
  ]);
  assert.deepEqual(matchPastRelationships(index, { name: "Other b2b Seung", contacts: [] }), [
    { kind: "Artist", label: "SEUNG" },
  ]);
  assert.deepEqual(matchPastRelationships(index, { name: "DJ Tiesto Tribute", contacts: [] }), []);
  assert.deepEqual(matchPastRelationships(index, { name: "Matisa", contacts: [] }), [
    { kind: "Artist", label: "Matisa" },
  ]);
});

test("distinguishes known managers from confirmed company names and domains", () => {
  const index = indexPastRelationships({
    ...emptyRelationships, managers: "Jane Doe\nother@gmail.com",
    companies: "North Star Management", domains: "northstar.co",
  });
  assert.deepEqual(matchPastRelationships(index, { name: "Other", contacts: [manager] }), [
    { kind: "Manager", label: "Jane Doe" }, { kind: "Company", label: "northstar.co" },
  ]);
  assert.deepEqual(matchPastRelationships(index, {
    name: "Other",
    contacts: [{ ...manager, name: null, email: "OTHER@gmail.com", directOutreachManagerCompany: "North Star Management" }],
  }), [
    { kind: "Manager", label: "other@gmail.com" }, { kind: "Company", label: "North Star Management" },
  ]);
});

test("does not flag stale or non-management contacts, lookalike domains or shared providers", () => {
  const settings = { ...emptyRelationships, domains: "northstar.co\ngmail.com" };
  assert.equal(invalidRelationshipDomain(settings), true);
  assert.deepEqual(matchPastRelationships(indexPastRelationships(settings), {
    name: "Other", contacts: [
      { ...manager, state: "quarantined" },
      { ...manager, role: "booking" },
      { ...manager, email: "jd@notnorthstar.co" },
      { ...manager, email: "jd@gmail.com" },
    ],
  }), []);
});

test("derives shared managers, companies and business domains only from listed artists", () => {
  const index = indexPastRelationships({ ...emptyRelationships, artists: "Listed Artist" });
  addArtistManagerRelationships(index, [
    { name: "Original Name", customName: "Listed Artist", contacts: [
      { ...manager, directOutreachManagerCompany: "North Star Management" },
      { ...manager, name: null, email: "known@gmail.com" },
      { ...manager, name: "Old Manager", email: "old@previous.co", state: "quarantined" },
      { ...manager, name: "Booking Agent", email: "agent@booking.co", role: "booking" },
    ] },
    { name: "Unlisted Artist", contacts: [{ ...manager, name: null, email: "x@unrelated.co" }] },
  ]);
  const matches = (email: string, name: string | null = null, company: string | null = null) =>
    matchPastRelationships(index, { name: "Another Artist", contacts: [
      { ...manager, email, name, directOutreachManagerCompany: company },
    ] });
  assert.deepEqual(matches("other@northstar.co"), [
    { kind: "Company", label: "northstar.co (via Listed Artist)" },
  ]);
  assert.deepEqual(matches("new@elsewhere.co", "Jane Doe", "North Star Management"), [
    { kind: "Manager", label: "Jane Doe (via Listed Artist)" },
    { kind: "Company", label: "North Star Management (via Listed Artist)" },
  ]);
  assert.deepEqual(matches("known@gmail.com"), [
    { kind: "Manager", label: "known@gmail.com (via Listed Artist)" },
  ]);
  for (const email of ["someone@gmail.com", "x@previous.co", "x@booking.co", "x@unrelated.co"]) {
    assert.deepEqual(matches(email), []);
  }
});
