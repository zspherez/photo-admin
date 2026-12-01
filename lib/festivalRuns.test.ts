import assert from "node:assert/strict";
import test from "node:test";
import {
  festivalRunDaysAhead,
  festivalRunWindow,
  formatFestivalRunDates,
  groupFestivalRunAppearances,
  groupFestivalRuns,
} from "./festivalRuns";

test("festival window rolls across years using the Eastern calendar date", () => {
  assert.deepEqual(festivalRunWindow(new Date("2026-11-25T02:00:00Z")), {
    start: new Date("2026-11-24T00:00:00Z"),
    end: new Date("2027-11-24T00:00:00Z"),
  });
  assert.deepEqual(festivalRunWindow(new Date("2026-11-25T15:00:00Z")), {
    start: new Date("2026-11-25T00:00:00Z"),
    end: new Date("2027-11-25T00:00:00Z"),
  });
  assert.equal(festivalRunDaysAhead(new Date("2026-11-25T15:00:00Z")), 364);
  assert.equal(festivalRunDaysAhead(new Date("2027-11-25T15:00:00Z")), 365);
});

test("a festival run requires two differently named festivals, not two dates at one festival", () => {
  const show = (
    id: string, eventName: string | null, artistId = "arlo", rejectedAt: Date | null = null,
  ) => ({
    id, eventName, venueName: "Festival Grounds",
    date: new Date(`2027-${id === "a" ? "03" : "07"}-15T00:00:00Z`),
    artists: [{ artistId, rejectedAt, artist: { name: artistId } }],
  });
  const runs = groupFestivalRuns([
    show("a", "CRSSD"),
    show("b", "crssd Festival "),
    show("c", "FVDED in the Park"),
    show("d", "Unknown"),
    show("e", "CRSSD", "other"),
    show("f", "FVDED in the Park", "other", new Date()),
  ]);
  assert.deepEqual(runs.map((run) => run.artistId), ["arlo"]);
  assert.deepEqual(runs[0].shows.map((row) => row.id), ["a", "b", "c"]);
});

test("festival appearances list each festival once with its dates and locations", () => {
  const appearance = (date: string, eventName: string, city = "Toronto") => ({
    date: new Date(`${date}T00:00:00Z`),
    eventName,
    venueName: "Festival Grounds",
    city,
    state: city === "Toronto" ? "ON" : "CO",
    countryCode: city === "Toronto" ? "CA" : "US",
  });
  const groups = groupFestivalRunAppearances([
    appearance("2027-08-01", "Veld Music Festival"),
    appearance("2027-02-20", "Palm Tree Music Festival", "Aspen"),
    appearance("2027-07-30", "Veld Music Festival"),
    appearance("2027-07-31", "Veld Music Fest"),
    appearance("2027-07-31", "Veld Music Fest"),
  ]);
  assert.deepEqual(groups.map((group) => group.name), [
    "Palm Tree Music Festival", "Veld Music Festival",
  ]);
  assert.equal(formatFestivalRunDates(groups[1].dates), "Fri, Jul 30 – Sun, Aug 1, 2027");
  assert.deepEqual(groups[1].locations, ["Toronto, ON (CA)"]);
  assert.equal(formatFestivalRunDates([
    new Date("2027-07-30T00:00:00Z"),
    new Date("2027-08-02T00:00:00Z"),
  ]), "Fri, Jul 30, 2027; Mon, Aug 2, 2027");
  assert.equal(formatFestivalRunDates([
    new Date("2027-12-31T00:00:00Z"),
    new Date("2028-01-01T00:00:00Z"),
  ]), "Fri, Dec 31, 2027 – Sat, Jan 1, 2028");
});
