// Must be imported before any ../src/* module so tests never read server/.env or hit a hosted DB.
process.env.NODE_ENV = "test";
const testUri = process.env.TEST_MONGODB_URI || "mongodb://127.0.0.1:27017/telemoon_test";
const parsedDb = new URL(testUri).pathname.replace(/^\/+/, "").split("?")[0];
if (!parsedDb || !parsedDb.endsWith("_test")) {
  throw new Error(`Refusing to run tests against non-_test database "${parsedDb}"`);
}
process.env.MONGODB_URI = testUri;
if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 32) {
  process.env.JWT_SECRET = "test-jwt-secret-must-be-at-least-32-chars";
}
process.env.PING_ENABLED = "false";
process.env.DISABLE_WORKER_SPAWN = "true";
