import test from "node:test";
import assert from "node:assert/strict";
import { orgRoomOf, isOnline, withPresence, userConnected, userDisconnected, resetPresence } from "../src/services/presenceService.js";

// a fake Socket.IO server that records what was sent to which rooms
const fakeIO = () => {
  const sent = [];
  const make = (rooms) => ({
    to: (r) => make([...rooms, r]),
    emit: (event, payload) => sent.push({ rooms, event, payload }),
  });
  return { sent, to: (r) => make([r]) };
};

test("presence: online while a tab is open, last seen when the last tab closes", async () => {
  resetPresence();
  const io = fakeIO();
  const user = { _id: "u1", role: "User", admin_id: "org1", updateOne: null };
  assert.equal(orgRoomOf(user), "org:org1");
  assert.equal(orgRoomOf({ _id: "a1", role: "Admin" }), "org:a1");
  assert.equal(orgRoomOf({ _id: "s", role: "SuperAdmin" }), "org:all");

  userConnected(io, user);
  userConnected(io, user); // second tab → no second announcement
  assert.equal(isOnline("u1"), true);
  assert.equal(io.sent.length, 1);
  assert.deepEqual(io.sent[0].rooms.sort(), ["org:all", "org:org1"]);
  assert.equal(io.sent[0].payload.online, true);
  assert.equal(withPresence({ _id: "u1", lastSeenAt: null }).online, true);

  await userDisconnected(io, user); // one tab still open
  assert.equal(isOnline("u1"), true);
  assert.equal(io.sent.length, 1);

  await userDisconnected(io, user); // last tab closed
  assert.equal(isOnline("u1"), false);
  assert.equal(io.sent.length, 2);
  assert.equal(io.sent[1].payload.online, false);
  assert.ok(io.sent[1].payload.lastSeenAt);
  assert.equal(withPresence({ _id: "u1" }).online, false);
});
