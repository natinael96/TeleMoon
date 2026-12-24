import "./_setup.js";
import assert from "node:assert";
import http from "node:http";
import express from "express";
import { api } from "../src/routes.js";
import { cfg } from "../src/config.js";
import { connectDB, User } from "../src/db.js";

console.log("Running server auth, session, and channel linking tests...");

const app = express();
app.use(express.json());
app.use("/api", api);

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, resolve));
const port = server.address().port;
const baseUrl = `http://localhost:${port}/api`;

async function req(method, path, body = null, token = null) {
  const headers = {};
  if (body) headers["Content-Type"] = "application/json";
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  const data = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data };
}

try {
  await connectDB();

  const testHandle = "user_" + Math.random().toString(36).slice(2, 8);
  const testPassword = "securePassword123!";
  const testTgId = "tg_" + testHandle;

  // 1. Test /api/public-status
  const pubStatus = await req("GET", "/public-status");
  assert.equal(pubStatus.status, 200, "/api/public-status returns 200");
  assert.ok(typeof pubStatus.data.users === "number", "Returns user count");
  const { tg } = await import("../src/telegram.js");
  const { cfg } = await import("../src/config.js");
  const before = [tg.botUsername, cfg.botUsername];
  [tg.botUsername, cfg.botUsername] = [null, ""];
  assert.equal((await req("GET", "/public-status")).data.botUsername, null, "No bot is named when none is set up");
  tg.botUsername = "my_bot";
  assert.equal((await req("GET", "/public-status")).data.botUsername, "my_bot", "Returns bot username");
  [tg.botUsername, cfg.botUsername] = before;

  // 2. Test /api/auth/signup validation
  const badHandle = await req("POST", "/auth/signup", { handle: "a", password: testPassword });
  assert.equal(badHandle.status, 400, "Short handle rejected with 400");

  const badPass = await req("POST", "/auth/signup", { handle: testHandle, password: "123" });
  assert.equal(badPass.status, 400, "Short password rejected with 400");

  // 3. Test successful /api/auth/signup
  const signupRes = await req("POST", "/auth/signup", {
    handle: testHandle,
    password: testPassword,
    telegramId: testTgId,
  });
  assert.equal(signupRes.status, 201, "Valid signup returns 201 Created");
  assert.ok(signupRes.data.token, "Signup returns JWT token");
  assert.equal(signupRes.data.user.handle, testHandle);
  assert.equal(signupRes.data.user.channel_id, null, "New user has no channel yet");
  assert.equal(signupRes.data.user.telegram_id, testTgId);

  const userToken = signupRes.data.token;
  const userId = signupRes.data.user.id;
  await User.updateOne({ id: userId }, { $set: { is_admin: true } });

  // 4. Test duplicate signup prevention (must be distinct from login!)
  const dupSignup = await req("POST", "/auth/signup", {
    handle: testHandle,
    password: testPassword,
  });
  assert.equal(dupSignup.status, 409, "Duplicate handle rejected with 409 Conflict");

  // 5. Test /api/auth/login validation (L4: uniform error status & message)
  const noAccount = await req("POST", "/auth/login", {
    handle: "non_existent_" + Date.now(),
    password: testPassword,
  });
  assert.equal(noAccount.status, 401, "Login for non-existent handle returns 401");

  const wrongPass = await req("POST", "/auth/login", {
    handle: testHandle,
    password: "wrongPassword!",
  });
  assert.equal(wrongPass.status, 401, "Login with wrong password returns 401");
  assert.equal(noAccount.data.error, wrongPass.data.error, "L4: uniform error message");

  // 6. Test successful /api/auth/login
  const loginRes = await req("POST", "/auth/login", {
    handle: testHandle,
    password: testPassword,
  });
  assert.equal(loginRes.status, 200, "Valid login returns 200 OK");
  assert.ok(loginRes.data.token, "Login returns valid JWT token");
  assert.equal(loginRes.data.user.id, userId);
  assert.equal(loginRes.data.user.handle, testHandle);

  // 7. Test /api/auth/me (Session verification & refresh)
  const unauthMe = await req("GET", "/auth/me");
  assert.equal(unauthMe.status, 401, "/auth/me returns 401 without token");

  const authMe = await req("GET", "/auth/me", null, userToken);
  assert.equal(authMe.status, 200, "/auth/me returns 200 with valid token");
  assert.equal(authMe.data.user.id, userId);
  assert.equal(authMe.data.user.handle, testHandle);
  assert.equal(authMe.data.user.channel_id, null);

  // 8. Test /api/user/channel (Channel linking & persistence)
  const testChannelId = "-1001234567890";
  const linkRes = await req("POST", "/user/channel", { channel_id: testChannelId }, userToken);
  assert.equal(linkRes.status, 200, "Channel linked successfully");
  assert.equal(linkRes.data.ok, true);
  assert.equal(linkRes.data.channel_id, testChannelId);

  // Verify DB was directly updated
  const userInDb = await User.findOne({ id: userId }).lean();
  assert.equal(userInDb.channel_id, testChannelId, "Channel persisted to MongoDB users collection");

  // Verify /api/auth/me returns fresh channel_id
  const freshMe = await req("GET", "/auth/me", null, userToken);
  assert.equal(freshMe.data.user.channel_id, testChannelId, "auth/me immediately reflects linked channel");

  // Verify subsequent login returns linked channel_id
  const secondLogin = await req("POST", "/auth/login", {
    handle: testHandle,
    password: testPassword,
  });
  assert.equal(secondLogin.data.user.channel_id, testChannelId, "Subsequent login reflects linked channel");

  // 9. Test /api/tg/connect robust error handling (must never 500 on client input)
  const emptyConn = await req("POST", "/tg/connect", { link: "" }, userToken);
  assert.ok(emptyConn.status === 400 || emptyConn.status === 503, "Empty link returns 400 or 503 offline, not 500");
  assert.notEqual(emptyConn.status, 500, "Empty connect never returns 500 Internal Server Error");
  assert.ok(emptyConn.data.error, "Returns clear error message");

  const invalidConn = await req("POST", "/tg/connect", { link: "https://t.me/c/not_a_number/test" }, userToken);
  assert.ok(invalidConn.status === 400 || invalidConn.status === 503, "Invalid link returns 400 or 503 offline, never 500");
  assert.notEqual(invalidConn.status, 500, "Invalid connect never returns 500 Internal Server Error");

  // 9b. /api/auth/enter, the single door the app uses: signs in, or claims an unknown handle
  const enter = (handle, password, extra = {}) => req("POST", "/auth/enter", { handle, password, ...extra });
  const known = await enter(` @${testHandle.toUpperCase()} `, testPassword);
  assert.equal(known.status, 200);
  assert.equal(known.data.user.id, userId);
  assert.equal(known.data.user.channel_id, testChannelId);
  assert.equal(known.data.created, undefined);
  assert.equal((await req("GET", "/auth/me", null, known.data.token)).status, 200);
  assert.equal((await enter(testHandle, "wrongPassword!")).status, 401);
  assert.equal((await enter("a", testPassword)).status, 400);
  assert.equal((await enter(testHandle, "123")).status, 401);
  assert.equal((await enter(`${testHandle}_new`, "1234567")).status, 400, "too short for a new account");
  assert.equal((await enter({ $ne: null }, testPassword)).status, 400, "query objects are not handles");
  const claimed = await enter(`${testHandle}_2`, testPassword);
  assert.equal(claimed.status, 201);
  assert.equal(claimed.data.created, true);
  assert.equal(claimed.data.user.channel_id, null);

  cfg.inviteCode = "moon-invite";
  assert.equal((await enter(`${testHandle}_3`, testPassword)).status, 403, "new handles need the invite code");
  assert.equal((await enter(testHandle, testPassword)).status, 200, "existing accounts do not");
  assert.equal((await enter(`${testHandle}_3`, testPassword, { inviteCode: "moon-invite" })).status, 201);
  cfg.inviteCode = "";

  // 9c. Changed password / signed out everywhere: old sessions stop working
  const changed = await req("POST", "/auth/change-password", { currentPassword: testPassword, newPassword: "another-pass-1" }, claimed.data.token);
  assert.equal(changed.status, 200);
  assert.equal((await req("GET", "/auth/me", null, claimed.data.token)).status, 401);
  assert.equal((await req("GET", "/auth/me", null, changed.data.token)).status, 200);
  assert.equal((await req("POST", "/auth/logout-all", {}, changed.data.token)).status, 200);
  assert.equal((await req("GET", "/auth/me", null, changed.data.token)).status, 401);

  // 10. Test /api/auth/logout
  const logoutRes = await req("POST", "/auth/logout");
  assert.equal(logoutRes.status, 200, "/api/auth/logout returns 200");
  assert.equal(logoutRes.data.ok, true);

  console.log("All server auth, session, and channel linking tests PASSED successfully!");
} catch (err) {
  console.error("Test failed with error:", err);
  process.exit(1);
} finally {
  server.close();
  process.exit(0);
}
