import { test } from "node:test";
import assert from "node:assert/strict";
Object.assign(process.env, { MAILCHIMP_API_KEY: "k-us1", MAILCHIMP_LIST_ID: "L" });
const { splitNames, subscribeToMailchimp } = await import("../lib/mailchimp.js");
const split = (f, l) => Object.values(splitNames(f, l));

test("a full name in the first-name box is reduced to the first name", () => {
  assert.deepEqual(split("Tara Selleck", "Selleck"), ["Tara", "Selleck"]);
  assert.deepEqual(split(" megan  bell ", "Bell"), ["megan", "Bell"]);
  assert.deepEqual(split("Darian Roberts", "Darian Roberts"), ["Darian", "Roberts"]);
  assert.deepEqual(split("", "Nadia Ismail"), ["Nadia", "Ismail"]);
});
test("names that are already right, or that we can't be sure about, are untouched", () => {
  for (const [f, l] of [["Mary P", "Havens"], ["Mary Ann", ""], ["Ana", "De La Cruz"], ["James", "James"], ["Lee", ""], ["", "Smith"], ["", ""]]) assert.deepEqual(split(f, l), [f, l]);
});
test("every sign-up goes through it, and a first name sent alone isn't given a blank last name", async () => {
  const sent = [];
  globalThis.fetch = async (u, o) => { sent.push(JSON.parse(o.body).merge_fields); return new Response("{}"); };
  await subscribeToMailchimp("a@x.com", [], { FNAME: "Ava Osborne", LNAME: "Osborne", PHONE: "1" });
  await subscribeToMailchimp("a@x.com", [], { FNAME: "Ava" });
  assert.deepEqual(sent, [{ FNAME: "Ava", LNAME: "Osborne", PHONE: "1" }, { FNAME: "Ava" }]);
});
